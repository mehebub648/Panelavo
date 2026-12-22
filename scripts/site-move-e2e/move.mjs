// Moves websites between the two servers of servers.sh, the way a Super Admin
// does it in both panels, while visitors keep writing to them through the old
// address. Fails when an answered write is missing afterwards.
//
// Usage: node move.mjs <work folder> [php|node|docker ...], all three by default
// MOVE_TAG=-2 gives the websites other names for another run on the same servers.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { request } from "node:https";
import { join } from "node:path";

const work = process.argv[2];
const wanted = process.argv.length > 3 ? process.argv.slice(3) : ["php", "node", "docker"];
const tag = process.env.MOVE_TAG ?? "";
const password = readFileSync(join(work, "password"), "utf8").trim();
const ca = readFileSync(join(work, "ca.pem"));
const servers = {
  old: { name: "old", ip: "11.22.33.10" },
  new: { name: "new", ip: "11.22.33.20" },
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const say = (text) => console.log(`${new Date().toISOString().slice(11, 19)} ${text}`);
function check(what, condition, detail = "") {
  if (!condition) throw new Error(`${what}${detail ? `: ${detail}` : ""}`);
  say(`ok: ${what}`);
}

/** Runs a script as root on a server. */
function shell(server, script) {
  return execFileSync(
    "ssh",
    ["-i", join(work, "key"), "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=/dev/null", "-o", "LogLevel=ERROR", "-o", "ConnectTimeout=10", `root@${server.ip}`, "bash -s"],
    { input: `set -euo pipefail\n${script}`, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
  ).trim();
}

/** One HTTPS request to a server, whatever DNS says about the name. */
function fetchFrom(ip, host, path, { method = "GET", headers = {}, body, trust, timeout = 5_000 } = {}) {
  return new Promise((resolve, reject) => {
    const call = request(
      { host: ip, servername: host, path, method, timeout, agent: false, headers: { host, ...headers }, ...(trust ? { ca: trust } : { rejectUnauthorized: false }) },
      (response) => {
        const chunks = [];
        response.on("data", (chunk) => chunks.push(chunk));
        response.on("error", reject);
        response.on("end", () => resolve({ status: response.statusCode, headers: response.headers, text: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    call.on("timeout", () => call.destroy(new Error("timed out")));
    call.on("error", reject);
    call.end(body);
  });
}

/** Calls a panel like its own pages do. */
async function panel(server, path, options = {}) {
  const host = `panel.${server.ip}.sslip.io`;
  const answer = await fetchFrom(server.ip, host, path, {
    method: options.method ?? (options.body ? "POST" : "GET"),
    headers: { "content-type": "application/json", origin: `https://${host}`, ...(server.cookie ? { cookie: server.cookie } : {}) },
    body: options.body ? JSON.stringify(options.body) : undefined,
    trust: ca,
    timeout: 180_000,
  });
  const cookies = answer.headers["set-cookie"];
  if (cookies) server.cookie = cookies.map((cookie) => cookie.split(";")[0]).join("; ");
  const result = JSON.parse(answer.text);
  if (!result.success) throw new Error(`${server.name} ${path}: ${result.error?.message ?? answer.status}`);
  return result.data;
}
const section = (server, domain, name, body) =>
  panel(server, `/api/sites/${domain}/sections/${name}`, { body });

// --- Three small applications. Each keeps every number it was sent. ----------------------

const PHP = `<?php
$db = new PDO('mysql:host=127.0.0.1;dbname=shop-db${tag}', 'shop-user${tag}', trim(file_get_contents(__DIR__ . '/../../db-password')), [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
$db->exec('CREATE TABLE IF NOT EXISTS numbers (n INT PRIMARY KEY) ENGINE=InnoDB');
if (isset($_GET['add'])) { $s = $db->prepare('INSERT IGNORE INTO numbers VALUES (?)'); $s->execute([(int) $_GET['add']]); file_put_contents(__DIR__ . '/uploads/' . (int) $_GET['add'], 'x'); echo 'saved'; exit; }
$rows = $db->query('SELECT n FROM numbers')->fetchAll(PDO::FETCH_COLUMN);
$files = array_diff(scandir(__DIR__ . '/uploads'), ['.', '..']);
echo json_encode(array_values(array_intersect($rows, $files)));
`;
const NODE = `const fs = require('fs'), http = require('http');
const file = __dirname + '/numbers.txt';
http.createServer((req, res) => {
  const add = new URL(req.url, 'http://x').searchParams.get('add');
  if (add) { fs.appendFileSync(file, Number(add) + '\\n'); return res.end('saved'); }
  res.end(JSON.stringify(fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\\n').map(Number) : []));
}).listen(Number(process.env.PORT), '127.0.0.1');
`;
const PYTHON = `import http.server, json, os, sqlite3, urllib.parse
db = sqlite3.connect('/data/numbers.db', check_same_thread=False)
db.execute('CREATE TABLE IF NOT EXISTS numbers (n INTEGER PRIMARY KEY)')
class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_GET(self):
        add = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query).get('add')
        if add:
            with db: db.execute('INSERT OR IGNORE INTO numbers VALUES (?)', (int(add[0]),))
            body = b'saved'
        else: body = json.dumps([r[0] for r in db.execute('SELECT n FROM numbers')]).encode()
        self.send_response(200); self.send_header('content-length', str(len(body))); self.end_headers(); self.wfile.write(body)
http.server.HTTPServer(('0.0.0.0', 8000), Handler).serve_forever()
`;
const quote = (text) => `'${text.replaceAll("'", "'\\''")}'`;
const put = (user, path, text) =>
  `echo ${Buffer.from(text).toString("base64")} | base64 -d | sudo -u ${user} tee ${quote(path)} >/dev/null`;

async function createSite(input, alias) {
  const { site } = await panel(servers.old, "/api/sites", {
    body: { category: "demo", aliases: [alias], siteUserPassword: `${password}-Aa1`, ...input },
  });
  const listed = (await panel(servers.old, "/api/sites")).sites.find((item) => item.domain === site.domain);
  const root = `/home/${listed.siteUser}/htdocs/${listed.rootDirectory || listed.domain}`;
  return { domain: listed.domain, alias, user: listed.siteUser, port: listed.meta.id, root, type: input.type, category: listed.category };
}
/** A step that fails is an answer like any other, with its exit code. */
async function act(server, domain, body) {
  const { run } = await section(server, domain, "actions", body);
  check(`${body.plan ?? body.fix} on the ${server.name} server`, run?.exitCode === 0, String(run?.output ?? "").slice(-3000));
}
const deploy = (server, domain, plan) => act(server, domain, { action: "deploy", plan });

async function createPhp() {
  const options = await panel(servers.old, "/api/sites/options").catch(() => null);
  const site = await createSite(
    { type: "php", phpVersion: options?.phpVersions?.at(-1) ?? "8.3", vhostTemplate: "Generic" },
    `shop${tag}.move.test`,
  );
  const secret = `${password}-Db1`;
  await section(servers.old, site.domain, "databases", { action: "add", name: `shop-db${tag}`, username: `shop-user${tag}`, password: secret });
  await section(servers.old, site.domain, "cron-jobs", { action: "add", schedule: "* * * * *", command: `echo run >> /home/${site.user}/cron.log` });
  shell(
    servers.old,
    // The move may begin before the first full minute of the cron job.
    `sudo -u ${site.user} mkdir -p ${site.root}/uploads
${put(site.user, `/home/${site.user}/cron.log`, "created\n")}
${put(site.user, `/home/${site.user}/db-password`, secret)}
${put(site.user, `${site.root}/index.php`, PHP)}
sudo -u ${site.user} ln -sfn uploads ${site.root}/latest
sudo -u ${site.user} dd if=/dev/urandom of=${site.root}/large.bin bs=1M count=200 status=none`,
  );
  return site;
}
async function createNode() {
  const site = await createSite({ type: "nodejs", nodeVersion: "22" }, `app${tag}.move.test`);
  const manifest = JSON.stringify({ name: "app", version: "1.0.0", private: true, scripts: { start: "node server.js" } });
  shell(
    servers.old,
    `${put(site.user, `${site.root}/server.js`, NODE)}
${put(site.user, `${site.root}/package.json`, manifest)}
printf 'PATH=/usr/local/bin:/usr/bin:/bin\\n@reboot pm2 resurrect\\n' | crontab -u ${site.user} -`,
  );
  await deploy(servers.old, site.domain, "node");
  return site;
}
// Needs five seconds to save when it is stopped, and remembers when it was not given them.
const KEEPER = `import os, signal, sys, time
path = '/data/' + sys.argv[1]
if os.path.exists(path) and open(path).read() == 'running': open(path + '.killed', 'a').write('x')
open(path, 'w').write('running')
def stop(*_):
    time.sleep(5); open(path, 'w').write('saved'); sys.exit(0)
signal.signal(signal.SIGTERM, stop)
while True: signal.pause()
`;
async function createDocker() {
  const site = await createSite({ type: "docker" }, `box${tag}.move.test`);
  const compose = `services:
  web:
    image: public.ecr.aws/docker/library/python:3.13-alpine
    user: "1234:1234"
    command: python /app.py
    restart: unless-stopped
    ports: ["127.0.0.1:${site.port}:8000"]
    volumes: ["./app.py:/app.py:ro", "data:/data"]
    depends_on: { prepare: { condition: service_completed_successfully } }
  # Two usual ways to pass a stop signal on: a small init, and a shell that listens once.
  keeper:
    image: public.ecr.aws/docker/library/python:3.13-alpine
    init: true
    user: "1234:1234"
    command: python /keeper.py keeper
    restart: unless-stopped
    volumes: ["./keeper.py:/keeper.py:ro", "data:/data"]
    depends_on: { prepare: { condition: service_completed_successfully } }
  wrapped:
    image: public.ecr.aws/docker/library/python:3.13-alpine
    user: "1234:1234"
    command: ["sh", "-c", "trap 'kill -TERM $$PID' TERM; python /keeper.py wrapped & PID=$$!; wait $$PID; trap - TERM; wait $$PID"]
    restart: unless-stopped
    volumes: ["./keeper.py:/keeper.py:ro", "data:/data"]
    depends_on: { prepare: { condition: service_completed_successfully } }
  prepare:
    image: public.ecr.aws/docker/library/python:3.13-alpine
    command: chown 1234:1234 /data
    volumes: ["data:/data"]
volumes:
  data:
`;
  // The account in the container is another one than the website's.
  shell(servers.old, `${put(site.user, `${site.root}/compose.yaml`, compose)}\n${put(site.user, `${site.root}/app.py`, PYTHON)}\n${put(site.user, `${site.root}/keeper.py`, KEEPER)}\nchmod o+r ${site.root}/*.py`);
  await act(servers.old, site.domain, { action: "fix", fix: "initialize-rootless-runtime" });
  await deploy(servers.old, site.domain, "compose");
  return site;
}

// --- Visitors ----------------------------------------------------------------------------

/** Writes a new number four times a second and remembers which were answered. */
function visitors(site) {
  const saved = [];
  let stopped = false;
  let last = Date.now();
  let gap = 0;
  let number = 0;
  const loop = (async () => {
    while (!stopped) {
      const next = ++number;
      try {
        // The old address: DNS has not changed for these visitors.
        const answer = await fetchFrom(servers.old.ip, site.alias, `/?add=${next}`);
        if (answer.status === 200 && answer.text === "saved") {
          saved.push(next);
          gap = Math.max(gap, Date.now() - last);
          last = Date.now();
        }
      } catch {
        // Offline for a moment; the gap shows for how long.
      }
      await sleep(250);
    }
  })();
  return {
    saved,
    resetGap: () => {
      gap = 0;
      last = Date.now();
    },
    gapSeconds: () => Math.round(Math.max(gap, Date.now() - last) / 100) / 10,
    stop: async () => {
      stopped = true;
      await loop;
    },
  };
}
const stored = async (server, host) => {
  const answer = await fetchFrom(server.ip, host, "/", { timeout: 20_000 });
  check(`${host} answers on the ${server.name} server`, answer.status === 200, `${answer.status} ${answer.text.slice(0, 200)}`);
  return new Set(JSON.parse(answer.text).map(Number));
};
async function complete(site, visits, where) {
  // A write is answered before it is listed here, so take the list first.
  const answered = [...visits.saved];
  const present = await stored(where, site.alias);
  const lost = answered.filter((number) => !present.has(number));
  check(`${site.alias} kept all ${answered.length} answered writes`, answered.length > 0 && !lost.length, `lost ${lost.slice(0, 20)}`);
}

// --- The move ----------------------------------------------------------------------------

const moveOf = async (id) => (await panel(servers.new, `/api/site-moves/${id}`)).move;
async function until(id, states, { minutes = 15, interrupted = false } = {}) {
  let label = "";
  for (const end = Date.now() + minutes * 60_000; Date.now() < end; await sleep(1_500)) {
    const move = await moveOf(id);
    if (move?.progress?.label && move.progress.label !== label) say(`   ${(label = move.progress.label)}`);
    if (move && states.includes(move.state) && !move.busy && (!move.error || interrupted)) return move;
    if (move?.error && !move.busy) throw new Error(`The move stopped in ${move.state}: ${move.error}`);
  }
  throw new Error(`The move did not reach ${states}.`);
}
/** A step may have to wait for the one before it, as the buttons in the panel do. */
async function step(id, body) {
  for (const end = Date.now() + 120_000; ; await sleep(2_000)) {
    try {
      return await panel(servers.new, `/api/site-moves/${id}`, { body });
    } catch (error) {
      if (Date.now() > end || !/still (?:running|finishing|taking over)/.test(error.message)) throw error;
    }
  }
}

async function connect(site) {
  const { code } = await panel(servers.new, "/api/site-moves", { body: {} });
  const url = `/api/sites/${site.domain}/move`;
  const preview = await panel(servers.old, url, { body: { action: "preview", code } });
  check(`the old server shows ${preview.websites} before it shares`, preview.websites[0] === site.domain);
  const { matchCode } = await panel(servers.old, url, { body: { action: "send", code } });
  const id = (await panel(servers.new, "/api/site-moves")).find((item) => item.offer?.website.domain === site.domain).id;
  await step(id, { action: "begin", matchCode });
  const { review } = await until(id, ["review"]);
  for (const notice of review.notices) say(`   notice: ${notice.message}`);
  check("the check finds nothing that blocks the move", !review.blockers.length, review.blockers.map((item) => item.message).join(" | "));
  await step(id, { action: "copy", digest: review.digest, agreed: true });
  const ready = await until(id, ["ready"]);
  say(`   ready, about ${ready.estimate} seconds offline`);
  return id;
}
/** Somebody keeps looking at the website in the old panel; these pages run commands as its account. */
function onlooker(site) {
  let [pages, stopped] = [0, false];
  const loop = (async () => {
    while (!stopped) {
      for (const name of ["git", "logs", "actions"]) await section(servers.old, site.domain, name).then(() => pages++, () => sleep(500));
    }
  })();
  return async () => {
    stopped = true;
    await loop;
    return pages;
  };
}
async function switchOver(id, site, visits) {
  visits.resetGap();
  const looked = onlooker(site);
  await step(id, { action: "switch", acceptLongDowntime: true });
  const move = await until(id, ["moved"]).finally(looked);
  say(`   ${await looked()} pages of the website were opened in the old panel meanwhile`);
  await sleep(3_000);
  say(`   offline for ${visits.gapSeconds()} seconds as visitors saw it, ${move.offline} by the server`);
  check("visitors waited less than two minutes", visits.gapSeconds() < 120);
  await complete(site, visits, servers.new);
  await complete(site, visits, servers.old);
  noProblems(move);
  return move;
}
function noProblems(move) {
  for (const problem of move.report?.problems ?? []) say(`   problem: ${problem}`);
  check("the report names no problem", !move.report?.problems?.length);
}
/** The new panel takes over the settings of the website a moment later. */
async function takenOver(id, site) {
  let move = await moveOf(id);
  for (const end = Date.now() + 180_000; !move?.imported && Date.now() < end; await sleep(2_000)) move = await moveOf(id);
  check("the new panel took over the settings", move?.imported === true);
  noProblems(move);
  const { domain } = move.websites[0];
  const listed = (await panel(servers.new, "/api/sites")).sites.find((item) => item.domain === domain);
  check("the new panel lists the website", Boolean(listed), domain);
  check("it kept its address", listed.meta?.aliases?.includes(site.alias), JSON.stringify(listed.meta));
  check("it kept its type and category", listed.type === site.type && listed.category === site.category, `${listed.type} ${listed.category}`);
}

/** A cancelled move leaves nothing on the new server and the website where it was. */
async function cancelled(id, site, visits) {
  const { domain, user } = (await moveOf(id)).websites[0];
  await step(id, { action: "cancel" });
  await until(id, ["cancelled"]);
  check("the copy is gone after cancelling", shell(servers.new, `id ${user} 2>/dev/null || true; ls -d /home/${user} /etc/nginx/sites-enabled/${domain}.conf 2>/dev/null || true`) === "");
  check("the new panel does not list it", !(await panel(servers.new, "/api/sites")).sites.some((item) => item.domain === domain));
  await complete(site, visits, servers.old);
}

async function moveSite(site, { cancelFirst = false, before, after } = {}) {
  say(`=== ${site.type}: ${site.alias} (${site.domain}) ===`);
  const visits = visitors(site);
  try {
    await sleep(5_000);
    await stored(servers.old, site.alias);
    let id = await connect(site);
    if (cancelFirst) {
      await cancelled(id, site, visits);
      id = await connect(site);
    }
    await before?.(id, site, visits);
    const move = await switchOver(id, site, visits);
    await takenOver(id, site);
    await after?.(id, site, visits, move);
    await step(id, { action: "close" });
    const closed = await until(id, ["closed"]);
    check("the move is finished", closed.state === "closed");
    await complete(site, visits, servers.new);
  } finally {
    await visits.stop();
  }
}

/** The switch dies half way: exactly one server must go on, with every write. */
async function interrupted(id, site, visits) {
  visits.resetGap();
  await step(id, { action: "switch", acceptLongDowntime: true });
  let state = "";
  for (let turn = 0; turn < 200 && !["frozen", "freezing"].includes(state); turn++) {
    state = (await panel(servers.old, `/api/sites/${site.domain}/move`))?.move?.state ?? "";
    await sleep(100);
  }
  check("the old server stopped the website for the switch", ["frozen", "freezing"].includes(state), state);
  shell(servers.new, `systemctl kill --signal=KILL panelavo-move-${id}.service`);
  say("   stopped the worker during the switch");
  const move = await until(id, ["ready", "moved"], { interrupted: true });
  await sleep(3_000);
  say(`   it ended as ${move.state}, offline for ${visits.gapSeconds()} seconds`);
  await complete(site, visits, servers.old);
  if (move.state === "moved") await goBack(id, site, visits);
}
/** The old copy starts with the data it had at the switch; later writes stay behind. */
async function goBack(id, site, visits) {
  const before = [...visits.saved];
  await step(id, { action: "return" });
  const move = await until(id, ["ready"]);
  check("the website went back", Boolean(move.returnedAt));
  const present = await stored(servers.old, site.alias);
  check("the old copy still has its own data", present.has(before[0]));
  visits.saved.length = 0;
  await sleep(3_000);
}

for (const server of Object.values(servers))
  await panel(server, "/api/auth/login", { body: { username: "owner", password } });
const movePhp = async () => moveSite(await createPhp(), {
  after: async (id, site) => {
    const hash = `sudo -u ${site.user} bash -c 'cd ${site.root} && sha256sum large.bin && readlink latest'`;
    const moved = (await moveOf(id)).websites[0];
    check("the account kept its name", moved.user === site.user, moved.user);
    check("large files and links are the same", shell(servers.old, hash) === shell(servers.new, hash));
    const count = () => Number(shell(servers.new, `wc -l < /home/${moved.user}/cron.log`));
    const [first, frozen] = [count(), shell(servers.old, `wc -l < /home/${site.user}/cron.log`)];
    await sleep(70_000);
    check("cron jobs run on the new server", count() > first);
    check("cron jobs stopped on the old server", shell(servers.old, `wc -l < /home/${site.user}/cron.log`) === frozen);
  },
});
const moveNode = async () => moveSite(await createNode(), {
  before: interrupted,
  after: async (id, site, visits) => {
    const boot = () => shell(servers.new, "cat /proc/sys/kernel/random/boot_id");
    const before = boot();
    shell(servers.new, "(sleep 2; systemctl reboot) >/dev/null 2>&1 </dev/null &");
    await sleep(20_000);
    const again = async (what, done) => {
      for (let turn = 0; turn < 60; turn++) {
        if (await Promise.resolve().then(done).catch(() => false)) return say(`ok: ${what}`);
        await sleep(3_000);
      }
      throw new Error(`${what}: not after three minutes`);
    };
    await again("the new server started again", () => boot() !== before);
    await again("the website started with it", async () => (await fetchFrom(servers.new.ip, site.alias, "/")).status === 200);
    await again("the panel started with it", async () => Boolean(await moveOf(id)));
    // Another deployment replaces the program that moved, not a second one beside it.
    const { domain, user } = (await moveOf(id)).websites[0];
    await deploy(servers.new, domain, "node");
    const programs = JSON.parse(shell(servers.new, `su - ${user} -c 'pm2 jlist' | tail -n 1`));
    check("PM2 runs one program", programs.length === 1 && programs[0].pm2_env.status === "online", programs.map((item) => `${item.name} ${item.pm2_env.status}`).join(", "));
    await complete(site, visits, servers.new);
  },
});
const moveDocker = async () => moveSite(await createDocker(), {
  cancelFirst: true,
  before: async (id, site, visits) => {
    await switchOver(id, site, visits);
    await goBack(id, site, visits);
  },
  after: async (id, site, visits) => {
    // The next deployment has to find the containers and volumes that moved.
    const { domain, user } = (await moveOf(id)).websites[0];
    await deploy(servers.new, domain, "compose");
    const volumes = shell(servers.new, `uid=$(id -u ${user}); sudo -u ${user} docker -H "unix:///run/user/$uid/docker.sock" volume ls -q`).split("\n");
    check("Docker kept its one volume", volumes.length === 1, volumes.join(", "));
    const kept = shell(servers.new, `cd /home/${user}/.local/share/docker/volumes/${volumes[0]}/_data && ls`).split("\n");
    check("containers were given the time to save", kept.includes("keeper") && kept.includes("wrapped") && !kept.some((name) => name.endsWith(".killed")), kept.join(", "));
    await complete(site, visits, servers.new);
  },
});
for (const kind of wanted) await { php: movePhp, node: moveNode, docker: moveDocker }[kind]();
say(`Moved with every answered write: ${wanted.join(", ")}.`);
