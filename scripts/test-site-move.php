<?php

declare(strict_types=1);

// Copies a home folder between two accounts through the real SSH gate, sudo
// rule, id namespaces, rsync and file helper. Runs as root on a disposable
// Linux machine (CI): it creates accounts and installs the root files, and
// refuses to start where Panelavo is installed.

function check(string $what, mixed $expected, mixed $actual): void
{
    if ($expected === $actual) return;
    fwrite(STDERR, 'FAILED: ' . $what . "\nexpected " . var_export($expected, true) . "\nreceived " . var_export($actual, true) . "\n");
    foreach (glob('/var/lib/panelavo/moves/*/*/log') ?: [] as $log) fwrite(STDERR, $log . "\n" . file_get_contents($log));
    exit(1);
}

function sh(string $command): string
{
    exec('set -e; ' . $command . ' 2>&1', $output, $code);
    check($command, 0, $code === 0 ? 0 : implode("\n", $output));
    return implode("\n", $output);
}

if (PHP_OS_FAMILY !== 'Linux' || posix_geteuid() !== 0) {
    echo "site move test skipped: it needs root on Linux.\n";
    exit(0);
}
if (file_exists('/usr/local/libexec/panelavo') || file_exists('/var/lib/panelavo') || is_dir('/home/clp')) {
    fwrite(STDERR, "This machine has Panelavo or CloudPanel. Run this test on a disposable machine only.\n");
    exit(1);
}

// --- What setup.sh installs ---
$repository = dirname(__DIR__);
$installed = '/usr/local/libexec/panelavo';
sh("install -d -m 0755 $installed $installed/site-move /etc/ssh/panelavo-move-keys /var/lib/panelavo/move-ssh; install -d -m 0700 /var/lib/panelavo/moves");
sh('install -m 0644 ' . escapeshellarg($repository) . "/scripts/cloudpanel-bridge.php $installed/; install -m 0644 " . escapeshellarg($repository) . "/scripts/site-move/*.php $installed/site-move/");
sh('install -m 0644 ' . escapeshellarg($repository) . "/scripts/site-move-files.py $installed/; install -m 0755 " . escapeshellarg($repository) . "/scripts/panelavo-move-ssh " . escapeshellarg($repository) . '/scripts/panelavo-move-serve ' . escapeshellarg($repository) . "/scripts/panelavo-move-pipe $installed/");
sh("useradd --system --user-group --home-dir /var/lib/panelavo/move-ssh --no-create-home --shell $installed/panelavo-move-ssh panelavo-move; usermod --password '*' panelavo-move");
file_put_contents('/etc/sudoers.d/zz-panelavo-move', "Defaults:panelavo-move !use_pty, !requiretty\npanelavo-move ALL=(root) NOPASSWD: $installed/panelavo-move-serve\n");
chmod('/etc/sudoers.d/zz-panelavo-move', 0440);
touch('/etc/ssh/panelavo-move-keys/authorized_keys');
file_put_contents('/tmp/panelavo-move-sshd.conf', "Port 2299\nListenAddress 127.0.0.1\nHostKey /tmp/panelavo-move-host\nPidFile /run/panelavo-move-test.pid\nUsePAM yes\nPasswordAuthentication no\nKbdInteractiveAuthentication no\nAuthorizedKeysFile /etc/ssh/panelavo-move-keys/authorized_keys\nPermitTTY no\nDisableForwarding yes\nMaxSessions 30\n");
sh("rm -f /tmp/panelavo-move-host*; ssh-keygen -q -t ed25519 -N '' -f /tmp/panelavo-move-host; install -d -m 0755 /run/sshd; /usr/sbin/sshd -f /tmp/panelavo-move-sshd.conf");

const PANELAVO_MOVE_BRIDGE = '/usr/local/libexec/panelavo/cloudpanel-bridge.php';
// The two bridge functions the copy uses, read from the bridge itself.
$bridge = (string) file_get_contents(PANELAVO_MOVE_BRIDGE);
foreach (['subordinateRange', 'cloudSshPublicKey'] as $name) {
    check('the bridge has ' . $name, 1, preg_match('/^function ' . $name . '\(.*?^}/ms', $bridge, $match));
    eval($match[0]);
}
foreach (['common', 'services', 'databases', 'source', 'manifest', 'target', 'actions'] as $part) require $installed . '/site-move/' . $part . '.php';

// --- An old website with everything that is awkward to copy ---
// The machines of GitHub let everything in /home inherit a rule for their own account.
sh('command -v setfacl >/dev/null || apt-get install -y acl >/dev/null; useradd -m -s /bin/bash site-91001; useradd -m -s /bin/bash site-91002; setfacl -R -b -k /home/site-91001 /home/site-91002; chmod 0770 /home/site-91001 /home/site-91002');
foreach (['/etc/subuid', '/etc/subgid'] as $file) {
    $lines = preg_grep('/^site-9100/', file($file, FILE_IGNORE_NEW_LINES) ?: [], PREG_GREP_INVERT);
    file_put_contents($file, implode("\n", [...$lines, 'site-91001:3000000:65536', 'site-91002:4000000:65536']) . "\n");
}
$old = moveAccount('site-91001');
$new = moveAccount('site-91002');
$as = static fn(string $command): string => sh('runuser -u site-91001 -- bash -c ' . escapeshellarg('set -e; cd /home/site-91001; ' . $command));
$as('mkdir -p htdocs/app/cache logs .config; echo "<?php // /home/site-91001/htdocs/app" > htdocs/app/index.php; echo "PORT=3100 DIR=/home/site-91001/htdocs/app OTHER=/home/site-910012" > htdocs/app/.env; echo "DB=site-3100 ARG=-p3100 URL=http://127.0.0.1:3100/ X=\${A-3100}" > htdocs/app/.env.local');
$as('echo a > htdocs/app/one; ln htdocs/app/one htdocs/app/two; ln -s /etc/shadow htdocs/app/shadow-link; ln -s /home/site-91001/htdocs/app/one htdocs/app/own-link; truncate -s 6M htdocs/app/sparse; echo end >> htdocs/app/sparse');
$as('printf x > "htdocs/app/line' . "\n" . 'break"; printf y > $\'htdocs/app/byte\\xff\'; printf z > "htdocs/app/ *[x]\\\\ quote\'"; printf old > htdocs/app/deleted-later; chmod 0400 htdocs/app/index.php; mkfifo htdocs/app/pipe');
$as('setfattr -n user.note -v hello htdocs/app/one 2>/dev/null || true; echo "log /home/site-91001/x" > logs/app.log');
sh('mkdir -p /home/site-91001/db/private; echo secret > /home/site-91001/db/private/data; echo open > /home/site-91001/db/open; chown -R 3000099:3000100 /home/site-91001/db; chmod 0700 /home/site-91001/db/private; chmod 4755 /home/site-91001/db/open');
sh('mkdir /home/site-91001/htdocs/app/root-only; echo r > /home/site-91001/htdocs/app/root-only/file; chmod -R go-rwx /home/site-91001/htdocs/app/root-only; echo shared > /home/site-91001/htdocs/app/root-file; echo w > /home/site-91001/htdocs/app/www; chown www-data:www-data /home/site-91001/htdocs/app/www');
sh('useradd -M other-customer; echo o > /home/site-91001/htdocs/app/of-other; chown other-customer: /home/site-91001/htdocs/app/of-other');
sh('setfacl -R -m u:site-91001:rwX /home/site-91001/db; setfacl -m d:u:site-91001:rwx /home/site-91001/db');
$sqlite = "import sqlite3; c = sqlite3.connect('/home/site-91001/htdocs/app/app.sqlite'); c.execute('create table t(a)'); c.execute(\"insert into t values('/home/site-91001/htdocs/x')\"); c.commit()";
sh('runuser -u site-91001 -- python3 -c ' . escapeshellarg($sqlite));

// --- Both sides of an approved move ---
$id = '7f0a2f1e-0a3b-4c5d-8e6f-001122334455';
$public = movePrepare($id)['publicKey'];
$target = moveDirectory('in', $id);
$source = moveDirectory('out', $id, true);
$ids = moveIds([$old], subordinateRange('/etc/subuid', 'site-91001'), subordinateRange('/etc/subgid', 'site-91001'));
$mounts = ['cross' => [], 'skip' => []];
moveWrite($source . '/state.json', ['id' => $id, 'state' => 'granted', 'expiresAt' => time() + 3600, 'members' => [], 'spaces' => [['home' => '/home/site-91001', 'ids' => $ids, 'mounts' => $mounts]]]);
moveSshKeyLine($id, $public);
$host = implode(' ', array_slice(explode(' ', trim((string) file_get_contents('/tmp/panelavo-move-host.pub'))), 0, 2));
moveWrite($target . '/known_hosts', '[127.0.0.1]:2299 ' . $host . "\n");
$scan = static function () use ($ids, $mounts): array {
    $found = moveScan($ids, '/home/site-91001', $mounts);
    return ['member' => 0, 'account' => 0, 'home' => '/home/site-91001', 'files' => $found['files'], 'size' => $found['size'], 'bytes' => $found['bytes'], 'foreignBytes' => $found['foreignBytes'], 'exclude' => moveCheckExclude($found['exclude'], [])];
};
moveWrite($target . '/manifest.json', ['spaces' => [$scan()], 'databases' => [], 'redis' => [], 'members' => []]);
moveWrite($target . '/state.json', ['id' => $id, 'state' => 'copying', 'source' => ['address' => '127.0.0.1', 'port' => 2299], 'plan' => [[
    'accounts' => [['old' => 'site-91001', 'name' => 'site-91002', 'oldUid' => $old['uid'], 'uid' => $new['uid']]], 'ports' => [[3100, 3200]],
]]]);

// --- The gate refuses everything that is not a request of this move ---
$ssh = 'ssh -F none -T -i ' . $target . '/key -p 2299 -o BatchMode=yes -o IdentitiesOnly=yes -o UserKnownHostsFile=' . $target . '/known_hosts panelavo-move@127.0.0.1 ';
foreach (['id' => 'does not accept', 'rsync-0 --server --sender -e/bin/sh . /etc' => 'not valid', 'rsync-0 --server -nlHogDtpAXrSe.L . ./' => 'not valid', 'rsync-0 --server --sender -nlHogDtpAXrSe.L --files-from=/etc/shadow . ./' => 'not valid', 'forward' => 'does not accept', '' => 'does not accept'] as $command => $answer) {
    exec($ssh . escapeshellarg((string) $command) . ' 2>&1 </dev/null', $output, $code);
    check('refused: ' . $command, [true, true], [$code !== 0, str_contains(implode("\n", $output), $answer)]);
    $output = [];
}

$move = new MoveTarget($id, $target);
$call = static fn(string $method, mixed ...$arguments): mixed => (new ReflectionMethod($move, $method))->invoke($move, ...$arguments);
$call('connect');
check('hello', 'granted', $move->ask('hello')['state']);
// More than fits into any buffer between the programs of the copy.
$as('head -c 300M /dev/urandom > htdocs/app/large.bin; mkdir htdocs/app/many; cd htdocs/app/many; seq 1 20000 | xargs touch');
$call('files', false);
check('a large file arrived', hash_file('sha256', '/home/site-91001/htdocs/app/large.bin'), hash_file('sha256', '/home/site-91002/htdocs/app/large.bin'));
check('many files arrived', 20002, count(scandir('/home/site-91002/htdocs/app/many')));
$as('rm -r htdocs/app/many htdocs/app/large.bin');
// A rule for an account that does not move has no meaning on the new server.
$as('setfacl -m u:other-customer:r htdocs/app/one');
try {
    $call('files', false);
    check('a rule for another account is refused', true, false);
} catch (MoveProblem $error) {
    check('a rule for another account is refused', true, str_contains($error->getMessage(), 'access rules (ACL)'));
}
$as('setfacl -b htdocs/app/one');
// The website runs on: a changed, a new and a deleted file, and a change with an old time.
sleep(1);
$as('printf new >> htdocs/app/one; rm htdocs/app/deleted-later; mkdir htdocs/app/later; echo "/home/site-91001/later" > htdocs/app/later/file');
sh('echo secret2 > /home/site-91001/db/private/data; echo more >> /home/site-91001/htdocs/app/root-only/file; touch -d "2020-01-01" /home/site-91001/logs/app.log; printf "LOG /home/site-91001/x\n" > /home/site-91001/logs/app.log; touch -d "2020-01-01" /home/site-91001/logs/app.log');
$space = $scan();
$move->manifest['spaces'][0]['exclude'] = $space['exclude'];
$call('files', true);
$call('finishFiles', [['files' => $space['files'], 'size' => $space['size']]]);
$move->disconnect();

// --- The copy is the same website under its new name ---
$home = '/home/site-91002/';
$read = static fn(string $path): string => trim((string) file_get_contents($home . $path));
$owner = static function (string $path) use ($home): array {
    $stat = lstat($home . $path);
    return [$stat['uid'], $stat['gid'], decoct($stat['mode'] & 07777)];
};
clearstatcache();
$www = moveAccount('www-data');
check('code names the new home', '<?php // /home/site-91002/htdocs/app', $read('htdocs/app/index.php'));
check('settings name the new home and port', 'PORT=3200 DIR=/home/site-91002/htdocs/app OTHER=/home/site-910012', $read('htdocs/app/.env'));
check('owner and mode', [$new['uid'], $new['gid'], '400'], $owner('htdocs/app/index.php'));
check('the later change arrived', "a\nnew", $read('htdocs/app/one'));
check('hard links stay linked', lstat($home . 'htdocs/app/one')['ino'], lstat($home . 'htdocs/app/two')['ino']);
check('a link stays a link', '/etc/shadow', readlink($home . 'htdocs/app/shadow-link'));
check('a link to the old home follows', '/home/site-91002/htdocs/app/one', readlink($home . 'htdocs/app/own-link'));
check('a sparse file stays sparse', true, lstat($home . 'htdocs/app/sparse')['blocks'] < 1000);
check('odd names', ['x', 'y', 'z'], [$read("htdocs/app/line\nbreak"), $read("htdocs/app/byte\xff"), $read("htdocs/app/ *[x]\\ quote'")]);
check('a deleted file is gone', false, file_exists($home . 'htdocs/app/deleted-later'));
check('a new folder arrived', '/home/site-91002/later', $read('htdocs/app/later/file'));
check('logs keep the old name', 'LOG /home/site-91001/x', $read('logs/app.log'));
// The access list of the site user widens the group bits that stat shows.
check('files of a container', ['secret2', [4000099, 4000100, '770']], [$read('db/private/data'), $owner('db/private')]);
check('mode of a container program', '4775', $owner('db/open')[2]);
check('access rights of the site user', 1, preg_match('/^user:site-91002:rwx?/m', sh('getfacl -p /home/site-91002/db')));
check('files of root', ["r\nmore", [0, 0, '700']], [$read('htdocs/app/root-only/file'), $owner('htdocs/app/root-only')]);
check('files of the web server', [$www['uid'], $www['gid']], array_slice($owner('htdocs/app/www'), 0, 2));
check('files of another customer go to the site user', $new['uid'], $owner('htdocs/app/of-other')[0]);
check('a port inside a name stays', 'DB=site-3100 ARG=-p3200 URL=http://127.0.0.1:3200/ X=${A-3200}', $read('htdocs/app/.env.local'));
file_put_contents('/tmp/panelavo-move-host-env', "PORT=3200\nWORDS=\"a b\"\n");
check('variables of a service', '[x:3200] [a] [b] [$1] [q]', sh('python3 -I ' . escapeshellarg($repository . '/scripts/site-move-files.py') . ' run-service --env /tmp/panelavo-move-host-env --expand yes -- /usr/bin/printf "[%s] [%s] [%s] [%s] [%s]" ' . escapeshellarg('x:${PORT}') . ' ' . escapeshellarg('$WORDS') . ' ' . escapeshellarg('$$1') . ' ' . escapeshellarg('$NONE') . ' q'));
check('the folder names in SQLite', '/home/site-91002/htdocs/x', sh('python3 -c ' . escapeshellarg("import sqlite3; print(sqlite3.connect('{$home}htdocs/app/app.sqlite').execute('select a from t').fetchone()[0])")));
check('the old files are untouched', "a\nnew", trim((string) file_get_contents('/home/site-91001/htdocs/app/one')));
check('the old settings are untouched', true, str_contains((string) file_get_contents('/home/site-91001/htdocs/app/.env'), 'PORT=3100'));

// --- The web server's configuration is tested beside the running one ---
if (is_executable('/usr/sbin/nginx') && is_dir(PANELAVO_MOVE_VHOSTS)) {
    $vhost = PANELAVO_MOVE_VHOSTS . '/move.example.com.conf';
    moveNginxTry($vhost, moveHeldVhost("server {\n  listen 8099;\n  server_name move.example.com;\n  return 204;\n}\n", str_repeat('ab', 16), ['203.0.113.9']));
    $refused = '';
    try {
        moveNginxTry($vhost, "server {\n  no_such_directive on;\n}\n");
    } catch (MoveProblem $error) {
        $refused = $error->getMessage();
    }
    check('Nginx refuses an unknown directive', true, str_contains($refused, 'no_such_directive') ?: $refused);
    check('the test leaves nothing behind', [[], [], false], [glob('/etc/nginx/panelavo-try-*'), glob(PANELAVO_MOVE_NGINX . '/*'), file_exists($vhost)]);
    rmdir(PANELAVO_MOVE_NGINX);
}

// --- Nginx reads a configuration as the checks of a move do ---
if (is_executable('/usr/sbin/nginx')) {
    $folder = sh('mktemp -d /tmp/panelavo-move-nginx.XXXXXX');
    foreach ([
        // Read as one word by nobody but a careless parser: the log file appears.
        'default_type ${a; access_log ' . $folder . '/seen; set $b c};', "default_type a\x0c#; access_log $folder/seen;", 'default_type a\\ "; access_log ' . $folder . '/seen; set $b c";',
        "default_type a\\;#; access_log $folder/seen;\nset \$b c;", 'default_type x#; access_log ' . $folder . '/seen;',
        "# a\rb; access_log $folder/seen;\n", 'default_type "a; access_log ' . $folder . '/seen;";',
    ] as $text) {
        file_put_contents($folder . '/nginx.conf', "pid $folder/pid;\nerror_log stderr;\nevents { }\nhttp {\n access_log off;\n server { listen 8098; location / { " . $text . " } }\n}\n");
        @unlink($folder . '/seen');
        exec('/usr/sbin/nginx -t -c ' . $folder . '/nginx.conf 2>&1');
        $opened = file_exists($folder . '/seen');
        try {
            $found = moveVhostFindings(moveNginxParse('server { listen 80; location / { ' . $text . ' } }'), ['home' => '/home/shop', 'domain' => 'move.example.com', 'ports' => []])[0] !== [];
        } catch (MoveProblem) {
            $found = true;
        }
        // The check may refuse more than Nginx would load, never less.
        check('the check sees what Nginx opens: ' . $text, true, $found || !$opened);
    }
    sh('rm -rf ' . $folder);
}

// --- Programs that react to a stop signal, as Linux shows them ---
$inside = static function (string $code): int {
    // Python as the first process of a container, that is of a process space of its own.
    $pid = (int) sh('setsid unshare --pid --fork --mount-proc python3 -c ' . escapeshellarg('import signal, time; ' . $code) . ' >/dev/null 2>&1 </dev/null & echo $!');
    usleep(700000);
    return (int) sh('pgrep -P ' . $pid);
};
foreach ([
    'one that ignores it' => ['time.sleep(60)', false],
    'one that handles it' => ['signal.signal(signal.SIGTERM, lambda *a: None); time.sleep(60)', true],
    'one that waits for it like tini' => ['signal.pthread_sigmask(signal.SIG_BLOCK, [signal.SIGTERM]); signal.sigtimedwait([signal.SIGTERM], 60)', true],
    'one that keeps it blocked' => ['signal.pthread_sigmask(signal.SIG_BLOCK, [signal.SIGTERM]); time.sleep(60)', true],
] as $what => [$code, $reacts]) {
    $pid = $inside($code);
    check('a stop signal and ' . $what, $reacts, moveReacts($pid, 15));
    posix_kill($pid, SIGKILL);
}

// --- What runs of a stopped website ---
$folder = sh('mktemp -d /tmp/panelavo-move-panel.XXXXXX');
file_put_contents($folder . '/cloudpanel-bridge.php', '<?php passthru("runuser -u site-91002 -- sleep 41"); passthru("runuser -u site-91002 -- sleep 42");');
$ids = moveIds([moveAccount('site-91002')], ['start' => 4000000, 'count' => 65536], ['start' => 4000000, 'count' => 65536]);
$commands = static fn(float $marked): array => array_values(array_map(static fn(array $process): string => implode(' ', $process['argv']), moveWebsitePrograms($ids, $marked)));
check('nothing runs yet', [], $commands(INF));
$began = microtime(true);
usleep(100000);
sh('setsid ' . PHP_BINARY . ' ' . $folder . '/cloudpanel-bridge.php >/dev/null 2>&1 </dev/null & sleep 0.7');
check('a page of the panel that was opened after the stop does not count', [['sleep 41'], []], [$commands(INF), $commands($began)]);
moveKillProcesses($ids, $began);
check('it goes on', ['sleep 41'], $commands(INF));
moveKillProcesses($ids, microtime(true));
check('one that was opened before is ended with everything it still starts', [], $commands(INF));
sh('setsid runuser -u site-91002 -- sleep 43 >/dev/null 2>&1 </dev/null & sleep 0.3');
check('a program counts whenever it started', ['sleep 43'], $commands($began));
sh('setsid bash -c "while sleep 0.2; do runuser -u site-91002 -- sleep 44; done" >/dev/null 2>&1 </dev/null & echo $! > ' . $folder . '/pid');
try {
    moveKillProcesses($ids);
    $answer = '';
} catch (MoveProblem $error) {
    $answer = $error->getMessage();
}
check('a program that comes back is named', 'A program of the website started again by itself: sleep 44.', $answer);
sh('kill $(cat ' . $folder . '/pid); pkill -u site-91002 || true; rm -rf ' . $folder);
sh('systemd-run --quiet --collect --unit=panelavo-test-kept -- /usr/bin/sudo -u site-91002 sleep 45; systemd-run --quiet --collect --unit=panelavo-test-left -- /bin/bash -c "(setsid runuser -u site-91002 -- sleep 46 &); exec sleep 60"; sleep 0.7');
$kept = [];
$processes = moveProcesses();
foreach (moveWebsitePrograms($ids) as $pid => $process) $kept[implode(' ', $process['argv'])] = moveKeptBy($pid, $processes);
ksort($kept);
check('the service that keeps a program running', ['sleep 45' => 'panelavo-test-kept.service', 'sleep 46' => ''], $kept);
sh('systemctl stop panelavo-test-kept panelavo-test-left; pkill -u site-91002 || true');

// --- Nginx accepts every file a move writes ---
if (is_executable('/usr/sbin/nginx')) {
    $folder = '/run/panelavo-nginx-write-test';
    sh('mkdir -p ' . $folder . ' /etc/nginx/ssl-certificates; openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 2 -subj "/CN=move.example.com" -keyout /etc/nginx/ssl-certificates/move.example.com.key -out /etc/nginx/ssl-certificates/move.example.com.crt');
    $servers = [['listen' => ['80', '[::]:80'], 'names' => ['move.example.com', '*.example.org'], 'tls' => false], ['listen' => ['443 ssl', '[::]:443 ssl'], 'names' => ['move.example.com'], 'tls' => true]];
    $header = bin2hex(random_bytes(16));
    $waiting = moveWaitingVhost('move.example.com', $servers);
    foreach ([
        'waiting' => $waiting,
        'held' => moveHeldVhost($waiting, $header, ['203.0.113.9', '2001:db8::9']),
        'forwarding' => moveForwardVhost(['domain' => 'move.example.com', 'root' => 'app', 'accounts' => [['name' => 'shop']], 'servers' => $servers], '203.0.113.9', $header, '/etc/nginx/ssl-certificates/move.example.com.crt'),
    ] as $what => $text) {
        file_put_contents($folder . '/nginx.conf', "pid $folder/pid;\nerror_log stderr;\nevents { }\nhttp {\n access_log off;\n" . $text . "}\n");
        exec('/usr/sbin/nginx -t -c ' . $folder . '/nginx.conf 2>&1', $answer, $code);
        check('Nginx accepts the ' . $what . ' file', [0, ''], [$code, $code === 0 ? '' : implode("\n", $answer)]);
        $answer = [];
    }
    sh('rm -rf ' . $folder);
}

// --- A closed move opens nothing ---
moveSshKeyLine($id, null);
exec($ssh . 'hello 2>&1 </dev/null', $output, $code);
check('no access without the key line', 255, $code);

sh('kill $(cat /run/panelavo-move-test.pid); userdel -r site-91001; userdel -r site-91002; userdel other-customer; userdel -f panelavo-move; rm -rf /usr/local/libexec/panelavo /var/lib/panelavo /etc/ssh/panelavo-move-keys /etc/sudoers.d/zz-panelavo-move /tmp/panelavo-move-host* /tmp/panelavo-move-sshd.conf');
echo "Site move test passed.\n";
