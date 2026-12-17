import test from "node:test";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRegistryServer, hashPassword } from "./server.mjs";
import { createChallenges, readRegistration, verifyAssertion } from "./passkeys.mjs";
import { RegistryStore } from "./store.mjs";
import { totp } from "./mfa.mjs";

const ORIGIN = "https://panelavo.cloud", RP = "panelavo.cloud", PASSWORD = "correct horse battery staple";
const sha256 = (value) => createHash("sha256").update(value).digest();

// What a phone or security key does, in software.
function authenticator(type = "ec") {
  const algorithm = { ec: -7, ed25519: -8, rsa: -257 }[type];
  const { publicKey, privateKey } = type === "ec" ? generateKeyPairSync("ec", { namedCurve: "P-256" }) : type === "rsa" ? generateKeyPairSync("rsa", { modulusLength: 2048 }) : generateKeyPairSync("ed25519");
  const id = randomBytes(32), jwk = publicKey.export({ format: "jwk" });
  const cose = Buffer.concat([jwk.x, jwk.y, jwk.n].filter(Boolean).flatMap((part) => [Buffer.from([0x58]), Buffer.from(part, "base64url")]));
  let counter = 0;
  const head = (flags, rp = RP) => { const count = Buffer.alloc(4); count.writeUInt32BE(counter); return Buffer.concat([sha256(rp), Buffer.from([flags]), count]); };
  const client = (kind, challenge, origin) => Buffer.from(JSON.stringify({ type: kind, challenge, origin, crossOrigin: false }));
  return {
    id: id.toString("base64url"),
    create(challenge, { origin = ORIGIN, flags = 0x45, rp } = {}) {
      const length = Buffer.alloc(2); length.writeUInt16BE(id.length);
      return {
        id: id.toString("base64url"), algorithm, transports: ["internal", "bogus"],
        clientDataJSON: client("webauthn.create", challenge, origin).toString("base64url"),
        authenticatorData: Buffer.concat([head(flags, rp), Buffer.alloc(16), length, id, cose]).toString("base64url"),
        publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64url"),
      };
    },
    get(challenge, { origin = ORIGIN, flags = 0x05, rp, count = ++counter, key = privateKey } = {}) {
      counter = count;
      const data = head(flags, rp), json = client("webauthn.get", challenge, origin);
      return { id: id.toString("base64url"), clientDataJSON: json.toString("base64url"), authenticatorData: data.toString("base64url"), signature: sign(type === "ed25519" ? null : "sha256", Buffer.concat([data, sha256(json)]), key).toString("base64url") };
    },
  };
}

async function start(t) {
  const store = new RegistryStore(join(await mkdtemp(join(tmpdir(), "panelavo-passkeys-")), "registry.json"));
  const server = await createRegistryServer({ origin: ORIGIN, adminUser: "owner", passwordHash: await hashPassword(PASSWORD), sessionSecret: "a-test-secret-that-is-at-least-32-characters", dataPath: join(tmpdir(), "unused", "registry.json"), keyringPath: join(await mkdtemp(join(tmpdir(), "panelavo-keys-")), "keys.json"), store, lookupRegion: () => null });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const browser = () => {
    const self = { cookie: "", csrf: "" };
    const send = async (path, options) => {
      const response = await fetch(`${base}${path}`, { redirect: "manual", ...options, headers: { origin: ORIGIN, cookie: self.cookie, ...options?.headers } });
      const set = response.headers.get("set-cookie");
      if (set) self.cookie = set.split(";", 1)[0];
      return response;
    };
    self.send = send;
    self.page = async (path) => { const response = await send(path); const html = await response.text(); self.csrf = html.match(/name="csrf" value="([^"]+)"/)?.[1] ?? self.csrf; return html; };
    self.form = (path, values) => send(path, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf: self.csrf, ...values }) });
    self.json = async (path, values, headers = {}) => { const response = await send(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ csrf: self.csrf, ...values }) }); return { status: response.status, ...(await response.json()) }; };
    self.signIn = async (values = {}) => { const response = await self.form("/login", { username: "owner", password: PASSWORD, ...values }); await self.page("/account"); return response; };
    self.add = async (device, name, currentPassword) => {
      const options = await self.json("/account/passkeys/add", { step: "options", currentPassword });
      if (options.status !== 200) return options;
      const result = await self.json("/account/passkeys/add", { step: "finish", name, response: device.create(options.challenge) });
      await self.page("/account");
      return result;
    };
    return self;
  };
  return { store, browser };
}

test("registration and sign-in accept every key type and reject foreign, unverified, copied or altered responses", () => {
  const site = { origin: ORIGIN, rpId: RP };
  for (const type of ["ec", "ed25519", "rsa"]) {
    const device = authenticator(type);
    const { passkey, challenge } = readRegistration(device.create("abc"), site);
    assert.equal(challenge, "abc");
    assert.deepEqual(passkey.transports, ["internal"]);
    assert.equal(verifyAssertion(device.get("def"), passkey, site).counter, 1);
    for (const bad of [{ origin: "https://panelavo.cloud.evil.example" }, { rp: "evil.example" }, { flags: 0x01 }, { key: authenticator(type).key ?? generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey }]) assert.throws(() => verifyAssertion(device.get("x", bad), passkey, site));
    assert.throws(() => verifyAssertion(device.get("x", { count: 4 }), { ...passkey, counter: 4 }, site), /could not be verified/);
    assert.throws(() => readRegistration(device.create("x", { origin: "https://evil.example" }), site));
    assert.throws(() => readRegistration(device.create("x", { flags: 0x41 }), site), /did not confirm/);
    assert.throws(() => readRegistration({ ...device.create("x"), publicKey: authenticator(type).create("x").publicKey }, site), /not supported/, "the key must be the one the device made");
  }
  let time = 0;
  const challenges = createChallenges(() => time);
  const one = challenges.create("login");
  assert.throws(() => challenges.take(one, "register"));
  assert.throws(() => challenges.take(one, "login"), /expired/, "a challenge is gone after any attempt");
  const late = challenges.create("login"); time = 6 * 60_000;
  assert.throws(() => challenges.take(late, "login"), /expired/);
});

test("an account adds several passkeys, signs in without a password and removes them one by one", async (t) => {
  const { store, browser } = await start(t);
  const user = browser(), phone = authenticator("ec"), laptop = authenticator("rsa");
  await user.signIn();
  assert.equal((await user.add(phone, "My phone", "wrong password here")).status, 401);
  const first = await user.add(phone, "My phone <b>", PASSWORD);
  assert.equal(first.status, 200);
  assert.equal(first.recoveryCodes.length, 10);
  const second = await user.add(laptop, "Laptop");
  assert.equal(second.status, 200, "a freshly confirmed session adds more without the password");
  assert.equal(second.recoveryCodes, undefined);
  assert.match((await user.add(phone, "Again")).message, /already in use/);
  const html = await user.page("/account");
  assert.match(html, /My phone &lt;b&gt;/);
  assert.match(html, /Laptop/);

  const fresh = browser();
  const options = await fresh.json("/login/passkey", { step: "options" });
  assert.deepEqual([options.rpId, options.userVerification, options.allowCredentials], [RP, "required", []]);
  const answer = laptop.get(options.challenge);
  const signedIn = await fresh.json("/login/passkey", { step: "finish", next: "https://evil.example/", response: answer });
  assert.equal(signedIn.status, 200);
  assert.equal(signedIn.next, "/dashboard", "a foreign return address is ignored");
  assert.equal((await browser().json("/login/passkey", { step: "finish", response: answer })).status, 400, "an answer works once");
  assert.match(await fresh.page("/account"), /Add another passkey/);
  const ready = await fresh.form("/servers/connect", { origin: "http://not-https.example" });
  assert.notEqual(ready.headers.get("location"), "/account?reauth=required", "a passkey sign-in may add servers at once");

  const foreign = await browser().json("/login/passkey", { step: "options" }, { origin: "https://evil.example" });
  assert.equal(foreign.status, 403);

  assert.equal((await fresh.form("/account/passkeys/remove", { passkeyId: laptop.id })).headers.get("location"), "/account?passkey=removed");
  const again = await browser().json("/login/passkey", { step: "options" });
  assert.match((await browser().json("/login/passkey", { step: "finish", response: laptop.get(again.challenge) })).message, /not linked/);
  assert.equal(store.snapshot().accounts[0].passkeys.length, 1);
  await fresh.form("/account/passkeys/remove", { passkeyId: phone.id });
  assert.equal(store.snapshot().accounts[0].mfa, undefined, "no strong sign-in is left, so its recovery codes go too");
});

test("a stolen password cannot change the strong sign-in of an account with a passkey", async (t) => {
  const { store, browser } = await start(t);
  const user = browser(), phone = authenticator("ec");
  await user.signIn();
  const { recoveryCodes } = await user.add(phone, "Phone", PASSWORD);
  const thief = browser();
  assert.equal((await thief.signIn()).status, 303);
  assert.equal((await thief.add(authenticator(), "Thief", PASSWORD)).status, 403);
  assert.equal((await thief.form("/account/mfa", { operation: "start", currentPassword: PASSWORD })).status, 403);
  assert.equal(store.snapshot().accounts[0].mfaPending, undefined);
  assert.equal((await thief.form("/account/passkeys/remove", { passkeyId: phone.id })).headers.get("location"), "/confirm?next=%2Faccount");
  assert.equal((await thief.form("/servers/connect", { origin: "https://panel.example.com" })).headers.get("location"), `/confirm?next=${encodeURIComponent("/servers?server=https%3A%2F%2Fpanel.example.com")}`);
  assert.equal((await thief.form("/account/mfa", { operation: "regenerate", currentPassword: PASSWORD })).status, 401);
  assert.equal((await thief.form("/account/reauthenticate", { currentPassword: PASSWORD, mfaCode: "000000" })).status, 401);

  const page = await thief.page(`/confirm?next=${encodeURIComponent("/servers?server=https%3A%2F%2Fpanel.example.com")}`);
  assert.match(page, /<h1>Confirm it’s you<\/h1>/);
  assert.match(page, /data-passkey="confirm" data-autostart/);
  assert.match(page, /name="next" value="\/servers\?server=https%3A%2F%2Fpanel\.example\.com"/);
  assert.equal((await thief.send("/account?reauth=required")).headers.get("location"), "/confirm?next=%2Faccount", "old links reach the confirm page");
  const other = browser(); await other.signIn();
  const options = await thief.json("/account/passkeys/confirm", { step: "options" });
  assert.deepEqual(options.allowCredentials.map((item) => item.id), [phone.id]);
  assert.equal((await other.json("/account/passkeys/confirm", { step: "finish", response: phone.get(options.challenge) })).status, 400, "a request belongs to one browser");
  const own = await other.json("/account/passkeys/confirm", { step: "options" });
  assert.equal((await other.json("/account/passkeys/confirm", { step: "finish", response: phone.get(own.challenge) })).status, 200);
  assert.doesNotMatch(await other.page("/account"), /confirm it’s you first/);

  const lost = browser(); await lost.signIn();
  assert.equal((await lost.form("/account/reauthenticate", { currentPassword: PASSWORD, mfaCode: recoveryCodes[0] })).headers.get("location"), "/account?reauth=done", "a recovery code replaces a lost passkey");
  await browser().signIn();
  assert.equal((await lost.form("/account/reauthenticate", { currentPassword: PASSWORD, mfaCode: recoveryCodes[0] })).status === 303, false, "a recovery code works once");
});

test("passkeys and the authenticator app work together, and turning the app off keeps the passkeys", async (t) => {
  const { store, browser } = await start(t);
  const user = browser(), phone = authenticator("ed25519");
  await user.signIn();
  await user.add(phone, "Phone", PASSWORD);
  assert.equal((await user.form("/account/mfa", { operation: "start", currentPassword: PASSWORD })).headers.get("location"), "/account?mfa=setup");
  const setup = await user.page("/account?mfa=setup");
  assert.match(setup, /<div class="mfa-qr"[^>]*><svg /);
  const secret = setup.match(/<code>([A-Z2-7]+)<\/code>/)[1];
  const on = await user.form("/account/mfa", { operation: "confirm", currentPassword: PASSWORD, mfaCode: totp(secret) });
  assert.equal(on.status, 200);
  assert.equal((await browser().form("/login", { username: "owner", password: PASSWORD })).status, 401, "the password now needs a code");
  const signIn = async () => { const visitor = browser(); const options = await visitor.json("/login/passkey", { step: "options" }); return [visitor, await visitor.json("/login/passkey", { step: "finish", response: phone.get(options.challenge) })]; };
  let [visitor, result] = await signIn();
  assert.equal(result.status, 200, "a passkey needs no code");
  await visitor.page("/account");
  assert.equal((await visitor.form("/account/mfa", { operation: "disable", currentPassword: PASSWORD, mfaCode: totp(secret) })).headers.get("location"), "/account?mfa=disabled");
  const account = store.snapshot().accounts[0];
  assert.equal(account.mfa.encryptedSecret, undefined);
  assert.equal(account.mfa.recoveryCodeHashes.length, 10);
  [visitor, result] = await signIn();
  assert.equal(result.status, 200);
});
