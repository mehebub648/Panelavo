<?php

declare(strict_types=1);

// The old server: describes one granted website, sends its data, stops it for
// the switch, and afterwards either starts it again or forwards its visitors.

use App\Entity\DatabaseServer;
use App\Entity\Site;
use App\Entity\User;

// --- The grant ---------------------------------------------------------------------------

function moveSourceState(string $id): array
{
    $directory = moveDirectory('out', $id);
    $state = $directory ? moveRead($directory . '/state.json') : null;
    if (!$state) throw new MoveProblem('This move is not open on the old server.', 'MOVE_CLOSED');
    return [$directory, $state];
}

function moveSourceSave(string $directory, array $state): array
{
    moveWrite($directory . '/state.json', ['updatedAt' => time()] + $state);
    moveTimer();
    return $state;
}

/** Changes the one key line of a move in the file sshd reads for it. */
function moveSshKeyLine(string $id, ?string $publicKey): void
{
    $path = PANELAVO_MOVE_KEYS;
    if (is_link($path) || !is_dir(dirname($path)) || !is_executable(PANELAVO_MOVE_LIBEXEC . '/panelavo-move-ssh')) {
        throw new MoveProblem('This server is not prepared for moving websites. Run the server setup of this version once, then try again.', 'MOVE_NOT_INSTALLED');
    }
    $lock = fopen(dirname($path) . '/.lock', 'c');
    if (!$lock || !flock($lock, LOCK_EX)) throw new MoveProblem('The SSH access of the move is busy.');
    $marker = 'panelavo-move:' . $id;
    $lines = array_filter(is_file($path) ? preg_split('/\R/', trim((string) file_get_contents($path))) ?: [] : [], static fn(string $line): bool => $line !== '' && !str_ends_with(trim($line), $marker));
    if ($publicKey !== null) $lines[] = 'restrict,no-user-rc,command="' . PANELAVO_MOVE_VERB . ' ' . $id . '" ' . cloudSshPublicKey($publicKey) . ' ' . $marker;
    $temporary = $path . '.tmp-' . bin2hex(random_bytes(6));
    $content = $lines ? implode("\n", $lines) . "\n" : '';
    if (file_put_contents($temporary, $content) === false || !chmod($temporary, 0644) || !rename($temporary, $path)) {
        @unlink($temporary);
        throw new MoveProblem('The SSH access of the move could not be saved.');
    }
    fclose($lock);
}

/** Opens one website for one move, after a Super Admin approved it here. */
function moveSourceGrant($manager, array $input): array
{
    $id = (string) ($input['id'] ?? '');
    $directory = moveDirectory('out', $id, true);
    $lock = moveLock($directory);
    if (!$lock) throw new MoveProblem('This move is busy. Try again in a moment.', 'OPERATION_BUSY');
    $previous = moveRead($directory . '/state.json');
    if ($previous && !in_array($previous['state'], ['granted', 'closed'], true)) throw new MoveProblem('This move is already running.', 'OPERATION_BUSY');
    $members = [];
    // The website first, then its project endpoints.
    $wanted = array_values((array) ($input['members'] ?? []));
    if (!$wanted || count($wanted) > 10) throw new MoveProblem('The website of the move is not valid.', 'INVALID_REQUEST');
    foreach ($wanted as $index => $member) {
        $domain = brokerDomainValue($member['domain'] ?? null);
        $site = $manager->getRepository(Site::class)->findOneBy(['domainName' => $domain]);
        if (!$site instanceof Site) throw new MoveProblem('The website was not found: ' . $domain, 'SITE_NOT_FOUND');
        if (is_file(moveMarkPath($domain))) throw new MoveProblem('This website is already part of a move.', 'OPERATION_BUSY');
        if ($index > 0 && $site->getType() !== Site::TYPE_REVERSE_PROXY) throw new MoveProblem('The project endpoint ' . $domain . ' is not a reverse proxy.');
        $members[] = ['domain' => $domain, 'siteId' => (int) $site->getId(), 'user' => (string) $site->getUser(), 'applicationRoot' => configuredSiteRootDirectory($site, is_string($member['applicationRoot'] ?? null) ? $member['applicationRoot'] : null)];
    }
    foreach (glob(PANELAVO_MOVE_ROOT . '/out/*/state.json') ?: [] as $file) {
        $other = moveRead($file);
        if ($other && $other['id'] !== $id && !in_array($other['state'], ['closed', 'deleted'], true) && array_intersect(array_column($members, 'domain'), array_column($other['members'], 'domain'))) {
            throw new MoveProblem('Another move of this website is open. Close it first.', 'OPERATION_BUSY');
        }
    }
    $redis = array_values(array_unique(array_filter((array) ($input['redis'] ?? []), static fn($number): bool => is_int($number) && $number >= 0 && $number < 1024)));
    $identity = moveSshIdentity();
    moveSshKeyLine($id, (string) ($input['publicKey'] ?? ''));
    moveWrite($directory . '/panel.json', is_array($input['panel'] ?? null) ? $input['panel'] : []);
    moveSourceSave($directory, [
        'id' => $id, 'state' => 'granted', 'members' => $members, 'redis' => $redis, 'publicKey' => (string) $input['publicKey'],
        'createdAt' => time(), 'expiresAt' => time() + 7 * 86400,
    ]);
    fclose($lock);
    return $identity;
}

/** What the old panel shows about a move. */
function moveSourceStatus(string $id): array
{
    $directory = moveDirectory('out', $id);
    $state = $directory ? moveRead($directory . '/state.json') : null;
    if (!$state) return ['state' => 'closed'];
    if ($state['state'] === 'deleted') $state['state'] = 'closed';
    return array_intersect_key($state, array_flip(['state', 'createdAt', 'expiresAt', 'frozenAt', 'movedAt', 'closedAt', 'error', 'newAddress', 'lastContact', 'names']));
}

/** Ends the access of the new server and deletes what the move stored here. */
function moveSourceClose(string $id): array
{
    [$directory, $state] = moveSourceState($id);
    $lock = moveLock($directory);
    if (!$lock) throw new MoveProblem('This move is busy. Try again in a moment.', 'OPERATION_BUSY');
    [, $state] = moveSourceState($id);
    if (in_array($state['state'], ['freezing', 'frozen', 'thawing', 'returning'], true)) throw new MoveProblem('The website is being switched right now. Wait until that has ended.', 'OPERATION_BUSY');
    moveSshKeyLine($id, null);
    foreach (['panel.json', 'manifest.json'] as $file) @unlink($directory . '/' . $file);
    if ($state['state'] === 'moved') {
        // The website stays stopped here and keeps forwarding its visitors;
        // only the new server can no longer ask for anything.
        moveSourceSave($directory, ['access' => false] + $state);
    } else {
        // A website that was made anew since then may have the mark of another move.
        foreach ($state['members'] as $member) if ((moveRead(moveMarkPath($member['domain']))['id'] ?? '') === $id) moveMark($member['domain'], null);
        moveSourceSave($directory, ['state' => 'closed', 'closedAt' => time()] + $state);
        @unlink($directory . '/snapshot.json');
    }
    fclose($lock);
    return moveSourceStatus($id);
}

/**
 * Allows the stopped old copy of a moved website to be deleted. Returns a lock
 * that keeps the timer away until moveSourceForget() has run.
 */
function moveSourceDeleting(Site $site): mixed
{
    $mark = moveRead(moveMarkPath((string) $site->getDomainName()));
    if (!$mark) return null;
    if ($mark['side'] !== 'out' || $mark['state'] !== 'moved') throw new MoveProblem('This website is being moved right now. Finish or cancel the move first.', 'SITE_MOVING');
    [$directory, $state] = moveSourceState((string) $mark['id']);
    $own = moveOwnAddresses();
    foreach ($state['names'] ?? [] as $name) {
        // Names made from this server's address can never point elsewhere.
        $generated = array_filter($own, static fn(string $address): bool => str_contains($address, '.') && (str_contains($name, $address) || str_contains($name, str_replace('.', '-', $address))));
        if ($name[0] === '*' || $generated) continue;
        if (array_intersect(gethostbynamel($name . '.') ?: [], $own)) throw new MoveProblem('Visitors of ' . $name . ' still arrive on this server, which sends them to the new one. Change its DNS record first, then delete this copy.', 'SITE_MOVING');
    }
    $lock = moveLock($directory);
    if (!$lock) throw new MoveProblem('This move is busy. Try again in a moment.', 'OPERATION_BUSY');
    // Removing its containers needs the account to work once more.
    foreach (moveSourceAccounts($site) as $account) moveSetAccountExpiry($account['name'], '');
    return $lock;
}

/** Forgets a moved website after its old copy was deleted. */
function moveSourceForget(string $domain): void
{
    $mark = moveRead(moveMarkPath($domain));
    if (!$mark || ($mark['side'] ?? '') !== 'out') return;
    moveMark($domain, null);
    [$directory, $state] = moveSourceState((string) $mark['id']);
    foreach ($state['members'] as $member) if (is_file(moveMarkPath($member['domain']))) return;
    // That was the last website of the move, so nothing forwards any more. The
    // new server can still ask for a while: it may be in the middle of "Go
    // back" and has to learn that its copy is the only one.
    $open = ($state['access'] ?? true) !== false;
    if (!$open) moveSshKeyLine($state['id'], null);
    @unlink(PANELAVO_MOVE_NGINX . '/' . $state['id'] . '.pem');
    foreach (['panel.json', 'manifest.json', 'snapshot.json', 'snapshot-last.json'] as $file) @unlink($directory . '/' . $file);
    moveSourceSave($directory, ['state' => $open ? 'deleted' : 'closed', 'closedAt' => time(), 'expiresAt' => time() + 7 * 86400, 'presented' => []] + $state);
}

// --- Describing the website ----------------------------------------------------------------

function moveManager(): object
{
    static $manager = null;
    if ($manager !== null) return $manager;
    // A request of the broker has booted CloudPanel already.
    if (isset($GLOBALS['panelavoMoveManager'])) return $manager = $GLOBALS['panelavoMoveManager'];
    require_once CLOUDPANEL_ROOT . '/vendor/autoload.php';
    (new Symfony\Component\Dotenv\Dotenv())->bootEnv(CLOUDPANEL_ROOT . '/.env');
    $kernel = new App\Kernel($_SERVER['APP_ENV'] ?? 'prod', false);
    $kernel->boot();
    return $manager = $kernel->getContainer()->get('doctrine')->getManager();
}

/** The sites of a grant; fails when one was deleted or created again. */
function moveSourceSites(object $manager, array $state): array
{
    $sites = [];
    foreach ($state['members'] as $member) {
        $site = $manager->getRepository(Site::class)->find($member['siteId']);
        if (!$site instanceof Site || $site->getDomainName() !== $member['domain'] || $site->getUser() !== $member['user']) {
            throw new MoveProblem('The website ' . $member['domain'] . ' changed on the old server. Start the move again.', 'MOVE_CHANGED');
        }
        $sites[] = $site;
    }
    return $sites;
}

/** The site user, then its further SSH and FTP accounts. */
function moveSourceAccounts(Site $site): array
{
    $main = moveAccount((string) $site->getUser());
    if (!$main || $main['uid'] < 1000) throw new MoveProblem('The Unix account of the website is missing.');
    $accounts = [$main + ['kind' => 'main']];
    foreach (['ssh' => $site->getSshUsers(), 'ftp' => $site->getFtpUsers()] as $kind => $users) {
        foreach ($users as $user) {
            $account = moveAccount((string) $user->getUserName());
            // A name that points at somebody else's account is never followed.
            if (!$account || $account['uid'] < 1000 || $account['gid'] !== $main['gid'] && $account['uid'] !== $main['uid']) continue;
            $accounts[] = $account + ['kind' => $kind];
        }
    }
    return $accounts;
}

function moveSiteRecord(Site $site): array
{
    $served = method_exists($site, 'getCertificate') ? $site->getCertificate() : null;
    $php = $site->getPhpSettings();
    $basic = $site->getBasicAuth();
    $rendered = moveVhostPath((string) $site->getDomainName());
    return [
        'domain' => (string) $site->getDomainName(),
        'type' => (string) $site->getType(),
        'user' => (string) $site->getUser(),
        'root' => (string) $site->getRootDirectory(),
        'template' => (string) $site->getVhostTemplate(),
        'rendered' => is_file($rendered) && !is_link($rendered) ? (string) file_get_contents($rendered) : '',
        'application' => $site->getApplication(),
        'reverseProxyUrl' => $site->getReverseProxyUrl(),
        'cloudflareOnly' => (bool) $site->allowTrafficFromCloudflareOnly(),
        'pageSpeed' => (bool) $site->getPageSpeedEnabled(),
        'pageSpeedSettings' => $site->getPageSpeedSettings(),
        'varnish' => (bool) $site->getVarnishCache(),
        'sshKeys' => $site->getSshKeys(),
        'php' => $php ? [
            'version' => (string) $php->getPhpVersion(), 'port' => (int) $php->getPoolPort(), 'memoryLimit' => (string) $php->getMemoryLimit(),
            'maxExecutionTime' => (string) $php->getMaxExecutionTime(), 'maxInputTime' => (string) $php->getMaxInputTime(), 'maxInputVars' => (string) $php->getMaxInputVars(),
            'postMaxSize' => (string) $php->getPostMaxSize(), 'uploadMaxFileSize' => (string) $php->getUploadMaxFileSize(), 'additional' => (string) $php->getAdditionalConfiguration(),
            'pool' => movePoolLimits((string) $site->getDomainName(), (string) $php->getPhpVersion()),
        ] : null,
        'node' => $site->getNodejsSettings() ? ['version' => (string) $site->getNodejsSettings()->getNodejsVersion(), 'port' => (int) $site->getNodejsSettings()->getPort()] : null,
        'python' => $site->getPythonSettings() ? ['version' => (string) $site->getPythonSettings()->getPythonVersion(), 'port' => (int) $site->getPythonSettings()->getPort()] : null,
        'certificates' => moveServedCertificate(array_map(static fn($certificate): array => [
            'type' => (string) $certificate->getType(), 'uid' => (string) $certificate->getUid(), 'default' => (bool) $certificate->getDefaultCertificate(),
            'served' => isServedCertificate($site, $certificate), 'expiresAt' => $certificate->getExpiresAt()?->getTimestamp(),
            'csr' => $certificate->getCsr(), 'key' => (string) $certificate->getPrivateKey(), 'certificate' => (string) $certificate->getCertificate(), 'chain' => $certificate->getCertificateChain(),
        ], array_values($site->getCertificates()->toArray())), (string) @file_get_contents(PANELAVO_MOVE_CERTIFICATES . '/' . $site->getDomainName() . '.crt'), (string) @file_get_contents(PANELAVO_MOVE_CERTIFICATES . '/' . $site->getDomainName() . '.key')),
        'basicAuth' => $basic ? ['active' => (bool) $basic->getIsActive(), 'user' => (string) $basic->getUserName(), 'password' => (string) $basic->getPassword(), 'whitelist' => $basic->getWhitelistedIps()] : null,
        'blockedIps' => array_values(array_map(static fn($item): string => (string) $item->getIp(), $site->getBlockedIps()->toArray())),
        'blockedBots' => array_values(array_map(static fn($item): string => (string) $item->getName(), $site->getBlockedBots()->toArray())),
        'sshUsers' => array_values(array_map(static fn($item): array => ['name' => (string) $item->getUserName(), 'keys' => $item->getSshKeys()], $site->getSshUsers()->toArray())),
        'ftpUsers' => array_values(array_map(static fn($item): array => ['name' => (string) $item->getUserName(), 'home' => (string) $item->getHomeDirectory()], $site->getFtpUsers()->toArray())),
        'cron' => array_values(array_map(static fn($job): array => [
            'minute' => (string) $job->getMinute(), 'hour' => (string) $job->getHour(), 'day' => (string) $job->getDay(), 'month' => (string) $job->getMonth(), 'weekday' => (string) $job->getWeekday(), 'command' => (string) $job->getCommand(),
        ], $site->getCronJobs()->toArray())),
    ];
}

/**
 * Marks the certificate that Nginx really serves. CloudPanel has no record of
 * one that somebody put in the files, or that the new server sent before the
 * website went back.
 */
function moveServedCertificate(array $records, string $file, string $key): array
{
    if (preg_match('/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/', $file, $match) !== 1 || !@openssl_x509_check_private_key($match[0], $key)) return $records;
    $print = static fn(string $pem): string => (string) @openssl_x509_fingerprint($pem, 'sha256');
    $served = $print($match[0]);
    $prints = array_map(static fn(array $record): string => $print($record['certificate']), $records);
    foreach ($records as $index => $record) if ($record['served'] && $prints[$index] === $served) return $records;
    foreach ($records as &$record) $record['served'] = $record['default'] = false;
    unset($record);
    $index = array_search($served, $prints, true);
    if ($index !== false) {
        $records[$index]['served'] = $records[$index]['default'] = true;
        return $records;
    }
    $chain = trim(substr($file, strpos($file, $match[0]) + strlen($match[0])));
    $records[] = ['type' => '3', 'uid' => '', 'default' => true, 'served' => true, 'expiresAt' => (int) (openssl_x509_parse($match[0])['validTo_time_t'] ?? 0),
        'csr' => null, 'key' => rtrim($key), 'certificate' => $match[0], 'chain' => $chain !== '' ? $chain : null];
    return $records;
}

/** The port the website's program listens on behind Nginx, or null for PHP and static sites. */
function moveSitePort(array $record): ?int
{
    if ($record['node']) return $record['node']['port'];
    if ($record['python']) return $record['python']['port'];
    if ($record['reverseProxyUrl']) {
        $parts = parse_url((string) $record['reverseProxyUrl']);
        if (is_array($parts) && in_array($parts['host'] ?? '', ['127.0.0.1', 'localhost'], true)) return (int) ($parts['port'] ?? 80);
    }
    return null;
}

/** Facts of a server that decide whether a website runs there as it did. */
function moveHostFacts(array $phpVersions = []): array
{
    $release = parse_ini_string((string) @file_get_contents('/etc/os-release')) ?: [];
    $one = static fn(array $command): string => trim(strtok(moveRun($command, 20)['stdout'], "\n") ?: '');
    $facts = [
        'os' => (string) ($release['ID'] ?? ''), 'osVersion' => (string) ($release['VERSION_ID'] ?? ''), 'osName' => (string) ($release['PRETTY_NAME'] ?? ''),
        'architecture' => php_uname('m'), 'kernel' => php_uname('r'),
        'glibc' => preg_replace('/^glibc /', '', $one(['/usr/bin/getconf', 'GNU_LIBC_VERSION'])),
        'timezone' => trim((string) @file_get_contents('/etc/timezone')) ?: (string) preg_replace('#^.*/zoneinfo/#', '', (string) @readlink('/etc/localtime')),
        'maxMapCount' => (int) @file_get_contents('/proc/sys/vm/max_map_count'),
        'docker' => is_executable('/usr/bin/dockerd') ? (preg_match('/version (\d+\.\d+\.\d+)/', $one(['/usr/bin/dockerd', '--version']), $match) === 1 ? $match[1] : '') : '',
        'varnish' => trim(moveRun(['/usr/bin/systemctl', 'is-active', 'varnish'], 10)['stdout']) === 'active',
        'packages' => array_values(array_filter(preg_split('/\R/', moveRun(['/usr/bin/apt-mark', 'showmanual'], 30)['stdout']) ?: [], static fn(string $name): bool => preg_match('/^[a-z0-9][a-z0-9+.:-]*$/', $name) === 1)),
        'php' => [], 'redis' => moveRedisDatabases(), 'pm2' => is_executable('/usr/bin/pm2') || is_executable('/usr/local/bin/pm2'),
    ];
    foreach (array_unique($phpVersions) as $version) {
        if (preg_match('/^\d\.\d$/', (string) $version) !== 1 || !is_executable('/usr/bin/php' . $version)) continue;
        preg_match_all('/^[a-z][a-z0-9_ ]*$/mi', moveRun(['/usr/bin/php' . $version, '-m'], 20)['stdout'], $modules);
        $facts['php'][$version] = array_values(array_unique(array_map('strtolower', $modules[0])));
    }
    return $facts;
}

/** Everything the new server needs to create the website and judge the move. */
function moveManifest(string $directory, array $state): array
{
    $manager = moveManager();
    $sites = moveSourceSites($manager, $state);
    $blockers = [];
    $notices = [];
    $members = [];
    $phpVersions = [];
    $databases = [];
    $spaces = [];
    foreach ($sites as $index => $site) {
        $record = moveSiteRecord($site);
        if ($record['rendered'] === '') throw new MoveProblem('The web server configuration of ' . $record['domain'] . ' is missing.');
        [$record['template'], $edited] = moveTemplateWithEdits($site, $record);
        if ($edited) $notices[] = $edited;
        $accounts = moveSourceAccounts($site);
        $home = moveHome($accounts[0]['name']);
        $subUid = subordinateRange('/etc/subuid', $accounts[0]['name']);
        $subGid = subordinateRange('/etc/subgid', $accounts[0]['name']);
        $ids = moveIds($accounts, $subUid, $subGid);
        // The website's home, then the homes of its further SSH users.
        $first = count($spaces);
        foreach ($accounts as $number => $account) {
            if ($number > 0 && ($account['kind'] !== 'ssh' || $account['home'] !== '/home/' . $account['name'] || !is_dir($account['home']))) continue;
            $folder = moveHome($account['name']);
            $mounts = moveMounts($folder);
            $spaces[] = ['member' => $index, 'account' => $number, 'home' => $folder, 'ids' => $ids, 'mounts' => $mounts, 'scan' => moveScan($ids, $folder, $mounts)];
        }
        $mounts = array_merge_recursive(...array_column(array_slice($spaces, $first), 'mounts'));
        $runtime = moveRuntimeSnapshot($accounts[0], $ids);
        if ($runtime['docker'] && (!$subUid || !$subGid)) $blockers[] = ['code' => 'docker-ids', 'message' => 'The container ids of ' . $accounts[0]['name'] . ' are not set up correctly on the old server.'];
        foreach ($accounts as &$account) {
            $account['hash'] = moveShadowHash($account['name']);
            $account['crontab'] = moveCrontab($account['name']);
        }
        unset($account);
        if ($record['php']) $phpVersions[] = $record['php']['version'];
        $parsed = moveNginxParse($record['rendered']);
        $servers = movePublicServers($parsed);
        $names = movePublicNames($servers);
        $members[] = [
            'site' => $record, 'accounts' => $accounts, 'home' => $home, 'subUid' => $subUid, 'subGid' => $subGid, 'ids' => $ids, 'mounts' => $mounts, 'runtime' => $runtime,
            'socketGrant' => empty((rootlessSocketGrant($site) ?? ['revokedAt' => true])['revokedAt']),
            'cronFiles' => array_diff_key(moveCronFiles($accounts[0]['name']), [$accounts[0]['name'] => 1]),
            'names' => $names, 'servers' => $servers, 'port' => moveSitePort($record), 'applicationRoot' => $state['members'][$index]['applicationRoot'],
        ];
        [$found, $said] = moveSourceFindings($site, $members[$index]);
        array_push($blockers, ...$found);
        array_push($notices, ...$said);
        foreach ($site->getDatabases() as $database) $databases[] = ['member' => $index] + moveDatabaseRecord($database, $blockers, $notices);
    }
    $byServer = [];
    foreach ($sites as $site) foreach ($site->getDatabases() as $database) $byServer[$database->getDatabaseServer()->getId()][] = $database;
    $accounts = [];
    foreach ($byServer as $own) {
        $server = moveDatabaseServer($own[0]->getDatabaseServer());
        if ($server['local']) array_push($accounts, ...moveDatabaseAccounts($server['pdo'], array_map(static fn($database): string => (string) $database->getName(), $own), $server['mariaDb']));
    }
    array_push($notices, ...moveDatabaseNotices($manager, $sites, $members, $databases));
    // The chosen numbers decide, not what is in use: a moment without keys must not lose one.
    $redis = [];
    foreach ($state['redis'] as $number) $redis[$number] = moveRedisDatabases()[$number] ?? 0;
    $manifest = [
        'version' => PANELAVO_MOVE_VERSION, 'id' => $state['id'], 'createdAt' => time(), 'host' => array_diff_key(moveHostFacts($phpVersions), ['redis' => 1]), 'members' => $members, 'spaces' => $spaces,
        'databases' => $databases, 'databaseAccounts' => $accounts, 'panelUsers' => movePanelUsers($manager, $sites), 'redis' => $redis,
        'blockers' => $blockers, 'notices' => $notices,
    ];
    // Later requests need no CloudPanel: they work from this saved copy.
    $lock = moveLock($directory);
    [, $now] = moveSourceState($state['id']);
    if (!$lock || $now['state'] !== $state['state']) throw new MoveProblem('The move changed on the old server meanwhile. Try again.', 'MOVE_STATE');
    $now['spaces'] = array_map(static fn(array $space): array => array_diff_key($space, ['scan' => 1]), $spaces);
    $now['names'] = array_values(array_unique(array_merge(...array_column($members, 'names'))));
    moveWrite($directory . '/state.json', $now);
    fclose($lock);
    return $manifest;
}

function moveDatabaseRecord(object $database, array &$blockers, array &$notices): array
{
    $name = (string) $database->getName();
    $server = moveDatabaseServer($database->getDatabaseServer());
    if (!$server['local']) $blockers[] = ['code' => 'database-remote', 'message' => 'The database ' . $name . ' is on another server (' . $server['host'] . ').'];
    $pdo = $server['pdo'];
    $statement = $pdo->prepare('SELECT DEFAULT_CHARACTER_SET_NAME AS charset, DEFAULT_COLLATION_NAME AS collation FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?');
    $statement->execute([$name]);
    $schema = $statement->fetch() ?: throw new MoveProblem('The database ' . $name . ' does not exist on the database server.');
    $size = $pdo->prepare("SELECT COUNT(*) AS tables, COALESCE(SUM(DATA_LENGTH + INDEX_LENGTH), 0) AS bytes FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE'");
    $size->execute([$name]);
    $totals = $size->fetch();
    $other = $pdo->prepare("SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE NOT IN ('BASE TABLE', 'VIEW', 'SYSTEM VIEW') LIMIT 1");
    $other->execute([$name]);
    if ($special = $other->fetchColumn()) $blockers[] = ['code' => 'database-table', 'message' => 'The database ' . $name . ' holds a table of a kind that cannot be copied exactly: ' . $special . '.'];
    $gateway = databaseGatewayState()['endpoints'][(string) $database->getId()] ?? null;
    $users = [];
    foreach ($database->getUsers() as $user) {
        $password = '';
        try {
            $password = (string) $user->getDecryptedPassword();
        } catch (Throwable) {
            // The sign-in data of the database server is copied as well.
        }
        $users[] = ['name' => (string) $user->getUserName(), 'permissions' => $user->getPermissions(), 'password' => $password, 'gateway' => is_array($gateway) && $gateway['username'] === $user->getUserName()];
    }
    foreach (moveExtras($pdo, $name) as $extra) {
        if (preg_match('/DEFINER\s*=\s*`((?:[^`]|``)*)`@/i', $extra['sql'], $match) === 1 && !in_array($match[1], array_column($users, 'name'), true)) {
            $notices[] = ['code' => 'definer', 'message' => 'In the database ' . $name . ', ' . $extra['name'] . ' runs as ' . $match[1] . '. On the new server it runs as the database user of this website.'];
        }
        try {
            moveExtraStatement($extra, 'CURRENT_USER');
        } catch (MoveProblem $error) {
            $blockers[] = ['code' => 'definition', 'message' => $error->getMessage() . ' (database ' . $name . '). Create it again on the old server with its name in backticks.'];
        }
    }
    return [
        'name' => $name, 'charset' => $schema['charset'], 'collation' => $schema['collation'], 'version' => $server['version'], 'mariaDb' => $server['mariaDb'],
        'tables' => (int) $totals['tables'], 'bytes' => (int) $totals['bytes'], 'users' => $users,
        'gateway' => is_array($gateway) ? array_intersect_key($gateway, array_flip(['label', 'hostname', 'port', 'slot', 'username', 'permissions', 'accessMode', 'allowlist'])) : null,
    ];
}

/** Database names in configuration files such as .env and wp-config.php. */
function moveConfiguredDatabases(string $text): array
{
    preg_match_all('/^\s*(?:export\s+)?(?:\w*_)?(?:DB_DATABASE|DB_NAME|DB_SCHEMA|DATABASE_NAME|(?:MYSQL|MARIADB)_(?:DATABASE|DB|NAME))\s*=\s*["\']?([\w$.-]{1,64})/mi', $text, $plain);
    preg_match_all('/^\s*define\s*\(\s*[\'"]DB_NAME[\'"]\s*,\s*[\'"]([^\'"]{1,64})[\'"]/mi', $text, $wordpress);
    preg_match_all('#^(?!\s*\#).*\b(?:mysql2?|mariadb)(?:\+\w+)?://[^\s"\'/]+/([\w$-]{1,64})#mi', $text, $addresses);
    return array_values(array_unique([...$plain[1], ...$wordpress[1], ...$addresses[1]]));
}

/** The same for a website, read with its own account. $folders are relative to htdocs. */
function moveSiteDatabases(string $user, array $folders): array
{
    $account = moveAccount($user);
    if (!$account || $account['uid'] < 1000) return [];
    $files = [];
    foreach (array_unique($folders) as $folder) foreach (['.env', '.env.production', '.env.local', 'wp-config.php'] as $name) $files[] = $account['home'] . '/htdocs/' . $folder . '/' . $name;
    return moveConfiguredDatabases(moveUserRun($account, ['/usr/bin/grep', '-hsiE', '--devices=skip', '--directories=skip', '--max-count=200', '(DB_|DATABASE|MYSQL|MARIADB)', '--', ...$files], 10)['stdout']);
}

/** Databases that the website uses without owning them, and other websites that use its own. */
function moveDatabaseNotices(object $manager, array $sites, array $members, array $databases): array
{
    $own = array_column($databases, 'name');
    $notices = [];
    try {
        $server = null;
        foreach ($manager->getRepository(DatabaseServer::class)->findAll() as $item) if ($item->isActive() && $item->isDefault()) $server = moveDatabaseServer($item);
        if (!$server || !$server['local']) return [];
        $here = array_diff($server['pdo']->query('SELECT SCHEMA_NAME FROM information_schema.SCHEMATA')->fetchAll(PDO::FETCH_COLUMN), ['mysql', 'sys', 'information_schema', 'performance_schema'], $own);
        $reached = [];
        foreach ($server['pdo']->query('SELECT User, Db FROM mysql.db')->fetchAll() as $row) $reached[$row['User']][] = stripslashes((string) $row['Db']);
    } catch (MoveProblem | PDOException) {
        return [];
    }
    foreach ($members as $index => $member) {
        $used = moveSiteDatabases($member['accounts'][0]['name'], [$member['applicationRoot'], $member['site']['root']]);
        foreach ($databases as $database) if ($database['member'] === $index) foreach ($database['users'] as $user) array_push($used, ...($reached[$user['name']] ?? []));
        foreach (array_intersect($here, $used) as $name) $notices[] = ['code' => 'database-unassigned', 'ask' => true, 'message' => $member['site']['domain'] . ' uses the database ' . $name . ', which does not belong to it in CloudPanel. That database is not moved: copy it yourself, or the website will miss it on the new server.'];
    }
    if (!$own) return $notices;
    $moving = array_map(static fn(Site $site): int => (int) $site->getId(), $sites);
    $deadline = microtime(true) + 20;
    foreach ($manager->getRepository(Site::class)->findAll() as $site) {
        if (in_array((int) $site->getId(), $moving, true) || microtime(true) > $deadline) continue;
        $root = trim((string) $site->getRootDirectory(), '/');
        foreach (array_intersect($own, moveSiteDatabases((string) $site->getUser(), [$root, explode('/', $root)[0]])) as $name) {
            $notices[] = ['code' => 'database-shared', 'ask' => true, 'message' => 'The website ' . $site->getDomainName() . ' uses the database ' . $name . ' as well. It stays on the old server and cannot reach that database after the move.'];
        }
    }
    return $notices;
}

/** Whether a file of the whole server names this website's home folder or account. */
function moveMentionsSite(string $text, array $names): bool
{
    $any = implode('|', array_map(static fn(string $name): string => preg_quote($name, '#'), $names));
    $text = (string) preg_replace('/^\s*[#;].*$/m', '', $text);
    return preg_match('#(?<![\w./-])/home/(?:' . $any . ')(?![\w.-])|^\s*User\s*=\s*(?:' . $any . ')\s*$|^\s*(?:@\w+|(?:[\d*/,\w-]+\s+){5})\s*(?:' . $any . ')\s#mi', $text) === 1;
}

/** Services and jobs of the whole server that work for the website but do not belong to its account. */
function moveServerFiles(array $member): array
{
    $names = array_column($member['accounts'], 'name');
    $copied = [];
    foreach ($member['runtime']['services'] as $service) $copied[$service['name']] = true;
    foreach (array_keys($member['cronFiles']) as $name) $copied['/etc/cron.d/' . $name] = true;
    $found = [];
    $patterns = ['/etc/systemd/system/*.{service,timer,socket,path,mount}', '/etc/systemd/system/*.d/*.conf', '/etc/supervisor/conf.d/*.conf', '/etc/cron.d/*', '/etc/crontab', '/etc/cron.{hourly,daily,weekly,monthly}/*', '/var/spool/cron/crontabs/root'];
    foreach ($patterns as $pattern) foreach (glob($pattern, GLOB_BRACE) ?: [] as $file) {
        $unit = str_ends_with(dirname($file), '.d') && str_starts_with($file, '/etc/systemd/') ? basename(dirname($file), '.d') : basename($file);
        if (isset($copied[$file]) || isset($copied[$unit]) || preg_match('/^(?:panelavo|clp$)/', $unit) === 1 || $file === '/etc/cron.d/' . $names[0]) continue;
        // A link may lead into a home folder: only its target counts, it is not read.
        $text = is_link($file) ? (string) readlink($file) : (is_file($file) ? (string) file_get_contents($file, false, null, 0, 262144) : '');
        if (moveMentionsSite($text, $names)) $found[] = $file;
    }
    return array_values(array_unique($found));
}

/**
 * The vhost template of a website together with what somebody changed in the
 * web server's file beside the vhost editor, and what to say about that.
 */
function moveTemplateWithEdits(Site $site, array $record): array
{
    $template = $record['template'];
    try {
        [$model] = siteModel($site);
        $render = static fn(string $text): string => moveRenderVhost($model, $record['type'], $text);
        $live = moveNginxParse($record['rendered']);
        $made = moveNginxParse($render($template));
        if ($live === $made) return [$template, null];
        $merged = moveMergedTemplate($template, $record['rendered'], $render);
    } catch (Throwable) {
        return [$template, ['code' => 'vhost-edits', 'ask' => true, 'message' => 'The web server file of ' . $record['domain'] . ' could not be compared with its vhost. If somebody changed that file outside the vhost editor, those changes do not move.']];
    }
    if ($merged !== null && strlen($merged) < 1000000) {
        return [$merged, ['code' => 'vhost-edits', 'message' => 'Somebody changed the web server file of ' . $record['domain'] . ' outside the vhost editor. These changes move too, and are part of its vhost on the new server.']];
    }
    $lost = array_values(array_unique(array_diff(moveNginxLines($live), moveNginxLines($made)))) ?: ['removed or reordered lines'];
    return [$template, ['code' => 'vhost-edits', 'ask' => true, 'message' => 'Somebody changed the web server file of ' . $record['domain'] . ' outside the vhost editor. These lines do not move: '
        . implode(' | ', array_map(static fn(string $line): string => moveCommandLabel([$line]), array_slice($lost, 0, 6))) . (count($lost) > 6 ? ' and ' . (count($lost) - 6) . ' more' : '') . '. Add them in the vhost editor first to keep them.']];
}

/** Panel accounts that see this website only because it was assigned to them. */
function movePanelUsers(object $manager, array $sites): array
{
    $users = [];
    foreach ($manager->getRepository(User::class)->findAll() as $user) {
        if ($user->getRole() !== User::ROLE_USER) continue;
        $assigned = array_values(array_filter(array_keys($sites), static fn(int $index): bool => $user->hasSite($sites[$index])));
        if (!$assigned) continue;
        $users[] = [
            'userName' => (string) $user->getUserName(), 'firstName' => (string) $user->getFirstName(), 'lastName' => (string) $user->getLastName(), 'email' => (string) $user->getEmail(),
            'password' => (string) $user->getPassword(), 'timezone' => (string) ($user->getTimezone()?->getName() ?? 'UTC'), 'status' => (bool) $user->getStatus(),
            'mfa' => (bool) $user->getMfa(), 'mfaSecret' => $user->getMfaSecret(), 'members' => $assigned,
        ];
    }
    return $users;
}

/**
 * What cannot move or will differ. 'ask' notices need the Super Admin's
 * agreement before the copy starts; the others are only shown.
 */
function moveSourceFindings(Site $site, array $member): array
{
    $blockers = [];
    $notices = [];
    $user = $member['accounts'][0]['name'];
    $runtime = $member['runtime'];
    $domain = $member['site']['domain'];
    if (is_file(PANELAVO_ROOTLESS_MIGRATION_ROOT . '/' . hash('sha256', $domain) . '-ownership.journal')) {
        $blockers[] = ['code' => 'migration', 'message' => 'A Docker migration of ' . $domain . ' is not finished. Finish or roll it back first.'];
    }
    foreach ($runtime['docker']['containers'] ?? [] as $container) {
        if (!empty($container['restarting'])) $notices[] = ['code' => 'restarting-container', 'message' => 'The container ' . $container['name'] . ' keeps failing and restarting on the old server already. It moves as it is.'];
        if ($container['temporary'] && $container['running']) $blockers[] = ['code' => 'temporary-container', 'message' => 'The container ' . $container['name'] . ' deletes itself when it stops (--rm), so its data would be lost. Start it again without --rm first.'];
    }
    if (pathIsSocket('/var/run/docker.sock')) {
        $rows = moveRun(['/usr/bin/docker', '--host', 'unix:///var/run/docker.sock', 'ps', '--all', '--format', '{{.Names}}|{{.Label "com.docker.compose.project.working_dir"}}'], 20)['stdout'];
        foreach (preg_split('/\R/', $rows) ?: [] as $row) {
            [$name, $folder] = array_pad(explode('|', $row, 2), 2, '');
            if (str_starts_with($folder . '/', $member['home'] . '/')) $blockers[] = ['code' => 'rootful-container', 'message' => 'The container ' . $name . ' runs in the server-wide Docker. Move it to the private Docker of this website first (Operations).'];
        }
    }
    foreach ($member['site']['certificates'] as $certificate) {
        if ($certificate['served'] && !@openssl_x509_check_private_key($certificate['certificate'], $certificate['key'])) $blockers[] = ['code' => 'certificate-key', 'message' => 'The certificate of ' . $domain . ' and its key do not belong together. Install the certificate again first.'];
    }
    foreach ($runtime['services'] as $service) {
        if ($service['problems']) $notices[] = ['code' => 'service', 'ask' => true, 'message' => 'The service ' . $service['name'] . ' cannot be copied because of: ' . implode(', ', $service['problems']) . '. Set it up again on the new server.'];
    }
    foreach ($runtime['manual'] as $command) {
        $label = moveCommandLabel($command['argv']);
        if (!empty($command['retitled'])) $blockers[] = ['code' => 'unknown-program', 'message' => 'A program of ' . $domain . ' hides how it was started ("' . $label . '"), so it could not be started again. Run it with PM2, as a service or in a container first, or stop it.'];
        elseif (!empty($command['keptBy'])) $blockers[] = ['code' => 'server-program', 'message' => 'The service ' . $command['keptBy'] . ' of the old server runs a program of ' . $domain . ' ("' . $label . '") and would start it again during the switch. Stop and disable that service first, and set it up on the new server after the move.'];
        elseif (!$command['restartable']) $notices[] = ['code' => 'terminal-program', 'ask' => true, 'message' => 'A program runs in an open terminal and will not be started on the new server: ' . $label];
        elseif (empty($command['reboot'])) $notices[] = ['code' => 'manual-program', 'message' => 'Started by hand; it is started the same way on the new server, but not after a reboot: ' . $label];
    }
    foreach ($member['mounts']['skip'] as $mount) $notices[] = ['code' => 'mount', 'ask' => true, 'message' => 'The folder ' . $mount . ' is a network or special file system and is not copied.'];
    foreach ($member['mounts']['cross'] as $mount) $notices[] = ['code' => 'disk', 'message' => 'The folder ' . $mount . ' is a disk of its own. Its files are copied into a normal folder.'];
    foreach ($runtime['ports'] as $port) {
        if ($port['public'] && !($port['protocol'] === 'tcp' && in_array($port['port'], [80, 443], true))) {
            $notices[] = ['code' => 'public-port', 'ask' => true, 'message' => 'Port ' . $port['port'] . '/' . $port['protocol'] . ' is open to other computers. It is not forwarded after the move: clients must use the new address, and the firewall of the new server must allow it.'];
        }
    }
    foreach (moveSharedServices($site, $member) as $notice) $notices[] = $notice;
    if (moveNginxFolders($member['site']['rendered'], $domain) !== $member['site']['rendered']) $notices[] = ['code' => 'vhost-temp', 'message' => 'The web server file of ' . $domain . ' names folders of its own for unfinished uploads, answers or a cache. The new server uses folders of Nginx for them, and the cache starts empty.'];
    foreach (moveServerFiles($member) as $file) $notices[] = ['code' => 'server-file', 'ask' => true, 'message' => 'The file ' . $file . ' of the old server works with this website but belongs to the server. It is not copied and keeps running there: set it up on the new server and remove it from the old one yourself.'];
    try {
        moveWaitingVhost($domain, $member['servers']);
    } catch (MoveProblem $error) {
        $blockers[] = ['code' => 'vhost', 'message' => $domain . ': ' . $error->getMessage()];
    }
    if (!$member['servers']) $blockers[] = ['code' => 'vhost', 'message' => 'The web server configuration of ' . $domain . ' has no public address.'];
    $covered = [];
    foreach ($member['site']['certificates'] as $certificate) {
        if (!$certificate['served']) continue;
        $covered = moveCertificateNames($certificate['certificate']);
        if ($certificate['expiresAt'] !== null && $certificate['expiresAt'] < time() + 86400) $blockers[] = ['code' => 'certificate-expired', 'message' => 'The certificate of ' . $domain . ' has expired or expires today. Renew it first.'];
    }
    if (!$covered) $blockers[] = ['code' => 'certificate-missing', 'message' => 'The certificate of ' . $domain . ' could not be read.'];
    foreach ($member['site']['cron'] as $job) if (preg_match('/[\r\n]/', $job['command']) === 1) $blockers[] = ['code' => 'cron', 'message' => 'A cron job of ' . $domain . ' contains a line break.'];
    foreach (array_slice($member['accounts'], 1) as $account) {
        if ($account['home'] === $member['home'] || str_starts_with($account['home'], $member['home'] . '/') || ($account['kind'] === 'ssh' && $account['home'] === '/home/' . $account['name'])) continue;
        $notices[] = ['code' => 'account-home', 'ask' => true, 'message' => 'The home folder of the account ' . $account['name'] . ' is outside the website. The account moves, that folder does not.'];
    }
    return [$blockers, $notices];
}

/** Services of the whole server that the website uses: their data stays here. */
function moveSharedServices(Site $site, array $member): array
{
    $known = [6379 => 'Redis', 11211 => 'Memcached', 5432 => 'PostgreSQL', 27017 => 'MongoDB', 9200 => 'Elasticsearch', 5672 => 'RabbitMQ', 6081 => 'Varnish'];
    $owners = [];
    $used = [];
    foreach (['/proc/net/tcp', '/proc/net/tcp6'] as $file) {
        foreach (array_slice(file($file, FILE_IGNORE_NEW_LINES) ?: [], 1) as $line) {
            $columns = preg_split('/\s+/', trim($line)) ?: [];
            if (count($columns) < 8) continue;
            $local = (int) hexdec(explode(':', $columns[1])[1]);
            [$peer, $port] = explode(':', $columns[2]);
            if ($columns[3] === '0A') $owners[$local] = (int) $columns[7];
            elseif ($columns[3] === '01' && moveOwnUid($member['ids'], (int) $columns[7]) && str_ends_with($peer, '7F')) $used[(int) hexdec($port)] = true;
        }
    }
    $own = array_column($member['runtime']['ports'], 'port');
    $files = [];
    $root = $member['home'] . '/htdocs/' . $member['applicationRoot'];
    foreach (readFilesAsSiteUser($site, [$root . '/.env', $root . '/.env.production', $root . '/.env.local', $root . '/wp-config.php']) as $content) if (is_string($content)) $files[] = $content;
    foreach ($known as $port => $name) {
        if (!isset($owners[$port]) || in_array($port, $own, true) || moveOwnUid($member['ids'], $owners[$port])) continue;
        if (preg_match('/(?:127\.0\.0\.1|localhost)[\'"]?\s*[:,]\s*[\'"]?' . $port . '\b|_PORT[\'"]?\s*[=,]\s*[\'"]?' . $port . '\b/', implode("\n", $files)) === 1) $used[$port] = true;
        if ($port === 6379 && preg_match('/^(?!\s*#).*REDIS_(?:HOST|URL|CLIENT)|WP_REDIS_/m', implode("\n", $files)) === 1 && !preg_match('/^(?!\s*#)\s*REDIS_HOST\s*=\s*["\']?(?!127\.0\.0\.1|localhost)[a-z0-9]/mi', implode("\n", $files))) $used[$port] = true;
    }
    $notices = [];
    foreach (array_keys($used) as $port) {
        $owner = $owners[$port] ?? null;
        if ($owner === null || in_array($port, [3306, 33060], true) || moveOwnUid($member['ids'], $owner)) continue;
        $name = $known[$port] ?? 'a program of another account on port ' . $port;
        $notices[] = ['code' => $port === 6379 ? 'shared-redis' : 'shared-service', 'ask' => true, 'message' => $member['site']['domain'] . ' uses ' . $name . ' of the whole server. ' . ($port === 6379
            ? 'Only the Redis databases ticked on the old server are copied; everything else in it (cache, sessions, queued jobs) stays behind.'
            : 'Its data is not part of the website and is not copied.')];
    }
    return $notices;
}

// --- Answers over SSH ------------------------------------------------------------------------

/**
 * Handles one request of the new server. sshd started it through
 * panelavo-move-ssh, sudo and panelavo-move-serve; $line is what the client
 * asked for and is the only thing it controls besides standard input.
 */
function moveServe(string $id, string $line): never
{
    $GLOBALS['panelavoThrowResponses'] = true;
    ini_set('memory_limit', '1024M');
    try {
        if (posix_geteuid() !== 0) exit(77);
        [$directory, $state] = moveSourceState($id);
        if ($state['state'] === 'closed' || ($state['access'] ?? true) === false || ($state['state'] === 'granted' && $state['expiresAt'] < time())) {
            throw new MoveProblem('This move is not open on the old server any more.', 'MOVE_CLOSED');
        }
        $words = explode(' ', trim($line));
        $verb = $words[0];
        $allowed = match ($state['state']) {
            'granted' => ['hello', 'manifest', 'panel', 'rsync', 'foreign', 'scan', 'tables', 'dump', 'extras', 'redis', 'sync', 'baseline', 'reach', 'freeze', 'close'],
            'frozen' => ['hello', 'rsync', 'foreign', 'scan', 'tables', 'dump', 'extras', 'redis', 'sync', 'hold', 'thaw', 'forward', 'freeze'],
            'moved' => ['hello', 'certificate', 'return', 'panel', 'forward', 'close'],
            'deleted' => ['hello', 'close'],
            default => ['hello', 'thaw'],
        };
        if (preg_match('/^rsync-(\d{1,2})$/', $verb, $match) === 1) [$verb, $words[0]] = ['rsync', $match[1]];
        if (!in_array($verb, $allowed, true)) throw new MoveProblem('The old server does not accept this step now (' . $state['state'] . ').', 'MOVE_STATE');
        $answer = match ($verb) {
            'hello' => moveHello($state),
            'manifest' => moveManifest($directory, $state),
            'panel' => moveRead($directory . '/panel.json') ?? [],
            'rsync' => moveSendFiles($state, $words),
            'foreign' => moveSendForeign($state, (int) ($words[1] ?? 0)),
            'scan' => moveServeScan($state, (int) ($words[1] ?? 0)),
            'sync' => moveSyncDisks($state),
            'tables' => moveServeTables($state, $words),
            'dump' => moveServeDump($state, $words),
            'extras' => moveServeExtras($state, $words),
            'redis' => moveServeRedis($state, (int) ($words[1] ?? -1)),
            'baseline' => moveBaseline($state),
            'reach' => moveReach($state, (string) ($words[1] ?? '')),
            'freeze' => moveFreeze($id),
            'hold' => moveHold($directory, $state, (string) ($words[1] ?? '')),
            'thaw' => moveThaw($id, (string) ($words[1] ?? '')),
            'forward' => moveForward($id, moveServeInput()),
            'certificate' => moveForwardCertificate($id, moveServeInput()),
            'return' => moveReturn($id),
            'close' => moveSourceClose($id),
        };
        fwrite(STDOUT, json_encode(['ok' => true, 'data' => $answer], JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE | JSON_THROW_ON_ERROR) . "\n");
        exit(0);
    } catch (Throwable $error) {
        $known = $error instanceof MoveProblem;
        if (isset($directory)) moveLog($directory, $line . ': ' . $error->getMessage() . ($known ? '' : ' at ' . basename($error->getFile()) . ':' . $error->getLine()));
        $answer = ['ok' => false, 'code' => $known ? $error->brokerCode : 'MOVE_FAILED', 'message' => $known ? $error->getMessage() : 'The old server could not finish a step (' . get_class($error) . ').'];
        fwrite(STDERR, 'PANELAVO ' . json_encode($answer, JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE) . "\n");
        exit(65);
    }
}

function moveServeInput(int $limit = 4194304): array
{
    $value = json_decode((string) stream_get_contents(STDIN, $limit), true);
    if (!is_array($value)) throw new MoveProblem('The request is not valid.', 'INVALID_REQUEST');
    return $value;
}

function moveHello(array $state): array
{
    return ['version' => PANELAVO_MOVE_VERSION, 'protocol' => PANELAVO_BROKER_PROTOCOL_VERSION, 'state' => $state['state'], 'token' => $state['token'] ?? null, 'time' => microtime(true), 'error' => $state['error'] ?? null,
        'returnable' => !in_array($state['state'], ['moved', 'deleted'], true) || moveReturnable($state)];
}

/** Whether the old copy of a website that moved is still complete. */
function moveReturnable(array $state): bool
{
    foreach ($state['members'] as $member) if (!is_file(moveMarkPath($member['domain']))) return false;
    if (!is_file(moveDirectory('out', $state['id']) . '/snapshot.json')) return false;
    try {
        // It may have been deleted in CloudPanel itself.
        moveSourceSites(moveManager(), $state);
    } catch (MoveProblem) {
        return false;
    }
    return true;
}

function moveSpace(array $state, int $index): array
{
    return $state['spaces'][$index] ?? throw new MoveProblem('The website was not described yet.', 'MOVE_STATE');
}

function moveServeScan(array $state, int $index): array
{
    $space = moveSpace($state, $index);
    return moveScan($space['ids'], $space['home'], $space['mounts']);
}

/** Writes changed file data to the disk, so file times show every change. */
function moveSyncDisks(array $state): array
{
    $time = microtime(true);
    foreach ($state['spaces'] ?? [] as $space) {
        foreach (array_merge([''], $space['mounts']['cross']) as $relative) moveRun(['/usr/bin/sync', '-f', $space['home'] . ($relative === '' ? '' : '/' . $relative)], 300);
    }
    return ['time' => $time];
}

/** Becomes the sending half of rsync inside the website's id namespace. */
function moveSendFiles(array $state, array $words): never
{
    $space = moveSpace($state, (int) $words[0]);
    $options = array_slice($words, 1, -2);
    if (count($words) < 5 || $words[1] !== '--server' || $words[2] !== '--sender' || $words[count($words) - 2] !== '.') throw new MoveProblem('The copy request is not valid.', 'INVALID_REQUEST');
    foreach (array_slice($options, 2) as $option) {
        // The letters after "e." only announce what the other rsync supports.
        if (preg_match('/^-[nvlHogDtpAXrSz]+(?:e\.[A-Za-z]*)?$/', $option) !== 1 && preg_match('/^--(?:timeout=\d{1,5}|numeric-ids|no-inc-recursive|bwlimit=\d{1,9}|modify-window=-?\d{1,3})$/', $option) !== 1) {
            throw new MoveProblem('The copy request is not valid.', 'INVALID_REQUEST');
        }
    }
    $calm = $state['state'] === 'frozen' ? [] : ['/usr/bin/nice', '-n', '10'];
    moveEnterNamespace(['home' => $space['home']] + $space['ids'], array_merge($calm, ['/usr/bin/rsync'], $options, ['.', './']));
}

/** Becomes the helper that sends files of other accounts. */
function moveSendForeign(array $state, int $index): never
{
    $space = moveSpace($state, $index);
    $command = movePython(['send', $space['home'], json_encode($space['ids'] + $space['mounts'], JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR)]);
    pcntl_exec($command[0], array_slice($command, 1), PANELAVO_MOVE_ENVIRONMENT);
    exit(70);
}

/** The administrator's access to the server that holds one granted database. */
function moveServeDatabase(array $state, string $name): array
{
    foreach (moveSourceSites(moveManager(), $state) as $site) {
        foreach ($site->getDatabases() as $database) if ($database->getName() === $name) return moveDatabaseServer($database->getDatabaseServer());
    }
    throw new MoveProblem('The database does not belong to this website.', 'INVALID_REQUEST');
}

function moveServeTables(array $state, array $words): array
{
    $name = (string) ($words[1] ?? '');
    $server = moveServeDatabase($state, $name);
    $tables = moveTables($server['pdo'], $name, false);
    if (($words[2] ?? '') === 'checksum') {
        foreach (moveChecksums($server, $name, array_map('strval', array_keys($tables))) as $table => $checksum) $tables[$table]['checksum'] = $checksum;
        // Two servers may write one JSON value differently; the rows still count.
        foreach ($tables as $table => $facts) if ($facts['json']) $tables[$table]['rows'] = moveRowCount($server['pdo'], $name, (string) $table);
    }
    return ['tables' => (object) $tables];
}

function moveServeDump(array $state, array $words): never
{
    $name = (string) ($words[1] ?? '');
    $server = moveServeDatabase($state, $name);
    moveDump($server, $name, moveServeInput(67108864));
    exit(0);
}

function moveServeExtras(array $state, array $words): array
{
    $name = (string) ($words[1] ?? '');
    $server = moveServeDatabase($state, $name);
    // While the website is stopped its events are off; tell what they were.
    $snapshot = $state['state'] === 'frozen' ? moveRead(moveDirectory('out', $state['id']) . '/snapshot.json') : null;
    return ['extras' => $snapshot['extras'][$name] ?? moveExtras($server['pdo'], $name)];
}

function moveServeRedis(array $state, int $database): never
{
    if (!in_array($database, $state['redis'], true)) throw new MoveProblem('This Redis database was not released for the move.', 'INVALID_REQUEST');
    moveRedisSend($database);
    exit(0);
}

// --- Checking pages ----------------------------------------------------------------------------

/**
 * How the website answers right now: each public name through the local Nginx,
 * and its program directly, past access rules that would hide a failure.
 */
function moveBaseline(array $state): array
{
    $answers = [];
    foreach (moveSourceSites(moveManager(), $state) as $index => $site) {
        $record = moveSiteRecord($site);
        $names = movePublicNames(movePublicServers(moveNginxParse($record['rendered'])));
        $answers[$index] = moveProbeMember($names, moveSitePort($record), (string) $record['type'], (string) $site->getDomainName());
    }
    return ['answers' => $answers];
}

function moveProbeMember(array $names, ?int $port, string $type, string $domain): array
{
    $answers = [];
    foreach (array_slice(array_values(array_filter($names, static fn(string $name): bool => $name[0] !== '*')), 0, 10) as $name) {
        $answers['https ' . $name] = moveHttpStatus('https://' . $name . '/', $name, '127.0.0.1');
        $answers['http ' . $name] = moveHttpStatus('http://' . $name . '/', $name, '127.0.0.1');
    }
    if ($port !== null) $answers['program'] = moveHttpStatus('http://' . $domain . ':' . $port . '/', $domain, '127.0.0.1', ['--header', 'X-Forwarded-Proto: https']);
    elseif ($type === Site::TYPE_PHP) $answers['program'] = moveHttpStatus('http://' . $domain . ':8080/', $domain, '127.0.0.1', ['--header', 'X-Forwarded-Proto: https']);
    return $answers;
}

/**
 * Whether this server reaches the web ports of the new one, and whether the
 * website's certificate is already accepted there, long before the switch.
 */
function moveReach(array $state, string $address): array
{
    if (!movePublicAddress($address)) throw new MoveProblem('The address of the new server is not a public address.');
    $open = [];
    foreach ([80, 443] as $port) {
        $socket = @stream_socket_client('tcp://' . $address . ':' . $port, $code, $message, 6);
        $open[$port] = (bool) $socket;
        if ($socket) fclose($socket);
    }
    $answers = [];
    if ($open[443]) {
        $members = moveFrozenMembers($state);
        $trust = moveForwardTrust($state['id'], ['members' => $members], []);
        foreach ($members as $member) {
            $covered = moveCertificateNames((string) @file_get_contents(PANELAVO_MOVE_CERTIFICATES . '/' . $member['domain'] . '.crt'));
            foreach (movePublicNames($member['servers']) as $name) {
                if ($name[0] === '*' || !moveCertificateCovers($covered, $name)) continue;
                $answers[$name] = moveHttpStatus('https://' . $name . '/', $name, $address, ['--no-insecure', '--cacert', $trust]);
            }
        }
    }
    return ['open' => $open, 'answers' => $answers];
}

// --- Stopping the website for the switch ----------------------------------------------------------

/** The member records a freeze and its undo work with. */
function moveFrozenMembers(array $state): array
{
    $members = [];
    foreach (moveSourceSites(moveManager(), $state) as $site) {
        $accounts = moveSourceAccounts($site);
        $record = moveSiteRecord($site);
        $members[] = [
            'domain' => $record['domain'], 'rendered' => $record['rendered'], 'template' => $record['template'], 'servers' => movePublicServers(moveNginxParse($record['rendered'])), 'accounts' => $accounts,
            'ids' => moveIds($accounts, subordinateRange('/etc/subuid', $accounts[0]['name']), subordinateRange('/etc/subgid', $accounts[0]['name'])),
            'root' => $record['root'],
        ];
    }
    return $members;
}

function moveFreeze(string $id): array
{
    [$directory] = moveSourceState($id);
    $lock = moveLock($directory);
    if (!$lock) throw new MoveProblem('Another step of the move is still running.', 'OPERATION_BUSY');
    [, $state] = moveSourceState($id);
    if ($state['state'] === 'frozen') return moveFreezeAnswer($directory, $state);
    if ($state['state'] !== 'granted') throw new MoveProblem('The website cannot be stopped now (' . $state['state'] . ').', 'MOVE_STATE');
    $snapshotFile = $directory . '/snapshot.json';
    $members = moveFrozenMembers($state);
    $operations = [];
    foreach ($members as $member) {
        // Deployments, backups and other work on the website must have ended.
        $handle = fopen(panelavoRuntimeDir() . '/panelavo-operations-' . $member['accounts'][0]['name'] . '.lock', 'c');
        $deadline = microtime(true) + 20;
        while ($handle && !flock($handle, LOCK_EX | LOCK_NB)) {
            if (microtime(true) > $deadline) throw new MoveProblem('An operation or backup of ' . $member['domain'] . ' is still running. Wait until it has finished.', 'OPERATION_BUSY');
            usleep(500000);
        }
        $operations[] = $handle;
    }
    $snapshot = ['members' => [], 'databases' => [], 'extras' => []];
    foreach ($members as $member) {
        $member['runtime'] = moveRuntimeSnapshot($member['accounts'][0], $member['ids']);
        foreach ($member['runtime']['manual'] as $command) {
            if (!empty($command['retitled'])) throw new MoveProblem('A program of ' . $member['domain'] . ' hides how it was started, so it could not be started again: ' . moveCommandLabel($command['argv']), 'MOVE_CHANGED');
            if (!empty($command['keptBy'])) throw new MoveProblem('The service ' . $command['keptBy'] . ' of the old server would start a program of ' . $member['domain'] . ' again during the switch. Stop and disable that service first.', 'MOVE_CHANGED');
        }
        // This server can start every service it stopped, copied or not.
        foreach ($member['runtime']['services'] as &$service) $service['here'] = true;
        unset($service);
        $member['cronFiles'] = moveCronFiles($member['accounts'][0]['name']);
        foreach ($member['accounts'] as &$account) $account += ['crontab' => moveCrontab($account['name']), 'expiry' => moveAccountExpiry($account['name'])];
        unset($account);
        $snapshot['members'][] = $member;
    }
    foreach (moveSourceDatabases($state) as [$server, $names]) {
        $accounts = moveDatabaseAccounts($server['pdo'], $names, $server['mariaDb']);
        foreach ($names as $name) $snapshot['extras'][$name] = moveExtras($server['pdo'], $name);
        $snapshot['databases'][] = ['names' => $names, 'accounts' => array_map(static fn(array $account): array => ['user' => $account['user'], 'host' => $account['host']], $accounts)];
    }
    // From here on the website changes. The snapshot is on the disk first, so
    // whatever happens next, this server knows how to undo it.
    moveWrite($snapshotFile, $snapshot);
    $state = moveSourceSave($directory, ['state' => 'freezing', 'frozenAt' => time(), 'token' => bin2hex(random_bytes(16)), 'error' => null] + PANELAVO_MOVE_THAW + $state);
    touch($directory . '/beat');
    moveLog($directory, 'freeze');
    try {
        $waiting = [];
        foreach ($snapshot['members'] as $member) {
            moveMark($member['domain'], ['id' => $id, 'side' => 'out', 'state' => 'frozen']);
            $waiting[moveVhostPath($member['domain'])] = moveWaitingVhost($member['domain'], $member['servers']);
        }
        $marked = microtime(true);
        moveNginxFiles($waiting);
        foreach ($snapshot['members'] as $member) {
            foreach (array_keys($member['cronFiles']) as $name) @unlink('/etc/cron.d/' . $name);
            foreach ($member['accounts'] as $account) {
                if ($account['crontab'] !== null) moveSetCrontab($account['name'], null);
                moveSetAccountExpiry($account['name'], '1970-01-02');
            }
        }
        foreach ($snapshot['members'] as $member) moveRuntimeStop($member['accounts'][0], $member['ids'], $member['runtime'], $marked);
        foreach (moveSourceDatabases($state) as $index => [$server, $names]) {
            foreach ($names as $name) moveSwitchEvents($server['pdo'], $name, $snapshot['extras'][$name], false);
            moveLockAccounts($server['pdo'], $snapshot['databases'][$index]['accounts'], true);
        }
    } catch (Throwable $error) {
        moveLog($directory, 'freeze failed: ' . $error->getMessage());
        moveThawNow($directory, $state);
        throw $error instanceof MoveProblem ? $error : new MoveProblem('The old server could not stop the website (' . get_class($error) . '). It runs again.');
    }
    touch($directory . '/beat');
    $state = moveSourceSave($directory, ['state' => 'frozen'] + $state);
    return moveFreezeAnswer($directory, $state);
}

function moveFreezeAnswer(string $directory, array $state): array
{
    $snapshot = moveRead($directory . '/snapshot.json') ?? throw new MoveProblem('The saved state of the website is missing.');
    return [
        'token' => $state['token'], 'frozenAt' => $state['frozenAt'],
        'members' => array_map(static fn(array $member): array => ['runtime' => $member['runtime'], 'accounts' => array_map(static fn(array $account): array => ['name' => $account['name'], 'crontab' => $account['crontab']], $member['accounts'])], $snapshot['members']),
    ];
}

/** Database servers of the website, open, with the names it owns on each. */
function moveSourceDatabases(array $state): array
{
    return array_map(static fn(array $group): array => [moveDatabaseServer($group[0]), $group[1]], moveSourceDatabaseNames($state));
}

/** The same in the same order without opening them. */
function moveSourceDatabaseNames(array $state): array
{
    $groups = [];
    foreach (moveSourceSites(moveManager(), $state) as $site) {
        foreach ($site->getDatabases() as $database) {
            $key = (int) $database->getDatabaseServer()->getId();
            $groups[$key] ??= [$database->getDatabaseServer(), []];
            $groups[$key][1][] = (string) $database->getName();
        }
    }
    ksort($groups);
    return array_values($groups);
}

/**
 * Stays connected while the new server works. Each line it sends renews the
 * lease; without one the timer starts the website here again.
 */
function moveHold(string $directory, array $state, string $token): never
{
    if (!hash_equals((string) ($state['token'] ?? ''), $token)) throw new MoveProblem('The old server started the website again.', 'MOVE_STATE');
    while (($line = fgets(STDIN)) !== false) {
        [, $now] = moveSourceState($state['id']);
        if ($now['state'] === 'frozen' && ($now['token'] ?? '') === $token) touch($directory . '/beat');
        fwrite(STDOUT, $now['state'] . ' ' . ($now['token'] ?? '') . "\n");
        fflush(STDOUT);
    }
    exit(0);
}

// --- Starting it again --------------------------------------------------------------------------

function moveThaw(string $id, string $token): array
{
    [$directory] = moveSourceState($id);
    $lock = moveLock($directory);
    if (!$lock) throw new MoveProblem('Another step of the move is still running.', 'OPERATION_BUSY');
    [, $state] = moveSourceState($id);
    if ($state['state'] === 'granted') return moveHello($state);
    if ($state['state'] === 'moved' || ($token !== '' && !hash_equals((string) ($state['token'] ?? ''), $token))) throw new MoveProblem('The old server cannot start the website now (' . $state['state'] . ').', 'MOVE_STATE');
    return moveHello(moveThawNow($directory, $state));
}

/** A thaw that did not begin yet. */
const PANELAVO_MOVE_THAW = ['thawAttempt' => 0, 'thawDone' => [], 'thawStarts' => 0, 'thawNext' => 0];

/**
 * Puts back everything the snapshot holds. Each step is safe to repeat. What
 * the freeze itself changed is tried again until it works; only programs that
 * still do not start after five times are left to the owner of the website.
 */
function moveThawNow(string $directory, array $state): array
{
    $snapshot = moveRead($directory . '/snapshot.json');
    if (!$snapshot) return moveSourceSave($directory, ['state' => 'granted', 'token' => null] + $state);
    $attempt = ($state['thawAttempt'] ?? 0) + 1;
    $state = moveSourceSave($directory, ['state' => 'thawing', 'thawAttempt' => $attempt] + $state);
    moveLog($directory, 'thaw ' . $attempt);
    $done = $state['thawDone'] ?? [];
    $problems = [];
    $try = static function (string $what, callable $step) use (&$problems, &$done, $directory): void {
        if (in_array($what, $done, true)) return;
        try {
            $step();
            $done[] = $what;
        } catch (Throwable $error) {
            $problems[$what] = $error->getMessage();
            moveLog($directory, 'thaw, ' . $what . ': ' . $error->getMessage());
        }
    };
    // Accounts first: an expired one cannot start its own services.
    $there = array_filter(array_merge(...array_column($snapshot['members'], 'accounts')), static fn(array $account): bool => moveAccount($account['name']) !== null);
    foreach ($there as $account) $try('account ' . $account['name'], static fn() => moveSetAccountExpiry($account['name'], $account['expiry']));
    $groups = [];
    if ($snapshot['databases']) {
        try {
            $groups = moveSourceDatabaseNames($state);
        } catch (Throwable $error) {
            $problems['databases'] = $error->getMessage();
        }
    }
    foreach ($groups as $index => [$server, $names]) $try('databases ' . $index, static function () use ($server, $names, $snapshot, $index): void {
        $pdo = moveDatabaseServer($server)['pdo'];
        moveEach([null, ...$names], static function (?string $name) use ($pdo, $snapshot, $index): void {
            if ($name === null) moveLockAccounts($pdo, $snapshot['databases'][$index]['accounts'] ?? [], false);
            else moveSwitchEvents($pdo, $name, $snapshot['extras'][$name] ?? [], true);
        });
    });
    // Programs that had to start without their databases are looked after once more when those are back.
    $ready = !preg_grep('/^databases/', array_keys($problems));
    $starts = ($state['thawStarts'] ?? 0) + ($ready ? 1 : 0);
    foreach ($snapshot['members'] as $member) $try('programs ' . $member['domain'], static fn() => moveRuntimeStart($member['accounts'][0], moveNotRunning($member), true, true));
    if (!$ready) $done = array_values(preg_grep('/^programs /', $done, PREG_GREP_INVERT));
    $files = [];
    foreach ($snapshot['members'] as $member) $files[moveVhostPath($member['domain'])] = $member['rendered'];
    $try('web server', static fn() => moveNginxFiles($files));
    if (isset($snapshot['templates'])) $try('templates', static fn() => moveSetTemplates($state, $snapshot['templates']));
    foreach ($snapshot['members'] as $member) foreach ($member['cronFiles'] as $name => $content) $try('cron file ' . $name, static fn() => movePutCronFile((string) $name, $content));
    foreach ($there as $account) if ($account['crontab'] !== null) $try('crontab ' . $account['name'], static fn() => moveSetCrontab($account['name'], $account['crontab']));
    $left = $starts < 5 ? $problems : array_filter($problems, static fn(string $what): bool => !str_starts_with($what, 'programs '), ARRAY_FILTER_USE_KEY);
    // The timer goes on with what did not work, slower and slower.
    if ($left) return moveSourceSave($directory, ['error' => reset($left), 'thawDone' => $done, 'thawStarts' => $starts, 'thawNext' => time() + min(300, 10 * 2 ** min(5, $attempt))] + $state);
    foreach ($snapshot['members'] as $member) moveMark($member['domain'], null);
    rename($directory . '/snapshot.json', $directory . '/snapshot-last.json');
    @unlink(PANELAVO_MOVE_NGINX . '/' . $state['id'] . '.pem');
    $now = time();
    // Who had ended the access of the new server gets a closed move, not an open one.
    $open = ($state['access'] ?? true) !== false;
    return moveSourceSave($directory, [
        'state' => $open ? 'granted' : 'closed', 'token' => null, 'error' => $problems ? reset($problems) : ($state['why'] ?? null), 'why' => null, 'forward' => null, 'movedAt' => null, 'settled' => false,
        'expiresAt' => max($now + 86400, min($state['expiresAt'], $now + 7 * 86400)),
    ] + PANELAVO_MOVE_THAW + ($open ? [] : ['closedAt' => $now]) + $state);
}

function movePutCronFile(string $name, string $content): void
{
    if (preg_match('/^[A-Za-z0-9_-]{1,100}$/', $name) !== 1) throw new MoveProblem('A cron file has an unexpected name.');
    $temporary = '/etc/cron.d/.' . $name . '.panelavo-tmp';
    if (file_put_contents($temporary, $content) !== strlen($content) || !chmod($temporary, 0644) || !rename($temporary, '/etc/cron.d/' . $name)) throw new MoveProblem('The cron file ' . $name . ' could not be written.');
}

/** What runs of a stopped website again. */
function moveRunningAgain(array $member): array
{
    clearstatcache(true, moveMarkPath($member['domain']));
    return moveWebsitePrograms($member['ids'], (float) @filemtime(moveMarkPath($member['domain'])) + 1);
}

/** What a program wrote on this server after the last copy would be lost. */
function moveNothingRuns(array $members): void
{
    foreach ($members as $member) foreach (moveRunningAgain($member) as $process) throw moveStartedAgain($process);
}

/** The part of a member's runtime that is not running yet (hand-started programs). */
function moveNotRunning(array $member): array
{
    $runtime = $member['runtime'];
    $running = [];
    foreach (moveProcesses() as $process) if (moveOwnUid($member['ids'], $process['uid'])) $running[] = implode("\0", $process['argv']);
    $runtime['manual'] = array_values(array_filter($runtime['manual'], static fn(array $command): bool => !in_array(implode("\0", $command['argv']), $running, true)));
    return $runtime;
}

// --- Forwarding to the new server ------------------------------------------------------------------

/**
 * The one step that decides the move. Before it, this server owns the website
 * and starts it again when anything goes wrong; after it, the new one does.
 */
function moveForward(string $id, array $input): array
{
    [$directory] = moveSourceState($id);
    $lock = moveLock($directory);
    if (!$lock) throw new MoveProblem('Another step of the move is still running.', 'OPERATION_BUSY');
    [, $state] = moveSourceState($id);
    if ($state['state'] === 'moved') return moveHello($state);
    if ($state['state'] !== 'frozen' || !hash_equals((string) $state['token'], (string) ($input['token'] ?? ''))) throw new MoveProblem('The old server started the website again.', 'MOVE_STATE');
    if (moveLeaseEnded($directory, $state)) throw new MoveProblem('The switch took too long, so the old server keeps the website.', 'MOVE_STATE');
    $address = $input['address'] ?? null;
    $header = (string) ($input['header'] ?? '');
    if (!movePublicAddress($address) || preg_match('/^[0-9a-f]{32}$/', $header) !== 1) throw new MoveProblem('The address of the new server is not valid.');
    $snapshot = moveRead($directory . '/snapshot.json') ?? throw new MoveProblem('The saved state of the website is missing.');
    moveNothingRuns($snapshot['members']);
    $trust = moveForwardTrust($id, $snapshot, []);
    $expected = is_array($input['answers'] ?? null) ? $input['answers'] : [];
    foreach ($snapshot['members'] as $index => $member) {
        $covered = moveCertificateNames((string) file_get_contents(PANELAVO_MOVE_CERTIFICATES . '/' . $member['domain'] . '.crt'));
        foreach (movePublicNames($member['servers']) as $name) {
            if ($name[0] === '*') continue;
            foreach (['https', 'http'] as $scheme) {
                $wanted = (int) ($expected[$index][$scheme . ' ' . $name] ?? 0);
                if ($wanted === 0) continue;
                $check = moveCertificateCovers($covered, $name) && $scheme === 'https' ? ['--no-insecure', '--cacert', $trust] : [];
                $got = moveHttpStatus($scheme . '://' . $name . '/', $name, (string) $address, array_merge($check, ['--header', 'X-Panelavo-Fwd-' . $header . ': 127.0.0.1']));
                if ($got === 0 || intdiv($got, 100) !== intdiv($wanted, 100)) {
                    throw new MoveProblem('From the old server, ' . $scheme . '://' . $name . '/ on the new server ' . ($got === 0 ? 'does not answer' : 'answers ' . $got . ' instead of ' . $wanted) . '. Check the firewall of the new server for ports 80 and 443.');
                }
            }
        }
    }
    $files = [];
    foreach ($snapshot['members'] as $member) $files[moveVhostPath($member['domain'])] = moveForwardVhost($member, (string) $address, $header, $trust);
    // The requests above can take a while.
    moveNothingRuns($snapshot['members']);
    // nginx -t passes before the decision; the reload follows it.
    moveNginxFiles($files, false);
    if (moveLeaseEnded($directory, $state)) {
        moveThawNow($directory, $state);
        throw new MoveProblem('The switch took too long, so the old server keeps the website.', 'MOVE_STATE');
    }
    $snapshot['templates'] = array_column($snapshot['members'], 'template', 'domain');
    moveWrite($directory . '/snapshot.json', $snapshot);
    $state = moveSourceSave($directory, ['state' => 'moved', 'movedAt' => time(), 'presented' => [], 'newAddress' => $address, 'forward' => ['header' => $header, 'files' => array_map(static fn(string $text): string => hash('sha256', $text), $files)], 'expiresAt' => time() + 400 * 86400] + $state);
    foreach ($snapshot['members'] as $member) moveMark($member['domain'], ['id' => $id, 'side' => 'out', 'state' => 'moved']);
    moveLog($directory, 'forward to ' . $address);
    moveNginxReload();
    try {
        // CloudPanel renders this file again when it renews the certificate.
        moveSetTemplates($state, array_combine(array_column($snapshot['members'], 'domain'), array_values($files)));
    } catch (Throwable $error) {
        moveLog($directory, 'template: ' . $error->getMessage());
    }
    return moveHello($state);
}

function moveLeaseEnded(string $directory, array $state): bool
{
    clearstatcache(true, $directory . '/beat');
    $beat = (int) @filemtime($directory . '/beat');
    return time() - $beat > PANELAVO_MOVE_LEASE_SECONDS || time() - (int) $state['frozenAt'] > PANELAVO_MOVE_FREEZE_LIMIT_SECONDS;
}

/** The certificates that may answer for the website on the new server. */
function moveForwardTrust(string $id, array $snapshot, array $extra): string
{
    if (!is_dir(PANELAVO_MOVE_NGINX)) mkdir(PANELAVO_MOVE_NGINX, 0700);
    $path = PANELAVO_MOVE_NGINX . '/' . $id . '.pem';
    $content = rtrim((string) @file_get_contents('/etc/ssl/certs/ca-certificates.crt')) . "\n";
    foreach ($snapshot['members'] as $member) $content .= rtrim((string) @file_get_contents(PANELAVO_MOVE_CERTIFICATES . '/' . $member['domain'] . '.crt')) . "\n";
    foreach ($extra as $pem) $content .= rtrim($pem) . "\n";
    moveWrite($path, $content);
    return $path;
}

/**
 * Whether Nginx can check a certificate with $trust. Unlike curl it needs the
 * certificate of the issuer, which one of a private issuer may lack.
 */
function moveIssuerKnown(string $pem, string $trust): bool
{
    if (!is_executable('/usr/bin/openssl')) return true;
    return moveRun(['/usr/bin/openssl', 'verify', '-no_check_time', '-purpose', 'sslserver', '-CAfile', $trust], 30, ['stdin' => $pem])['code'] === 0;
}

/** $presented: the certificate of the other server when it has another one, and that server's own name of the website. */
function moveForwardVhost(array $member, string $address, string $header, string $trust, ?array $presented = null): string
{
    $certificate = $presented['certificate'] ?? (string) @file_get_contents(PANELAVO_MOVE_CERTIFICATES . '/' . $member['domain'] . '.crt');
    $covered = moveCertificateNames($certificate);
    $names = movePublicNames($member['servers']);
    $text = "# Written by Panelavo: this website moved to " . $address . ".\n";
    $upgrade = 'panelavo_move_' . substr($header, 0, 12) . '_' . substr(hash('sha256', $member['domain']), 0, 8);
    $text .= 'map $http_upgrade $' . $upgrade . " {\n  default upgrade;\n  '' '';\n}\n";
    $fallback = '';
    foreach ([...$names, $presented['name'] ?? ''] as $name) if (preg_match(PANELAVO_MOVE_DOMAIN, $name) === 1 && moveCertificateCovers($covered, $name)) {
        $fallback = $name;
        break;
    }
    // A certificate for none of the names, or of an issuer that is not known (behind a proxy that does not check it), cannot be checked here either.
    $verified = ($fallback !== '' || array_filter($names, static fn(string $name): bool => moveCertificateCovers($covered, $name)) !== []) && moveIssuerKnown($certificate, $trust);
    $root = preg_match('#^[A-Za-z0-9._/-]*$#', $member['root']) === 1 && !str_contains($member['root'], '..') ? '/home/' . $member['accounts'][0]['name'] . '/htdocs/' . trim($member['root'], '/') : '/var/empty';
    return $text . moveVhostServers($member['domain'], $member['servers'], static function (array $server) use ($address, $header, $trust, $upgrade, $covered, $fallback, $verified, $root): string {
        // $ssl_name: the visitor's own name when the certificate has it.
        $all = array_filter($server['names'], static fn(string $name): bool => !moveCertificateCovers($covered, $name)) === [];
        $lines = [
            'client_max_body_size 0;', 'proxy_http_version 1.1;', 'proxy_buffering off;', 'proxy_request_buffering off;', 'proxy_connect_timeout 20s;', 'proxy_read_timeout 3600s;', 'proxy_send_timeout 3600s;',
            'proxy_set_header Host $host;', 'proxy_set_header Upgrade $http_upgrade;', 'proxy_set_header Connection $' . $upgrade . ';', 'proxy_set_header X-Panelavo-Fwd-' . $header . ' $remote_addr;',
            'proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;', 'proxy_set_header X-Forwarded-Proto $scheme;', 'proxy_redirect off;',
            // The name of the secret header is too long for the usual 64.
            'proxy_headers_hash_bucket_size 128;',
        ];
        if ($server['tls']) array_push($lines, 'proxy_ssl_server_name on;', 'proxy_ssl_name ' . ($all || $fallback === '' ? '$host' : $fallback) . ';', 'proxy_ssl_verify ' . ($verified ? 'on' : 'off') . ';', 'proxy_ssl_verify_depth 5;', 'proxy_ssl_trusted_certificate ' . $trust . ';', 'proxy_ssl_protocols TLSv1.2 TLSv1.3;');
        $pass = static fn(string $scheme): string => 'proxy_pass ' . $scheme . '://' . $address . ':' . ($scheme === 'https' ? 443 : 80) . ';';
        // One server block may listen on both ports, so the scheme decides.
        $target = $server['tls'] ? "    set \$panelavo_move http://" . $address . ":80;\n    if (\$scheme = https) {\n      set \$panelavo_move https://" . $address . ":443;\n    }\n    proxy_pass \$panelavo_move;\n" : '    ' . $pass('http') . "\n";
        return '  ' . implode("\n  ", $lines) . "\n"
            . "  location ^~ /.well-known/acme-challenge/ {\n    root " . $root . ";\n    auth_basic off;\n    allow all;\n    try_files \$uri @panelavo_new;\n  }\n"
            // The panel of the new server looks for this header before it asks for a certificate with a name that still leads here.
            . "  location @panelavo_new {\n    add_header X-Panelavo-Moved 1 always;\n" . $target . "  }\n  location / {\n" . $target . "  }\n";
    });
}

/** Stores vhost templates in CloudPanel without rendering them. */
function moveSetTemplates(array $state, array $templates): void
{
    $manager = moveManager();
    foreach (moveSourceSites($manager, $state) as $site) {
        if (isset($templates[$site->getDomainName()])) $site->setVhostTemplate($templates[$site->getDomainName()]);
    }
    $manager->flush();
}

/** A certificate the new server renewed: visitors here get the same one. */
function moveForwardCertificate(string $id, array $input): array
{
    [$directory] = moveSourceState($id);
    $lock = moveLock($directory);
    if (!$lock) throw new MoveProblem('Another step of the move is still running.', 'OPERATION_BUSY');
    [, $state] = moveSourceState($id);
    $domain = (string) ($input['domain'] ?? '');
    $certificate = (string) ($input['certificate'] ?? '');
    $key = (string) ($input['key'] ?? '');
    if (!in_array($domain, array_column($state['members'], 'domain'), true) || strlen($certificate) > 200000 || strlen($key) > 50000
        || preg_match('/^(?:-----BEGIN CERTIFICATE-----[A-Za-z0-9+\/=\s]+-----END CERTIFICATE-----\s*)+$/', $certificate) !== 1
        || !@openssl_x509_check_private_key($certificate, $key)) throw new MoveProblem('The certificate is not valid.');
    $snapshot = moveRead($directory . '/snapshot.json');
    $member = null;
    foreach ($snapshot['members'] ?? [] as $item) if ($item['domain'] === $domain) $member = $item;
    // A part of the old copy that was deleted forwards nobody.
    if (!$member || (moveRead(moveMarkPath($domain))['id'] ?? '') !== $id) return ['saved' => false];
    $path = PANELAVO_MOVE_CERTIFICATES . '/' . $domain;
    $previous = [(string) @file_get_contents($path . '.crt'), (string) @file_get_contents($path . '.key')];
    $presented = [$domain => ['certificate' => $certificate, 'key' => $key, 'name' => (string) ($input['name'] ?? '')]] + ($state['presented'] ?? []);
    $trust = moveForwardTrust($id, $snapshot, array_column($presented, 'certificate'));
    // Visitors of this server get it as well, unless it lacks a name that they use.
    $shown = moveShowsCertificate(movePublicNames($member['servers']), $previous[0], $certificate);
    $vhost = moveVhostPath($domain);
    $text = moveForwardVhost($member, (string) $state['newAddress'], (string) $state['forward']['header'], $trust, $presented[$domain]);
    try {
        if ($shown) moveWriteCertificate($domain, $certificate, $key);
        moveNginxFiles([$vhost => $text]);
    } catch (Throwable $error) {
        if ($shown) {
            moveWriteCertificate($domain, ...$previous);
            moveNginxReload();
        }
        throw $error;
    }
    moveSourceSave($directory, ['presented' => $presented, 'forward' => ['header' => $state['forward']['header'], 'files' => [$vhost => hash('sha256', $text)] + $state['forward']['files']]] + $state);
    return ['saved' => true];
}

function moveWriteCertificate(string $domain, string $certificate, string $key): void
{
    $path = PANELAVO_MOVE_CERTIFICATES . '/' . $domain;
    file_put_contents($path . '.crt', rtrim($certificate) . "\n");
    file_put_contents($path . '.key', rtrim($key) . "\n");
    chmod($path . '.key', 0600);
}

/** A certificate of the new server that was not shown here takes the place of one that has expired since. */
function moveKeepCertificates(string $directory, array $state): void
{
    foreach ($state['presented'] ?? [] as $domain => $presented) {
        $current = (string) @file_get_contents(PANELAVO_MOVE_CERTIFICATES . '/' . $domain . '.crt');
        if (!moveCertificateExpired($current) || moveCertificateExpired($presented['certificate']) || !is_file(moveMarkPath($domain))) continue;
        foreach (moveRead($directory . '/snapshot.json')['members'] ?? [] as $member) {
            if ($member['domain'] !== $domain || !moveShowsCertificate(movePublicNames($member['servers']), $current, $presented['certificate'])) continue;
            moveWriteCertificate($domain, $presented['certificate'], $presented['key']);
            moveNginxReload();
            moveLog($directory, 'certificate of ' . $domain . ' replaced');
        }
    }
}

/** Whether visitors who use $names lose nothing when $new takes the place of the certificate $old. */
function moveShowsCertificate(array $names, string $old, string $new): bool
{
    $covered = static fn(string $pem): array => array_filter($names, static fn(string $name): bool => moveCertificateCovers(moveCertificateNames($pem), $name));
    return $covered($new) && (moveCertificateExpired($old) || !array_diff($covered($old), $covered($new)));
}

/**
 * Starts the old copy after the website had moved. The new server asks for it
 * once its own copy has stopped. With $later a Super Admin of this server
 * confirmed that the new copy is off, and the timer does the work.
 */
function moveReturn(string $id, bool $later = false): array
{
    [$directory] = moveSourceState($id);
    $lock = moveLock($directory);
    if (!$lock) throw new MoveProblem('Another step of the move is still running.', 'OPERATION_BUSY');
    [, $state] = moveSourceState($id);
    if ($state['state'] === 'granted') return moveHello($state);
    if (!in_array($state['state'], ['moved', 'frozen', 'thawing', 'returning'], true)) throw new MoveProblem('There is nothing to start again (' . $state['state'] . ').', 'MOVE_STATE');
    if (!moveReturnable($state)) throw new MoveProblem('The old copy of ' . $state['members'][0]['domain'] . ' was deleted, so it cannot start again.', 'MOVE_STATE');
    moveLog($directory, $later ? 'return, confirmed here' : 'return, asked by the new server');
    $state = moveSourceSave($directory, ['state' => 'returning', 'thawAttempt' => 0, 'thawStarts' => 0, 'thawNext' => 0, 'settled' => false] + $state);
    if (!$later) return moveHello(moveThawNow($directory, $state));
    fclose($lock);
    moveRun(['/usr/bin/systemctl', 'start', '--no-block', 'panelavo-move-tend.service'], 15);
    return moveHello($state);
}

// --- The timer on the old server ----------------------------------------------------------------------

function moveTendSource(string $file): void
{
    $directory = dirname($file);
    $lock = moveLock($directory, false);
    if (!$lock) return;
    $state = moveRead($file);
    if (!$state) return;
    $id = $state['id'];
    switch ($state['state']) {
        case 'granted':
        case 'deleted':
            if ($state['expiresAt'] < time()) {
                fclose($lock);
                moveSourceClose($id);
            }
            return;
        case 'freezing':
        case 'thawing':
        case 'returning':
            // The lock is free, so whoever did this is gone.
            if (($state['thawNext'] ?? 0) <= time()) moveThawNow($directory, $state);
            return;
        case 'frozen':
            if (moveLeaseEnded($directory, $state)) {
                moveLog($directory, 'the new server is silent');
                moveThawNow($directory, ['why' => 'The new server stopped answering during the switch, so the website was started here again.'] + $state);
            } else {
                try {
                    moveNothingRuns((moveRead($directory . '/snapshot.json') ?? [])['members'] ?? []);
                } catch (MoveProblem $error) {
                    moveLog($directory, $error->getMessage());
                    moveThawNow($directory, ['why' => $error->getMessage() . ' The switch was undone, because its changes would be lost.'] + $state);
                }
            }
            return;
        case 'moved':
            moveKeepStopped($directory, $state);
            moveKeepCertificates($directory, $state);
            moveKeepForwarding($directory, $state);
    }
}

/** Stops programs of the website that something else started again. */
function moveKeepStopped(string $directory, array $state): void
{
    $snapshot = moveRead($directory . '/snapshot.json');
    foreach ($snapshot['members'] ?? [] as $member) {
        if (!is_file(moveMarkPath($member['domain']))) continue;
        $left = moveRunningAgain($member);
        if (!$left) continue;
        moveLog($directory, 'running again: ' . implode(', ', array_map(static fn(array $process): string => moveCommandLabel($process['argv'] ?: [$process['name']]), array_slice($left, 0, 5))));
        foreach ($member['runtime']['services'] as $service) {
            if ($service['source'] === 'supervisor') moveRun(['/usr/bin/supervisorctl', 'stop', $service['program'] . ':*', $service['program']], 60);
            else moveRun(['/usr/bin/systemctl', 'stop', '--', $service['name']], 90);
        }
        moveRun(['/usr/bin/loginctl', 'disable-linger', $member['accounts'][0]['name']], 30);
        moveRun(['/usr/bin/systemctl', 'stop', 'user@' . $member['accounts'][0]['uid'] . '.service'], 120);
        try {
            moveKillProcesses($member['ids'], (float) @filemtime(moveMarkPath($member['domain'])) + 1);
        } catch (MoveProblem $error) {
            moveLog($directory, $error->getMessage());
        }
    }
}

/** Puts the forwarding back when something rendered the old website again. */
function moveKeepForwarding(string $directory, array $state): void
{
    $snapshot = moveRead($directory . '/snapshot.json');
    if (!$snapshot || !isset($state['forward']['files'])) return;
    $files = [];
    foreach ($snapshot['members'] as $member) {
        if (!is_file(moveMarkPath($member['domain']))) continue;
        $path = moveVhostPath($member['domain']);
        if (hash('sha256', (string) @file_get_contents($path)) !== ($state['forward']['files'][$path] ?? '')) {
            $files[$path] = moveForwardVhost($member, (string) $state['newAddress'], (string) $state['forward']['header'], PANELAVO_MOVE_NGINX . '/' . $state['id'] . '.pem', $state['presented'][$member['domain']] ?? null);
        }
    }
    if (!$files) return;
    moveNginxFiles($files);
    moveWrite($directory . '/state.json', ['forward' => ['header' => $state['forward']['header'], 'files' => array_map(static fn(string $text): string => hash('sha256', $text), $files) + $state['forward']['files']]] + $state);
    moveLog($directory, 'forwarding restored');
}
