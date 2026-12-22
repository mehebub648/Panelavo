<?php

declare(strict_types=1);

// What the old server says about a website is not trusted: root of the new
// server uses only the values that pass here, in the exact form they have here.

use App\Entity\Site;

function moveRefuse(string $what): never
{
    throw new MoveProblem('The old server sent a value that cannot be used: ' . $what . '.', 'MOVE_REFUSED');
}

function moveText(mixed $value, string $pattern, int $limit, string $what): string
{
    if (!is_string($value) || strlen($value) > $limit || preg_match($pattern, $value) !== 1) moveRefuse($what);
    return $value;
}

function moveNumber(mixed $value, int $from, int $to, string $what): int
{
    if (!is_int($value) || $value < $from || $value > $to) moveRefuse($what);
    return $value;
}

/** A list of at most $limit items, each passed through $check. */
function moveList(mixed $value, int $limit, string $what, callable $check): array
{
    if ($value === null) return [];
    if (!is_array($value) || !array_is_list($value) || count($value) > $limit) moveRefuse($what);
    return array_map($check, $value);
}

const PANELAVO_MOVE_DOMAIN = '/^(?=.{1,253}$)[a-z0-9-]+(\.[a-z0-9-]+)+$/D';
const PANELAVO_MOVE_LOGIN = '/^[A-Za-z_][A-Za-z0-9._-]{1,31}$/D';
const PANELAVO_MOVE_LINES = '/^[^\x00]*$/sD';
const PANELAVO_MOVE_LINE = '/^[^\x00-\x1f\x7f]*$/D';
const PANELAVO_MOVE_PEM = '/^(?:\s*-----BEGIN [A-Z ]+-----[A-Za-z0-9+\/=\s]+-----END [A-Z ]+-----\s*)+$/D';
const PANELAVO_MOVE_SCHEMA = '/^[A-Za-z0-9_$-]{1,64}$/D';

function moveCheckManifest(array $manifest): array
{
    if (($manifest['version'] ?? null) !== PANELAVO_MOVE_VERSION) throw new MoveProblem('The two servers run different Panelavo versions. Update both, then try again.', 'MOVE_VERSION');
    $members = moveList($manifest['members'] ?? null, 10, 'websites', 'moveCheckMember');
    if (!$members) moveRefuse('websites');
    $users = array_map(static fn(array $member): string => $member['accounts'][0]['name'], $members);
    if (count(array_unique($users)) !== count($users)) moveRefuse('websites sharing an account');
    $spaces = moveList($manifest['spaces'] ?? null, 60, 'folders', static function (mixed $space) use ($members): array {
        $member = moveNumber($space['member'] ?? null, 0, count($members) - 1, 'folders');
        $account = $members[$member]['accounts'][$space['account'] ?? -1] ?? moveRefuse('folders');
        if ($space['home'] !== '/home/' . $account['name']) moveRefuse('folders');
        return [
            'member' => $member, 'account' => (int) $space['account'], 'home' => $space['home'],
            'files' => moveNumber($space['scan']['files'] ?? null, 0, PHP_INT_MAX, 'file count'),
            'size' => moveNumber($space['scan']['size'] ?? null, 0, PHP_INT_MAX, 'file size'),
            'bytes' => moveNumber($space['scan']['bytes'] ?? null, 0, PHP_INT_MAX, 'file size'),
            'foreignBytes' => moveNumber($space['scan']['foreignBytes'] ?? 0, 0, PHP_INT_MAX, 'file size'),
            'exclude' => moveCheckExclude($space['scan']['exclude'] ?? [], $space['mounts']['skip'] ?? []),
            'skip' => moveCheckExclude([], $space['mounts']['skip'] ?? []),
        ];
    });
    if (count($spaces) < count($members)) moveRefuse('folders');
    $databases = moveList($manifest['databases'] ?? null, 200, 'databases', static fn(mixed $database): array => [
        'name' => moveText($database['name'] ?? null, PANELAVO_MOVE_SCHEMA, 64, 'database name'),
        'member' => moveNumber($database['member'] ?? null, 0, count($members) - 1, 'database'),
        'charset' => moveText($database['charset'] ?? null, '/^[A-Za-z0-9_]+$/D', 64, 'database character set'),
        'collation' => moveText($database['collation'] ?? null, '/^[A-Za-z0-9_]+$/D', 64, 'database collation'),
        'version' => moveText($database['version'] ?? null, PANELAVO_MOVE_LINE, 100, 'database version'),
        'mariaDb' => ($database['mariaDb'] ?? false) === true,
        'tables' => moveNumber($database['tables'] ?? null, 0, 1000000, 'tables'),
        'bytes' => moveNumber($database['bytes'] ?? null, 0, PHP_INT_MAX, 'database size'),
        'users' => moveList($database['users'] ?? null, 100, 'database users', static fn(mixed $user): array => [
            'name' => moveText($user['name'] ?? null, '/^[A-Za-z0-9_.$-]{1,32}$/D', 32, 'database user'),
            'permissions' => in_array($user['permissions'] ?? '', ['rw', 'ro'], true) ? $user['permissions'] : moveRefuse('database permissions'),
            'password' => moveText($user['password'] ?? null, PANELAVO_MOVE_LINES, 500, 'database password'),
            'gateway' => ($user['gateway'] ?? false) === true,
        ]),
        'gateway' => is_array($database['gateway'] ?? null) ? [
            'label' => moveText($database['gateway']['label'] ?? null, '/^[a-z0-9-]{1,63}$/D', 63, 'database address'),
            'hostname' => moveText($database['gateway']['hostname'] ?? null, PANELAVO_MOVE_DOMAIN, 253, 'database address'),
            'port' => moveNumber($database['gateway']['port'] ?? null, 1, 65535, 'database port'),
            'permissions' => in_array($database['gateway']['permissions'] ?? '', ['rw', 'ro'], true) ? $database['gateway']['permissions'] : 'ro',
            'accessMode' => ($database['gateway']['accessMode'] ?? '') === 'internet' ? 'internet' : 'allowlist',
            'allowlist' => moveList($database['gateway']['allowlist'] ?? [], 200, 'allowed addresses', static fn(mixed $address): string => moveText($address, '/^[0-9a-fA-F.:\/]{2,50}$/D', 50, 'allowed address')),
        ] : null,
    ]);
    $schemas = array_column($databases, 'name');
    if (count(array_unique(array_map('strtolower', $schemas))) !== count($schemas) || array_intersect(array_map('strtolower', $schemas), ['mysql', 'sys', 'information_schema', 'performance_schema', 'proxysql'])) moveRefuse('database names');
    return [
        'host' => moveCheckHost(is_array($manifest['host'] ?? null) ? $manifest['host'] : []),
        'members' => $members, 'spaces' => $spaces, 'databases' => $databases,
        'databaseAccounts' => moveList($manifest['databaseAccounts'] ?? null, 500, 'database accounts', static function (mixed $account) use ($schemas): array {
            $grants = [];
            foreach ((array) ($account['grants'] ?? []) as $schema => $privileges) {
                if (!in_array((string) $schema, $schemas, true) || !is_array($privileges) || array_diff($privileges, PANELAVO_MOVE_PRIVILEGES)) moveRefuse('database rights');
                $grants[(string) $schema] = array_values($privileges);
            }
            return [
                'user' => moveText($account['user'] ?? null, '/^[A-Za-z0-9_.$-]{1,32}$/D', 32, 'database user'),
                'host' => moveText($account['host'] ?? null, '/^[A-Za-z0-9_.%:\/-]{1,255}$/D', 255, 'database user host'),
                'plugin' => moveText($account['plugin'] ?? null, '/^[a-z0-9_]{0,64}$/D', 64, 'database sign-in'),
                'secret' => moveText($account['secret'] ?? null, '/^[*A-Fa-f0-9]{0,400}$/D', 400, 'database sign-in'),
                'grants' => $grants,
            ];
        }),
        'panelUsers' => moveList($manifest['panelUsers'] ?? null, 500, 'panel users', static fn(mixed $user): array => [
            'userName' => moveText($user['userName'] ?? null, '/^[A-Za-z0-9._-]{2,64}$/D', 64, 'panel user'),
            'firstName' => moveText($user['firstName'] ?? null, PANELAVO_MOVE_LINE, 64, 'panel user name'),
            'lastName' => moveText($user['lastName'] ?? null, PANELAVO_MOVE_LINE, 64, 'panel user name'),
            'email' => filter_var($user['email'] ?? null, FILTER_VALIDATE_EMAIL) ?: moveRefuse('panel user email'),
            'password' => moveText($user['password'] ?? null, '/^\$(?:2[aby]|argon2i|argon2id)\$[A-Za-z0-9.\/$=,+]{20,250}$/D', 260, 'panel user password'),
            'timezone' => moveText($user['timezone'] ?? null, '/^[A-Za-z0-9_+\/-]{1,64}$/D', 64, 'time zone'),
            'status' => ($user['status'] ?? false) === true,
            'mfa' => ($user['mfa'] ?? false) === true,
            'mfaSecret' => moveText((string) ($user['mfaSecret'] ?? ''), '/^[A-Za-z0-9+\/=:._-]*$/D', 1000, 'panel user sign-in'),
            'members' => moveList($user['members'] ?? null, 10, 'panel user websites', static fn(mixed $member): int => moveNumber($member, 0, count($members) - 1, 'panel user websites')),
        ]),
        'redis' => moveCheckRedis($manifest['redis'] ?? []),
        'blockers' => moveCheckNotes($manifest['blockers'] ?? null),
        'notices' => moveCheckNotes($manifest['notices'] ?? null),
    ];
}

function moveCheckNotes(mixed $notes): array
{
    return moveList($notes, 300, 'notes', static fn(mixed $note): array => [
        'code' => moveText($note['code'] ?? null, '/^[a-z-]{1,40}$/D', 40, 'note'),
        'message' => substr((string) preg_replace('/[\x00-\x1f\x7f]+/', ' ', (string) ($note['message'] ?? '')), 0, 600),
        'ask' => ($note['ask'] ?? false) === true,
    ]);
}

function moveCheckRedis(mixed $databases): array
{
    $checked = [];
    foreach (is_array($databases) ? $databases : [] as $number => $keys) $checked[moveNumber($number, 0, 1023, 'Redis database')] = moveNumber($keys, 0, PHP_INT_MAX, 'Redis keys');
    return $checked;
}

/** Relative paths rsync leaves out, still base64 encoded. */
function moveCheckExclude(mixed $paths, mixed $folders): array
{
    $check = static function (string $path): string {
        if ($path === '' || $path[0] === '/' || str_contains($path, "\0") || preg_match('#(?:^|/)\.\.?(?:/|$)#', $path) === 1) moveRefuse('left out folders');
        return base64_encode($path);
    };
    return array_merge(
        moveList($paths, 100000, 'left out files', static fn(mixed $path): string => $check((string) base64_decode((string) $path, true))),
        moveList($folders, 1000, 'left out folders', static fn(mixed $path): string => $check((string) $path)),
    );
}

function moveCheckHost(array $host): array
{
    $text = static fn(string $key): string => substr((string) preg_replace('/[^\x20-\x7e]/', '', is_string($host[$key] ?? null) ? $host[$key] : ''), 0, 100);
    $modules = [];
    foreach (is_array($host['php'] ?? null) ? $host['php'] : [] as $version => $names) {
        $modules[moveText((string) $version, '/^\d\.\d$/D', 3, 'PHP version')] = moveList($names, 500, 'PHP modules', static fn(mixed $name): string => moveText($name, '/^[a-z][a-z0-9_ ]*$/D', 64, 'PHP module'));
    }
    return [
        'os' => $text('os'), 'osVersion' => $text('osVersion'), 'osName' => $text('osName'), 'architecture' => $text('architecture'), 'glibc' => $text('glibc'),
        'timezone' => $text('timezone'), 'docker' => $text('docker'), 'maxMapCount' => (int) ($host['maxMapCount'] ?? 0), 'php' => $modules,
        'packages' => moveList($host['packages'] ?? null, 5000, 'programs', static fn(mixed $name): string => moveText($name, '/^[a-z0-9][a-z0-9+.:-]*$/D', 100, 'program')),
    ];
}

function moveCheckMember(mixed $member): array
{
    if (!is_array($member) || !is_array($member['site'] ?? null)) moveRefuse('website');
    $site = $member['site'];
    $domain = moveText($site['domain'] ?? null, PANELAVO_MOVE_DOMAIN, 253, 'website address');
    $types = [Site::TYPE_PHP, Site::TYPE_NODEJS, Site::TYPE_STATIC, Site::TYPE_PYTHON, Site::TYPE_REVERSE_PROXY];
    $user = moveText($site['user'] ?? null, PANELAVO_MOVE_LOGIN, 32, 'website account');
    $folder = static fn(mixed $value, string $what): string => preg_match('#(?:^|/)\.\.?(?:/|$)#', moveText($value, '#^[A-Za-z0-9._/-]{0,255}$#D', 255, $what)) === 1 ? moveRefuse($what) : trim($value, '/');
    $flag = static fn(string $key): bool => ($site[$key] ?? false) === true;
    $limit = '/^-?[0-9]{1,12}[KMGkmg]?$/D';
    $php = $site['php'] ?? null;
    $pool = [];
    foreach (is_array($php['pool'] ?? null) ? $php['pool'] : [] as $name => $value) {
        if (!is_string($value) || !in_array($name, PANELAVO_MOVE_POOL_NAMES, true) || preg_match('/^[a-z0-9]{1,12}$/D', $value) !== 1) moveRefuse('PHP limits');
        // More processes than any website needs would use up the memory of this server.
        $pool[$name] = in_array($name, ['pm.max_children', 'pm.start_servers', 'pm.min_spare_servers', 'pm.max_spare_servers'], true) ? (string) min(500, (int) $value) : $value;
    }
    $url = $site['reverseProxyUrl'] ?? null;
    if ($url !== null && (!is_string($url) || strlen($url) > 2048 || preg_match('#^https?://[A-Za-z0-9.\[\]:_-]+(?:/[A-Za-z0-9._~%/?&=+-]*)?$#D', $url) !== 1)) moveRefuse('reverse proxy address');
    $accounts = moveList($member['accounts'] ?? null, 50, 'accounts', static fn(mixed $account): array => [
        'name' => moveText($account['name'] ?? null, PANELAVO_MOVE_LOGIN, 32, 'account'),
        'uid' => moveNumber($account['uid'] ?? null, 1000, 65533, 'account number'),
        'gid' => moveNumber($account['gid'] ?? null, 1000, 65533, 'account number'),
        'gecos' => moveText($account['gecos'] ?? null, '/^[^\x00-\x1f\x7f:]*$/D', 200, 'account name'),
        'home' => moveText($account['home'] ?? null, '#^/[A-Za-z0-9._/-]{1,255}$#D', 256, 'account folder'),
        'kind' => in_array($account['kind'] ?? '', ['main', 'ssh', 'ftp'], true) ? $account['kind'] : moveRefuse('account kind'),
        // Anything that is not a plain hash becomes "no password sign-in".
        'hash' => is_string($account['hash'] ?? null) && preg_match('#^\$(?:y|gy|7|6|5|2[abxy]?)\$[./A-Za-z0-9$,=]{8,300}$#D', $account['hash']) === 1 ? $account['hash'] : '!',
        'crontab' => ($account['crontab'] ?? null) === null ? null : moveText($account['crontab'], PANELAVO_MOVE_LINES, 500000, 'crontab'),
    ]);
    if (!$accounts || $accounts[0]['kind'] !== 'main' || $accounts[0]['name'] !== $user || count(array_unique(array_column($accounts, 'name'))) !== count($accounts)) moveRefuse('accounts');
    foreach (array_slice($accounts, 1) as $account) if ($account['kind'] === 'main' || preg_match('#(?:^|/)\.\.?(?:/|$)#', $account['home']) === 1) moveRefuse('accounts');
    $rendered = moveNginxFolders(moveText($site['rendered'] ?? null, PANELAVO_MOVE_LINES, 1000000, 'web server configuration'), $domain);
    $servers = movePublicServers(moveNginxParse($rendered));
    return [
        'site' => [
            'domain' => $domain, 'user' => $user, 'type' => in_array($site['type'] ?? '', $types, true) ? $site['type'] : moveRefuse('website type'),
            'root' => $folder($site['root'] ?? null, 'website folder'),
            'template' => moveNginxFolders(moveText($site['template'] ?? null, PANELAVO_MOVE_LINES, 1000000, 'web server configuration'), $domain), 'rendered' => $rendered,
            'application' => $site['application'] === null ? null : moveText($site['application'] ?? null, '/^[A-Za-z0-9 ._-]{0,100}$/D', 100, 'application name'),
            'reverseProxyUrl' => $url, 'cloudflareOnly' => $flag('cloudflareOnly'), 'pageSpeed' => $flag('pageSpeed'), 'varnish' => $flag('varnish'),
            'pageSpeedSettings' => ($site['pageSpeedSettings'] ?? null) === null ? null : moveText($site['pageSpeedSettings'], PANELAVO_MOVE_LINES, 100000, 'PageSpeed settings'),
            'sshKeys' => ($site['sshKeys'] ?? null) === null ? null : moveText($site['sshKeys'], PANELAVO_MOVE_LINES, 200000, 'SSH keys'),
            'php' => $php === null ? null : [
                'version' => moveText($php['version'] ?? null, '/^\d\.\d$/D', 3, 'PHP version'), 'port' => moveNumber($php['port'] ?? null, 1, 65535, 'PHP port'),
                'memoryLimit' => moveText($php['memoryLimit'] ?? null, $limit, 14, 'PHP limit'), 'maxExecutionTime' => moveText($php['maxExecutionTime'] ?? null, $limit, 14, 'PHP limit'),
                'maxInputTime' => moveText($php['maxInputTime'] ?? null, $limit, 14, 'PHP limit'), 'maxInputVars' => moveText($php['maxInputVars'] ?? null, $limit, 14, 'PHP limit'),
                'postMaxSize' => moveText($php['postMaxSize'] ?? null, $limit, 14, 'PHP limit'), 'uploadMaxFileSize' => moveText($php['uploadMaxFileSize'] ?? null, $limit, 14, 'PHP limit'),
                // CloudPanel puts these between quotes in the web server configuration.
                'additional' => moveText($php['additional'] ?? null, '/^[^\x00-\x08\x0b\x0c\x0e-\x1f"]*(?<!\\\\)$/D', 50000, 'PHP settings'), 'pool' => $pool,
            ],
            'node' => ($site['node'] ?? null) === null ? null : ['version' => moveText($site['node']['version'] ?? null, '/^\d{1,3}$/D', 3, 'Node.js version'), 'port' => moveNumber($site['node']['port'] ?? null, 1, 65535, 'app port')],
            'python' => ($site['python'] ?? null) === null ? null : ['version' => moveText($site['python']['version'] ?? null, '/^\d\.\d{1,2}$/D', 5, 'Python version'), 'port' => moveNumber($site['python']['port'] ?? null, 1, 65535, 'app port')],
            'certificates' => array_values(array_filter(moveList($site['certificates'] ?? null, 200, 'certificates', 'moveCheckCertificate'))),
            'basicAuth' => ($site['basicAuth'] ?? null) === null ? null : [
                'active' => ($site['basicAuth']['active'] ?? false) === true,
                'user' => moveText($site['basicAuth']['user'] ?? null, '/^[^\x00-\x1f\x7f:]*$/D', 100, 'access name'),
                'password' => moveText($site['basicAuth']['password'] ?? null, PANELAVO_MOVE_LINE, 500, 'access password'),
                'whitelist' => ($site['basicAuth']['whitelist'] ?? null) === null ? null : moveText($site['basicAuth']['whitelist'], '/^[0-9A-Fa-f.:\/,;\s]*$/D', 20000, 'allowed addresses'),
            ],
            'blockedIps' => moveList($site['blockedIps'] ?? null, 20000, 'blocked addresses', static fn(mixed $address): string => moveText($address, '/^[0-9A-Fa-f.:\/]{2,50}$/D', 50, 'blocked address')),
            'blockedBots' => moveList($site['blockedBots'] ?? null, 5000, 'blocked bots', static fn(mixed $name): string => moveText($name, '/^[A-Za-z0-9 ._\/+:!-]{1,200}$/D', 200, 'blocked bot')),
            'cron' => moveList($site['cron'] ?? null, 1000, 'cron jobs', static function (mixed $job): array {
                $field = '#^[0-9A-Za-z*,/-]{1,64}$#D';
                return [
                    'minute' => moveText($job['minute'] ?? null, $field, 64, 'cron job'), 'hour' => moveText($job['hour'] ?? null, $field, 64, 'cron job'), 'day' => moveText($job['day'] ?? null, $field, 64, 'cron job'),
                    'month' => moveText($job['month'] ?? null, $field, 64, 'cron job'), 'weekday' => moveText($job['weekday'] ?? null, $field, 64, 'cron job'), 'command' => moveText($job['command'] ?? null, '/^[^\x00-\x08\x0a-\x1f\x7f]+$/D', 10000, 'cron job'),
                ];
            }),
            'sshKeysOf' => array_column(moveList($site['sshUsers'] ?? null, 50, 'SSH users', static fn(mixed $item): array => [
                'name' => moveText($item['name'] ?? null, PANELAVO_MOVE_LOGIN, 32, 'SSH user'), 'keys' => ($item['keys'] ?? null) === null ? '' : moveText($item['keys'], PANELAVO_MOVE_LINES, 200000, 'SSH keys'),
            ]), 'keys', 'name'),
        ],
        'accounts' => $accounts, 'servers' => $servers, 'names' => movePublicNames($servers),
        'applicationRoot' => $folder($member['applicationRoot'] ?? null, 'application folder'),
        'socketGrant' => ($member['socketGrant'] ?? false) === true,
        'containerIds' => is_array($member['subUid'] ?? null) && is_array($member['subGid'] ?? null),
        'runtime' => moveCheckRuntime($member['runtime'] ?? null, $user),
        'cronFiles' => moveCheckCronFiles($member['cronFiles'] ?? [], $user),
    ];
}

/** A usable certificate, or null for an old broken one that Nginx does not serve. */
function moveCheckCertificate(mixed $certificate): ?array
{
    $served = ($certificate['served'] ?? false) === true;
    $valid = is_string($certificate['certificate'] ?? null) && is_string($certificate['key'] ?? null) && strlen($certificate['certificate']) <= 200000 && strlen($certificate['key']) <= 50000
        && preg_match(PANELAVO_MOVE_PEM, $certificate['certificate']) === 1 && preg_match(PANELAVO_MOVE_PEM, $certificate['key']) === 1
        && @openssl_x509_check_private_key($certificate['certificate'], $certificate['key']);
    // Without the served one the old server reports a blocker, which explains it.
    if (!$valid) return null;
    [$pem, $key] = [$certificate['certificate'], $certificate['key']];
    $optional = static fn(string $name): ?string => !is_string($certificate[$name] ?? null) || strlen($certificate[$name]) > 200000 || preg_match(PANELAVO_MOVE_PEM, $certificate[$name]) !== 1 ? null : $certificate[$name];
    return [
        'type' => moveText($certificate['type'] ?? null, '/^\d{1,2}$/D', 2, 'certificate type'), 'uid' => moveText($certificate['uid'] ?? null, '/^[A-Za-z0-9._-]{0,100}$/D', 100, 'certificate number'),
        'default' => ($certificate['default'] ?? false) === true, 'served' => $served,
        'expiresAt' => (int) (openssl_x509_parse($pem)['validTo_time_t'] ?? 0), 'key' => $key, 'certificate' => $pem, 'chain' => $optional('chain'), 'csr' => $optional('csr'),
    ];
}

/**
 * Nginx makes and owns its folders as root, so none may lie where a website
 * could replace it with a link: those for unfinished uploads and answers are
 * left out, and a cache starts empty in a folder of Nginx.
 */
function moveNginxFolders(string $text, string $domain): string
{
    $text = (string) preg_replace('/^[ \t]*(?:client_body|proxy|fastcgi|uwsgi|scgi)_temp_path[ \t][^;{}\n]*;[ \t]*\r?\n/m', '', $text);
    return (string) preg_replace_callback(
        '/^([ \t]*(?:proxy|fastcgi|uwsgi|scgi)_cache_path[ \t]+)([^\s;{}"\'\\\\]+)/m',
        static fn(array $match): string => $match[1] . PANELAVO_MOVE_CACHES . '/' . substr(hash('sha256', $domain . "\n" . rtrim($match[2], '/')), 0, 16),
        $text,
    );
}

/** Jobs of /etc/cron.d that all run as the website's own account. */
function moveCheckCronFiles(mixed $files, string $user): array
{
    $checked = [];
    foreach (is_array($files) ? $files : [] as $name => $content) {
        moveText((string) $name, '/^[A-Za-z0-9_-]{1,100}$/D', 100, 'cron file');
        $lines = [];
        foreach (preg_split('/\r\n|\n|\r/', moveText($content, PANELAVO_MOVE_LINES, 500000, 'cron file')) ?: [] as $line) {
            $line = trim($line, " \t");
            if ($line === '' || $line[0] === '#') continue;
            // cron ends a field only at a blank, so another separator would move the column with the account.
            if (preg_match('/[\x00-\x08\x0b-\x1f\x7f]/', $line) === 1) moveRefuse('cron file ' . $name);
            if (preg_match('/^[A-Za-z_][A-Za-z0-9_]*[ \t]*=/', $line) === 1) $lines[] = ['set', $line];
            elseif (preg_match('/^(@[a-z]+|(?:[0-9A-Za-z*,\/-]+[ \t]+){4}[0-9A-Za-z*,\/-]+)[ \t]+([^ \t]+)[ \t]+(.+)$/D', $line, $match) === 1 && $match[2] === $user) $lines[] = ['job', (string) preg_replace('/[ \t]+/', ' ', $match[1]), $match[3]];
            else moveRefuse('cron file ' . $name);
        }
        $checked[$name] = $lines;
    }
    if (count($checked) > 100) moveRefuse('cron files');
    return $checked;
}

function moveCheckRuntime(mixed $runtime, string $user): array
{
    if (!is_array($runtime)) moveRefuse('running programs');
    $home = '/home/' . $user;
    $unit = '/^[A-Za-z0-9_.:@\\\\-]{1,200}\.(?:service|timer)$/D';
    $pairs = static fn(mixed $value): array => moveList($value, 500, 'service', static fn(mixed $pair): array => [moveText($pair[0] ?? null, '/^[A-Za-z]{1,40}$/D', 40, 'service'), moveText($pair[1] ?? null, PANELAVO_MOVE_LINE, 4000, 'service')]);
    $docker = $runtime['docker'] ?? null;
    return [
        'linger' => ($runtime['linger'] ?? false) === true,
        'docker' => !is_array($docker) ? null : [
            'stopped' => ($docker['stopped'] ?? false) === true, 'version' => substr((string) preg_replace('/[^0-9A-Za-z.+~-]/', '', (string) ($docker['version'] ?? '')), 0, 40), 'driver' => substr((string) preg_replace('/[^a-z0-9.-]/', '', (string) ($docker['driver'] ?? '')), 0, 40),
            'containers' => moveList($docker['containers'] ?? null, 1000, 'containers', static fn(mixed $container): array => [
                'id' => moveText($container['id'] ?? null, '/^[0-9a-f]{64}$/D', 64, 'container'), 'name' => moveText($container['name'] ?? null, '/^[A-Za-z0-9_.-]{1,200}$/D', 200, 'container'),
                'running' => ($container['running'] ?? false) === true, 'restarting' => ($container['restarting'] ?? false) === true, 'health' => in_array($container['health'] ?? '', ['healthy', 'unhealthy', 'starting'], true) ? $container['health'] : '',
            ]),
        ],
        'userUnits' => moveList($runtime['userUnits'] ?? null, 200, 'background services', static fn(mixed $name): string => moveText($name, $unit, 220, 'background service')),
        'pm2' => !is_array($runtime['pm2'] ?? null) ? null : [
            'home' => ($runtime['pm2']['home'] ?? '') === '' ? '' : moveText($runtime['pm2']['home'], '#^' . preg_quote($home, '#') . '/[A-Za-z0-9._/-]+$#D', 300, 'PM2 folder'),
            'apps' => moveList($runtime['pm2']['apps'] ?? null, 500, 'PM2 programs', static fn(mixed $app): array => ['name' => moveText($app['name'] ?? null, PANELAVO_MOVE_LINE, 200, 'PM2 program'), 'online' => ($app['online'] ?? false) === true]),
        ],
        'services' => moveList($runtime['services'] ?? null, 200, 'services', static fn(mixed $service): array => [
            'name' => moveText($service['name'] ?? null, '/^[A-Za-z0-9_.:@-]{1,200}\.service$/D', 220, 'service'),
            'source' => 'systemd', 'supervisor' => ($service['source'] ?? '') === 'supervisor',
            'unit' => $pairs($service['unit'] ?? null), 'service' => $pairs($service['service'] ?? null), 'timer' => $pairs($service['timer'] ?? null),
            'problems' => moveList($service['problems'] ?? null, 200, 'service', static fn(mixed $problem): string => moveText($problem, PANELAVO_MOVE_LINE, 200, 'service')),
            'active' => ($service['active'] ?? false) === true, 'enabled' => ($service['enabled'] ?? false) === true,
            'timerState' => ['active' => ($service['timerState']['active'] ?? false) === true, 'enabled' => ($service['timerState']['enabled'] ?? false) === true],
        ]),
        'manual' => moveList($runtime['manual'] ?? null, 200, 'programs', static function (mixed $command): array {
            $environment = [];
            foreach ((array) ($command['environment'] ?? []) as $name => $value) {
                if (preg_match('/^[A-Za-z_][A-Za-z0-9_]*$/D', (string) $name) === 1 && is_string($value) && !str_contains($value, "\0")) $environment[$name] = $value;
            }
            $path = static fn(string $key): string => is_string($command[$key] ?? null) && !str_contains($command[$key], "\0") ? $command[$key] : '';
            return [
                'argv' => moveList($command['argv'] ?? null, 5000, 'program', static fn(mixed $word): string => moveText($word, PANELAVO_MOVE_LINES, 200000, 'program')),
                'executable' => $path('executable'), 'directory' => $path('directory'), 'output' => $path('output'), 'environment' => $environment, 'restartable' => ($command['restartable'] ?? false) === true,
            ];
        }),
        'ports' => moveList($runtime['ports'] ?? null, 2000, 'ports', static fn(mixed $port): array => [
            'port' => moveNumber($port['port'] ?? null, 1, 65535, 'port'), 'protocol' => ($port['protocol'] ?? '') === 'udp' ? 'udp' : 'tcp', 'public' => ($port['public'] ?? false) === true,
        ]),
    ];
}

// --- The web server configuration -----------------------------------------------------------

/** Directives that never come from another server: they run code or touch files of root. */
const PANELAVO_MOVE_NGINX_REFUSED = '/^(?:load_module|disable_symlinks|open_file_cache.*|perl.*|js_.*|lua_.*|.*_by_lua.*|env|user|pid|daemon|stream|mail|ssl_engine|.*_store|.*_store_access|.*_temp_path|ssl_password_file|ssl_session_ticket_key|proxy_ssl_certificate(?:_key)?|(?:grpc|uwsgi)_ssl_certificate(?:_key)?|ssl_stapling_file|passenger_.*|modsecurity_rules.*|vod_.*|xslt_.*|working_directory|ssi_.*|dav_methods|autoindex_.*path)$/i';
const PANELAVO_MOVE_NGINX_FILES = ['/etc/nginx/fastcgi_params', '/etc/nginx/fastcgi.conf', '/etc/nginx/global_settings', '/etc/nginx/proxy_params', '/etc/nginx/proxy.conf', '/etc/nginx/uwsgi_params', '/etc/nginx/cloudflare', '/etc/nginx/mime.types', '/etc/nginx/koi-utf', '/etc/nginx/koi-win'];

/**
 * Gives a vhost template the generated address of the website on this server.
 * The old address stays as a further name, because it goes on working through
 * the old server, in the form that applyDomainConfig() writes and reads.
 */
function moveRenameDomain(string $text, string $old, string $new): string
{
    $rename = static fn(string $names): string => implode(' ', array_unique(array_map(static fn(string $name): string => strtolower($name) === $old ? $new : $name, preg_split('/\s+/', trim($names)) ?: [])));
    $text = str_replace('ssl-certificates/' . $old . '.', 'ssl-certificates/' . $new . '.', $text);
    $text = (string) preg_replace_callback('/(?<![\w$-])(server_name\s+)([^;#{}]+);([ \t]*#panel:orig=[^\n]*|[ \t]*(?:#[^\n]*)?(?=\n|$))?/i', static function (array $match) use ($rename, $old): string {
        if (!in_array($old, preg_split('/\s+/', strtolower(trim($match[2]))) ?: [], true)) return $match[0];
        $marker = str_contains($match[3] ?? '', '#panel:orig=') ? explode('#panel:orig=', $match[3], 2)[1] : $match[2];
        // The marker counts to the end of its line, so nothing may follow it.
        return $match[1] . $rename($match[2]) . ' ' . $old . ';' . (isset($match[3]) ? ' #panel:orig=' . $rename($marker) : '');
    }, $text);
    // What the generated address answers instead of the website.
    return (string) preg_replace('/^([ \t]*if \(\$host = ")' . preg_quote($old, '/') . '("\) \{ set \$panel_block "1"; \}[ \t]*)$/m', "\$0\n\${1}" . $new . '${2}', $text);
}

/** Changes ports of this server where a program of the website is addressed. $map: new ports by old port. */
function moveLoopbackPorts(string $text, array $map): string
{
    return (string) preg_replace_callback('/((?:127\.0\.0\.1|localhost|\[::1\]|(?<![\d.])0\.0\.0\.0):)(\d{1,5})(?!\d)/i', static fn(array $match): string => $match[1] . ($map[(int) $match[2]] ?? $match[2]), $text);
}

/**
 * Puts new ports in place of the old ones. A number that is part of a name
 * (site-21000, app_21000) is no port, except in "-p21000" and "${PORT-21000}".
 * site-move-files.py has the same rule for files.
 */
function movePorts(string $text, array $map): string
{
    if (!$map) return $text;
    $old = '(?:' . implode('|', array_keys($map)) . ')';
    $start = '(?:(?<![A-Za-z0-9_])(?<![A-Za-z0-9][-_])|(?<=[\s"\'=,\[]-[A-Za-z])|(?<=^-[A-Za-z])|(?<=[A-Za-z0-9_]-)(?=' . $old . '\}))(?<!\.)';
    return (string) preg_replace_callback('/' . $start . $old . '(?![A-Za-z0-9_.]|-[A-Za-z0-9])/', static fn(array $match): string => (string) $map[(int) $match[0]], $text);
}

const PANELAVO_MOVE_CACHES = '/var/cache/nginx';

/**
 * What of a rendered vhost root must not load, and what the Super Admin should
 * know. $context: home, domain, ports (loopback ports of the website) and
 * template (the text still has placeholders; the finished file is checked too).
 */
function moveVhostFindings(array $parsed, array $context): array
{
    $blockers = [];
    $asks = [];
    // Nginx opens files as root, and a variable can hold any path.
    $own = static fn(string $path): bool => preg_match('#(?:^|/)\.\.(?:/|$)|\$#', $path) !== 1 && str_starts_with($path, $context['home'] . '/');
    $visitor = '/\$\{?(?:arg_|args\b|query_string\b|http_|cookie_|request\b|request_(?:uri|body|filename)\b|remote_user\b|content_type\b)/';
    $made = '/\$\{?(?!(?:uri|document_uri|document_root|realpath_root|host|server_name|scheme|is_args|args|query_string|fastcgi_script_name|\d)\b)/';
    $groups = moveSharedNames($parsed)['groups'];
    $visit = static function (array $directives) use (&$visit, &$blockers, &$asks, $own, $visitor, $made, $context, $groups): void {
        foreach ($directives as [$name, $arguments, $children]) {
            $first = (string) ($arguments[0] ?? '');
            if (preg_match(PANELAVO_MOVE_NGINX_REFUSED, $name) === 1) {
                $blockers[] = 'uses "' . $name . '"';
            } elseif (str_ends_with($name, '_cache_path')) {
                if (preg_match('#^' . PANELAVO_MOVE_CACHES . '/[A-Za-z0-9][A-Za-z0-9._-]*/?$#D', $first) !== 1) $blockers[] = 'keeps a cache in ' . $first . ', which Nginx would create as root';
            } elseif ($name === 'include') {
                if ($own($first)) $asks[] = 'loads ' . $first . ' from the website, so whoever can change that file controls the whole web server';
                elseif (!in_array(str_starts_with($first, '/') ? $first : '/etc/nginx/' . $first, PANELAVO_MOVE_NGINX_FILES, true)) $blockers[] = 'loads ' . $first;
            } elseif (in_array($name, ['ssl_certificate', 'ssl_certificate_key'], true)) {
                if (!in_array($first, [PANELAVO_MOVE_CERTIFICATES . '/' . $context['domain'] . '.crt', PANELAVO_MOVE_CERTIFICATES . '/' . $context['domain'] . '.key'], true)) $blockers[] = 'uses the certificate ' . $first;
            } elseif (in_array($name, ['ssl_client_certificate', 'ssl_trusted_certificate', 'proxy_ssl_trusted_certificate', 'ssl_dhparam', 'ssl_crl', 'auth_basic_user_file', 'geoip_country', 'geoip_city'], true)) {
                if (!$own($first) && !in_array($first, ['/etc/nginx/basic-auth/' . $context['domain'], '/etc/nginx/ssl/dhparams.pem', '/etc/ssl/certs/ca-certificates.crt'], true)) $blockers[] = 'reads ' . $first;
            } elseif (in_array($name, ['root', 'alias'], true) && str_contains($first, '$')) {
                if (preg_match($visitor, $first) === 1 || !$own((string) strstr($first, '$', true))) $blockers[] = 'uses the folder ' . $first;
                else $asks[] = 'works out a folder by itself (' . $first . '). Make sure that visitors cannot choose it';
            } elseif (in_array($name, ['try_files', 'rewrite', 'index', 'error_page'], true)) {
                // A redirect names an address, not a file.
                $redirect = $name === 'rewrite' && (preg_match('#^(?:https?://|\$scheme\b)#i', (string) ($arguments[1] ?? '')) === 1 || in_array($arguments[2] ?? '', ['redirect', 'permanent'], true));
                if (!$redirect) foreach ($name === 'rewrite' ? array_slice($arguments, 1, 1) : $arguments as $target) {
                    $file = explode('?', $target, 2)[0];
                    if (preg_match($visitor, $file) === 1 || preg_match($made, $file) === 1) $asks[] = 'works out file names from what visitors send (' . $name . ' ' . $target . '). Make sure that they cannot reach files outside the website';
                }
            } elseif ($name === 'pagespeed') {
                $option = strtolower($first);
                $folder = (string) end($arguments);
                if (str_starts_with($option, 'loadfromfile') || preg_match('/(?:path|dir)$/', $option) === 1) if (!$own($folder) && preg_match('#^/var/(?:cache|log|lib)?/?(?:ngx_)?pagespeed[A-Za-z0-9._/-]*$#D', $folder) !== 1) $blockers[] = 'uses the folder ' . $folder;
            } elseif (in_array($name, ['root', 'alias', 'access_log', 'error_log'], true)) {
                if ($first !== '' && $first !== 'off' && $first !== 'stderr' && !$own($first) && !in_array($first, ['/dev/null', '/usr/share/nginx/html', '/var/log/nginx/access.log', '/var/log/nginx/error.log'], true)) $blockers[] = 'uses the folder ' . $first;
            } elseif (preg_match('/^(?:proxy|fastcgi|uwsgi|scgi|grpc|memcached)_pass$/', $name) === 1 || ($name === 'server' && $children === null)) {
                // Nginx compares the parts of an address without case. Only known
                // addresses pass: a name could lead back to this server.
                $target = strtolower($first);
                $scheme = preg_match('#^([a-z]+)://#', $target, $match) === 1 ? $match[1] : '';
                if ($scheme !== '') $target = substr($target, strlen($scheme) + 3);
                $host = (string) preg_replace('#(?:[/?]|\$(?:request_uri|uri|document_uri)\b).*$#s', '', $target);
                $web = $name === 'proxy_pass' || $name === 'server';
                if (!empty($context['template']) && str_contains($first, '{{')) $known = true;
                elseif (str_starts_with($target, 'unix:')) [$known, $blockers[]] = [true, 'connects to ' . $first];
                elseif (preg_match('/^(?:127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0)(?::(\d{1,5}))?$/D', $host, $match) === 1) $known = in_array((int) ($match[1] ?? ($scheme === 'https' ? 443 : 80)), $context['ports'], true);
                else $known = isset($groups[$host]) || $web && preg_match('/^(\d+\.\d+\.\d+\.\d+)(?::\d{1,5})?$/D', $host, $match) === 1 && movePublicAddress($match[1])
                    || $scheme === 'https' && $web && preg_match('/^(?=.{1,253}$)(?:[a-z0-9_-]+\.)+[a-z][a-z0-9-]*(?::443)?$/D', $host) === 1;
                if (!$known) $asks[] = str_contains($host, '$') ? 'sends requests to an address it works out itself (' . $first . ')' : 'sends requests to ' . $first . ', which is not part of the website';
            }
            if ($children !== null) $visit($children);
        }
    };
    foreach ($parsed as [$name, , $children]) {
        // Beside servers only definitions that nothing else depends on.
        if (!in_array($name, ['server', 'upstream', 'map', 'geo', 'limit_req_zone', 'limit_conn_zone', 'split_clients', 'log_format', 'proxy_cache_path', 'fastcgi_cache_path'], true)) $blockers[] = 'uses "' . $name . '" outside a server';
        elseif ($name === 'server' && $children === null) $blockers[] = 'has an unexpected server';
        elseif (in_array($name, ['map', 'geo', 'split_clients'], true)) {
            // Entries are data, but Nginx reads and even writes files for an include.
            foreach ($children ?? [] as [$key, $values, $inner]) if ($key === 'include' || $inner !== null) $blockers[] = 'loads ' . ($values[0] ?? 'a file') . ' in its "' . $name . '"';
        }
    }
    $shared = moveSharedNames($parsed);
    $set = static function (array $directives) use (&$set): array {
        $names = [];
        foreach ($directives as [$name, $arguments, $children]) array_push($names, ...($name === 'auth_request_set' ? [strtolower(ltrim($arguments[0] ?? '', '$'))] : []), ...$set($children ?? []));
        return $names;
    };
    foreach (array_unique(array_map('strval', [...array_keys($shared['variables']), ...array_keys($shared['patterns']), ...$set($parsed)])) as $variable) {
        if (preg_match('/^(?:http|sent_http|sent_trailer|upstream_http|upstream_trailer|upstream_cookie|cookie|arg)_/', $variable) === 1
            || isset($shared['patterns'][$variable]) && preg_match('/^(?:args|limit_rate|fastcgi_script_name|fastcgi_path_info|proxy_host|proxy_port|ssl_.*)$/D', $variable) === 1) $blockers[] = 'gives $' . $variable . ' another meaning for all websites';
    }
    foreach (array_keys($groups) as $group) if (str_contains((string) $group, '.')) $asks[] = 'names a group of servers "' . $group . '". Every website of the server that sends requests to that address would use this group';
    $visit(array_values(array_filter($parsed, static fn(array $item): bool => !in_array($item[0], ['map', 'geo', 'split_clients'], true))));
    foreach ($parsed as [$name, , $children]) {
        if ($name !== 'server' || $children === null) continue;
        foreach ($children as [$directive, $arguments]) {
            if ($directive === 'listen' && (!moveListens($arguments) || in_array('default_server', $arguments, true))) $blockers[] = 'listens on ' . implode(' ', $arguments);
        }
    }
    return [array_values(array_unique($blockers)), array_values(array_unique($asks))];
}
