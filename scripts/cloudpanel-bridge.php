<?php

declare(strict_types=1);

// Allow-listed local bridge for functionality that CloudPanel's public clpctl
// does not expose. The Next.js server invokes it as a root CLI process for
// authorized reads and tightly-scoped mutations; it never handles HTTP.

use App\Entity\Site;
use App\Entity\User;
use App\Entity\BlockedIp;
use App\Entity\BlockedBot;
use App\Entity\BasicAuth;
use App\Entity\SshUser;
use App\Entity\FtpUser;
use App\Entity\CronJob;
use App\Entity\DatabaseUser;
use App\Kernel;
use App\Database\Manager as DatabaseManager;
use App\Database\Connection as DatabaseConnection;
use App\Service\Crypto;
use App\Security\Authenticator\MfaAuthenticator;
use App\Site\NodejsSite as NodejsSiteModel;
use App\Site\PhpSite as PhpSiteModel;
use App\Site\PythonSite as PythonSiteModel;
use App\Site\ReverseProxySite as ReverseProxySiteModel;
use App\Site\StaticSite as StaticSiteModel;
use App\Site\Updater\NodejsSite as NodejsSiteUpdater;
use App\Site\Updater\PhpSite as PhpSiteUpdater;
use App\Site\Updater\PythonSite as PythonSiteUpdater;
use App\Site\Updater\ReverseProxySite as ReverseProxySiteUpdater;
use App\Site\Updater\StaticSite as StaticSiteUpdater;
use Symfony\Component\Dotenv\Dotenv;

const CLOUDPANEL_ROOT = '/home/clp/htdocs/app/files';
const PANELAVO_BROKER_PROTOCOL_VERSION = 40;
const PANELAVO_BROKER_MAX_INPUT_BYTES = 100663296;
const PANELAVO_BROKER_INSTALLED_PATH = '/usr/local/libexec/panelavo/cloudpanel-bridge.php';
const PANELAVO_BROKER_SOCKET = '/run/panelavo-broker/broker.sock';
// The long-lived broker runs at most this many requests at once (later ones
// wait in the socket backlog) and ends a worker after this many seconds, above
// the panel's 120-second limit for the calls it sends there.
const PANELAVO_BROKER_WORKERS = 8;
const PANELAVO_BROKER_WORKER_SECONDS = 150;
const PANELAVO_BROKER_READ_SECONDS = 10;
const PANELAVO_OPERATION_ROOT = '/var/lib/panelavo/operations';
const PANELAVO_OPERATION_MAX_RESULT_BYTES = 1048576;
const PANELAVO_CLOUD_SSH_KEYS = '/etc/ssh/panelavo-cloud-keys/authorized_keys';
const PANELAVO_CLOUD_SSH_GATE = '/usr/local/libexec/panelavo/panelavo-cloud-ssh';
const PANELAVO_ACCOUNT_SSH_GATE = '/usr/local/libexec/panelavo/panelavo-account-ssh';
const PANELAVO_ACCOUNT_SSH_STATE = '/var/lib/panelavo/account-ssh';
const PANELAVO_ROOTLESS_MIGRATION_ROOT = '/var/lib/panelavo/rootless-migrations';
const PANELAVO_ROOTLESS_MIGRATION_TTL = 86400;
const PANELAVO_ROOTLESS_SOCKET_ROOT = '/var/lib/panelavo/rootless-socket-grants';
const PANELAVO_FRESH_SITE_SCAFFOLD_ROOT = '/var/lib/panelavo/fresh-site-scaffolds';
const PANELAVO_PORT_BACKUP_ROOT = '/var/lib/panelavo/port-source-backups';
const PANELAVO_DATABASE_GATEWAY_ROOT = '/var/lib/panelavo/database-gateway';
const PANELAVO_DATABASE_GATEWAY_STATE = PANELAVO_DATABASE_GATEWAY_ROOT . '/endpoints.json';
const PANELAVO_DATABASE_GATEWAY_ADMIN = PANELAVO_DATABASE_GATEWAY_ROOT . '/admin-credentials';
const PANELAVO_DATABASE_GATEWAY_STREAMS = '/etc/nginx/panelavo-streams';
const PANELAVO_MOVE_BRIDGE = __FILE__;
const PANELAVO_MOVE_MARKS = '/var/lib/panelavo/moves/marks';
const PANELAVO_VPN_ROOT = '/var/lib/panelavo/wireguard';
const PANELAVO_VPN_STATE = PANELAVO_VPN_ROOT . '/state.json';
const PANELAVO_VPN_PRIVATE_KEY = PANELAVO_VPN_ROOT . '/server.key';
const PANELAVO_VPN_NFT_RULES = PANELAVO_VPN_ROOT . '/firewall.nft';
const PANELAVO_VPN_CONFIG = '/etc/wireguard/pnlwg0.conf';
const PANELAVO_VPN_SYSCTL = '/etc/sysctl.d/71-panelavo-wireguard.conf';
const PANELAVO_VPN_FIREWALL_UNIT = '/etc/systemd/system/panelavo-wireguard-firewall.service';
const PANELAVO_VPN_WG_DROPIN = '/etc/systemd/system/wg-quick@pnlwg0.service.d/panelavo.conf';
const PANELAVO_VPN_WG_OVERRIDE = '/etc/systemd/system/wg-quick@pnlwg0.service';
const PANELAVO_VPN_MARKER = 'Managed by Panelavo WireGuard v1';

final class VpnOperationException extends RuntimeException
{
    public function __construct(public readonly string $brokerCode, string $message)
    {
        parent::__construct($message);
    }
}

/**
 * Loads the code that moves websites between servers. It is root-owned like
 * this file, lies beside it, and is only read when a move needs it.
 */
function loadSiteMoves(): void
{
    foreach (['common', 'services', 'databases', 'source', 'manifest', 'target', 'actions', 'self-test'] as $part) require_once __DIR__ . '/site-move/' . $part . '.php';
}

/** The move a website is part of, once it must not change here any more. */
function siteMoveMark(string $domain): ?array
{
    $path = PANELAVO_MOVE_MARKS . '/' . hash('sha256', strtolower($domain)) . '.json';
    $mark = is_file($path) && !is_link($path) ? json_decode((string) @file_get_contents($path), true) : null;
    return is_array($mark) ? $mark : null;
}

/** Refuses changes of a website that is being copied, or that moved away. */
function refuseWhileMoving(string $domain): void
{
    $mark = siteMoveMark($domain);
    if ($mark === null) return;
    respond(['ok' => false, 'code' => 'SITE_MOVING', 'message' => match (true) {
        ($mark['side'] ?? '') === 'in' => 'This website is being copied from another server. It can be changed here after the switch.',
        ($mark['state'] ?? '') === 'moved' => 'This website moved to another server. Change it there; this copy only forwards visitors.',
        default => 'This website is being switched to another server right now. Try again in a few minutes.',
    }]);
}

function respond(array $value, int $status = 0): never
{
    // The worker of a move has no caller; it handles the refusal itself.
    if (!empty($GLOBALS['panelavoThrowResponses']) && ($value['ok'] ?? false) !== true) {
        throw new MoveProblem((string) ($value['message'] ?? 'CloudPanel refused a step (' . ($value['code'] ?? 'unknown') . ').'), (string) ($value['code'] ?? 'MOVE_FAILED'));
    }
    finishDurableOperation($value, $status);
    // Command output (terminal, cron runs, logs) may hold invalid UTF-8;
    // replace those bytes rather than fail the whole response.
    echo json_encode($value, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE), PHP_EOL;
    // The caller of a long-lived broker worker cannot see its exit status.
    if (defined('PANELAVO_BROKER_WORKER')) echo 'PANELAVO_EXIT ', $status, PHP_EOL;
    exit($status);
}

function durableOperationIdentity(Site $site, string $operationId, string $root = PANELAVO_OPERATION_ROOT): array
{
    if (preg_match('/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/', $operationId) !== 1) invalidBrokerRequest();
    $account = function_exists('posix_getpwnam') ? posix_getpwnam($site->getUser()) : false;
    $uid = is_array($account) ? (int) ($account['uid'] ?? -1) : -1;
    if ($uid < 1) respond(['ok' => false, 'code' => 'BROKER_INTEGRITY_FAILED'], 1);
    $siteKey = preg_replace('/[^A-Za-z0-9_-]/', '-', (string) $site->getId());
    if (!is_string($siteKey) || $siteKey === '') $siteKey = hash('sha256', (string) $site->getId());
    $directory = rtrim($root, '/') . '/' . $uid . '/' . $siteKey;
    return [$directory, $directory . '/' . $operationId . '.json'];
}

function durableOperationProcessIdentity(): array
{
    $pid = getmypid();
    $stat = @file_get_contents('/proc/' . $pid . '/stat');
    $parts = is_string($stat) ? preg_split('/\s+/', trim($stat)) : [];
    return ['pid' => $pid, 'processStart' => is_array($parts) ? (string) ($parts[21] ?? '') : '', 'bootId' => trim((string) @file_get_contents('/proc/sys/kernel/random/boot_id'))];
}

function durableOperationWrite(string $path, array $record): bool
{
    $encoded = json_encode($record, JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE);
    if (!is_string($encoded)) return false;
    $temporary = $path . '.tmp-' . bin2hex(random_bytes(6));
    $handle = @fopen($temporary, 'x');
    if ($handle === false) return false;
    $written = fwrite($handle, $encoded) === strlen($encoded) && fflush($handle);
    if ($written && function_exists('fsync')) $written = fsync($handle);
    fclose($handle);
    if (!$written || !@chmod($temporary, 0600) || !@rename($temporary, $path)) {
        @unlink($temporary);
        return false;
    }
    return true;
}

function durableOperationDigest(array $input): string
{
    $normalize = static function (mixed $value) use (&$normalize): mixed {
        if (!is_array($value)) return $value;
        if (array_is_list($value)) return array_map($normalize, $value);
        ksort($value, SORT_STRING);
        foreach ($value as $key => $item) $value[$key] = $normalize($item);
        return $value;
    };
    return hash('sha256', json_encode($normalize($input), JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES));
}

function cleanupDurableOperations(string $directory, ?int $now = null): void
{
    $cutoff = ($now ?? time()) - 14 * 86400;
    foreach (glob($directory . '/*.json') ?: [] as $path) {
        if (is_link($path) || !is_file($path) || preg_match('/\/[0-9a-f-]{36}\.json$/', str_replace('\\', '/', $path)) !== 1) continue;
        $record = json_decode((string) @file_get_contents($path), true);
        if (!is_array($record) || ($record['status'] ?? '') !== 'completed') continue;
        $completed = strtotime((string) ($record['completedAt'] ?? ''));
        if ($completed !== false && $completed < $cutoff) @unlink($path);
    }
}

function durableOperationIsRunning(array $record): bool
{
    $pid = (int) ($record['pid'] ?? 0);
    if ($pid < 1 || !function_exists('posix_kill') || !@posix_kill($pid, 0)) return false;
    $stat = @file_get_contents('/proc/' . $pid . '/stat');
    $parts = is_string($stat) ? preg_split('/\s+/', trim($stat)) : [];
    return is_array($parts)
        && hash_equals((string) ($record['processStart'] ?? ''), (string) ($parts[21] ?? ''))
        && hash_equals((string) ($record['bootId'] ?? ''), trim((string) @file_get_contents('/proc/sys/kernel/random/boot_id')));
}

function startDurableOperation(Site $site, User $actor, string $operationId, string $requestDigest): void
{
    global $panelavoDurableOperation;
    [$directory, $path] = durableOperationIdentity($site, $operationId);
    if (!is_dir($directory) && !@mkdir($directory, 0700, true) && !is_dir($directory)) respond(['ok' => false, 'code' => 'BROKER_INTEGRITY_FAILED', 'message' => 'The durable operation store is unavailable.'], 1);
    @chmod(dirname(dirname($directory)), 0700); @chmod(dirname($directory), 0700); @chmod($directory, 0700);
    cleanupDurableOperations($directory);
    if (is_link($path) || (file_exists($path) && !is_file($path))) respond(['ok' => false, 'code' => 'BROKER_INTEGRITY_FAILED'], 1);
    if (is_file($path)) {
        $existing = json_decode((string) @file_get_contents($path), true);
        if (!is_array($existing)
            || !hash_equals((string) $actor->getId(), (string) ($existing['actorId'] ?? ''))
            || !hash_equals($requestDigest, (string) ($existing['requestDigest'] ?? ''))) {
            respond(['ok' => false, 'code' => 'OPERATION_ID_CONFLICT', 'message' => 'That operation id is already bound to a different request.']);
        }
        if (is_array($existing) && ($existing['status'] ?? '') === 'completed' && is_array($existing['result'] ?? null)) respond($existing['result'], (int) ($existing['exitStatus'] ?? 0));
        $status = is_array($existing) && durableOperationIsRunning($existing) ? 'running' : 'unknown';
        respond(['ok' => false, 'code' => $status === 'running' ? 'OPERATION_BUSY' : 'OPERATION_UNKNOWN', 'data' => ['operationId' => $operationId, 'siteId' => (string) $site->getId(), 'status' => $status]]);
    }
    $record = durableOperationProcessIdentity() + ['version' => 1, 'operationId' => $operationId, 'siteId' => (string) $site->getId(), 'actorId' => (string) $actor->getId(), 'requestDigest' => $requestDigest, 'status' => 'running', 'startedAt' => gmdate(DATE_ATOM)];
    $handle = @fopen($path, 'x');
    if ($handle === false) respond(['ok' => false, 'code' => 'OPERATION_BUSY']);
    $encoded = json_encode($record, JSON_UNESCAPED_SLASHES);
    $written = is_string($encoded) && fwrite($handle, $encoded) === strlen($encoded) && fflush($handle);
    if ($written && function_exists('fsync')) $written = fsync($handle);
    fclose($handle); @chmod($path, 0600);
    if (!$written) respond(['ok' => false, 'code' => 'BROKER_INTEGRITY_FAILED', 'message' => 'The durable operation could not be registered.'], 1);
    $panelavoDurableOperation = ['path' => $path, 'record' => $record];
}

function finishDurableOperation(array $result, int $exitStatus): void
{
    global $panelavoDurableOperation;
    if (!is_array($panelavoDurableOperation ?? null)) return;
    $record = $panelavoDurableOperation['record'];
    $encoded = json_encode($result, JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE);
    if (!is_string($encoded) || strlen($encoded) > PANELAVO_OPERATION_MAX_RESULT_BYTES) $result = ['ok' => false, 'code' => 'OPERATION_RESULT_TOO_LARGE', 'message' => 'The operation finished, but its result exceeded the durable record limit.'];
    $record['status'] = 'completed'; $record['completedAt'] = gmdate(DATE_ATOM); $record['exitStatus'] = $exitStatus; $record['result'] = $result;
    durableOperationWrite((string) $panelavoDurableOperation['path'], $record);
    $panelavoDurableOperation = null;
}

function durableOperationStatus(Site $site, User $actor, string $operationId): array
{
    [$directory, $path] = durableOperationIdentity($site, $operationId);
    cleanupDurableOperations($directory);
    $base = ['operationId' => $operationId, 'siteId' => (string) $site->getId()];
    if (!is_file($path) || is_link($path)) return $base + ['status' => 'missing'];
    $record = json_decode((string) @file_get_contents($path), true);
    if (!is_array($record)
        || !hash_equals($operationId, (string) ($record['operationId'] ?? ''))
        || !hash_equals((string) $site->getId(), (string) ($record['siteId'] ?? ''))
        || !hash_equals((string) $actor->getId(), (string) ($record['actorId'] ?? ''))) return $base + ['status' => 'missing'];
    if (($record['status'] ?? '') === 'completed') return $base + ['status' => 'completed', 'result' => $record['result'] ?? null];
    return $base + ['status' => durableOperationIsRunning($record) ? 'running' : 'unknown'];
}

function runDurableOperationSelfTest(): never
{
    global $panelavoDurableOperation;
    $temporary = sys_get_temp_dir() . '/panelavo-operation-self-test-' . bin2hex(random_bytes(4));
    if (!mkdir($temporary, 0700)) throw new RuntimeException('Durable operation self-test staging could not be created.');
    $path = $temporary . '/operation.json';
    try {
        $record = durableOperationProcessIdentity() + ['operationId' => '11111111-1111-4111-8111-111111111111', 'siteId' => 'site-1', 'status' => 'running'];
        if (!durableOperationWrite($path, $record)) throw new RuntimeException('A live operation record could not be written.');
        if (function_exists('posix_kill') && !durableOperationIsRunning($record)) throw new RuntimeException('A live operation record was not recognized.');
        $panelavoDurableOperation = ['path' => $path, 'record' => $record];
        finishDurableOperation(['ok' => true, 'data' => ['value' => 1]], 0);
        $completed = json_decode((string) file_get_contents($path), true);
        if (!is_array($completed) || ($completed['status'] ?? '') !== 'completed' || ($completed['result']['data']['value'] ?? null) !== 1) throw new RuntimeException('A completed operation result was not persisted.');
        $record['pid'] = 999999999;
        if (durableOperationIsRunning($record)) throw new RuntimeException('A stale operation record was reported as running.');
        if (!hash_equals(durableOperationDigest(['b' => 2, 'a' => ['y' => 2, 'x' => 1]]), durableOperationDigest(['a' => ['x' => 1, 'y' => 2], 'b' => 2]))) throw new RuntimeException('Canonical request digests are unstable.');
        $oldCompleted = $temporary . '/22222222-2222-4222-8222-222222222222.json';
        $oldUnknown = $temporary . '/33333333-3333-4333-8333-333333333333.json';
        durableOperationWrite($oldCompleted, ['status' => 'completed', 'completedAt' => gmdate(DATE_ATOM, time() - 15 * 86400)]);
        durableOperationWrite($oldUnknown, ['status' => 'running', 'startedAt' => gmdate(DATE_ATOM, time() - 15 * 86400)]);
        cleanupDurableOperations($temporary);
        if (is_file($oldCompleted) || !is_file($oldUnknown)) throw new RuntimeException('Durable operation retention removed unresolved evidence or retained expired results.');
        echo "Durable operation record self-test passed.\n";
    } finally {
        deleteTree($temporary);
    }
    exit(0);
}

function publicUser(User $user): array
{
    $role = match ($user->getRole()) {
        User::ROLE_ADMIN => 'admin',
        User::ROLE_SITE_MANAGER => 'site-manager',
        User::ROLE_USER => 'user',
        default => 'unknown',
    };
    return [
        'id' => (string) $user->getId(),
        'username' => $user->getUserName(),
        'displayName' => trim($user->getFirstName() . ' ' . $user->getLastName()),
        'firstName' => $user->getFirstName(),
        'lastName' => $user->getLastName(),
        'role' => $role,
        'canCreateSites' => in_array($role, ['admin', 'site-manager'], true),
        'email' => $user->getEmail(),
        // Timezone is a Doctrine relation, not a string.
        'timezone' => method_exists($user, 'getTimezone') ? $user->getTimezone()?->getName() : null,
        'status' => (bool) $user->getStatus(),
        'sites' => array_map(fn($site) => $site->getDomainName(), $user->getSites()->toArray()),
        'mfa' => (bool) $user->hasMfaEnabled(),
    ];
}

function publicSite(Site $site): array
{
    $runtime = match ($site->getType()) {
        Site::TYPE_PHP => $site->getPhpSettings()?->getPhpVersion(),
        Site::TYPE_NODEJS => $site->getNodejsSettings()?->getNodejsVersion(),
        Site::TYPE_PYTHON => $site->getPythonSettings()?->getPythonVersion(),
        default => null,
    };
    return [
        'id' => (string) $site->getId(),
        'domain' => $site->getDomainName(),
        'type' => $site->getType(),
        'runtimeVersion' => $runtime,
        'siteUser' => $site->getUser(),
        'application' => $site->getApplication(),
        'rootDirectory' => $site->getRootDirectory(),
        'appPort' => $site->getNodejsSettings()?->getPort() ?? $site->getPythonSettings()?->getPort(),
        'reverseProxyUrl' => $site->getReverseProxyUrl(),
        'status' => 'active',
        'createdAt' => $site->getCreatedAt()?->format(DATE_ATOM),
        'url' => 'https://' . $site->getDomainName(),
        'certificate' => activeCertificate($site),
        'move' => ($mark = siteMoveMark((string) $site->getDomainName())) ? ['side' => (string) $mark['side'], 'state' => (string) $mark['state']] : null,
    ];
}

// Certificate::TYPE_SELF_SIGNED = 1, TYPE_LETS_ENCRYPT = 2, TYPE_IMPORTED = 3 —
// exported as semantic strings so no consumer ever has to guess the numeric
// mapping again.
function certificateType(int $type): string
{
    return match ($type) {
        1 => 'self-signed',
        2 => 'lets-encrypt',
        3 => 'imported',
        default => (string) $type,
    };
}

// CloudPanel serves the certificate linked as site.certificate. Its
// default_certificate flag marks the self-signed certificate created with the
// site, so it is only a fallback when that link is missing.
function isServedCertificate(Site $site, $cert): bool
{
    $served = method_exists($site, 'getCertificate') ? $site->getCertificate() : null;
    if ($served !== null) return $served->getId() === $cert->getId();
    return (bool) $cert->getDefaultCertificate();
}

// The certificate Nginx serves for the site, from CloudPanel's own records, so
// expiry is known for every website without probing it over the network.
function activeCertificate(Site $site): ?array
{
    foreach ($site->getCertificates() as $cert) {
        if (!isServedCertificate($site, $cert)) continue;
        return [
            'type' => certificateType((int) $cert->getType()),
            'expiresAt' => $cert->getExpiresAt()?->format(DATE_ATOM),
        ];
    }
    return null;
}

function authorizedSite($manager, User $user, string $domain): Site
{
    $site = $manager->getRepository(Site::class)->findOneBy(['domainName' => $domain]);
    $allowed = $site instanceof Site && (
        in_array($user->getRole(), [User::ROLE_ADMIN, User::ROLE_SITE_MANAGER], true)
        || $user->hasSite($site)
    );
    if (!$allowed) {
        respond(['ok' => false, 'code' => 'SITE_NOT_FOUND']);
    }
    return $site;
}

function siteModel(Site $site): array
{
    [$model, $updater] = match ($site->getType()) {
        Site::TYPE_NODEJS => [new NodejsSiteModel(), NodejsSiteUpdater::class],
        Site::TYPE_PHP => [new PhpSiteModel(), PhpSiteUpdater::class],
        Site::TYPE_PYTHON => [new PythonSiteModel(), PythonSiteUpdater::class],
        Site::TYPE_REVERSE_PROXY => [new ReverseProxySiteModel(), ReverseProxySiteUpdater::class],
        default => [new StaticSiteModel(), StaticSiteUpdater::class],
    };
    $model->setDomainName($site->getDomainName());
    $model->setUser($site->getUser());
    $model->setRootDirectory($site->getRootDirectory());
    $model->setVhostTemplate($site->getVhostTemplate());
    $model->setAllowTrafficFromCloudflareOnly($site->allowTrafficFromCloudflareOnly());
    $model->setPageSpeedEnabled($site->getPageSpeedEnabled());
    $model->setPageSpeedSettings($site->getPageSpeedSettings());
    $model->setBlockedIps($site->getBlockedIps());
    $model->setBlockedBots($site->getBlockedBots());
    $model->setBasicAuth($site->getBasicAuth());
    $model->setSshUsers($site->getSshUsers());
    $model->setFtpUsers($site->getFtpUsers());
    $model->setCronJobs($site->getCronJobs());
    $model->setSshKeys($site->getSshKeys());
    if ($model instanceof NodejsSiteModel) $model->setNodejsSettings($site->getNodejsSettings());
    if ($model instanceof PhpSiteModel) {
        $model->setPhpSettings($site->getPhpSettings());
        $model->setVarnishCache($site->getVarnishCache());
    }
    if ($model instanceof PythonSiteModel) $model->setPythonSettings($site->getPythonSettings());
    if ($model instanceof ReverseProxySiteModel) $model->setReverseProxyUrl($site->getReverseProxyUrl());
    return [$model, new $updater($model)];
}

// --- Paths inside site homes --------------------------------------------------
// A site user owns their home folder, so they can swap any entry in it for a
// link to a system path at any moment. Root therefore:
// - treats a folder in a home as the site's own (htdocs, backups, logs) only
//   when nothing below the home is a link;
// - opens a log file only when it is a regular file reached without links,
//   and checks after opening that the opened file is the one the path names,
//   so a link swapped in and back out meanwhile is caught;
// - reads and writes the user's own files (.env, ~/.profile, the deploy key)
//   as that user, so the kernel applies the user's own permissions.

/** $home/$relative when it is a real folder with no link below $home. */
function realDirectoryBelow(string $home, string $relative = ''): ?string
{
    $home = realpath($home);
    if (!$home || !is_dir($home)) return null;
    $relative = trim($relative, '/');
    $path = $relative === '' ? $home : $home . '/' . $relative;
    clearstatcache(true);
    return realpath($path) === $path && is_dir($path) ? $path : null;
}

/**
 * Lists, reads and clears a website's logs as the site user, so root never
 * opens a file in a folder the site user controls. A name is a file or
 * folder/file in ~/logs, or ".pm2/<file>" for ~/.pm2/logs; links and names
 * starting with a dot are refused. A read returns at most 512 KiB: the newest
 * part by default, or from a byte offset. A follow read continues from the
 * previous end and jumps to the newest part when it falls too far behind.
 * Other partial reads start at a line. No read ends inside a UTF-8 character.
 * When the file was replaced (another inode) or shrank, the read starts again
 * from the newest part and says so (reset). Exit 2: no such log; exit 3: the
 * site user may not read or change it.
 */
const SITE_LOGS_SCRIPT = <<<'PHP'
$home = (string) ($argv[1] ?? '');
$mode = (string) ($argv[2] ?? '');
$request = json_decode((string) stream_get_contents(STDIN), true);
if (!is_array($request) || $home === '') exit(2);
$kind = static fn(string $path): int => is_array($stat = @lstat($path)) ? $stat['mode'] & 0170000 : 0;
$valid = static fn(string $part): bool => $part !== '' && $part[0] !== '.' && strlen($part) <= 255
    && !str_contains($part, "\0") && preg_match('//u', $part) === 1;
$roots = ['' => $home . '/logs', '.pm2/' => $home . '/.pm2/logs'];
$ready = static fn(string $prefix): bool => $kind($roots[$prefix]) === 0040000
    && ($prefix === '' || $kind($home . '/.pm2') === 0040000);
$flags = JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE;
if ($mode === 'list') {
    $files = [];
    $add = static function (string $name, string $path) use (&$files): void {
        $stat = @lstat($path);
        if (count($files) >= 500 || !is_array($stat) || ($stat['mode'] & 0170000) !== 0100000) return;
        $files[] = ['name' => $name, 'size' => (int) $stat['size'], 'modified' => (int) $stat['mtime'], 'readable' => is_readable($path)];
    };
    $folders = [];
    if ($ready('')) {
        foreach (@scandir($roots['']) ?: [] as $entry) {
            if (!$valid($entry)) continue;
            $type = $kind($roots[''] . '/' . $entry);
            if ($type === 0100000) $add($entry, $roots[''] . '/' . $entry);
            elseif ($type === 0040000) $folders[] = $entry;
        }
    }
    foreach ($folders as $folder) {
        foreach (@scandir($roots[''] . '/' . $folder) ?: [] as $entry) {
            if ($valid($entry)) $add($folder . '/' . $entry, $roots[''] . '/' . $folder . '/' . $entry);
        }
    }
    if ($ready('.pm2/')) {
        foreach (@scandir($roots['.pm2/']) ?: [] as $entry) {
            if ($valid($entry)) $add('.pm2/' . $entry, $roots['.pm2/'] . '/' . $entry);
        }
    }
    echo json_encode(['files' => $files], $flags);
    exit(0);
}
$name = (string) ($request['name'] ?? '');
$prefix = str_starts_with($name, '.pm2/') ? '.pm2/' : '';
$parts = explode('/', substr($name, strlen($prefix)));
if (!in_array($mode, ['read', 'clear'], true) || count($parts) > ($prefix === '' ? 2 : 1) || !$ready($prefix)) exit(2);
foreach ($parts as $part) {
    if (!$valid($part)) exit(2);
}
$path = $roots[$prefix] . '/' . implode('/', $parts);
if ((count($parts) === 2 && $kind($roots[$prefix] . '/' . $parts[0]) !== 0040000) || $kind($path) !== 0100000) exit(2);
$handle = @fopen($path, $mode === 'clear' ? 'r+n' : 'rn');
if (!$handle) exit(3);
$stat = fstat($handle);
if (!is_array($stat) || ($stat['mode'] & 0170000) !== 0100000) exit(2);
if ($mode === 'clear') {
    if (!ftruncate($handle, 0)) exit(3);
    echo json_encode(['name' => $name, 'cleared' => true], $flags);
    exit(0);
}
$size = (int) $stat['size'];
$limit = is_int($request['limit'] ?? null) ? max(1, min(524288, $request['limit'])) : 524288;
$offset = is_int($request['offset'] ?? null) && $request['offset'] >= 0 ? $request['offset'] : null;
$reset = $offset !== null && ($offset > $size || (is_int($request['inode'] ?? null) && $request['inode'] !== (int) $stat['ino']));
$follow = !empty($request['follow']) && $offset !== null && !$reset;
$skipped = $follow && $size - $offset > $limit;
$start = $offset === null || $reset || $skipped ? max(0, $size - $limit) : $offset;
$bytes = '';
if ($size > $start && fseek($handle, $start) === 0) $bytes = (string) stream_get_contents($handle, min($limit, $size - $start));
if ($start > 0 && (!$follow || $skipped)) {
    $newline = strpos($bytes, "\n");
    if ($newline !== false && $newline + 1 < strlen($bytes)) {
        $drop = $newline + 1;
    } else {
        $drop = 0;
        while ($drop < 3 && $drop < strlen($bytes) && (ord($bytes[$drop]) & 0xC0) === 0x80) $drop++;
    }
    $bytes = (string) substr($bytes, $drop);
    $start += $drop;
}
$length = strlen($bytes);
for ($back = 1; $back <= min(3, $length); $back++) {
    $byte = ord($bytes[$length - $back]);
    if ($byte < 0x80) break;
    if ($byte >= 0xC0) {
        if (($byte >= 0xF0 ? 4 : ($byte >= 0xE0 ? 3 : 2)) > $back) $bytes = substr($bytes, 0, $length - $back);
        break;
    }
}
echo json_encode([
    'name' => $name,
    'size' => $size,
    'modified' => (int) $stat['mtime'],
    'inode' => (int) $stat['ino'],
    'start' => $start,
    'end' => $start + strlen($bytes),
    'content' => $bytes,
    'truncated' => $start > 0,
    'reset' => $reset,
    'skipped' => $skipped,
], $flags);
PHP;

/** Runs SITE_LOGS_SCRIPT as $user (null: the bridge itself, for self-tests). */
function runSiteLogsScript(?string $user, string $home, string $mode, array $request = []): array
{
    $result = runAsAccount($user, $home, [PHP_BINARY, '-n', '-r', SITE_LOGS_SCRIPT, '--', $home, $mode], (string) json_encode($request, JSON_UNESCAPED_SLASHES), 60, 4194304);
    $data = $result['code'] === 0 ? json_decode($result['stdout'], true) : null;
    return is_array($data) ? ['code' => 0, 'data' => $data] : ['code' => $result['code'] ?: 1, 'data' => null];
}

/** A website's log listing, or one log's read or clear result, as the site user. */
function siteLogs(Site $site, string $mode, array $request = []): array
{
    $home = realSiteDirectory($site);
    $result = $home === null ? ['code' => 1, 'data' => null] : runSiteLogsScript((string) $site->getUser(), $home, $mode, $request);
    if ($result['data'] !== null) return $result['data'];
    if ($mode === 'list') return ['files' => [], 'error' => 'The log folders could not be listed as the site user.'];
    respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => match ($result['code']) {
        2 => 'That log no longer exists. Refresh the list of logs.',
        3 => $mode === 'clear'
            ? 'The site user may not change this log, so it cannot be cleared here. CloudPanel rotates it daily.'
            : 'The site user may not read this log.',
        default => $mode === 'clear' ? 'The log could not be cleared.' : 'The log could not be read.',
    }]);
}

/**
 * Wraps a command so it runs only when the folder it starts in is
 * $directory itself. Start it with $directory as its working directory
 * and name that folder "." in the command: a process keeps the folder it
 * started in whatever later happens to its path, so a link swapped in for
 * part of the path cannot redirect the command.
 */
function pinnedToDirectory(string $directory, array $command): array
{
    return array_merge([
        '/bin/sh', '-c',
        '[ "$(pwd -P)" = "$1" ] || { echo "The folder moved while the command was starting." >&2; exit 97; }; shift; exec "$@"',
        'sh', $directory,
    ], $command);
}

/** The site user's folder at $relative below their home, when it is real. */
function realSiteDirectory(Site $site, string $relative = ''): ?string
{
    $user = (string) $site->getUser();
    if (preg_match('/^[A-Za-z0-9._-]{1,64}$/', $user) !== 1) return null;
    return realDirectoryBelow('/home/' . $user, $relative);
}

/**
 * Reads files as the site user. Each result is null when the path is missing
 * or not a regular file, false when it is larger than $limit bytes or the user
 * may not read it, and the content otherwise.
 */
function readFilesAsSiteUser(Site $site, array $paths, int $limit = 262144): array
{
    if (!$paths) return [];
    $home = realSiteDirectory($site);
    if (!$home) respond(['ok' => false, 'code' => 'SITE_NOT_FOUND']);
    $paths = array_values($paths);
    $read = '$limit = (int) $argv[1]; $out = [];'
        . 'foreach (array_slice($argv, 2) as $path) {'
        . ' if (!is_file($path)) { $out[] = null; continue; }'
        . ' $size = @filesize($path);'
        . ' $data = is_int($size) && $size <= $limit ? @file_get_contents($path, false, null, 0, $limit) : false;'
        . ' $out[] = is_string($data) ? base64_encode($data) : false;'
        . '}'
        . 'echo json_encode($out, JSON_UNESCAPED_SLASHES);';
    $result = runSiteCommand(
        $site,
        array_merge([PHP_BINARY, '-n', '-r', $read, '--', (string) $limit], $paths),
        30,
        false,
        [],
        $home,
        outputLimit: count($paths) * (intdiv($limit + 2, 3) * 4 + 8) + 64,
    );
    $decoded = $result['code'] === 0 ? json_decode($result['stdout'], true) : null;
    if (!is_array($decoded) || count($decoded) !== count($paths)) {
        respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'Website files could not be read as the site user.']);
    }
    return array_map(static fn($item) => is_string($item) ? (string) base64_decode($item, true) : $item, $decoded);
}

/** Writes a file as the site user, then sets its mode where the user may. */
function writeFileAsSiteUser(Site $site, string $path, string $content, int $mode): bool
{
    $home = realSiteDirectory($site);
    if (!$home) return false;
    $write = '$data = stream_get_contents(STDIN);'
        . 'if (!is_string($data) || @file_put_contents($argv[1], $data) === false) exit(1);'
        . '@chmod($argv[1], octdec($argv[2]));';
    $result = runSiteCommand($site, [PHP_BINARY, '-n', '-r', $write, '--', $path, decoct($mode)], 30, false, [], $home, stdin: $content);
    return $result['code'] === 0;
}

/** Runs a short command as the site user from their home; true when it succeeds. */
function siteUserRun(Site $site, array $command, int $timeout = 120): bool
{
    $home = realSiteDirectory($site);
    return $home !== null && runSiteCommand($site, $command, $timeout, false, [], $home)['code'] === 0;
}

/** Deletes paths as the site user, so root never walks or follows anything there. */
function removeAsSiteUser(Site $site, string ...$paths): bool
{
    return siteUserRun($site, array_merge(['/usr/bin/rm', '-rf', '--'], $paths), 900);
}

/** Size and SHA-256 of a regular file, read as the site user. */
function siteFileDigest(Site $site, string $path): ?array
{
    $home = realSiteDirectory($site);
    if (!$home) return null;
    $script = '$p = $argv[1]; if (is_link($p) || !is_file($p)) exit(2);'
        . 'echo json_encode(["bytes" => filesize($p), "sha256" => hash_file("sha256", $p)]);';
    $result = runSiteCommand($site, [PHP_BINARY, '-n', '-r', $script, '--', $path], 900, false, [], $home);
    $digest = $result['code'] === 0 ? json_decode($result['stdout'], true) : null;
    return is_array($digest) && is_int($digest['bytes'] ?? null) && is_string($digest['sha256'] ?? null) ? $digest : null;
}

/**
 * Runs a root command whose working folder is pinned to $directory, a real
 * folder; the command must work on names relative to it. Refused (97) when
 * the folder is not real or moved while the command started.
 */
function runPinnedAsRoot(Site $site, string $directory, array $command, int $timeout = 900): array
{
    if (realpath($directory) !== $directory) {
        return ['code' => 97, 'timedOut' => false, 'stdout' => '', 'stderr' => 'The folder is not a real folder.'];
    }
    return runSiteCommand($site, pinnedToDirectory($directory, $command), $timeout, true, [], $directory);
}

// --- File Manager ------------------------------------------------------------
// Every File Manager action runs as the site user in one short PHP process, so
// the kernel applies that user's own permissions: a link anywhere in the home,
// including the item an action names, can never point root at a system file.
// Root only validates the request and relays the listing or file content.

const FILE_MANAGER_READ_LIMIT = 5 * 1024 * 1024;

// Run as the site user with: home action path [name] [extra]. Exit codes:
// 2 invalid request, 3 not permitted, 4 archive tool failed, 5 partly deleted,
// 6 unsafe archive, 7 too large to open. Mutations print the folder listing.
const FILE_MANAGER_SCRIPT = <<<'PHP'
ini_set('display_errors', 'stderr');
error_reporting(E_ALL);

function within(string $home, string $real): bool
{
    return $real === $home || str_starts_with($real, $home . '/');
}

function present(string $path): bool
{
    return file_exists($path) || is_link($path);
}

/** The real path of an existing item named relative to the home. */
function existing(string $home, string $relative): string
{
    $relative = trim(str_replace('\\', '/', $relative), '/');
    if ($relative === '') return $home;
    foreach (explode('/', $relative) as $part) {
        if ($part === '' || $part === '.' || $part === '..') exit(2);
    }
    $real = realpath($home . '/' . $relative);
    if ($real === false || !within($home, $real)) exit(2);
    return $real;
}

function folder(string $home, string $relative): string
{
    $path = existing($home, $relative);
    if (!is_dir($path)) exit(2);
    return $path;
}

/** $folder/$name for a plain name. The item itself is never resolved. */
function child(string $folder, string $name): string
{
    if ($name === '' || $name === '.' || $name === '..' || str_contains($name, '/')) exit(2);
    return $folder . '/' . $name;
}

/** An existing item: its folder is resolved, a link it names is not followed. */
function item(string $home, string $relative): string
{
    $relative = trim(str_replace('\\', '/', $relative), '/');
    $slash = strrpos($relative, '/');
    $path = child(
        folder($home, $slash === false ? '' : substr($relative, 0, $slash)),
        $slash === false ? $relative : substr($relative, $slash + 1),
    );
    if (!present($path)) exit(2);
    return $path;
}

/** Creates the missing folders of $relative below the home, never through a link. */
function makeFolders(string $home, string $relative): string
{
    $relative = trim(str_replace('\\', '/', $relative), '/');
    if ($relative === '') return $home;
    $path = $home;
    foreach (explode('/', $relative) as $part) {
        if ($part === '' || $part === '.' || $part === '..') exit(2);
        $path .= '/' . $part;
        if (is_link($path) || (file_exists($path) && !is_dir($path))) exit(2);
        if (!is_dir($path) && !@mkdir($path, 0770)) exit(3);
    }
    $real = realpath($path);
    if ($real === false || !within($home, $real)) exit(2);
    return $real;
}

function listing(string $home, string $relative): void
{
    $directory = folder($home, $relative);
    $names = @scandir($directory);
    if ($names === false) exit(3);
    $items = [];
    foreach ($names as $name) {
        if ($name === '.' || $name === '..') continue;
        $path = $directory . '/' . $name;
        $items[] = [
            'name' => $name,
            'type' => is_dir($path) ? 'directory' : 'file',
            'size' => is_file($path) ? (int) @filesize($path) : 0,
            'modified' => gmdate(DATE_ATOM, @filemtime($path) ?: time()),
            'permissions' => substr(sprintf('%o', (int) @fileperms($path)), -4),
        ];
    }
    usort($items, fn($a, $b) => $a['type'] === $b['type'] ? strcasecmp($a['name'], $b['name']) : ($a['type'] === 'directory' ? -1 : 1));
    echo json_encode(
        ['path' => $home, 'relativePath' => trim($relative, '/'), 'items' => $items],
        JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE,
    );
}

/** Copies an item. Links are copied as links, never followed. */
function copyItem(string $from, string $to): bool
{
    if (is_link($from)) {
        $target = readlink($from);
        return $target !== false && @symlink($target, $to);
    }
    if (is_file($from)) return @copy($from, $to);
    if (!is_dir($from) || !@mkdir($to, 0700)) return false;
    $names = @scandir($from);
    if ($names === false) return false;
    foreach ($names as $name) {
        if ($name !== '.' && $name !== '..' && !copyItem($from . '/' . $name, $to . '/' . $name)) return false;
    }
    return @chmod($to, (fileperms($from) & 0777) & ~umask());
}

/** Deletes an item without following links. */
function removeItem(string $path): bool
{
    if (is_link($path) || !is_dir($path)) return @unlink($path);
    $names = @scandir($path);
    if ($names === false) return false;
    $removed = true;
    foreach ($names as $name) {
        if ($name !== '.' && $name !== '..') $removed = removeItem($path . '/' . $name) && $removed;
    }
    return $removed && @rmdir($path);
}

function writeInput(string $path): bool
{
    $output = @fopen($path, 'w');
    if (!$output) return false;
    $copied = stream_copy_to_stream(STDIN, $output);
    return fclose($output) && $copied !== false;
}

/** Runs an archive tool and returns its exit status and output. */
function tool(array $command, string $directory): array
{
    if (!is_executable($command[0])) exit(4);
    $process = proc_open($command, [0 => ['file', '/dev/null', 'r'], 1 => ['pipe', 'w'], 2 => ['file', '/dev/null', 'w']], $pipes, $directory);
    if (!is_resource($process)) exit(4);
    $output = (string) stream_get_contents($pipes[1]);
    fclose($pipes[1]);
    return [proc_close($process), $output];
}

$home = (string) ($argv[1] ?? '');
$action = (string) ($argv[2] ?? '');
$relative = (string) ($argv[3] ?? '');
$name = (string) ($argv[4] ?? '');
$extra = (string) ($argv[5] ?? '');
if ($home === '' || realpath($home) !== $home || !is_dir($home)) exit(2);

if ($action === 'list') {
    listing($home, $relative);
    exit(0);
}
if ($action === 'read') {
    $path = existing($home, $relative);
    $limit = (int) $name;
    if (!is_file($path)) exit(2);
    if (filesize($path) > $limit) exit(7);
    $input = @fopen($path, 'rn');
    if (!$input) exit(3);
    stream_copy_to_stream($input, STDOUT, $limit + 1);
    exit(0);
}
if ($action === 'paste') {
    $directory = folder($home, $relative);
    $source = item($home, $name);
    $destination = child($directory, substr($source, strrpos($source, '/') + 1));
    if (present($destination) || str_starts_with($destination . '/', $source . '/')) exit(2);
    if ($extra === 'cut') {
        if (!@rename($source, $destination)) exit(3);
    } elseif (!copyItem($source, $destination)) {
        if (present($destination)) removeItem($destination);
        exit(3);
    }
    listing($home, $relative);
    exit(0);
}

$directory = folder($home, $relative);
$path = child($directory, $name);
switch ($action) {
    case 'new-file':
        if (present($path)) exit(2);
        $handle = @fopen($path, 'x');
        if (!$handle) exit(3);
        fclose($handle);
        break;
    case 'new-folder':
        if (present($path)) exit(2);
        if (!@mkdir($path, 0770)) exit(3);
        break;
    case 'upload':
        if (is_dir($path)) exit(2);
        if (!writeInput($path)) exit(3);
        break;
    case 'save-file':
        if (!is_file($path)) exit(2);
        if (!writeInput($path)) exit(3);
        break;
    case 'rename':
        $destination = child($directory, $extra);
        if (!present($path) || present($destination)) exit(2);
        if (!@rename($path, $destination)) exit(3);
        break;
    case 'duplicate':
        $extension = pathinfo($name, PATHINFO_EXTENSION);
        $destination = child($directory, pathinfo($name, PATHINFO_FILENAME) . '-copy' . ($extension !== '' ? '.' . $extension : ''));
        if (!present($path) || is_dir($path) || present($destination)) exit(2);
        if (!@copy($path, $destination)) exit(3);
        break;
    case 'chmod':
        if (!present($path) || preg_match('/^[0-7]{3,4}$/', $extra) !== 1) exit(2);
        if (!@chmod($path, octdec($extra))) exit(3);
        break;
    case 'delete':
        if (!present($path)) exit(2);
        if (!removeItem($path)) exit(5);
        break;
    case 'compress':
        if (!present($path) || preg_match('/^.+\.(zip|7z|rar|tar\.gz|tgz)$/i', $extra) !== 1) exit(2);
        $destination = child($directory, $extra);
        if (present($destination)) exit(2);
        $type = preg_match('/\.(tar\.gz|tgz)$/i', $extra) ? 'tar.gz' : strtolower(pathinfo($extra, PATHINFO_EXTENSION));
        $command = match ($type) {
            'zip' => ['/usr/bin/zip', '-r', '-q', $destination, $name],
            '7z' => ['/usr/bin/7z', 'a', $destination, $name],
            'rar' => ['/usr/bin/rar', 'a', $destination, $name],
            default => ['/usr/bin/tar', 'czf', $destination, '--', $name],
        };
        if (tool($command, $directory)[0] !== 0) exit(4);
        break;
    case 'extract':
        if (!is_file($path)) exit(2);
        $type = preg_match('/\.(tar\.gz|tgz)$/i', $name) ? 'tar.gz' : strtolower(pathinfo($name, PATHINFO_EXTENSION));
        if (!in_array($type, ['zip', '7z', 'rar', 'tar.gz'], true)) exit(2);
        $target = makeFolders($home, $extra);
        if ($type === 'tar.gz') {
            // Paths and entry types are checked first: absolute or parent
            // paths, links and special files are refused.
            [$listed, $names] = tool(['/usr/bin/tar', 'tzf', $path], $directory);
            [$described, $details] = tool(['/usr/bin/tar', 'tvzf', $path], $directory);
            if ($listed !== 0 || $described !== 0) exit(4);
            foreach (preg_split('/\R/', trim($names)) ?: [] as $entry) {
                $entry = str_replace('\\', '/', $entry);
                if (str_starts_with($entry, '/') || in_array('..', explode('/', trim($entry, '/')), true)) exit(6);
            }
            foreach (preg_split('/\R/', trim($details)) ?: [] as $entry) {
                if ($entry !== '' && !in_array($entry[0], ['-', 'd'], true)) exit(6);
            }
            $command = ['/usr/bin/tar', 'xzf', $path, '--no-same-owner', '--no-same-permissions', '-C', $target];
        } else {
            $command = match ($type) {
                'zip' => ['/usr/bin/unzip', '-q', '-o', $path, '-d', $target],
                '7z' => ['/usr/bin/7z', 'x', '-y', '-o' . $target, $path],
                default => ['/usr/bin/unrar', 'x', '-y', $path, $target . '/'],
            };
        }
        if (tool($command, $directory)[0] !== 0) exit(4);
        break;
    default:
        exit(2);
}
listing($home, $relative);
PHP;

/**
 * Runs one File Manager action as the site user. Returns the file content for
 * read and the folder listing otherwise; responds with an error on failure.
 */
function runFileManager(Site $site, string $action, array $args, ?string $stdin = null): array|string
{
    $home = realSiteDirectory($site);
    if (!$home) respond(['ok' => false, 'code' => 'SITE_NOT_FOUND']);
    $args = array_map('strval', $args);
    foreach ($args as $value) {
        if (strlen($value) > 4096 || str_contains($value, "\0")) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
    }
    $read = $action === 'read';
    $result = runSiteCommand(
        $site,
        array_merge([PHP_BINARY, '-n', '-r', FILE_MANAGER_SCRIPT, '--', $home, $action], $args),
        600,
        false,
        [],
        $home,
        $stdin,
        $read ? FILE_MANAGER_READ_LIMIT + 1 : 64 * 1024 * 1024,
    );
    if ($result['timedOut']) {
        respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'The file operation took too long and was stopped.']);
    }
    $failure = [
        3 => 'The site user does not have permission to do that.',
        4 => 'The archive tool failed. Check that the archive is valid and the tool is installed.',
        5 => 'Some items could not be deleted with the site user\'s permissions.',
        6 => 'The archive contains links, special files or paths outside the destination folder.',
    ][$result['code']] ?? null;
    if ($failure !== null) respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => $failure]);
    if ($result['code'] !== 0) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
    if ($read) {
        if (strlen($result['stdout']) > FILE_MANAGER_READ_LIMIT) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
        return $result['stdout'];
    }
    $listing = json_decode($result['stdout'], true);
    if (!is_array($listing) || !is_array($listing['items'] ?? null)) {
        respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'The folder listing could not be read.']);
    }
    return $listing;
}

function fileManagerListing(Site $site, ?string $relative = null): array
{
    return runFileManager($site, 'list', [$relative ?? 'htdocs/' . configuredSiteRootDirectory($site)]);
}

function deleteTree(string $path): void
{
    if (is_link($path) || is_file($path)) { unlink($path); return; }
    foreach (scandir($path) ?: [] as $name) if ($name !== '.' && $name !== '..') deleteTree($path . '/' . $name);
    rmdir($path);
}


// --- Environment management ---------------------------------------------------
// One canonical view of a site's environment variables: dotenv files in the
// application root plus a marker-tagged, Panelavo-managed export block in the
// site user's ~/.profile. Saving keeps both sides in sync so applications get
// their variables whether they read .env themselves or inherit a login-shell
// environment (SSH, cron, terminal). PM2 launches through Operations also
// receive the .env variables directly (see dotenvOperationEnv), so nothing
// depends on the application parsing .env.

const PANELAVO_ENV_FILES = ['.env', '.env.local', '.env.production'];
const PANELAVO_PROFILE_START = '# >>> panelavo:env >>> managed by Panelavo — do not edit inside this block';
const PANELAVO_PROFILE_END = '# <<< panelavo:env <<<';

function parseEnvContent(string $content): array
{
    $entries = [];
    foreach (preg_split('/\R/', $content) ?: [] as $line) {
        $line = ltrim($line);
        if ($line === '' || str_starts_with($line, '#')) continue;
        if (str_starts_with($line, 'export ')) $line = ltrim(substr($line, 7));
        if (!preg_match('/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/', $line, $m)) continue;
        $value = trim($m[2]);
        if ($value !== '' && ($value[0] === '"' || $value[0] === "'")) {
            $quote = $value[0];
            if (strlen($value) >= 2 && str_ends_with($value, $quote)) {
                $value = substr($value, 1, -1);
                if ($quote === '"') $value = str_replace(['\\"', '\\n', '\\\\'], ['"', "\n", '\\'], $value);
            }
        } elseif (($hash = strpos($value, ' #')) !== false) {
            $value = rtrim(substr($value, 0, $hash));
        }
        $entries[$m[1]] = $value;
    }
    return $entries;
}

function formatEnvValue(string $value): string
{
    if ($value !== '' && preg_match('#^[A-Za-z0-9_@./:+,=-]+$#', $value)) return $value;
    return '"' . str_replace(['\\', '"', "\n"], ['\\\\', '\\"', '\\n'], $value) . '"';
}

// Rewrites a dotenv file in place: known keys keep their position, removed
// keys disappear, new keys are appended, and comments/unknown lines survive.
function renderEnvFile(string $existing, array $entries): string
{
    $out = [];
    $handled = [];
    foreach ($existing === '' ? [] : (preg_split('/\R/', $existing) ?: []) as $line) {
        $probe = ltrim($line);
        if (str_starts_with($probe, 'export ')) $probe = ltrim(substr($probe, 7));
        $key = preg_match('/^([A-Za-z_][A-Za-z0-9_]*)\s*=/', $probe, $m) ? $m[1] : null;
        if ($key === null) { $out[] = $line; continue; }
        if (!array_key_exists($key, $entries)) continue;
        if (!isset($handled[$key])) { $out[] = $key . '=' . formatEnvValue((string) $entries[$key]); $handled[$key] = true; }
    }
    foreach ($entries as $key => $value) {
        if (!isset($handled[$key])) $out[] = $key . '=' . formatEnvValue((string) $value);
    }
    while ($out && trim((string) end($out)) === '') array_pop($out);
    return $out ? implode("\n", $out) . "\n" : '';
}

function validateEnvEntries(mixed $submitted): array
{
    if (!is_array($submitted) || count($submitted) > 200) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
    $entries = [];
    foreach ($submitted as $entry) {
        $key = is_array($entry) ? (string) ($entry['key'] ?? '') : '';
        $value = is_array($entry) ? (string) ($entry['value'] ?? '') : '';
        if (!preg_match('/^[A-Za-z_][A-Za-z0-9_]{0,127}$/', $key)) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
        if (strlen($value) > 4096 || preg_match('/[\0\r\n]/', $value)) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
        $entries[$key] = $value;
    }
    return $entries;
}

function siteProfilePath(Site $site): string
{
    return '/home/' . $site->getUser() . '/.profile';
}

/** Variables in the managed export block of a profile's content. */
function profileEnvEntries(string $content): array
{
    $inside = false;
    $block = [];
    foreach (preg_split('/\R/', $content) ?: [] as $line) {
        if (str_starts_with(trim($line), '# >>> panelavo:env >>>')) { $inside = true; continue; }
        if (trim($line) === PANELAVO_PROFILE_END) { $inside = false; continue; }
        if ($inside) $block[] = $line;
    }
    return parseEnvContent(implode("\n", $block));
}

// Replaces the managed export block (creating ~/.profile when missing) so a
// login shell — SSH, the panel terminal, cron — sees the same variables as
// the synced .env. Everything outside the markers is preserved verbatim. The
// profile is the site user's own file, so it is read and written as them.
function writeSiteProfileEnv(Site $site, array $entries): void
{
    $path = siteProfilePath($site);
    $content = readFilesAsSiteUser($site, [$path])[0];
    // Never rewrite a profile that could not be read whole.
    if ($content === false) {
        respond(['ok' => false, 'code' => 'INVALID_REQUEST', 'message' => 'The site user\'s ~/.profile is too large or unreadable to update.']);
    }
    $content = (string) $content;
    $kept = [];
    $inside = false;
    foreach ($content === '' ? [] : (preg_split('/\R/', $content) ?: []) as $line) {
        if (str_starts_with(trim($line), '# >>> panelavo:env >>>')) { $inside = true; continue; }
        if (trim($line) === PANELAVO_PROFILE_END) { $inside = false; continue; }
        if (!$inside) $kept[] = $line;
    }
    while ($kept && trim((string) end($kept)) === '') array_pop($kept);
    $block = [PANELAVO_PROFILE_START];
    foreach ($entries as $key => $value) {
        $block[] = 'export ' . $key . "='" . str_replace("'", "'\\''", (string) $value) . "'";
    }
    $block[] = PANELAVO_PROFILE_END;
    $next = ($kept ? implode("\n", $kept) . "\n\n" : '') . implode("\n", $block) . "\n";
    if (!writeFileAsSiteUser($site, $path, $next, 0644)) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
}

function envSection(Site $site): array
{
    $root = siteRootPath($site);
    // One read as the site user: the dotenv files, then ~/.profile.
    $contents = readFilesAsSiteUser($site, array_merge(
        array_map(static fn(string $name): string => $root . '/' . $name, PANELAVO_ENV_FILES),
        [siteProfilePath($site)],
    ));
    $files = [];
    foreach (PANELAVO_ENV_FILES as $index => $name) {
        $entries = [];
        foreach (is_string($contents[$index]) ? parseEnvContent($contents[$index]) : [] as $key => $value) {
            $entries[] = ['key' => $key, 'value' => $value];
        }
        $files[] = ['name' => $name, 'exists' => $contents[$index] !== null, 'entries' => $entries];
    }
    $profile = [];
    $profileContent = $contents[count(PANELAVO_ENV_FILES)];
    foreach (profileEnvEntries(is_string($profileContent) ? $profileContent : '') as $key => $value) {
        $profile[] = ['key' => $key, 'value' => $value];
    }
    return ['path' => $root, 'files' => $files, 'userEnv' => $profile, 'profilePath' => siteProfilePath($site)];
}

// Site-owned .env variables injected into PM2 launches so applications that
// never parse .env still start with their configured environment. Keys are
// restricted to the shape runSiteCommand accepts; oversized or unusual
// entries are skipped rather than failing the launch, and reserved process
// variables are never overridden. The file is read as the site user.
function dotenvOperationEnv(Site $site, string $root): array
{
    $content = readFilesAsSiteUser($site, [$root . '/.env'])[0];
    $reserved = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'IFS', 'ENV', 'BASH_ENV'];
    $env = [];
    foreach (is_string($content) ? parseEnvContent($content) : [] as $key => $value) {
        if (!preg_match('/^[A-Z_][A-Z0-9_]{0,63}$/', $key)) continue;
        if (in_array($key, $reserved, true) || str_starts_with($key, 'LD_')) continue;
        if (strlen($value) > 500 || str_contains($value, "\0")) continue;
        $env[$key] = $value;
        if (count($env) >= 100) break;
    }
    return $env;
}

// --- Backups ------------------------------------------------------------------
// On-demand, on-server snapshots of a site: a gzip tar of the application root
// plus a clpctl gzip export of each selected database, under
// /home/<user>/backups/<id>/ with a manifest. Snapshots are browsable and
// downloadable through the File Manager (or SFTP/terminal for large ones), and
// the newest PANELAVO_BACKUP_RETENTION are kept. A backup is created
// atomically: any failed step removes the partial snapshot so a listed backup
// is always complete.

const PANELAVO_BACKUP_RETENTION = 10;

function backupsBase(Site $site): string
{
    $home = realSiteDirectory($site);
    if (!$home) respond(['ok' => false, 'code' => 'SITE_NOT_FOUND']);
    if (!file_exists($home . '/backups') && !is_link($home . '/backups')) {
        // Created by the site user, who owns the snapshots kept in it.
        runSiteCommand($site, ['/usr/bin/mkdir', '-m', '0750', '--', $home . '/backups'], 30, false, [], $home);
    }
    $real = realSiteDirectory($site, 'backups');
    if (!$real) respond(['ok' => false, 'code' => 'INVALID_REQUEST', 'message' => 'The backups folder must be a real folder in the site user\'s home, not a link.']);
    return $real;
}

/** A string from a manifest or journal the site user controls; anything else reads as $default. */
function backupText(mixed $value, string $default = ''): string
{
    return is_scalar($value) ? (string) $value : $default;
}

function restoreJournalUnresolved(mixed $journal): bool
{
    return is_array($journal) && in_array(backupText($journal['state'] ?? ''), ['restoring', 'recovering', 'recovery-failed'], true);
}

// Everything in the backups folder belongs to the site user, so root never
// touches it: listing, checksums, writing records, moving and deleting
// snapshots all run in this short PHP process as the site user. Run with:
// <backups folder> <action> [args]. Exit codes: 2 invalid request, 3 failed,
// 5 partly deleted, 10-15 restore-tree steps (see exactRestoreFiles).
const BACKUP_SCRIPT = <<<'PHP'
ini_set('display_errors', 'stderr');
error_reporting(E_ALL);

function kind(string $path): int
{
    $stat = @lstat($path);
    return is_array($stat) ? $stat['mode'] & 0170000 : 0;
}

function plainName(string $name): string
{
    if ($name === '' || $name === '.' || $name === '..' || strlen($name) > 255 || str_contains($name, '/')) exit(2);
    return $name;
}

/** A snapshot folder directly in the backups folder, never a link. */
function snapshot(string $base, string $name): string
{
    $path = $base . '/' . plainName($name);
    if (kind($path) !== 0040000) exit(2);
    return $path;
}

/** A payload path in a snapshot, or '' when its databases folder is not a real folder. */
function payload(string $directory, string $relative): string
{
    if (preg_match('#^(files\.tar\.gz|databases/[A-Za-z0-9_-]{1,64}\.sql\.gz)$#', $relative) !== 1) exit(2);
    if (str_contains($relative, '/') && kind($directory . '/databases') !== 0040000) return '';
    return $directory . '/' . $relative;
}

function record(string $path): ?array
{
    if (kind($path) !== 0100000 || (int) @filesize($path) > 1048576) return null;
    $content = @file_get_contents($path, false, null, 0, 1048576);
    $decoded = is_string($content) ? json_decode($content, true) : null;
    return is_array($decoded) ? $decoded : null;
}

/** Deletes an item without following links. */
function removeItem(string $path): bool
{
    if (is_link($path) || !is_dir($path)) return @unlink($path);
    $names = @scandir($path);
    if ($names === false) return false;
    $removed = true;
    foreach ($names as $name) {
        if ($name !== '.' && $name !== '..') $removed = removeItem($path . '/' . $name) && $removed;
    }
    return $removed && @rmdir($path);
}

/** Writes stdin to a new file, durably, and prints how many bytes it wrote. */
function receive(string $path): bool
{
    $output = @fopen($path, 'x');
    if (!$output) return false;
    $bytes = stream_copy_to_stream(STDIN, $output);
    $saved = $bytes !== false && fflush($output) && (!function_exists('fsync') || fsync($output));
    fclose($output);
    if (!$saved || !@chmod($path, 0640)) {
        @unlink($path);
        return false;
    }
    echo $bytes;
    return true;
}

function untar(string $archive, string $directory): int
{
    $process = proc_open(['/usr/bin/tar', 'xzf', $archive, '-C', $directory], [0 => ['file', '/dev/null', 'r'], 1 => ['file', '/dev/null', 'w'], 2 => ['file', '/dev/null', 'w']], $pipes);
    return is_resource($process) ? proc_close($process) : 1;
}

$base = (string) ($argv[1] ?? '');
$action = (string) ($argv[2] ?? '');
$args = array_map('strval', array_slice($argv, 3));
if ($base === '' || realpath($base) !== $base || kind($base) !== 0040000) exit(2);

switch ($action) {
    case 'scan':
        $entries = [];
        foreach (@scandir($base) ?: [] as $name) {
            $path = $base . '/' . $name;
            $stat = @lstat($path);
            if ($name === '.' || $name === '..' || !is_array($stat) || ($stat['mode'] & 0170000) !== 0040000) continue;
            $entries[] = [
                'name' => $name,
                'modified' => (int) $stat['mtime'],
                'hasManifest' => kind($path . '/manifest.json') === 0100000,
                'manifest' => record($path . '/manifest.json'),
                'journal' => record($path . '/restore-journal.json'),
            ];
        }
        echo json_encode($entries, JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE);
        break;
    case 'verify':
        $directory = snapshot($base, $args[0] ?? '');
        $found = [];
        foreach (array_slice($args, 1) as $relative) {
            $path = payload($directory, $relative);
            $found[$relative] = $path !== '' && kind($path) === 0100000
                ? ['bytes' => (int) filesize($path), 'sha256' => (string) hash_file('sha256', $path)]
                : null;
        }
        echo json_encode((object) $found, JSON_UNESCAPED_SLASHES);
        break;
    case 'mkdir':
        $path = $base . '/' . plainName($args[0] ?? '');
        if (!@mkdir($path, 0750)) exit(3);
        foreach (array_slice($args, 1) as $child) {
            if (!@mkdir($path . '/' . plainName($child), 0750)) exit(3);
        }
        break;
    case 'write':
        // Atomically replaces a snapshot's manifest or restore journal.
        $directory = snapshot($base, $args[0] ?? '');
        $name = $args[1] ?? '';
        if (!in_array($name, ['manifest.json', 'restore-journal.json'], true)) exit(2);
        $temporary = $directory . '/.' . $name . '.tmp-' . bin2hex(random_bytes(6));
        if (!receive($temporary)) exit(3);
        if (!@rename($temporary, $directory . '/' . $name)) {
            @unlink($temporary);
            exit(3);
        }
        break;
    case 'receive':
        // A database dump that root streams in from its own private copy.
        $path = payload(snapshot($base, $args[0] ?? ''), $args[1] ?? '');
        if ($path === '' || !str_contains($args[1], '/') || !receive($path)) exit(3);
        break;
    case 'send':
        $path = payload(snapshot($base, $args[0] ?? ''), $args[1] ?? '');
        if ($path === '' || kind($path) !== 0100000) exit(2);
        $input = @fopen($path, 'rn');
        if (!$input || stream_copy_to_stream($input, STDOUT) === false) exit(3);
        break;
    case 'rename':
        $from = snapshot($base, $args[0] ?? '');
        $to = $base . '/' . plainName($args[1] ?? '');
        if (kind($to) !== 0 || !@rename($from, $to)) exit(3);
        break;
    case 'remove':
        $path = $base . '/' . plainName($args[0] ?? '');
        if (kind($path) !== 0 && !removeItem($path)) exit(5);
        break;
    case 'restore-tree':
        // Puts the application root back exactly as a recovery archive holds
        // it, or removes a root the restore created.
        $root = $args[0] ?? '';
        $parent = dirname($root);
        if ($root === '' || $root[0] !== '/' || realpath($parent) !== $parent) exit(2);
        if (($args[2] ?? '') !== '1') {
            if (kind($root) !== 0 && !removeItem($root)) exit(15);
            break;
        }
        $archive = $args[1] ?? '';
        if ($archive === '' || kind($archive) !== 0100000) exit(10);
        $staging = $parent . '/.panelavo-recovery-' . bin2hex(random_bytes(8));
        $failed = $parent . '/.panelavo-failed-restore-' . bin2hex(random_bytes(8));
        if (!@mkdir($staging, 0755)) exit(11);
        if (untar($archive, $staging) !== 0) {
            removeItem($staging);
            exit(12);
        }
        if (kind($root) === 0) {
            if (!@rename($staging, $root)) {
                removeItem($staging);
                exit(13);
            }
            break;
        }
        if (!@rename($root, $failed)) {
            removeItem($staging);
            exit(14);
        }
        if (!@rename($staging, $root)) {
            @rename($failed, $root);
            if (kind($staging) !== 0) removeItem($staging);
            exit(13);
        }
        removeItem($failed);
        break;
    default:
        exit(2);
}
PHP;

/** Runs a backups-folder action as the site user. */
function runBackupHelper(
    Site $site,
    string $action,
    array $args = [],
    ?string $stdin = null,
    ?string $stdinFile = null,
    ?string $stdoutFile = null,
    int $outputLimit = 65536,
): array {
    $base = backupsBase($site);
    return runSiteCommand(
        $site,
        array_merge([PHP_BINARY, '-n', '-r', BACKUP_SCRIPT, '--', $base, $action], array_map('strval', $args)),
        900,
        false,
        [],
        $base,
        $stdin,
        $outputLimit,
        $stdinFile,
        $stdoutFile,
    );
}

/** Every folder in the backups folder with its manifest and restore journal, read as the site user. */
function backupSnapshots(Site $site): array
{
    $result = runBackupHelper($site, 'scan', outputLimit: 16 * 1024 * 1024);
    $entries = $result['code'] === 0 ? json_decode($result['stdout'], true) : null;
    if (!is_array($entries)) {
        respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'The backups folder could not be read as the site user.']);
    }
    return array_values(array_filter($entries, static fn($entry): bool => is_array($entry) && is_string($entry['name'] ?? null)));
}

/** The snapshot named $id, or a refusal when there is none. */
function backupSnapshot(Site $site, string $id): array
{
    if (preg_match('/^[A-Za-z0-9-]{1,64}$/', $id) === 1) {
        foreach (backupSnapshots($site) as $snapshot) {
            if ($snapshot['name'] === $id) return $snapshot;
        }
    }
    respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
}

function removeBackupFolder(Site $site, string $name): bool
{
    return runBackupHelper($site, 'remove', [$name])['code'] === 0;
}

/** Sizes and SHA-256 digests of payloads in a snapshot, read as the site user. */
function backupPayloadSums(Site $site, string $snapshot, array $paths): ?array
{
    $result = runBackupHelper($site, 'verify', array_merge([$snapshot], $paths));
    $found = $result['code'] === 0 ? json_decode($result['stdout'], true) : null;
    return is_array($found) ? $found : null;
}

const PANELAVO_DUMP_STAGING_ROOT = '/var/lib/panelavo/database-dumps';
const PANELAVO_DUMP_SIGNING_KEY = '/var/lib/panelavo/database-dump-signing.key';

/**
 * The signature that binds one exported dump to its site user, database,
 * snapshot file, size and digest. clpctl imports with the database server's
 * administrator account, so it may only import dumps that root exported
 * itself; the snapshot folder belongs to the site user, who could otherwise
 * swap in SQL that reaches other sites' databases.
 */
function databaseDumpSignature(string $key, string $siteUser, string $name, string $file, int $bytes, string $sha256): string
{
    return hash_hmac('sha256', implode("\n", ['panelavo-database-dump-v1', $siteUser, $name, $file, (string) $bytes, strtolower($sha256)]), $key);
}

/** The root-only key for databaseDumpSignature(), created on first use. */
function databaseDumpSigningKey(): string
{
    $path = PANELAVO_DUMP_SIGNING_KEY;
    $directory = dirname($path);
    if (!is_dir($directory) && !is_link($directory)) @mkdir($directory, 0755, true);
    $stat = @lstat($directory);
    if (realpath($directory) !== $directory || !is_array($stat) || (int) $stat['uid'] !== 0 || ($stat['mode'] & 0170000) !== 0040000) {
        throw new RuntimeException('The database dump signing folder is not a root-owned folder.');
    }
    if (!file_exists($path) && !is_link($path)) {
        // Written in full under a temporary name, then linked into place:
        // link() fails when another process created the key first.
        $temporary = $path . '.tmp-' . bin2hex(random_bytes(6));
        $handle = @fopen($temporary, 'x');
        if ($handle !== false) {
            @chmod($temporary, 0600);
            fwrite($handle, bin2hex(random_bytes(32)));
            fflush($handle);
            fclose($handle);
            @link($temporary, $path);
            @unlink($temporary);
        }
    }
    $stat = @lstat($path);
    if (!is_array($stat) || ($stat['mode'] & 0170000) !== 0100000 || (int) $stat['uid'] !== 0 || ($stat['mode'] & 0077) !== 0) {
        throw new RuntimeException('The database dump signing key is not a private root-owned file.');
    }
    $key = (string) @file_get_contents($path);
    if (preg_match('/^[a-f0-9]{64}$/', $key) !== 1) throw new RuntimeException('The database dump signing key is damaged.');
    return $key;
}

/** True when root signed this snapshot payload (see databaseDumpSignature()). */
function databaseDumpSigned(Site $site, array $payload): bool
{
    $signature = $payload['signature'] ?? null;
    if (!is_string($signature) || preg_match('/^[a-f0-9]{64}$/', $signature) !== 1 || !is_int($payload['bytes'] ?? null)) return false;
    try {
        $key = databaseDumpSigningKey();
    } catch (RuntimeException) {
        return false;
    }
    return hash_equals(
        databaseDumpSignature($key, (string) $site->getUser(), (string) $payload['name'], (string) $payload['path'], $payload['bytes'], (string) $payload['sha256']),
        $signature,
    );
}

/**
 * Runs a .sql or .sql.gz file in the site home (a path relative to it) with
 * the rights of the database's own read-write user. Used for every dump root
 * did not export and sign itself, such as a backup made before dumps were
 * signed or a file the site user uploaded. The mysql client runs as the site
 * user and opens the file itself, so neither root nor the MySQL administrator
 * reads SQL the site user could have written, and the SQL reaches nothing
 * beyond that database and the site user's own files. Statements that need
 * administrator rights, such as a DEFINER for another account, fail it. The
 * password goes over standard input: other local users can list command
 * lines, never a process's environment.
 */
function importDumpAsDatabaseUser(Site $site, string $name, string $path, string $label): void
{
    $database = databaseGatewayDatabase($site, $name);
    if (!$database) throw new RuntimeException($label . ' failed for "' . $name . '": the database no longer exists.');
    $state = databaseGatewayState();
    $endpointUser = (string) ($state['endpoints'][(string) $database->getId()]['username'] ?? '');
    $account = null;
    foreach ($database->getUsers()->toArray() as $candidate) {
        if ((string) $candidate->getUserName() === $endpointUser) continue;
        if ($candidate->getPermissions() === DatabaseUser::PERMISSIONS_READ_WRITE) { $account = $candidate; break; }
    }
    if (!$account) throw new RuntimeException($label . ' failed for "' . $name . '": the database has no read-write user, and Panelavo runs a dump it did not sign only with that user\'s rights.');
    $server = $database->getDatabaseServer();
    $home = realSiteDirectory($site);
    if ($home === null) throw new RuntimeException($label . ' failed for "' . $name . '": the site home is unavailable.');
    // A gzip file is tested whole before any SQL runs.
    $script = 'IFS= read -r MYSQL_PWD || exit 70; export MYSQL_PWD; f=$1; shift; '
        . 'case $f in *.[gG][zZ]) gunzip -t -- "$f" && gunzip -c -- "$f" | "$@" ;; *) "$@" < "$f" ;; esac';
    $result = runSiteCommand(
        $site,
        [
            '/bin/sh', '-c', $script, 'sh', './' . ltrim($path, '/'),
            'mysql', '--protocol=TCP', '--host=' . $server->getHost(), '--port=' . $server->getPort(),
            '--user=' . $account->getUserName(), '--database=' . $name, '--binary-mode', '--batch',
        ],
        900,
        false,
        [],
        $home,
        (string) $account->getDecryptedPassword() . "\n",
        65536,
    );
    if ($result['code'] !== 0) {
        throw new RuntimeException($label . ' failed for "' . $name . '" (run as database user ' . $account->getUserName() . '): ' . (trim($result['stderr'] ?: $result['stdout']) ?: 'mysql error'));
    }
}

/**
 * A new root-only folder for one database dump on its way between clpctl and
 * a snapshot. clpctl reads and writes only here; the snapshot side of the copy
 * runs as the site user. Folders a killed broker left behind are removed.
 */
function privateDumpFolder(): string
{
    $root = PANELAVO_DUMP_STAGING_ROOT;
    $parent = dirname($root);
    if (!is_dir($parent) && !is_link($parent)) @mkdir($parent, 0755, true);
    if (!is_dir($root) && !is_link($root)) @mkdir($root, 0700);
    foreach ([$parent, $root] as $folder) {
        $stat = @lstat($folder);
        if (realpath($folder) !== $folder || !is_array($stat) || (int) $stat['uid'] !== 0 || ($stat['mode'] & 0170000) !== 0040000) {
            throw new RuntimeException('The private database dump folder is not a root-owned folder.');
        }
    }
    @chmod($root, 0700);
    foreach (scandir($root) ?: [] as $name) {
        if (preg_match('/^[a-f0-9]{24}$/', $name) === 1 && (int) @filemtime($root . '/' . $name) < time() - 86400) deleteTree($root . '/' . $name);
    }
    $folder = $root . '/' . bin2hex(random_bytes(12));
    if (!@mkdir($folder, 0700)) throw new RuntimeException('A private database dump folder could not be created.');
    return $folder;
}

/** Exports a database with clpctl into a root-only folder, then streams it into the snapshot as the site user. */
function exportDatabaseIntoSnapshot(Site $site, string $snapshot, string $name): array
{
    $folder = privateDumpFolder();
    try {
        $file = $folder . '/' . $name . '.sql.gz';
        $result = runSiteCommand($site, ['clpctl', 'db:export', '--databaseName=' . $name, '--file=' . $file], 900, true, [], $folder);
        if ($result['code'] !== 0 || is_link($file) || !is_file($file)) {
            throw new RuntimeException('Database export failed for "' . $name . '": ' . (trim($result['stderr'] ?: $result['stdout']) ?: 'clpctl error'));
        }
        $bytes = filesize($file);
        $digest = hash_file('sha256', $file);
        if (!is_int($bytes) || !is_string($digest)) throw new RuntimeException('The database export checksum could not be calculated for "' . $name . '".');
        $copy = runBackupHelper($site, 'receive', [$snapshot, 'databases/' . $name . '.sql.gz'], stdinFile: $file);
        if ($copy['code'] !== 0 || trim($copy['stdout']) !== (string) $bytes) {
            throw new RuntimeException('The database export for "' . $name . '" could not be saved in the snapshot as the site user.');
        }
        $entry = ['name' => $name, 'file' => 'databases/' . $name . '.sql.gz', 'bytes' => $bytes, 'sha256' => $digest];
        try {
            $entry['signature'] = databaseDumpSignature(databaseDumpSigningKey(), (string) $site->getUser(), $name, $entry['file'], $bytes, $digest);
        } catch (RuntimeException) {
            // An unsigned dump is still restored, with the database user's rights.
        }
        return $entry;
    } finally {
        deleteTree($folder);
    }
}

/**
 * Copies a checked database payload out of a snapshot as the site user into a
 * root-only folder, checks that copy against the manifest again and imports it
 * with clpctl, so clpctl never reads a path in the site home. Only dumps root
 * signed go to clpctl; others are imported with the database user's rights
 * (importDumpAsDatabaseUser()).
 */
function importSnapshotDatabase(Site $site, string $snapshot, array $payload, string $label): void
{
    $name = (string) $payload['name'];
    // Recovery reapplies every database in the journal, so the ownership check
    // that restore does up front must hold here as well: a database deleted
    // since the backup may now belong to another site.
    if (!in_array($name, siteDatabaseNames($site), true)) {
        throw new RuntimeException($label . ' skipped "' . $name . '": the website no longer owns that database.');
    }
    $folder = privateDumpFolder();
    try {
        $file = $folder . '/' . $name . '.sql.gz';
        $copy = runBackupHelper($site, 'send', [$snapshot, (string) $payload['path']], stdoutFile: $file);
        if ($copy['code'] !== 0 || !is_file($file)) {
            throw new RuntimeException($label . ' failed for "' . $name . '": the dump could not be read as the site user.');
        }
        if (filesize($file) !== $payload['bytes'] || !hash_equals((string) $payload['sha256'], (string) hash_file('sha256', $file))) {
            throw new RuntimeException($label . ' failed for "' . $name . '": the dump changed after it was checked.');
        }
        if (!databaseDumpSigned($site, $payload)) {
            // The site user reads the dump from its own snapshot.
            importDumpAsDatabaseUser($site, $name, 'backups/' . $snapshot . '/' . $payload['path'], $label);
            return;
        }
        $result = runSiteCommand($site, ['clpctl', 'db:import', '--databaseName=' . $name, '--file=' . $file], 900, true, [], $folder);
        if ($result['code'] !== 0) {
            throw new RuntimeException($label . ' failed for "' . $name . '": ' . (trim($result['stderr'] ?: $result['stdout']) ?: 'clpctl error'));
        }
    } finally {
        deleteTree($folder);
    }
}

function backupPayloads(array $manifest, string $scope = 'all'): array
{
    if (!in_array($scope, ['all', 'files', 'databases'], true)) throw new RuntimeException('The restore scope is invalid.');
    $payloads = [];
    if ($scope !== 'databases' && !empty($manifest['files'])) {
        $file = (array) $manifest['files'];
        $payloads[] = [
            'kind' => 'files',
            'name' => 'website files',
            'path' => (string) ($file['archive'] ?? ''),
            'bytes' => $file['bytes'] ?? null,
            'sha256' => strtolower((string) ($file['sha256'] ?? '')),
        ];
    }
    if ($scope !== 'files') {
        foreach ((array) ($manifest['databases'] ?? []) as $database) {
            $database = (array) $database;
            $name = (string) ($database['name'] ?? '');
            $payloads[] = [
                'kind' => 'database',
                'name' => $name,
                'path' => (string) ($database['file'] ?? ''),
                'bytes' => $database['bytes'] ?? null,
                'sha256' => strtolower((string) ($database['sha256'] ?? '')),
                'signature' => is_string($database['signature'] ?? null) ? $database['signature'] : null,
            ];
        }
    }
    return $payloads;
}

/** The payloads a manifest promises for a scope, refusing metadata that cannot be verified. */
function expectedBackupPayloads(array $manifest, string $scope = 'all'): array
{
    $expected = [];
    foreach (backupPayloads($manifest, $scope) as $payload) {
        $name = (string) $payload['name'];
        $expectedPath = $payload['kind'] === 'files' ? 'files.tar.gz' : 'databases/' . $name . '.sql.gz';
        if (($payload['kind'] === 'database' && preg_match('/^[A-Za-z0-9_-]{1,64}$/', $name) !== 1)
            || (string) $payload['path'] !== $expectedPath
            || !is_int($payload['bytes'])
            || $payload['bytes'] < 0
            || preg_match('/^[a-f0-9]{64}$/', (string) $payload['sha256']) !== 1) {
            throw new RuntimeException('The backup manifest does not contain verifiable integrity metadata for ' . ($name ?: 'a payload') . '.');
        }
        $expected[] = $payload;
    }
    return $expected;
}

/** Matches the sizes and digests found in a snapshot ({path: {bytes, sha256}|null}) against the expected payloads. */
function checkBackupPayloads(array $expected, array $found, string $directory): array
{
    $validated = [];
    foreach ($expected as $payload) {
        $relative = (string) $payload['path'];
        $actual = $found[$relative] ?? null;
        if (!is_array($actual)) throw new RuntimeException('The expected backup payload is missing: ' . $relative . '.');
        if (($actual['bytes'] ?? null) !== $payload['bytes']) {
            throw new RuntimeException('The backup payload size does not match its manifest: ' . $relative . '.');
        }
        if (!is_string($actual['sha256'] ?? null) || !hash_equals((string) $payload['sha256'], $actual['sha256'])) {
            throw new RuntimeException('The backup payload checksum does not match its manifest: ' . $relative . '.');
        }
        $payload['absolutePath'] = $directory . '/' . $relative;
        $validated[] = $payload;
    }
    return $validated;
}

// A manifest entry is only usable when its exact regular-file payload exists,
// has the declared size and matches its SHA-256 digest; the files are read as
// the site user. Legacy snapshots remain visible but are intentionally refused
// for restore because they are not verifiable before mutation.
function validateBackupPayloads(Site $site, string $snapshot, array $manifest, string $scope = 'all'): array
{
    $expected = expectedBackupPayloads($manifest, $scope);
    if (!$expected) return [];
    $found = backupPayloadSums($site, $snapshot, array_map(static fn(array $payload): string => (string) $payload['path'], $expected));
    if ($found === null) throw new RuntimeException('The backup payloads could not be read as the site user.');
    return checkBackupPayloads($expected, $found, backupsBase($site) . '/' . $snapshot);
}

// A scheduler retry may arrive after the snapshot was completed but before the
// panel recorded its id. Reuse only the exact slot's complete, checksum-verified
// files-and-current-databases snapshot while the caller holds the site lock.
// $verify checks one snapshot's payloads and throws when they do not match.
function reusableScheduledBackup(array $snapshots, string $note, string $root, array $databases, callable $verify): ?string
{
    sort($databases, SORT_STRING);
    foreach ($snapshots as $snapshot) {
        $manifest = $snapshot['manifest'] ?? null;
        $id = (string) ($snapshot['name'] ?? '');
        if (!is_array($manifest)
            || (int) ($manifest['formatVersion'] ?? 0) < 2
            || ($manifest['completed'] ?? false) !== true
            || backupText($manifest['note'] ?? '') !== $note
            || backupText($manifest['root'] ?? '') !== $root
            || empty($manifest['files'])
            || backupText($manifest['id'] ?? '') !== $id
            || preg_match('/^[A-Za-z0-9-]{1,64}$/', $id) !== 1) continue;
        $manifestDatabases = array_values(array_map(
            static fn($database): string => backupText(((array) $database)['name'] ?? ''),
            (array) ($manifest['databases'] ?? []),
        ));
        sort($manifestDatabases, SORT_STRING);
        if ($manifestDatabases !== $databases) continue;
        try {
            if (count($verify($id, $manifest)) === count($databases) + 1) return $id;
        } catch (RuntimeException) {
            // A damaged matching snapshot is evidence, but is never reusable.
        }
    }
    return null;
}

function siteDatabaseNames(Site $site): array
{
    return array_values(array_map(static fn($db) => (string) $db->getName(), $site->getDatabases()->toArray()));
}

function backupsSection(Site $site): array
{
    $base = backupsBase($site);
    $snapshots = backupSnapshots($site);
    $items = [];
    foreach ($snapshots as $snapshot) {
        $manifest = $snapshot['manifest'] ?? null;
        if (!is_array($manifest) || str_starts_with($snapshot['name'], '.')) continue;
        $journal = $snapshot['journal'] ?? null;
        $items[] = [
            'id' => backupText($manifest['id'] ?? null, $snapshot['name']),
            'createdAt' => backupText($manifest['createdAt'] ?? ''),
            'bytes' => (int) ($manifest['bytes'] ?? 0),
            'hasFiles' => !empty($manifest['files']),
            'databases' => array_values(array_map(
                static fn($db): string => backupText(((array) $db)['name'] ?? ''),
                (array) ($manifest['databases'] ?? []),
            )),
            'note' => backupText($manifest['note'] ?? ''),
            'integrity' => (int) ($manifest['formatVersion'] ?? 0) >= 2 ? 'sha256' : 'unverified',
            'consistency' => backupText($manifest['consistency'] ?? null, 'unknown'),
            'restoreState' => is_array($journal) ? backupText($journal['state'] ?? '') : null,
        ];
    }
    usort($items, static fn($a, $b) => strcmp((string) $b['id'], (string) $a['id']));
    return [
        'path' => $base,
        'relativePath' => 'backups',
        'items' => $items,
        'databases' => siteDatabaseNames($site),
        'retention' => PANELAVO_BACKUP_RETENTION,
        'unresolvedRestore' => unresolvedRestoreJournalIn($snapshots, $base),
    ];
}

/** The first snapshot whose restore journal still needs attention. */
function unresolvedRestoreJournalIn(array $snapshots, string $base): ?array
{
    foreach ($snapshots as $snapshot) {
        $journal = $snapshot['journal'] ?? null;
        if (str_starts_with($snapshot['name'], '.') || !restoreJournalUnresolved($journal)) continue;
        return [
            'path' => $base . '/' . $snapshot['name'] . '/restore-journal.json',
            'recoveryBackupId' => backupText($journal['recoveryBackupId'] ?? null, $snapshot['name']),
            'sourceBackupId' => backupText($journal['sourceBackupId'] ?? ''),
            'state' => backupText($journal['state']),
            'startedAt' => backupText($journal['startedAt'] ?? ''),
            'completedStages' => array_values(array_filter((array) ($journal['completedStages'] ?? []), 'is_string')),
            'attemptedStages' => array_values(array_filter((array) ($journal['attemptedStages'] ?? []), 'is_string')),
            'failure' => isset($journal['failure']) ? backupText($journal['failure']) : null,
            'recoveryErrors' => array_values(array_filter((array) ($journal['recoveryErrors'] ?? []), 'is_string')),
        ];
    }
    return null;
}

function unresolvedRestoreJournal(Site $site): ?array
{
    return unresolvedRestoreJournalIn(backupSnapshots($site), backupsBase($site));
}

// Keeps the newest $retention complete snapshots. Ids are UTC timestamps, so a
// reverse lexical sort is newest-first. A snapshot with an unresolved restore
// journal is always kept.
function backupsToPrune(array $snapshots, int $retention = PANELAVO_BACKUP_RETENTION): array
{
    $complete = array_values(array_filter(
        $snapshots,
        static fn(array $snapshot): bool => !str_starts_with($snapshot['name'], '.') && !empty($snapshot['hasManifest']),
    ));
    usort($complete, static fn(array $a, array $b): int => strcmp($b['name'], $a['name']));
    $retention = max(1, min(100, $retention));
    $kept = 0;
    $prune = [];
    foreach ($complete as $snapshot) {
        if (restoreJournalUnresolved($snapshot['journal'] ?? null) || $kept++ < $retention) continue;
        $prune[] = $snapshot['name'];
    }
    return $prune;
}

function pruneBackups(Site $site, int $retention = PANELAVO_BACKUP_RETENTION): void
{
    foreach (backupsToPrune(backupSnapshots($site), $retention) as $name) removeBackupFolder($site, $name);
}

// Incomplete snapshots are written only under this private prefix and become
// visible by an atomic rename after their manifest is durable. A killed broker
// can therefore leave evidence without presenting a partial backup as usable.
// Callers hold the per-site operations lock; retain recent work defensively and
// remove only an exact old partial name created by this implementation.
function stalePartialBackups(array $snapshots, ?int $now = null): array
{
    $cutoff = ($now ?? time()) - 2 * 60 * 60;
    $stale = [];
    foreach ($snapshots as $snapshot) {
        if (preg_match('/^\.partial-\d{8}-\d{6}(?:-[a-f0-9]{4})?-[a-f0-9]{8}$/', $snapshot['name']) === 1
            && (int) ($snapshot['modified'] ?? PHP_INT_MAX) <= $cutoff) $stale[] = $snapshot['name'];
    }
    return $stale;
}

/**
 * Archives the application root as root for container-owned trees the site
 * user cannot read. Root only reads (pinned, links not followed, one file
 * system); the site user opens and writes the archive file.
 */
function archiveSiteRootAsRoot(Site $site, string $root, string $archive): array
{
    $user = (string) $site->getUser();
    $runuser = is_executable('/usr/sbin/runuser') ? '/usr/sbin/runuser' : '/sbin/runuser';
    if (preg_match('/^[A-Za-z0-9._-]{1,64}$/', $user) !== 1 || !is_executable($runuser)) {
        return ['code' => 2, 'timedOut' => false, 'stdout' => '', 'stderr' => 'The container-owned files could not be archived on this server.'];
    }
    return runPinnedAsRoot($site, $root, [
        '/bin/bash', '-c',
        'set -o pipefail; /usr/bin/tar --one-file-system -czf - . | "$1" -u "$2" -- /bin/sh -c \'umask 077; exec cat > "$1"\' sh "$3"',
        'bash', $runuser, $user, $archive,
    ]);
}

function createBackup(Site $site, array $operation): array
{
    $base = backupsBase($site);
    $snapshots = backupSnapshots($site);
    if ($unresolved = unresolvedRestoreJournalIn($snapshots, $base)) {
        respond([
            'ok' => false,
            'code' => 'ACTION_UNAVAILABLE',
            'message' => 'Recovery snapshot ' . $unresolved['recoveryBackupId'] . ' has an unresolved ' . $unresolved['state'] . ' journal. Recover the prior state before creating another backup.',
        ]);
    }
    foreach (stalePartialBackups($snapshots) as $name) removeBackupFolder($site, $name);
    $id = gmdate('Ymd-His');
    if (in_array($id, array_column($snapshots, 'name'), true)) $id .= '-' . bin2hex(random_bytes(2));
    $partial = '.partial-' . $id . '-' . bin2hex(random_bytes(4));

    $requested = $operation['databases'] ?? null;
    $siteDbs = siteDatabaseNames($site);
    $selected = is_array($requested)
        ? array_values(array_intersect($siteDbs, array_map('strval', $requested)))
        : $siteDbs;
    foreach ($selected as $name) {
        if (!preg_match('/^[A-Za-z0-9_-]{1,64}$/', $name)) {
            respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'The database name "' . $name . '" is not supported for backup.']);
        }
    }
    // The site user creates, fills and activates the snapshot folder. Only
    // clpctl runs as root, on a root-only copy of each dump.
    if (runBackupHelper($site, 'mkdir', $selected ? [$partial, 'databases'] : [$partial])['code'] !== 0) {
        respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'The backup folder could not be created as the site user.']);
    }

    $manifest = [
        'formatVersion' => 2,
        'id' => $id,
        'createdAt' => gmdate(DATE_ATOM),
        'siteType' => $site->getType(),
        'root' => 'htdocs/' . configuredSiteRootDirectory($site),
        'files' => null,
        'databases' => [],
        'bytes' => 0,
        // A successful archive is complete and checksum-protected, but a live
        // files-plus-databases capture is not an application-level transaction.
        'completed' => false,
        'consistency' => 'live-best-effort',
    ];
    $note = trim((string) ($operation['note'] ?? ''));
    if ($note !== '') $manifest['note'] = substr($note, 0, 200);

    // Any failure removes the partial snapshot: a listed backup is always whole.
    $abort = static function (string $message) use ($site, $partial): never {
        removeBackupFolder($site, $partial);
        respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => $message]);
    };

    if (($operation['files'] ?? true) !== false) {
        $root = siteRootPath($site);
        if (!is_dir($root)) $abort('The application root does not exist yet.');
        $archive = $base . '/' . $partial . '/files.tar.gz';
        $result = runSiteCommand($site, ['tar', 'czf', $archive, '-C', $root, '.'], 900);
        // GNU tar exit 1 means files changed during capture. Retry once, then
        // fail instead of presenting a changing archive as a completed backup.
        if ($result['code'] === 1) $result = runSiteCommand($site, ['tar', 'czf', $archive, '-C', $root, '.'], 900);
        // Rootless containers create owner-only files under subordinate ids
        // that the site user's ACL mask cannot open, and Ubuntu's AppArmor
        // denies capabilities in unprivileged user namespaces. Archive such
        // trees as root, pinned to the real application root: GNU tar without
        // -h stores links as links and never follows them, and the archive is
        // written by a process running as the site user.
        if ($result['code'] === 2 && str_contains($result['stderr'], 'Permission denied')) {
            $result = archiveSiteRootAsRoot($site, $root, $archive);
            if ($result['code'] === 1) $result = archiveSiteRootAsRoot($site, $root, $archive);
        }
        if ($result['code'] !== 0) $abort('File archive failed: ' . (trim($result['stderr'] ?: $result['stdout']) ?: 'tar error'));
        $sums = backupPayloadSums($site, $partial, ['files.tar.gz'])['files.tar.gz'] ?? null;
        if (!is_array($sums) || !is_int($sums['bytes'] ?? null) || !is_string($sums['sha256'] ?? null)) {
            $abort('The file archive checksum could not be calculated.');
        }
        $manifest['files'] = ['archive' => 'files.tar.gz', 'bytes' => $sums['bytes'], 'sha256' => $sums['sha256']];
    }

    foreach ($selected as $name) {
        try {
            $manifest['databases'][] = exportDatabaseIntoSnapshot($site, $partial, $name);
        } catch (RuntimeException $error) {
            $abort($error->getMessage());
        }
    }

    $manifest['bytes'] = (int) ($manifest['files']['bytes'] ?? 0)
        + array_sum(array_map(static fn($db) => (int) $db['bytes'], $manifest['databases']));
    $manifest['completed'] = true;
    $encoded = json_encode($manifest, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES);
    if (!is_string($encoded) || runBackupHelper($site, 'write', [$partial, 'manifest.json'], $encoded)['code'] !== 0) {
        $abort('The backup manifest could not be written.');
    }
    if (runBackupHelper($site, 'rename', [$partial, $id])['code'] !== 0) $abort('The completed backup could not be activated.');
    if (($operation['prune'] ?? true) !== false) {
        $retention = (int) ($operation['retention'] ?? PANELAVO_BACKUP_RETENTION);
        pruneBackups($site, $retention);
    }
    $section = backupsSection($site);
    $section['createdBackupId'] = $id;
    return $section;
}

function writeRestoreJournal(Site $site, string $snapshot, array $journal): bool
{
    $encoded = json_encode($journal, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES);
    return is_string($encoded)
        && runBackupHelper($site, 'write', [$snapshot, 'restore-journal.json'], $encoded . "\n")['code'] === 0;
}

function backupPayloadByKind(array $payloads, string $kind, ?string $name = null): ?array
{
    foreach ($payloads as $payload) {
        if (($payload['kind'] ?? null) === $kind && ($name === null || ($payload['name'] ?? null) === $name)) return $payload;
    }
    return null;
}

function executeRestoreStages(array $stages, array $recoveryStages, callable $record): array
{
    $completed = [];
    $attempted = [];
    try {
        foreach ($stages as $label => $stage) {
            $attempted[] = (string) $label;
            $record('restoring', $completed, null, [], $attempted);
            $stage();
            $completed[] = (string) $label;
            $record('restoring', $completed, null, [], $attempted);
        }
        $record('completed', $completed, null, [], $attempted);
        return ['ok' => true, 'attempted' => $attempted, 'completed' => $completed, 'failure' => null, 'recoveryErrors' => []];
    } catch (Throwable $failure) {
        $recoveryErrors = [];
        try { $record('recovering', $completed, $failure->getMessage(), [], $attempted); }
        catch (Throwable $journalError) { $recoveryErrors[] = 'journal: ' . $journalError->getMessage(); }
        foreach ($recoveryStages as $label => $stage) {
            if (!in_array((string) $label, $attempted, true)) continue;
            try { $stage(); }
            catch (Throwable $error) { $recoveryErrors[] = (string) $label . ': ' . $error->getMessage(); }
        }
        try { $record($recoveryErrors ? 'recovery-failed' : 'recovered', $completed, $failure->getMessage(), $recoveryErrors, $attempted); }
        catch (Throwable $journalError) { $recoveryErrors[] = 'journal: ' . $journalError->getMessage(); }
        return ['ok' => false, 'attempted' => $attempted, 'completed' => $completed, 'failure' => $failure->getMessage(), 'recoveryErrors' => $recoveryErrors];
    }
}

function exactRestoreFiles(Site $site, string $root, bool $rootExisted, ?string $archive): void
{
    $result = runBackupHelper($site, 'restore-tree', [$root, $archive ?? '', $rootExisted ? '1' : '0']);
    if ($result['code'] === 0) return;
    throw new RuntimeException([
        10 => 'The recovery file archive is unavailable.',
        11 => 'The file recovery staging directory could not be created.',
        12 => 'The recovery file archive could not be extracted.',
        13 => 'The recovered application root could not be activated.',
        14 => 'The changed application root could not be staged for recovery.',
        15 => 'The application root created by the restore could not be removed.',
    ][$result['code']] ?? 'The application root could not be recovered as the site user.');
}

// Restores only after every selected payload is present and checksum-valid.
// A fresh snapshot and readable journal are retained. Any failed extraction or
// import automatically restores the exact prior file tree and all selected
// databases from that recovery snapshot.
function restoreBackup(Site $site, array $operation): array
{
    $id = (string) ($operation['id'] ?? '');
    $manifest = backupSnapshot($site, $id)['manifest'] ?? null;
    if (!is_array($manifest)) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
    $scope = (string) ($operation['scope'] ?? 'all');
    try {
        $payloads = validateBackupPayloads($site, $id, $manifest, $scope);
    } catch (RuntimeException $error) {
        respond(['ok' => false, 'code' => 'INVALID_REQUEST', 'message' => $error->getMessage()]);
    }
    if (!$payloads) respond(['ok' => false, 'code' => 'INVALID_REQUEST', 'message' => 'The selected backup has no restorable payloads.']);
    $unresolved = unresolvedRestoreJournal($site);
    if ($unresolved) {
        respond([
            'ok' => false,
            'code' => 'ACTION_UNAVAILABLE',
            'message' => 'Recovery snapshot ' . $unresolved['recoveryBackupId'] . ' has an unresolved ' . $unresolved['state'] . ' journal. Resolve it before starting another restore.',
        ]);
    }

    $siteDatabases = siteDatabaseNames($site);
    $sourceDatabases = array_values(array_map(
        static fn(array $payload): string => (string) $payload['name'],
        array_filter($payloads, static fn(array $payload): bool => $payload['kind'] === 'database'),
    ));
    $restoreDatabases = array_values(array_intersect($sourceDatabases, $siteDatabases));
    $skippedDatabases = array_values(array_diff($sourceDatabases, $siteDatabases));
    $filePayload = backupPayloadByKind($payloads, 'files');
    $home = realSiteDirectory($site);
    if (!$home) respond(['ok' => false, 'code' => 'SITE_NOT_FOUND']);
    $root = siteRootPath($site);
    $rootExisted = is_dir($root);
    $free = disk_free_space(backupsBase($site));
    $minimumFree = max(64 * 1024 * 1024, (int) ($manifest['bytes'] ?? 0) * 2);
    if (!is_float($free) || $free < $minimumFree) {
        respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE', 'message' => 'There is not enough free space to create and use a recovery snapshot safely.']);
    }

    $recovery = createBackup($site, [
        'files' => $filePayload !== null && $rootExisted,
        'databases' => $restoreDatabases,
        'prune' => false,
        'note' => 'Automatic recovery before restoring ' . $id,
    ]);
    $recoveryId = (string) ($recovery['createdBackupId'] ?? '');
    $recoveryManifest = backupSnapshot($site, $recoveryId)['manifest'] ?? null;
    if (!is_array($recoveryManifest)) respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'The recovery snapshot manifest could not be read.']);
    try {
        $recoveryPayloads = validateBackupPayloads($site, $recoveryId, $recoveryManifest, 'all');
    } catch (RuntimeException $error) {
        respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'The recovery snapshot failed integrity validation: ' . $error->getMessage()]);
    }

    $journal = [
        'version' => 1,
        'sourceBackupId' => $id,
        'recoveryBackupId' => $recoveryId,
        'scope' => $scope,
        'startedAt' => gmdate(DATE_ATOM),
        'rootExisted' => $rootExisted,
        'skippedDeletedDatabases' => $skippedDatabases,
        'completedStages' => [],
        'state' => 'restoring',
    ];
    if (!writeRestoreJournal($site, $recoveryId, $journal)) {
        respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'The restore journal could not be created.']);
    }

    $stages = [];
    if ($filePayload !== null) {
        $stages['files'] = static function () use ($site, $home, $root, $rootExisted, $filePayload): void {
            if (!$rootExisted) {
                $made = runSiteCommand($site, ['/usr/bin/mkdir', '-p', '-m', '0755', '--', $root], 60, false, [], $home);
                if ($made['code'] !== 0) throw new RuntimeException('The application root could not be created.');
            }
            $result = runSiteCommand($site, ['tar', 'xzf', (string) $filePayload['absolutePath'], '-C', $root], 900);
            if ($result['code'] !== 0) throw new RuntimeException('File restore failed: ' . (trim($result['stderr'] ?: $result['stdout']) ?: 'tar error'));
        };
    }
    foreach ($restoreDatabases as $name) {
        $stages['database:' . $name] = static function () use ($site, $id, $payloads, $name): void {
            $payload = backupPayloadByKind($payloads, 'database', $name);
            if (!$payload) throw new RuntimeException('The validated database payload is unavailable for "' . $name . '".');
            importSnapshotDatabase($site, $id, $payload, 'Database restore');
        };
    }
    $recoveryStages = [];
    if ($filePayload !== null) {
        $recoveryStages['files'] = static function () use ($site, $root, $rootExisted, $recoveryPayloads): void {
            $recoveryFile = backupPayloadByKind($recoveryPayloads, 'files');
            exactRestoreFiles($site, $root, $rootExisted, $recoveryFile['absolutePath'] ?? null);
        };
    }
    foreach ($restoreDatabases as $name) {
        $recoveryStages['database:' . $name] = static function () use ($site, $recoveryId, $recoveryPayloads, $name): void {
            $payload = backupPayloadByKind($recoveryPayloads, 'database', $name);
            if (!$payload) throw new RuntimeException('The recovery database payload is unavailable for "' . $name . '".');
            importSnapshotDatabase($site, $recoveryId, $payload, 'Database recovery');
        };
    }
    $outcome = executeRestoreStages(
        $stages,
        $recoveryStages,
        static function (string $state, array $completed, ?string $failure, array $recoveryErrors, array $attempted) use ($site, $recoveryId, &$journal): void {
            $journal['state'] = $state;
            $journal['completedStages'] = $completed;
            $journal['attemptedStages'] = $attempted;
            if ($failure !== null) $journal['failure'] = $failure;
            if ($recoveryErrors) $journal['recoveryErrors'] = $recoveryErrors;
            if (in_array($state, ['completed', 'recovered', 'recovery-failed'], true)) $journal['finishedAt'] = gmdate(DATE_ATOM);
            if (!writeRestoreJournal($site, $recoveryId, $journal)) {
                throw new RuntimeException('The restore journal could not be updated durably.');
            }
        },
    );
    if (!$outcome['ok']) {
        $recoveryErrors = (array) $outcome['recoveryErrors'];
        respond([
            'ok' => false,
            'code' => 'SITE_UPDATE_FAILED',
            'message' => $recoveryErrors
                ? $outcome['failure'] . ' Automatic recovery is incomplete. Recovery snapshot: ' . $recoveryId . '.'
                : $outcome['failure'] . ' The prior state was restored automatically. Recovery snapshot: ' . $recoveryId . '.',
        ]);
    }
    $section = backupsSection($site);
    $section['restore'] = [
        'sourceBackupId' => $id,
        'recoveryBackupId' => $recoveryId,
        'skippedDeletedDatabases' => $skippedDatabases,
        'consistency' => 'live-best-effort',
    ];
    return $section;
}

// Reapply the complete retained pre-restore state. Recovery does not trust the
// interrupted journal's last completed marker: a killed tar/import may have
// mutated a stage before that marker was persisted, so every retained payload
// is restored again. The journal is kept as permanent recovery evidence.
function recoverBackupRestore(Site $site, array $operation): array
{
    $id = (string) ($operation['id'] ?? '');
    $snapshot = backupSnapshot($site, $id);
    $journal = $snapshot['journal'] ?? null;
    $state = is_array($journal) ? backupText($journal['state'] ?? '') : '';
    if (!is_array($journal)
        || backupText($journal['recoveryBackupId'] ?? '') !== $id
        || !in_array($state, ['restoring', 'recovering', 'recovery-failed'], true)) {
        respond(['ok' => false, 'code' => 'INVALID_REQUEST', 'message' => 'That snapshot does not have an unresolved restore journal.']);
    }
    $active = unresolvedRestoreJournal($site);
    if (!$active || (string) $active['recoveryBackupId'] !== $id) {
        respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE', 'message' => 'A different restore recovery requires attention.']);
    }
    $manifest = $snapshot['manifest'] ?? null;
    if (!is_array($manifest)) respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'The recovery snapshot manifest is unavailable.']);
    try {
        $payloads = validateBackupPayloads($site, $id, $manifest, 'all');
    } catch (RuntimeException $error) {
        respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'The recovery snapshot failed integrity validation: ' . $error->getMessage()]);
    }

    $journal['state'] = 'recovering';
    $journal['recoveryStartedAt'] = gmdate(DATE_ATOM);
    $journal['recoveryCompletedStages'] = [];
    $journal['recoveryErrors'] = [];
    if (!writeRestoreJournal($site, $id, $journal)) {
        respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'The recovery journal could not be updated before recovery.']);
    }

    $root = siteRootPath($site);
    $rootExisted = ($journal['rootExisted'] ?? true) === true;
    $scope = backupText($journal['scope'] ?? null, 'all');
    $stages = [];
    $filePayload = backupPayloadByKind($payloads, 'files');
    if ($filePayload !== null) {
        $stages['files'] = static fn() => exactRestoreFiles($site, $root, true, (string) $filePayload['absolutePath']);
    } elseif (!$rootExisted && $scope !== 'databases') {
        $stages['files'] = static fn() => exactRestoreFiles($site, $root, false, null);
    }
    // Like restore, recovery skips databases the website no longer owns; the
    // import itself refuses them too (importSnapshotDatabase).
    $ownedDatabases = siteDatabaseNames($site);
    foreach ($payloads as $payload) {
        if (($payload['kind'] ?? null) !== 'database') continue;
        $name = (string) ($payload['name'] ?? '');
        if (!in_array($name, $ownedDatabases, true)) continue;
        $stages['database:' . $name] = static fn() => importSnapshotDatabase($site, $id, $payload, 'Database recovery');
    }

    $errors = [];
    foreach ($stages as $label => $stage) {
        $journal['recoveryAttemptedStage'] = (string) $label;
        if (!writeRestoreJournal($site, $id, $journal)) {
            respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'Recovery did not continue because its journal could not be updated. Preserve recovery snapshot ' . $id . '.']);
        }
        try {
            $stage();
            $journal['recoveryCompletedStages'][] = (string) $label;
        } catch (Throwable $error) {
            $errors[] = (string) $label . ': ' . $error->getMessage();
        }
        $journal['recoveryErrors'] = $errors;
        if (!writeRestoreJournal($site, $id, $journal)) {
            respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'Recovery progress could not be recorded durably. Preserve recovery snapshot ' . $id . '.']);
        }
    }
    unset($journal['recoveryAttemptedStage']);
    $journal['state'] = $errors ? 'recovery-failed' : 'recovered';
    $journal['recoveryErrors'] = $errors;
    $journal['finishedAt'] = gmdate(DATE_ATOM);
    if (!writeRestoreJournal($site, $id, $journal)) {
        respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'Recovery finished, but its durable result could not be recorded. Preserve recovery snapshot ' . $id . '.']);
    }
    if ($errors) {
        respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'Automatic recovery remains incomplete. Preserve recovery snapshot ' . $id . '.']);
    }
    $section = backupsSection($site);
    $section['recovery'] = ['recoveryBackupId' => $id, 'state' => 'recovered'];
    return $section;
}

function backupStagingDirectory(): string
{
    $uid = getenv('PANELAVO_CALLER_UID');
    $gid = getenv('PANELAVO_CALLER_GID');
    if (!is_string($uid) || !ctype_digit($uid) || !is_string($gid) || !ctype_digit($gid)) invalidBrokerRequest();
    $uid = (int) $uid; $gid = (int) $gid;
    if ($uid < 1 || $gid < 1) invalidBrokerRequest();
    $runtime = realpath('/run/user/' . $uid);
    if (!$runtime || is_link($runtime) || fileowner($runtime) !== $uid) invalidBrokerRequest();
    $directory = $runtime . '/panelavo-backup-staging';
    if (!is_dir($directory)) {
        // Created by the panel user itself: root never makes folders in another
        // user's runtime folder.
        $account = function_exists('posix_getpwuid') ? posix_getpwuid($uid) : false;
        if (!is_array($account) || runAsAccount((string) $account['name'], (string) $account['dir'], ['/usr/bin/mkdir', '-m', '0700', '--', $directory])['code'] !== 0) invalidBrokerRequest();
    }
    $real = realpath($directory);
    if (!$real || is_link($directory) || fileowner($real) !== $uid) invalidBrokerRequest();
    return $real;
}

function stageBackupBundle(Site $site, string $id): array
{
    $manifest = backupSnapshot($site, $id)['manifest'] ?? null;
    if (!is_array($manifest)) invalidBrokerRequest();
    try {
        $payloads = validateBackupPayloads($site, $id, $manifest, 'all');
    } catch (RuntimeException $error) {
        respond(['ok' => false, 'code' => 'INVALID_REQUEST', 'message' => $error->getMessage()]);
    }
    $home = realSiteDirectory($site);
    if (!$home) invalidBrokerRequest();
    $staging = backupStagingDirectory();
    $path = $staging . '/' . bin2hex(random_bytes(16)) . '.tar.gz';
    // The site user archives their own snapshot to stdout and root writes it
    // into the panel's private staging folder.
    $entries = array_merge(['manifest.json'], array_map(static fn(array $payload): string => (string) $payload['path'], $payloads));
    $umask = umask(0077);
    $result = runSiteCommand(
        $site,
        array_merge(['/usr/bin/tar', 'czf', '-', '-C', backupsBase($site) . '/' . $id, '--'], $entries),
        900,
        false,
        [],
        $home,
        stdoutFile: $path,
    );
    umask($umask);
    if ($result['code'] !== 0 || !is_file($path)) {
        @unlink($path);
        respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'The off-site transfer archive could not be created.']);
    }
    lchown($path, (int) getenv('PANELAVO_CALLER_UID'));
    lchgrp($path, (int) getenv('PANELAVO_CALLER_GID'));
    return ['path' => $path, 'bytes' => (int) filesize($path)];
}

/**
 * Runs $run with a stream of the file at $path, read by the broker's caller
 * account rather than root. The caller owns the folders on that path and can
 * swap a link into them at any time, so root never opens it by name: a swap
 * can then expose only what the caller may read anyway. A read failure turns
 * a successful result into a failed one.
 */
function readAsCaller(string $path, callable $run): array
{
    $uid = (int) getenv('PANELAVO_CALLER_UID');
    $account = $uid > 0 && function_exists('posix_getpwuid') ? posix_getpwuid($uid) : false;
    if (!is_array($account)) invalidBrokerRequest();
    $reader = proc_open(
        ['/usr/bin/sudo', '-n', '-u', (string) $account['name'], '--', '/usr/bin/env', '-i', 'PATH=/usr/bin:/bin', 'LANG=C.UTF-8', '/usr/bin/cat', '--', $path],
        [0 => ['file', '/dev/null', 'r'], 1 => ['pipe', 'w'], 2 => ['file', '/dev/null', 'w']],
        $pipes,
        '/',
    );
    if (!is_resource($reader)) invalidBrokerRequest();
    try {
        $result = $run($pipes[1]);
    } finally {
        fclose($pipes[1]);
        $readCode = proc_close($reader);
    }
    if ($readCode !== 0 && ($result['code'] ?? 1) === 0) $result['code'] = 1;
    return $result;
}

function importBackupBundle(Site $site, string $id, string $submittedPath): void
{
    if (!preg_match('/^[A-Za-z0-9-]{1,64}$/', $id)) invalidBrokerRequest();
    $staging = backupStagingDirectory();
    $path = realpath($submittedPath);
    if (!$path || !str_starts_with($path, $staging . '/') || !is_file($path) || is_link($path)) invalidBrokerRequest();
    $home = realSiteDirectory($site);
    if (!$home) invalidBrokerRequest();
    foreach (backupSnapshots($site) as $snapshot) {
        if ($snapshot['name'] !== $id) continue;
        if (is_array($snapshot['manifest'] ?? null)) return;
        invalidBrokerRequest();
    }
    // The site user lists and unpacks the bundle from stdin; the panel user
    // reads it (readAsCaller), so root never opens a path the panel user controls.
    $names = readAsCaller($path, static fn($input) => runSiteCommand($site, ['/usr/bin/tar', 'tzf', '-'], 300, false, [], $home, null, 1048576, $input));
    if ($names['code'] !== 0 || str_contains($names['stdout'], '[stdout truncated by Panelavo]')) invalidBrokerRequest();
    foreach (preg_split('/\R/', trim($names['stdout'])) ?: [] as $name) {
        if ($name === '') continue;
        if (!preg_match('#^(manifest\.json|files\.tar\.gz|databases/?|databases/[A-Za-z0-9_-]{1,64}\.sql\.gz)$#', $name)) invalidBrokerRequest();
    }
    $listing = readAsCaller($path, static fn($input) => runSiteCommand($site, ['/usr/bin/tar', 'tvzf', '-'], 300, false, [], $home, null, 1048576, $input));
    if ($listing['code'] !== 0 || str_contains($listing['stdout'], '[stdout truncated by Panelavo]')) invalidBrokerRequest();
    foreach (preg_split('/\R/', trim($listing['stdout'])) ?: [] as $line) {
        if ($line === '') continue;
        if (!in_array($line[0], ['-', 'd'], true)) invalidBrokerRequest();
    }
    $temporary = '.offsite-' . bin2hex(random_bytes(8));
    if (runBackupHelper($site, 'mkdir', [$temporary])['code'] !== 0) invalidBrokerRequest();
    $abort = static function () use ($site, $temporary): never {
        removeBackupFolder($site, $temporary);
        respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
    };
    $extract = readAsCaller($path, static fn($input) => runSiteCommand(
        $site,
        ['/usr/bin/tar', 'xzf', '-', '--no-same-owner', '--no-same-permissions', '-C', backupsBase($site) . '/' . $temporary],
        900,
        false,
        [],
        $home,
        null,
        65536,
        $input,
    ));
    if ($extract['code'] !== 0) $abort();
    $manifest = null;
    foreach (backupSnapshots($site) as $snapshot) {
        if ($snapshot['name'] === $temporary) $manifest = $snapshot['manifest'] ?? null;
    }
    if (!is_array($manifest) || backupText($manifest['id'] ?? '') !== $id) $abort();
    try {
        validateBackupPayloads($site, $temporary, $manifest, 'all');
    } catch (RuntimeException) {
        $abort();
    }
    if (runBackupHelper($site, 'rename', [$temporary, $id])['code'] !== 0) $abort();
}

function siteKeyPair(Site $site): array
{
    // The site user's own files, so they are read as that user.
    $key = '/home/' . $site->getUser() . '/.ssh/id_ed25519';
    [$public, $private] = readFilesAsSiteUser($site, [$key . '.pub', $key], 65536);
    $public = is_string($public) ? trim($public) : '';
    $privatePreview = '';
    if (is_string($private)) {
        $lines = preg_split('/\R/', trim($private)) ?: [];
        $privatePreview = implode("\n", array_merge(array_slice($lines, 0, 2), ['••••••••••••••••••••••••'], array_slice($lines, -2)));
    }
    $fingerprint = '';
    if ($public !== '') {
        $result = runSiteCommand($site, ['/usr/bin/ssh-keygen', '-lf', $key . '.pub'], 10, false, [], realSiteDirectory($site));
        if ($result['code'] === 0) $fingerprint = trim($result['stdout']);
    }
    return [
        'exists' => $private !== null && $public !== '',
        'publicKey' => $public,
        'privateKeyMasked' => $privatePreview,
        'fingerprint' => $fingerprint,
    ];
}

function cloudSshHostIdentity(): array
{
    $transport = function_exists('posix_getpwnam') ? posix_getpwnam('panelavo-cloud') : false;
    if (!is_array($transport) || (int) ($transport['uid'] ?? 0) <= 0 || ($transport['shell'] ?? '') !== PANELAVO_CLOUD_SSH_GATE) {
        respond(['ok' => false, 'code' => 'CLOUD_SSH_UNAVAILABLE', 'message' => 'The dedicated Panelavo Cloud SSH transport user is unavailable.']);
    }
    $path = '/etc/ssh/ssh_host_ed25519_key.pub';
    $value = is_file($path) && !is_link($path) ? trim((string) file_get_contents($path)) : '';
    $parts = preg_split('/\s+/', $value) ?: [];
    if (count($parts) < 2 || $parts[0] !== 'ssh-ed25519' || preg_match('/^[A-Za-z0-9+\/]+={0,2}$/', $parts[1]) !== 1) {
        respond(['ok' => false, 'code' => 'CLOUD_SSH_UNAVAILABLE', 'message' => 'The server Ed25519 SSH host key is unavailable.']);
    }
    $blob = base64_decode($parts[1], true);
    if (!is_string($blob) || strlen($blob) < 32) invalidBrokerRequest();
    return [
        'capability' => 'cloud-ssh-v1',
        'hostKey' => 'ssh-ed25519 ' . $parts[1],
        'hostKeyFingerprint' => 'SHA256:' . rtrim(base64_encode(hash('sha256', $blob, true)), '='),
    ];
}

function cloudSshPublicKey(mixed $value): string
{
    $key = trim((string) $value);
    $parts = preg_split('/\s+/', $key) ?: [];
    if (count($parts) !== 2 || $parts[0] !== 'ssh-ed25519' || preg_match('/^[A-Za-z0-9+\/]+={0,2}$/', $parts[1]) !== 1) invalidBrokerRequest();
    $blob = base64_decode($parts[1], true);
    if (!is_string($blob) || strlen($blob) !== 51 || unpack('N', substr($blob, 0, 4))[1] !== 11 || substr($blob, 4, 11) !== 'ssh-ed25519' || unpack('N', substr($blob, 15, 4))[1] !== 32) invalidBrokerRequest();
    return 'ssh-ed25519 ' . $parts[1];
}

function mutateCloudSshKey(Site $site, User $actor, array $operation): array
{
    if (!is_dir(dirname(PANELAVO_CLOUD_SSH_KEYS)) || !is_executable(PANELAVO_CLOUD_SSH_GATE)) {
        respond(['ok' => false, 'code' => 'CLOUD_SSH_UNAVAILABLE', 'message' => 'Install the trusted Panelavo Cloud SSH host component first.']);
    }
    $identity = cloudSshHostIdentity();
    $authorizationId = strtolower((string) ($operation['authorizationId'] ?? ''));
    if (preg_match('/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/', $authorizationId) !== 1
        || !hash_equals((string) $actor->getId(), (string) ($operation['expectedActorId'] ?? ''))
        || !hash_equals((string) $site->getId(), (string) ($operation['expectedSiteId'] ?? ''))
        || !hash_equals($site->getUser(), (string) ($operation['expectedUnixUser'] ?? ''))) invalidBrokerRequest();
    $path = PANELAVO_CLOUD_SSH_KEYS;
    if (is_link($path) || (file_exists($path) && !is_file($path))) invalidBrokerRequest();
    $lock = fopen(dirname($path) . '/.lock', 'c');
    if ($lock === false || !flock($lock, LOCK_EX)) {
        if (is_resource($lock)) fclose($lock);
        respond(['ok' => false, 'code' => 'OPERATION_BUSY', 'message' => 'The Cloud SSH authorization store is busy.']);
    }
    $marker = 'panelavo-cloud:' . $authorizationId;
    $lines = is_file($path) ? preg_split('/\R/', trim((string) file_get_contents($path))) ?: [] : [];
    $lines = array_values(array_filter($lines, static fn($line) => !str_ends_with(trim((string) $line), $marker)));
    if (($operation['action'] ?? '') === 'authorize') {
        $key = cloudSshPublicKey($operation['publicKey'] ?? null);
        $lines[] = 'restrict,no-user-rc,command="panelavo-cloud-v1 ' . $authorizationId . '" ' . $key . ' ' . $marker;
    } elseif (($operation['action'] ?? '') !== 'revoke') invalidBrokerRequest();
    $temporary = $path . '.tmp-' . bin2hex(random_bytes(6));
    $content = $lines ? implode("\n", $lines) . "\n" : '';
    if (file_put_contents($temporary, $content, LOCK_EX) === false || !chmod($temporary, 0644) || !chown($temporary, 'root') || !chgrp($temporary, 'root') || !rename($temporary, $path)) {
        @unlink($temporary);
        flock($lock, LOCK_UN);
        fclose($lock);
        respond(['ok' => false, 'code' => 'CLOUD_SSH_FAILED', 'message' => 'The root-owned Cloud SSH authorization could not be updated.']);
    }
    flock($lock, LOCK_UN);
    fclose($lock);
    return $identity + ['authorizationId' => $authorizationId];
}

function accountSshHostKey(): array
{
    $path = '/etc/ssh/ssh_host_ed25519_key.pub';
    $value = is_file($path) && !is_link($path) ? trim((string) file_get_contents($path)) : '';
    $parts = preg_split('/\s+/', $value) ?: [];
    if (count($parts) < 2 || $parts[0] !== 'ssh-ed25519' || preg_match('/^[A-Za-z0-9+\/]+={0,2}$/', $parts[1]) !== 1) {
        respond(['ok' => false, 'code' => 'CLOUD_SSH_UNAVAILABLE', 'message' => 'The server Ed25519 SSH host key is unavailable.']);
    }
    $blob = base64_decode($parts[1], true);
    if (!is_string($blob) || strlen($blob) < 32) invalidBrokerRequest();
    return [
        'hostKey' => 'ssh-ed25519 ' . $parts[1],
        'hostKeyFingerprint' => 'SHA256:' . rtrim(base64_encode(hash('sha256', $blob, true)), '='),
    ];
}

function accountSshTarget(mixed $value): array
{
    $username = trim((string) $value);
    if (preg_match('/^[a-z_][a-z0-9_-]{0,31}$/i', $username) !== 1 || !function_exists('posix_getpwnam')) invalidBrokerRequest();
    $identity = posix_getpwnam($username);
    if (!is_array($identity)) respond(['ok' => false, 'code' => 'INVALID_REQUEST', 'message' => 'That Unix account does not exist.']);
    $uid = (int) ($identity['uid'] ?? -1); $gid = (int) ($identity['gid'] ?? -1);
    $home = (string) ($identity['dir'] ?? ''); $shell = (string) ($identity['shell'] ?? '');
    if ($uid < 0 || $gid < 0 || $home === '' || $home[0] !== '/' || !is_dir($home) || is_link($home)
        || fileowner($home) !== $uid || $shell === '' || $shell[0] !== '/' || !is_executable($shell)
        || preg_match('#/(?:false|nologin)$#', $shell) === 1) {
        respond(['ok' => false, 'code' => 'INVALID_REQUEST', 'message' => 'That Unix account is not eligible for managed SSH commands.']);
    }
    return accountSshHostKey() + ['username' => $username, 'uid' => $uid, 'gid' => $gid, 'home' => $home, 'shell' => $shell];
}

function accountSshAuthorizedKeyContent(array $lines, string $authorizationId, ?string $publicKey): string
{
    $marker = 'panelavo-account-ssh:' . $authorizationId;
    $lines = array_values(array_filter($lines, static fn($line) => !str_ends_with(trim((string) $line), $marker)));
    if ($publicKey !== null) $lines[] = 'restrict,no-user-rc,command="' . PANELAVO_ACCOUNT_SSH_GATE . ' ' . $authorizationId . '" ' . $publicKey . ' ' . $marker;
    return $lines ? implode("\n", $lines) . "\n" : '';
}

function runAccountSshSelfTest(): never
{
    $id = '36f58c46-d784-4eb6-a708-967242026307';
    $key = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcH';
    $unrelated = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI other';
    $authorized = accountSshAuthorizedKeyContent([$unrelated], $id, $key);
    if (!str_contains($authorized, 'restrict,no-user-rc,command="' . PANELAVO_ACCOUNT_SSH_GATE . ' ' . $id . '"') || !str_contains($authorized, $unrelated)) throw new RuntimeException('Account SSH forced-key self-test failed.');
    $clean = accountSshAuthorizedKeyContent(preg_split('/\R/', trim($authorized)) ?: [], $id, null);
    if ($clean !== $unrelated . "\n" || str_contains($clean, 'panelavo-account-ssh:')) throw new RuntimeException('Account SSH exact-key cleanup self-test failed.');
    if (DIRECTORY_SEPARATOR === '/') {
        $temporary = sys_get_temp_dir() . '/panelavo-account-ssh-self-test-' . bin2hex(random_bytes(6));
        if (!mkdir($temporary, 0700)) throw new RuntimeException('Account SSH path self-test could not start.');
        $link = $temporary . '/authorized_keys';
        if (!symlink($temporary . '/target', $link) || !is_link($link)) throw new RuntimeException('Account SSH symlink rejection self-test failed.');
        unlink($link); rmdir($temporary);
    }
    respond(['ok' => true]);
}

// Reads and replaces an account's authorized_keys as that account, so root
// never opens a path in its home. Run with: <home> read|write; write takes
// the new content on stdin. Exit codes: 2 unsafe path, 3 failed.
const ACCOUNT_SSH_KEYS_SCRIPT = <<<'PHP'
ini_set('display_errors', 'stderr');
error_reporting(E_ALL);
$home = (string) ($argv[1] ?? '');
$action = (string) ($argv[2] ?? '');
$owner = @fileowner($home);
if ($home === '' || $home[0] !== '/' || !is_int($owner)) exit(2);
$describe = static function (string $path): array {
    $stat = @lstat($path);
    return is_array($stat) ? [$stat['mode'] & 0170000, (int) $stat['uid']] : [0, -1];
};
$ssh = $home . '/.ssh';
$path = $ssh . '/authorized_keys';
[$sshKind, $sshOwner] = $describe($ssh);
[$fileKind, $fileOwner] = $describe($path);
if (($sshKind !== 0 && ($sshKind !== 0040000 || $sshOwner !== $owner))
    || ($fileKind !== 0 && ($fileKind !== 0100000 || $fileOwner !== $owner))) exit(2);
if ($action === 'read') {
    if ($fileKind !== 0) {
        $content = @file_get_contents($path, false, null, 0, 1048577);
        if (!is_string($content) || strlen($content) > 1048576) exit(3);
        echo $content;
    }
    exit(0);
}
if ($action !== 'write') exit(2);
if ($sshKind === 0 && !@mkdir($ssh, 0700)) exit(3);
@chmod($ssh, 0700);
$temporary = $path . '.tmp-' . bin2hex(random_bytes(6));
$output = @fopen($temporary, 'x');
if (!$output) exit(3);
$saved = stream_copy_to_stream(STDIN, $output) !== false && fflush($output);
fclose($output);
if (!$saved || !@chmod($temporary, 0600) || !@rename($temporary, $path)) {
    @unlink($temporary);
    exit(3);
}
PHP;

/** Runs a command as a Unix account (null: as the bridge itself) with a clean environment, from '/'. */
function runAsAccount(?string $username, string $home, array $command, string $stdin = '', int $timeout = 60, int $outputLimit = 1048577): array
{
    $prefix = $username === null ? [] : [
        '/usr/bin/timeout', '--signal=KILL', $timeout . 's', '/usr/bin/sudo', '-n', '-u', $username, '--',
        '/usr/bin/env', '-i', 'PATH=/usr/bin:/bin', 'HOME=' . $home, 'LANG=C.UTF-8',
    ];
    $process = proc_open(array_merge($prefix, $command), [0 => ['pipe', 'r'], 1 => ['pipe', 'w'], 2 => ['pipe', 'w']], $pipes, $username === null ? null : '/');
    if (!is_resource($process)) return ['code' => 1, 'stdout' => ''];
    @fwrite($pipes[0], $stdin);
    fclose($pipes[0]);
    $stdout = (string) stream_get_contents($pipes[1], $outputLimit);
    fclose($pipes[1]);
    fclose($pipes[2]);
    return ['code' => proc_close($process), 'stdout' => $stdout];
}

/** Runs ACCOUNT_SSH_KEYS_SCRIPT as the target account. */
function runAccountSshKeys(array $target, string $action, string $stdin = ''): array
{
    return runAsAccount((string) $target['username'], (string) $target['home'], [PHP_BINARY, '-n', '-r', ACCOUNT_SSH_KEYS_SCRIPT, '--', (string) $target['home'], $action], $stdin);
}

function mutateAccountSshKey(User $actor, array $operation): array
{
    if ($actor->getRole() !== User::ROLE_ADMIN) respond(['ok' => false, 'code' => 'FORBIDDEN']);
    if (!is_executable(PANELAVO_ACCOUNT_SSH_GATE) || is_link(PANELAVO_ACCOUNT_SSH_GATE) || fileowner(PANELAVO_ACCOUNT_SSH_GATE) !== 0) {
        respond(['ok' => false, 'code' => 'CLOUD_SSH_UNAVAILABLE', 'message' => 'Install the trusted Unix account SSH gate first.']);
    }
    $target = accountSshTarget($operation['targetUnixUser'] ?? null);
    $action = (string) ($operation['action'] ?? '');
    if ($action === 'inspect') return $target;
    $authorizationId = strtolower((string) ($operation['authorizationId'] ?? ''));
    if (preg_match('/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/', $authorizationId) !== 1
        || (int) ($operation['expectedUid'] ?? -1) !== $target['uid']
        || !hash_equals((string) $actor->getId(), (string) ($operation['expectedActorId'] ?? ''))) invalidBrokerRequest();
    if (!in_array($action, ['authorize', 'revoke'], true)) invalidBrokerRequest();
    $key = $action === 'authorize' ? cloudSshPublicKey($operation['publicKey'] ?? null) : null;
    if (!is_dir(PANELAVO_ACCOUNT_SSH_STATE) || is_link(PANELAVO_ACCOUNT_SSH_STATE) || fileowner(PANELAVO_ACCOUNT_SSH_STATE) !== 0) invalidBrokerRequest();
    $lockPath = PANELAVO_ACCOUNT_SSH_STATE . '/lock-' . hash('sha256', $target['username'] . "\0" . $target['uid']);
    if (is_link($lockPath)) invalidBrokerRequest();
    $lock = fopen($lockPath, 'c');
    if ($lock === false || !flock($lock, LOCK_EX)) respond(['ok' => false, 'code' => 'OPERATION_BUSY']);
    // The account's own SSH folder is read and replaced as that account, so a
    // link planted there can never redirect root.
    $current = runAccountSshKeys($target, 'read');
    $result = $current['code'] !== 0 ? $current : runAccountSshKeys($target, 'write', accountSshAuthorizedKeyContent(
        trim($current['stdout']) === '' ? [] : (preg_split('/\R/', trim($current['stdout'])) ?: []),
        $authorizationId,
        $key,
    ));
    flock($lock, LOCK_UN);
    fclose($lock);
    if ($result['code'] === 2) invalidBrokerRequest();
    if ($result['code'] !== 0) respond(['ok' => false, 'code' => 'CLOUD_SSH_FAILED', 'message' => 'The forced SSH key could not be updated safely.']);
    return $target + ['authorizationId' => $authorizationId];
}

function configuredSiteRootDirectory(Site $site, ?string $directory = null): string
{
    global $input;
    // The programs of a website move have no request, so no input either.
    $configured = $directory ?? (is_string($input['applicationRootDirectory'] ?? null)
        ? $input['applicationRootDirectory']
        : (string) $site->getRootDirectory());
    $relative = trim(str_replace('\\', '/', $configured), '/');
    if (strlen($relative) > 200 || str_contains($relative, "\0")) {
        respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
    }
    if ($relative !== '') {
        foreach (explode('/', $relative) as $part) {
            if ($part === '' || $part === '.' || $part === '..' || !preg_match('/^[A-Za-z0-9._-]+$/', $part)) {
                respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
            }
        }
    }
    return $relative;
}

function siteRootPath(Site $site): string
{
    $user = (string) $site->getUser();
    if (!preg_match('/^[A-Za-z0-9._-]{1,64}$/', $user)) {
        respond(['ok' => false, 'code' => 'SITE_NOT_FOUND']);
    }
    $base = realSiteDirectory($site, 'htdocs');
    if (!$base) respond(['ok' => false, 'code' => 'SITE_NOT_FOUND']);

    $relative = configuredSiteRootDirectory($site);

    return validatedSiteRootPath($base, $relative, 'application');
}

function validatedSiteRootPath(string $base, string $relative, string $kind): string
{
    $candidate = $base . ($relative === '' ? '' : '/' . $relative);
    if (!pathIsContained($candidate, $base)) {
        $probe = $candidate;
        $suffix = '';
        while (!file_exists($probe) && !is_link($probe) && dirname($probe) !== $probe) {
            $suffix = '/' . basename($probe) . $suffix;
            $probe = dirname($probe);
        }
        $resolved = realpath($probe);
        respond([
            'ok' => false,
            'code' => 'SITE_PATH_INVALID',
            'data' => [
                'kind' => $kind,
                'requested' => $candidate,
                'resolved' => $resolved === false ? null : $resolved . $suffix,
                'boundary' => $base,
            ],
        ]);
    }
    return realpath($candidate) ?: $candidate;
}

function normalizeAbsolutePath(string $path): ?string
{
    if ($path === '' || $path[0] !== '/' || str_contains($path, "\0")) return null;
    $parts = [];
    foreach (explode('/', str_replace('\\', '/', $path)) as $part) {
        if ($part === '' || $part === '.') continue;
        if ($part === '..') {
            if (!$parts) return null;
            array_pop($parts);
            continue;
        }
        $parts[] = $part;
    }
    return '/' . implode('/', $parts);
}

// Lexical containment is not enough: every existing ancestor is resolved so
// a symlink inside htdocs cannot redirect operations to another site or host
// path. Non-existent leaf paths are accepted only when their nearest existing
// ancestor is still inside the allowed root.
function pathIsContained(string $candidate, string $root): bool
{
    $root = realpath($root) ?: normalizeAbsolutePath($root);
    $candidate = normalizeAbsolutePath($candidate);
    if (!$root || !$candidate || ($candidate !== $root && !str_starts_with($candidate, $root . '/'))) return false;

    $probe = $candidate;
    while (!file_exists($probe) && !is_link($probe)) {
        $parent = dirname($probe);
        if ($parent === $probe) return false;
        $probe = $parent;
    }
    $resolved = realpath($probe);
    return $resolved !== false && ($resolved === $root || str_starts_with($resolved, $root . '/'));
}

// Rewrites a vhost template so every server block serves the given alias
// domains next to the original server_name, optionally blocking the system
// domain itself (error or redirect to a customer domain). All injections are
// marker-tagged, so re-running with a new configuration is idempotent:
//   server_name {{orig}} alias1 alias2; #panel:orig={{orig}}
//   #panel:block:start ... #panel:block:end
// ACME challenge requests stay reachable while blocking, so certificates for
// the system domain keep renewing.
// CloudPanel forces HTTPS with `rewrite ^ https://$host$request_uri permanent;`,
// which appends the query string a second time (?a=1?a=1). In a server block
// that listens with TLS and carries that rewrite, a marker-tagged
// `return 301` placed after the www and system-domain rules answers first, so
// every plain-HTTP request reaches its preferred HTTPS address in one hop with
// its path and query intact.
function applyDomainConfig(string $template, array $aliases, string $block, string $systemDomain, string $redirectTo, array $wwwCanonical = []): string
{
    $stripped = [];
    $skipping = false;
    foreach (preg_split('/\R/', $template) as $line) {
        if (str_contains($line, '#panel:block:start') || str_contains($line, '#panel:www:start') || str_contains($line, '#panel:https:start')) { $skipping = true; continue; }
        if (str_contains($line, '#panel:block:end') || str_contains($line, '#panel:www:end') || str_contains($line, '#panel:https:end')) { $skipping = false; continue; }
        if ($skipping) continue;
        if (preg_match('/^(\s*)server_name\s+[^;]*;\s*#panel:orig=(.*)$/', $line, $m)) {
            $line = $m[1] . 'server_name ' . trim($m[2]) . ';';
        }
        $stripped[] = $line;
    }
    // Which server blocks terminate TLS and force HTTPS with CloudPanel's rewrite.
    $forcesHttps = [];
    $blockIndex = -1;
    $tls = false;
    $rewrite = false;
    foreach ($stripped as $line) {
        if (preg_match('/^\s*server\s*\{/', $line)) {
            if ($blockIndex >= 0) $forcesHttps[$blockIndex] = $tls && $rewrite;
            $blockIndex++;
            $tls = $rewrite = false;
        } elseif (preg_match('/^\s*listen\s+[^;]*\b443\b[^;]*\bssl\b/', $line)) {
            $tls = true;
        } elseif (preg_match('/^\s*rewrite\s+\^\s+https:\/\/\$host\$request_uri\s+permanent\s*;/', $line)) {
            $rewrite = true;
        }
    }
    if ($blockIndex >= 0) $forcesHttps[$blockIndex] = $tls && $rewrite;
    $result = [];
    $blockIndex = -1;
    foreach ($stripped as $line) {
        if (preg_match('/^\s*server\s*\{/', $line)) $blockIndex++;
        if (!preg_match('/^(\s*)server_name\s+([^;]+);\s*$/', $line, $m)) {
            $result[] = $line;
            continue;
        }
        $indent = $m[1];
        $orig = trim($m[2]);
        $result[] = $aliases
            ? $indent . 'server_name ' . $orig . ' ' . implode(' ', $aliases) . '; #panel:orig=' . $orig
            : $line;
        $redirectPairs = array_filter($wwwCanonical, fn($mode) => $mode !== 'both');
        if ($redirectPairs) {
            $result[] = $indent . '#panel:www:start';
            foreach ($redirectPairs as $bare => $mode) {
                $source = $mode === 'apex' ? 'www.' . $bare : $bare;
                $target = $mode === 'apex' ? $bare : 'www.' . $bare;
                $result[] = $indent . 'set $panel_www_redirect "";';
                $result[] = $indent . 'if ($host = "' . $source . '") { set $panel_www_redirect "1"; }';
                $result[] = $indent . 'if ($request_uri ~ "^/\.well-known/acme-challenge/") { set $panel_www_redirect ""; }';
                $result[] = $indent . 'if ($panel_www_redirect = "1") { return 301 https://' . $target . '$request_uri; }';
            }
            $result[] = $indent . '#panel:www:end';
        }
        if ($block !== 'none') {
            $action = $block === 'redirect' && $redirectTo !== ''
                ? 'return 301 https://' . $redirectTo . '$request_uri;'
                : 'return 403;';
            $result[] = $indent . '#panel:block:start';
            $result[] = $indent . 'set $panel_block "";';
            $result[] = $indent . 'if ($host = "' . $systemDomain . '") { set $panel_block "1"; }';
            $result[] = $indent . 'if ($request_uri ~ "^/\.well-known/acme-challenge/") { set $panel_block ""; }';
            $result[] = $indent . 'if ($panel_block = "1") { ' . $action . ' }';
            $result[] = $indent . '#panel:block:end';
        }
        if ($forcesHttps[$blockIndex] ?? false) {
            $result[] = $indent . '#panel:https:start';
            $result[] = $indent . 'if ($scheme != "https") { return 301 https://$host$request_uri; }';
            $result[] = $indent . '#panel:https:end';
        }
    }
    return implode("\n", $result);
}

// Latest nvm-managed Node.js bin directory under a home, if any. CloudPanel
// installs Node.js per site user through nvm, so node/npm are not on the
// system PATH.
function nodeBinPath(string $home): string
{
    $candidates = glob($home . '/.nvm/versions/node/*/bin') ?: [];
    usort($candidates, 'strnatcmp');
    return $candidates ? (string) end($candidates) : '';
}

// Directories searched for site-user tools, in the same order as the PATH
// runSiteCommand builds, so availability reported by the preflight always
// matches what an execution would actually resolve.
function sitePathDirs(string $home, bool $asRoot = false): array
{
    if ($asRoot) return ['/usr/local/bin', '/usr/bin', '/bin'];
    return array_values(array_filter([
        nodeBinPath($home),
        $home . '/.local/bin',
        $home . '/.bun/bin',
        $home . '/.config/composer/vendor/bin',
        '/usr/local/bin',
        '/usr/bin',
        '/bin',
    ]));
}

function findSiteTool(string $home, string $binary, bool $asRoot = false): ?string
{
    foreach (sitePathDirs($home, $asRoot) as $dir) {
        if (is_executable($dir . '/' . $binary)) return $dir . '/' . $binary;
    }
    return null;
}

// Runs an allow-listed maintenance command inside the site root as the site
// user, through env(1) so PATH/HOME survive sudo's environment reset.
function runSiteCommand(Site $site, array $args, int $timeout = 300, bool $asRoot = false, array $extraEnv = [], ?string $workingDirectory = null, ?string $stdin = null, int $outputLimit = 400000, $stdinFile = null, ?string $stdoutFile = null): array
{
    // $stdinFile may also be an open stream (see readAsCaller()).
    if ($stdinFile !== null && !is_string($stdinFile) && !is_resource($stdinFile)) invalidBrokerRequest();
    // $stdinFile and $stdoutFile connect the command to files root opens
    // itself: they must be root-private or otherwise trusted, never a path in
    // a site home.
    $cwd = realpath($workingDirectory ?? siteRootPath($site));
    if (!$cwd) respond(['ok' => false, 'code' => 'SITE_NOT_FOUND']);
    // A caller-provided working directory must stay inside the site home.
    if ($workingDirectory !== null && !$asRoot && !pathIsContained($cwd, '/home/' . $site->getUser())) {
        respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
    }
    $timeout = max(1, min($timeout, 900));
    $home = $asRoot ? '/root' : '/home/' . $site->getUser();
    $runUser = $asRoot ? 'root' : (string) $site->getUser();
    // Start from an empty environment. In particular, a site-owned Compose
    // file must never interpolate CloudPanel or Panelavo process secrets.
    // Dependency managers are pinned to project-local environments so nothing
    // they create ever lands outside the site root.
    $env = [
        '/usr/bin/env', '-i',
        'PATH=' . implode(':', sitePathDirs($home, $asRoot)),
        'HOME=' . $home,
        'USER=' . $runUser,
        'LOGNAME=' . $runUser,
        'LANG=C.UTF-8',
        'CI=1',
        'COMPOSER_NO_INTERACTION=1',
        'DEBIAN_FRONTEND=noninteractive',
        'PIP_DISABLE_PIP_VERSION_CHECK=1',
        'POETRY_VIRTUALENVS_IN_PROJECT=1',
        'PIPENV_VENV_IN_PROJECT=1',
    ];
    foreach ($extraEnv as $key => $value) {
        if (!is_string($key) || !preg_match('/^[A-Z_][A-Z0-9_]{0,63}$/', $key)) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
        $value = (string) $value;
        if (strlen($value) > 500 || str_contains($value, "\0")) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
        $env[] = $key . '=' . $value;
    }
    $command = array_merge(
        ['/usr/bin/timeout', '--signal=KILL', $timeout . 's'],
        $asRoot ? $env : array_merge(['/usr/bin/sudo', '-n', '-u', $site->getUser(), '--'], $env),
        $args,
    );
    $process = proc_open($command, [
        0 => is_resource($stdinFile) ? $stdinFile : ($stdinFile !== null ? ['file', $stdinFile, 'r'] : ['pipe', 'r']),
        1 => $stdoutFile !== null ? ['file', $stdoutFile, 'w'] : ['pipe', 'w'],
        2 => ['pipe', 'w'],
    ], $pipes, $cwd);
    if (!is_resource($process)) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
    if ($stdin !== null && isset($pipes[0])) {
        // Written before any output is read, so only for commands that print
        // little until their input ends.
        for ($offset = 0, $length = strlen($stdin); $offset < $length; $offset += $written) {
            $written = @fwrite($pipes[0], substr($stdin, $offset, 65536));
            if (!$written) break;
        }
    }
    if (isset($pipes[0])) fclose($pipes[0]);
    if (isset($pipes[1])) stream_set_blocking($pipes[1], false);
    stream_set_blocking($pipes[2], false);
    $stdout = '';
    $stderr = '';
    $stdoutTruncated = false;
    $stderrTruncated = false;
    $deadline = microtime(true) + $timeout + 5;
    $lastStatus = null;
    $append = static function (string &$target, string $chunk, int $limit, bool &$truncated): void {
        $remaining = $limit - strlen($target);
        if ($remaining > 0) $target .= substr($chunk, 0, $remaining);
        if (strlen($chunk) > max(0, $remaining)) $truncated = true;
    };

    while (true) {
        $read = [];
        if (isset($pipes[1]) && !feof($pipes[1])) $read[] = $pipes[1];
        if (!feof($pipes[2])) $read[] = $pipes[2];
        if ($read) {
            $write = null;
            $except = null;
            @stream_select($read, $write, $except, 0, 200000);
            foreach ($read as $stream) {
                $chunk = (string) fread($stream, 8192);
                if ($chunk === '') continue;
                if (isset($pipes[1]) && $stream === $pipes[1]) $append($stdout, $chunk, $outputLimit, $stdoutTruncated);
                else $append($stderr, $chunk, 100000, $stderrTruncated);
            }
        } else {
            usleep(10000);
        }

        $lastStatus = proc_get_status($process);
        if (!$lastStatus['running']) {
            foreach ([1, 2] as $index) {
                while (isset($pipes[$index]) && !feof($pipes[$index])) {
                    $chunk = (string) fread($pipes[$index], 8192);
                    if ($chunk === '') break;
                    if ($index === 1) $append($stdout, $chunk, $outputLimit, $stdoutTruncated);
                    else $append($stderr, $chunk, 100000, $stderrTruncated);
                }
            }
            break;
        }
        if (microtime(true) >= $deadline) {
            proc_terminate($process, 9);
            $lastStatus = ['exitcode' => 137, 'running' => false];
            break;
        }
    }

    if (isset($pipes[1])) fclose($pipes[1]);
    fclose($pipes[2]);
    $closedCode = proc_close($process);
    $code = $closedCode >= 0 ? $closedCode : (int) ($lastStatus['exitcode'] ?? 1);
    if ($stdoutTruncated) $stdout .= "\n[stdout truncated by Panelavo]";
    if ($stderrTruncated) $stderr .= "\n[stderr truncated by Panelavo]";
    return [
        'code' => $code,
        'timedOut' => $code === 137,
        'stdout' => $stdout,
        'stderr' => $stderr,
    ];
}

function siteIdentity(Site $site): array
{
    $user = (string) $site->getUser();
    $record = function_exists('posix_getpwnam') ? posix_getpwnam($user) : false;
    if (!is_array($record) || !isset($record['uid'], $record['gid'])) {
        respond(['ok' => false, 'code' => 'SITE_NOT_FOUND']);
    }
    return ['user' => $user, 'uid' => (int) $record['uid'], 'gid' => (int) $record['gid'], 'home' => '/home/' . $user];
}

function pathIsSocket(string $path): bool
{
    clearstatcache(true, $path);
    return @filetype($path) === 'socket';
}

function subordinateRange(string $file, string $user): ?array
{
    $ranges = [];
    foreach (@file($file, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES) ?: [] as $line) {
        $parts = explode(':', $line);
        if (count($parts) !== 3 || !ctype_digit($parts[1]) || !ctype_digit($parts[2])) continue;
        $ranges[] = ['user' => $parts[0], 'start' => (int) $parts[1], 'count' => (int) $parts[2]];
    }
    $owned = array_values(array_filter($ranges, static fn(array $range): bool => hash_equals($user, $range['user']) && $range['count'] >= 65536));
    if (count($owned) !== 1) return null;
    $selected = $owned[0];
    $selectedEnd = $selected['start'] + $selected['count'] - 1;
    foreach ($ranges as $range) {
        if (hash_equals($user, $range['user'])) continue;
        $end = $range['start'] + $range['count'] - 1;
        if ($selected['start'] <= $end && $range['start'] <= $selectedEnd) return null;
    }
    return ['start' => $selected['start'], 'count' => $selected['count']];
}

function uidmapHelperReady(string $path): bool
{
    $permissions = @fileperms($path);
    return is_executable($path) && @fileowner($path) === 0 && is_int($permissions) && ($permissions & 04000) !== 0;
}

function nextSubordinateStart(string $file): int
{
    $highest = 100000;
    foreach (@file($file, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES) ?: [] as $line) {
        $parts = explode(':', $line);
        if (count($parts) !== 3 || !ctype_digit($parts[1]) || !ctype_digit($parts[2])) continue;
        $highest = max($highest, (int) $parts[1] + (int) $parts[2]);
    }
    return (int) (ceil($highest / 65536) * 65536);
}

function hasSubordinateEntry(string $file, string $user): bool
{
    foreach (@file($file, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES) ?: [] as $line) {
        if (str_starts_with($line, $user . ':')) return true;
    }
    return false;
}

function rootlessDockerEnvironment(Site $site, bool $systemd = false): array
{
    $identity = siteIdentity($site);
    $runtime = '/run/user/' . $identity['uid'];
    $environment = [
        'XDG_RUNTIME_DIR' => $runtime,
        'DOCKER_HOST' => 'unix://' . $runtime . '/docker.sock',
    ];
    if ($systemd) $environment['DBUS_SESSION_BUS_ADDRESS'] = 'unix:path=' . $runtime . '/bus';
    return $environment;
}

// Docker commands are deliberately pinned to the site user's private socket.
// There is no fallback to /var/run/docker.sock when the user daemon is absent.
function runRootlessDockerCommand(Site $site, array $args, int $timeout = 300, ?string $workingDirectory = null): array
{
    return runSiteCommand($site, $args, $timeout, false, rootlessDockerEnvironment($site), $workingDirectory);
}

function runRootlessSystemdCommand(Site $site, array $args, int $timeout = 120): array
{
    return runSiteCommand($site, $args, $timeout, false, rootlessDockerEnvironment($site, true), '/home/' . $site->getUser());
}

function rootlessMigrationPath(Site $site, string $suffix = 'manifest.json'): string
{
    if (!is_dir(PANELAVO_ROOTLESS_MIGRATION_ROOT)) {
        if (!@mkdir(PANELAVO_ROOTLESS_MIGRATION_ROOT, 0700, true)) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
    }
    if (is_link(PANELAVO_ROOTLESS_MIGRATION_ROOT)) respond(['ok' => false, 'code' => 'BROKER_INTEGRITY_FAILED']);
    @chmod(dirname(PANELAVO_ROOTLESS_MIGRATION_ROOT), 0755);
    @chmod(PANELAVO_ROOTLESS_MIGRATION_ROOT, 0700);
    return PANELAVO_ROOTLESS_MIGRATION_ROOT . '/' . hash('sha256', strtolower((string) $site->getDomainName())) . '-' . $suffix;
}

// The Buildx CLI plugin ships as a file, so its presence can be verified
// without a running daemon (unlike `docker buildx version`, which needs the
// rootless socket). Used to decide host provisioning before the site user's
// daemon exists.
function dockerBuildxPluginInstalled(Site $site): bool
{
    $home = '/home/' . $site->getUser();
    foreach ([
        '/usr/libexec/docker/cli-plugins/docker-buildx',
        '/usr/local/lib/docker/cli-plugins/docker-buildx',
        '/usr/lib/docker/cli-plugins/docker-buildx',
        $home . '/.docker/cli-plugins/docker-buildx',
    ] as $candidate) {
        if (is_executable($candidate)) return true;
    }
    return false;
}

// Host-level rootless readiness: the shared packages, kernel/init features, and
// subordinate ID ranges that only root (setup.sh or a Super Admin host fix) can
// provide. Deliberately independent of the site user's own daemon, so the panel
// can tell "the host is ready, this user just needs to bring up their runtime"
// (a site-write self-service action) apart from "the host itself is missing
// prerequisites" (a Super Admin host action). Never mutates anything.
function rootlessHostProvisioned(Site $site): array
{
    $identity = siteIdentity($site);
    $missing = [];
    $systemdHost = trim((string) @file_get_contents('/proc/1/comm')) === 'systemd';
    $cgroupV2Host = is_file('/sys/fs/cgroup/cgroup.controllers');
    if (!$systemdHost || !$cgroupV2Host) $missing[] = 'systemd with cgroup v2';
    if (!is_executable('/usr/bin/docker') && !is_executable('/usr/local/bin/docker')) $missing[] = 'the Docker CLI';
    if (!(uidmapHelperReady('/usr/bin/newuidmap') && uidmapHelperReady('/usr/bin/newgidmap'))) $missing[] = 'uidmap (newuidmap/newgidmap)';
    if (!is_executable('/usr/bin/dockerd-rootless-setuptool.sh')) $missing[] = 'Docker rootless extras';
    if (!is_executable('/usr/bin/slirp4netns') && !is_executable('/usr/bin/pasta')) $missing[] = 'a userspace network helper (slirp4netns or pasta)';
    if (!dockerBuildxPluginInstalled($site)) $missing[] = 'the Docker Buildx plugin';
    if (subordinateRange('/etc/subuid', $identity['user']) === null || subordinateRange('/etc/subgid', $identity['user']) === null) {
        $missing[] = 'a subordinate UID/GID range for the site user';
    }
    return ['ready' => $missing === [], 'missing' => $missing];
}

function rootlessCapability(Site $site): array
{
    $identity = siteIdentity($site);
    $runtime = '/run/user/' . $identity['uid'];
    $subuid = subordinateRange('/etc/subuid', $identity['user']);
    $subgid = subordinateRange('/etc/subgid', $identity['user']);
    $capability = [
        'mode' => 'rootless',
        'user' => $identity['user'],
        'uid' => $identity['uid'],
        'socket' => $runtime . '/docker.sock',
        'dataRoot' => $identity['home'] . '/.local/share/docker',
        'uidmapAvailable' => uidmapHelperReady('/usr/bin/newuidmap') && uidmapHelperReady('/usr/bin/newgidmap'),
        'rootlessExtrasAvailable' => is_executable('/usr/bin/dockerd-rootless-setuptool.sh'),
        'buildxAvailable' => false,
        'networkHelperAvailable' => is_executable('/usr/bin/slirp4netns') || is_executable('/usr/bin/pasta'),
        'subuidReady' => $subuid !== null,
        'subgidReady' => $subgid !== null,
        'subuid' => $subuid,
        'subgid' => $subgid,
        'runtimeDirectoryReady' => is_dir($runtime)
            && (int) (@fileowner($runtime) ?: -1) === $identity['uid']
            && (((int) @fileperms($runtime)) & 0777) === 0700,
        'userBusReady' => pathIsSocket($runtime . '/bus')
            && (int) (@fileowner($runtime . '/bus') ?: -1) === $identity['uid'],
        'socketReady' => pathIsSocket($runtime . '/docker.sock')
            && (int) (@fileowner($runtime . '/docker.sock') ?: -1) === $identity['uid']
            && ((((int) @fileperms($runtime . '/docker.sock')) & 0007) === 0),
        'daemonAvailable' => false,
        'securityRootless' => false,
    ];
    $linger = runSiteCommand($site, ['loginctl', 'show-user', $identity['user'], '--property=Linger', '--value'], 15, true);
    $capability['lingerEnabled'] = $linger['code'] === 0 && trim($linger['stdout']) === 'yes';
    if ($capability['socketReady']) {
        $buildx = runRootlessDockerCommand($site, ['docker', 'buildx', 'version'], 20);
        $capability['buildxAvailable'] = $buildx['code'] === 0;
        $info = runRootlessDockerCommand($site, ['docker', 'info', '--format', '{{json .}}'], 20);
        $decoded = $info['code'] === 0 ? json_decode(trim($info['stdout']), true) : null;
        $capability['daemonAvailable'] = is_array($decoded);
        if (is_array($decoded)) {
            $security = array_map('strval', (array) ($decoded['SecurityOptions'] ?? []));
            $capability['securityRootless'] = count(array_filter($security, static fn(string $value): bool => str_contains(strtolower($value), 'rootless'))) > 0;
            $capability['serverVersion'] = (string) ($decoded['ServerVersion'] ?? '');
            $capability['storageDriver'] = (string) ($decoded['Driver'] ?? '');
            $capability['cgroupDriver'] = (string) ($decoded['CgroupDriver'] ?? '');
            $capability['cgroupVersion'] = (string) ($decoded['CgroupVersion'] ?? '');
            $capability['dockerRootDir'] = (string) ($decoded['DockerRootDir'] ?? $capability['dataRoot']);
            $capability['cgroupReady'] = ($decoded['CgroupVersion'] ?? null) === '2' || ($decoded['CgroupVersion'] ?? null) === 2;
            $capability['storageReady'] = rootlessStorageDriverReady((string) ($decoded['Driver'] ?? ''));
        }
        $usage = runRootlessDockerCommand($site, ['docker', 'system', 'df', '--format', '{{json .}}'], 20);
        if ($usage['code'] === 0) {
            $capability['diskUsage'] = substr(trim($usage['stdout']), 0, 20000);
            foreach (preg_split('/\R/', trim($usage['stdout'])) ?: [] as $line) {
                $row = json_decode($line, true);
                if (is_array($row) && strtolower((string) ($row['Type'] ?? '')) === 'images') {
                    $capability['imageUsage'] = (string) ($row['Size'] ?? '');
                    $capability['imageReclaimable'] = (string) ($row['Reclaimable'] ?? '');
                    break;
                }
            }
        }
    }
    $space = @disk_free_space($identity['home']);
    $capability['availableBytes'] = $space === false ? null : (int) $space;
    $capability['buildxHostReady'] = dockerBuildxPluginInstalled($site);
    $capability['hostRootlessReady'] = rootlessHostProvisioned($site)['ready'];
    $capability['ready'] = $capability['uidmapAvailable']
        && $capability['rootlessExtrasAvailable']
        && $capability['buildxAvailable']
        && $capability['networkHelperAvailable']
        && $capability['subuidReady'] && $capability['subgidReady']
        && $capability['lingerEnabled'] && $capability['runtimeDirectoryReady']
        && $capability['userBusReady'] && $capability['socketReady']
        && $capability['daemonAvailable'] && $capability['securityRootless']
        && !empty($capability['cgroupReady']) && !empty($capability['storageReady']);
    return $capability;
}

function rootlessStorageDriverReady(string $driver): bool
{
    return in_array(strtolower(trim($driver)), ['overlay2', 'overlayfs', 'fuse-overlayfs'], true);
}

function cleanupRootlessDockerBeforeSiteDelete(Site $site): void
{
    $identity = siteIdentity($site);
    $socketGrant = rootlessSocketGrantPath($site);
    if ($socketGrant !== null && (is_file($socketGrant) || is_link($socketGrant)) && !@unlink($socketGrant)) {
        respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'The site Docker socket grant could not be removed before website deletion.']);
    }
    $runtime = '/run/user/' . $identity['uid'];
    $dataRoot = $identity['home'] . '/.local/share/docker';
    $unit = $identity['home'] . '/.config/systemd/user/docker.service';
    $manifest = rootlessMigrationPath($site);
    $journal = rootlessMigrationPath($site, 'ownership.journal');
    if (!pathIsSocket($runtime . '/docker.sock') && !is_dir($dataRoot) && !is_file($unit) && !is_file($manifest) && !is_file($journal)) return;
    if (pathIsSocket($runtime . '/docker.sock')) {
        // The application folder may be missing, for one in a copy that was cancelled early.
        $containers = runRootlessDockerCommand($site, ['docker', 'ps', '-aq'], 30, $identity['home']);
        $ids = preg_split('/\s+/', trim($containers['stdout'])) ?: [];
        $ids = array_values(array_filter($ids, static fn(string $id): bool => preg_match('/^[0-9a-f]{12,64}$/i', $id) === 1));
        if ($ids) {
            $remove = runRootlessDockerCommand($site, array_merge(['docker', 'rm', '-f'], $ids), 300, $identity['home']);
            if ($remove['code'] !== 0) respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'The site user Docker containers could not be removed before website deletion.']);
        }
        $prune = runRootlessDockerCommand($site, ['docker', 'system', 'prune', '--all', '--force', '--volumes'], 300, $identity['home']);
        if ($prune['code'] !== 0) respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'The site user Docker data could not be cleaned before website deletion.']);
    }
    if (pathIsSocket($runtime . '/bus')) {
        $stop = runRootlessSystemdCommand($site, ['systemctl', '--user', 'disable', '--now', 'docker.service'], 120);
        if ($stop['code'] !== 0 && pathIsSocket($runtime . '/docker.sock')) respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'The site user Docker service could not be stopped before website deletion.']);
    }
    if (is_dir($dataRoot) && !is_link($dataRoot)) {
        // Container layers belong to subordinate ids, so root deletes them, but only
        // by name from a working folder pinned to their real parent.
        runPinnedAsRoot($site, dirname($dataRoot), ['/usr/bin/rm', '-rf', '--one-file-system', '--', basename($dataRoot)]);
    }
    @unlink($manifest); @unlink($journal);
    $linger = runSiteCommand($site, ['loginctl', 'disable-linger', $identity['user']], 60, true, [], '/');
    if ($linger['code'] !== 0) respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'The site user linger state could not be removed before website deletion.']);
    runSiteCommand($site, ['systemctl', 'stop', 'user@' . $identity['uid'] . '.service'], 60, true, [], '/');
    clearstatcache(true, $runtime . '/docker.sock');
    if (pathIsSocket($runtime . '/docker.sock')) respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'The site user Docker socket is still active; website deletion was stopped safely.']);
}

// Panel terminal: runs one user-supplied command line strictly as the
// unprivileged site user through a login shell (so ~/.profile — including the
// Panelavo-managed environment block — is loaded), with a bounded timeout and
// a working directory locked inside the site home. The final working
// directory is captured through a per-invocation random marker so `cd`
// persists across commands. This is the same privilege boundary as the site
// user's own SSH access; it never elevates.
function runTerminalCommand(Site $site, string $command, ?string $requestedCwd): array
{
    $home = '/home/' . $site->getUser();
    if ($command === '' || strlen($command) > 4000 || str_contains($command, "\0")) {
        respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
    }
    $cwd = siteRootPath($site);
    if (is_string($requestedCwd) && $requestedCwd !== '') {
        if (strlen($requestedCwd) > 512 || str_contains($requestedCwd, "\0")) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
        $resolved = realpath($requestedCwd);
        if (!$resolved || !is_dir($resolved) || !pathIsContained($resolved, $home)) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
        $cwd = $resolved;
    }
    $marker = 'PANELAVO_CWD_' . bin2hex(random_bytes(12));
    // /etc/profile resets PATH in login shells, so the site tool directories
    // (nvm Node.js, Composer, Bun, …) are re-prepended after profiles load.
    $wrapped = 'export PATH=' . escapeshellarg(implode(':', sitePathDirs($home))) . ':"$PATH"' . "\n"
        . $command . "\n"
        . '__panelavo_status=$?' . "\n"
        . 'printf "\n%s%s" ' . escapeshellarg($marker) . ' "$PWD"' . "\n"
        . 'exit $__panelavo_status';
    $result = runSiteCommand(
        $site,
        ['bash', '-l', '-c', $wrapped],
        180,
        false,
        ['TERM' => 'xterm-256color'],
        $cwd,
    );
    $output = $result['stdout'];
    $nextCwd = $cwd;
    $position = strrpos($output, $marker);
    if ($position !== false) {
        $candidate = trim(substr($output, $position + strlen($marker)));
        $output = rtrim(substr($output, 0, $position), "\n");
        $candidateReal = $candidate !== '' ? realpath($candidate) : false;
        if ($candidateReal && is_dir($candidateReal) && pathIsContained($candidateReal, $home)) $nextCwd = $candidateReal;
    }
    if ($result['stderr'] !== '') $output .= ($output !== '' ? "\n" : '') . $result['stderr'];
    return [
        'exitCode' => $result['code'],
        'timedOut' => $result['timedOut'],
        'output' => $output,
        'cwd' => $nextCwd,
    ];
}

// The four Compose filenames Panelavo recognizes, in priority order.
const COMPOSE_CANDIDATES = ['compose.yaml', 'compose.yml', 'docker-compose.yaml', 'docker-compose.yml'];

// Locates the site's Compose file relative to the application root (the search
// runs in PROJECT_FILES_SCRIPT). The root is the canonical location and always
// wins; otherwise a bounded, breadth-first scan of non-dependency folders finds
// one. The returned path is always relative to $root (e.g.
// "docker/compose.yaml"), so every `docker compose -f` invocation — which runs
// with the application root as its working directory — and the host-safety scan
// keep resolving against the application root.
function findComposeFile(string $root): ?string
{
    $file = projectFiles($root, true)['composeFile'] ?? null;
    return is_string($file) ? $file : null;
}

// --- Project files -----------------------------------------------------------
// Detection, Operations preflight and port repair need the application's own
// files. Root never opens them: PROJECT_FILES_SCRIPT reads them as the account
// whose home they are in, once per top-level call (nested checks reuse it), so
// a link anywhere in the application is followed only with that user's
// permissions. Values are the byte limits of returned content; 0 asks only
// whether the file exists.
const PROJECT_FILE_LIMITS = [
    'package.json' => 1048576, 'composer.json' => 1048576,
    'pyproject.toml' => 65536, 'requirements.txt' => 65536, 'Pipfile' => 65536,
    '.env' => 262144, '.env.local' => 262144, '.env.production' => 262144,
    'ecosystem.config.js' => 262144, 'ecosystem.config.cjs' => 262144, 'ecosystem.config.json' => 262144,
    'Dockerfile' => 262144,
    'package-lock.json' => 0, 'pnpm-lock.yaml' => 0, 'yarn.lock' => 0, 'bun.lock' => 0, 'bun.lockb' => 0,
    '.yarnrc.yml' => 0, 'pnpm-workspace.yaml' => 0, 'composer.lock' => 0,
    'uv.lock' => 0, 'poetry.lock' => 0, 'Pipfile.lock' => 0,
    'wp-config.php' => 0, 'wp-load.php' => 0, 'artisan' => 0, 'bin/console' => 0, 'craft' => 0,
    'manage.py' => 0, 'index.html' => 0, '.venv/bin/python' => 0, 'venv/bin/python' => 0,
];

const PROJECT_FILES_SCRIPT = <<<'PHP'
ini_set('display_errors', 'stderr');
error_reporting(E_ALL);
// <root>; stdin {"limits": {name: bytes}, "compose": [names]}. Prints the
// project files and folder summary root's detection needs, read with this
// user's own permissions.
$root = rtrim((string) ($argv[1] ?? ''), '/');
$request = json_decode((string) stream_get_contents(STDIN), true);
if ($root === '' || !is_array($request) || !is_array($request['limits'] ?? null) || !is_array($request['compose'] ?? null)) exit(2);
$read = static function (string $path, int $limit): ?array {
    if (!@is_file($path)) return null;
    $size = @filesize($path);
    $data = $limit > 0 ? @file_get_contents($path, false, null, 0, $limit) : '';
    return ['size' => is_int($size) ? $size : PHP_INT_MAX, 'link' => is_link($path), 'data' => base64_encode(is_string($data) ? $data : '')];
};
$out = ['files' => [], 'dockerfiles' => [], 'composeFile' => null,
    'structure' => ['manifests' => [], 'candidates' => [], 'scannedDirectories' => 0, 'truncated' => false]];
if (@is_dir($root)) {
    foreach ($request['limits'] as $name => $limit) $out['files'][(string) $name] = $read($root . '/' . $name, (int) $limit);
    $dockerfiles = @glob($root . '/Dockerfile.*') ?: [];
    sort($dockerfiles, SORT_STRING);
    foreach (array_slice($dockerfiles, 0, 20) as $path) {
        $entry = $read($path, 262144);
        if ($entry === null) continue;
        $out['files'][basename($path)] = $entry;
        $out['dockerfiles'][] = basename($path);
    }
    // Compose: a root candidate wins; otherwise a deterministic (alphabetical,
    // shallowest-first) scan that skips dependency and VCS trees, so a Compose
    // file vendored by a dependency is never mistaken for the site's own.
    $compose = null;
    foreach ($request['compose'] as $candidate) {
        if (@is_file($root . '/' . $candidate)) { $compose = (string) $candidate; break; }
    }
    $ignored = ['node_modules', 'vendor', '.git', '.svn', '.hg', 'backups', 'storage', 'cache', '.cache', 'tmp'];
    $queue = $compose === null ? [['dir' => $root, 'rel' => '', 'depth' => 0]] : [];
    while ($queue && $compose === null) {
        $node = array_shift($queue);
        if ($node['depth'] >= 3) continue;
        $entries = @scandir($node['dir']);
        if ($entries === false) continue;
        sort($entries, SORT_STRING);
        foreach ($entries as $entry) {
            if ($entry === '.' || $entry === '..') continue;
            $path = $node['dir'] . '/' . $entry;
            if (is_link($path) || !@is_dir($path) || in_array($entry, $ignored, true)) continue;
            $rel = ($node['rel'] === '' ? '' : $node['rel'] . '/') . $entry;
            foreach ($request['compose'] as $candidate) {
                if (@is_file($path . '/' . $candidate)) { $compose = $rel . '/' . $candidate; break 2; }
            }
            $queue[] = ['dir' => $path, 'rel' => $rel, 'depth' => $node['depth'] + 1];
        }
    }
    if ($compose !== null) {
        $out['composeFile'] = $compose;
        $out['files'][$compose] = $read($root . '/' . $compose, 1048576);
    }
    // Folder summary: manifests in the root and up to two levels below,
    // never through links, at most 40 folders.
    $markers = [
        'compose.yaml' => 'Docker', 'compose.yml' => 'Docker',
        'docker-compose.yaml' => 'Docker', 'docker-compose.yml' => 'Docker',
        'package.json' => 'Node.js', 'composer.json' => 'PHP', 'artisan' => 'Laravel',
        'wp-load.php' => 'WordPress', 'requirements.txt' => 'Python',
        'pyproject.toml' => 'Python', 'Pipfile' => 'Python', 'manage.py' => 'Django',
        'index.html' => 'Static HTML',
    ];
    $skipped = ['node_modules', 'vendor', '.git', 'backups', 'storage', 'cache', 'tmp',
        'uploads', 'media', 'logs', 'tests', 'test', '__tests__'];
    $scanRoot = realpath($root);
    $structure = $out['structure'];
    $queue = $scanRoot !== false && is_dir($scanRoot) ? [['path' => $scanRoot, 'relative' => '', 'depth' => 0]] : [];
    while ($queue) {
        $node = array_shift($queue);
        $structure['scannedDirectories']++;
        $evidence = [];
        $kinds = [];
        foreach ($markers as $marker => $kind) {
            $file = $node['path'] . '/' . $marker;
            if (!is_link($file) && @is_file($file)) {
                $evidence[] = $marker;
                $kinds[] = $kind;
            }
        }
        if ($node['relative'] === '') $structure['manifests'] = $evidence;
        elseif ($evidence) $structure['candidates'][] = [
            'path' => $node['relative'], 'kinds' => array_values(array_unique($kinds)), 'evidence' => $evidence,
        ];
        if ($node['depth'] >= 2) continue;
        $entries = @scandir($node['path']);
        if ($entries === false) continue;
        foreach ($entries as $entry) {
            if ($entry[0] === '.' || in_array($entry, $skipped, true)) continue;
            $path = $node['path'] . '/' . $entry;
            if (is_link($path) || !@is_dir($path)) continue;
            $real = realpath($path);
            if ($real === false || !str_starts_with($real, $scanRoot . '/')) continue;
            if ($structure['scannedDirectories'] + count($queue) >= 40) {
                $structure['truncated'] = true;
                continue;
            }
            $queue[] = ['path' => $real, 'relative' => ltrim($node['relative'] . '/' . $entry, '/'), 'depth' => $node['depth'] + 1];
        }
    }
    $out['structure'] = $structure;
}
echo json_encode($out, JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE);
PHP;

/**
 * The application's project files and folder summary (PROJECT_FILES_SCRIPT),
 * read as the account whose home $root is in. $fresh reads them again; the
 * nested checks of one call reuse the result.
 */
function projectFiles(string $root, bool $fresh = false): array
{
    static $cache = [];
    if (!$fresh && isset($cache[$root])) return $cache[$root];
    $request = (string) json_encode(['limits' => PROJECT_FILE_LIMITS, 'compose' => COMPOSE_CANDIDATES], JSON_UNESCAPED_SLASHES);
    $command = [PHP_BINARY, '-n', '-r', PROJECT_FILES_SCRIPT, '--', $root];
    if (preg_match('#^/home/([A-Za-z0-9._-]{1,64})/#', $root, $match) === 1) {
        $account = function_exists('posix_getpwnam') ? posix_getpwnam($match[1]) : false;
        if (!is_array($account) || (int) $account['uid'] < 1) respond(['ok' => false, 'code' => 'SITE_NOT_FOUND']);
        $result = runAsAccount($match[1], (string) $account['dir'], $command, $request, 120, 16777216);
    } elseif (!str_starts_with($root, '/home')) {
        // Folders outside /home (self-test fixtures) are read by the bridge itself.
        $result = runAsAccount(null, '', $command, $request, 120, 16777216);
    } else {
        invalidBrokerRequest();
    }
    $decoded = $result['code'] === 0 ? json_decode($result['stdout'], true) : null;
    if (!is_array($decoded) || !is_array($decoded['files'] ?? null) || !is_array($decoded['structure'] ?? null)) {
        respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'The application files could not be inspected as the site user.']);
    }
    return $cache[$root] = $decoded;
}

/** Whether a project file exists as a regular file (links followed as the site user). */
function projectFileExists(array $files, string $name): bool
{
    return is_array($files['files'][$name] ?? null);
}

/**
 * A project file's content: null when it is missing, when $noLinks and it is
 * a link, or (unless $prefix) when it is larger than its limit. With $prefix,
 * its first bytes up to the limit.
 */
function projectFileText(array $files, string $name, bool $prefix = false, bool $noLinks = false): ?string
{
    $entry = $files['files'][$name] ?? null;
    if (!is_array($entry) || ($noLinks && !empty($entry['link']))) return null;
    $data = base64_decode((string) ($entry['data'] ?? ''), true);
    if (!is_string($data) || (!$prefix && (int) ($entry['size'] ?? -1) !== strlen($data))) return null;
    return $data;
}

function projectJson(array $files, string $name): ?array
{
    $text = projectFileText($files, $name);
    $decoded = $text === null ? null : json_decode($text, true);
    return is_array($decoded) ? $decoded : null;
}

function detectFramework(array $files, ?array $package = null): string
{
    $package ??= projectJson($files, 'package.json');
    $deps = is_array($package) ? array_merge($package['dependencies'] ?? [], $package['devDependencies'] ?? []) : [];
    foreach ([
        'next' => 'Next.js', 'nuxt' => 'Nuxt', '@remix-run/node' => 'Remix', 'astro' => 'Astro',
        '@sveltejs/kit' => 'SvelteKit', 'gatsby' => 'Gatsby', '@angular/core' => 'Angular',
        '@adonisjs/core' => 'AdonisJS', '@strapi/strapi' => 'Strapi', '@nestjs/core' => 'NestJS',
        'react-scripts' => 'Create React App', 'vite' => 'Vite', 'express' => 'Express',
        'fastify' => 'Fastify', 'koa' => 'Koa', 'hono' => 'Hono',
    ] as $dep => $label) {
        if (isset($deps[$dep])) return $label;
    }
    $composer = projectJson($files, 'composer.json');
    $phpDeps = is_array($composer) ? ($composer['require'] ?? []) : [];
    if (isset($phpDeps['laravel/framework'])) return 'Laravel';
    if (isset($phpDeps['symfony/framework-bundle'])) return 'Symfony';
    if (projectFileExists($files, 'wp-config.php') || projectFileExists($files, 'wp-load.php')) return 'WordPress';
    if (projectFileExists($files, 'artisan')) return 'Laravel';
    if (projectFileExists($files, 'bin/console')) return 'Symfony';
    if (projectFileExists($files, 'craft')) return 'Craft CMS';
    if (projectFileExists($files, 'manage.py')) return 'Django';
    $pythonManifest = '';
    foreach (['pyproject.toml', 'requirements.txt', 'Pipfile'] as $manifest) {
        $pythonManifest .= (string) projectFileText($files, $manifest, true);
    }
    if ($pythonManifest !== '') {
        foreach (['fastapi' => 'FastAPI', 'flask' => 'Flask', 'django' => 'Django'] as $needle => $label) {
            if (preg_match('/^\s*(?:"|\')?' . $needle . '\b/im', $pythonManifest)) return $label;
        }
    }
    if (($files['composeFile'] ?? null) !== null) return 'Docker Compose';
    return '';
}

// Picks the one Node package manager the project unambiguously declares:
// package.json "packageManager" wins, otherwise a single lockfile decides,
// otherwise npm is the safe default. Two disagreeing lockfiles are reported
// as ambiguous instead of guessing. "detail" carries the exact install
// command so the UI previews exactly what would run.
function detectNodeManager(array $files, ?array $package, string $home): array
{
    $locks = [];
    if (projectFileExists($files, 'package-lock.json')) $locks['npm'] = 'package-lock.json';
    if (projectFileExists($files, 'pnpm-lock.yaml')) $locks['pnpm'] = 'pnpm-lock.yaml';
    if (projectFileExists($files, 'yarn.lock')) $locks['yarn'] = 'yarn.lock';
    if (projectFileExists($files, 'bun.lock')) $locks['bun'] = 'bun.lock';
    elseif (projectFileExists($files, 'bun.lockb')) $locks['bun'] = 'bun.lockb';

    $declared = null;
    $field = $package['packageManager'] ?? null;
    if (is_string($field) && preg_match('/^(npm|pnpm|yarn|bun)@/', $field, $match)) $declared = $match[1];

    $id = $declared ?? (count($locks) === 1 ? array_key_first($locks) : (count($locks) === 0 ? 'npm' : null));
    if ($id === null) {
        return [
            'id' => 'unknown',
            'label' => 'Package manager',
            'available' => false,
            'ambiguous' => true,
            'detail' => 'Multiple lockfiles were found (' . implode(', ', $locks)
                . '). Keep exactly one lockfile or declare "packageManager" in package.json.',
        ];
    }
    $labels = ['npm' => 'npm', 'pnpm' => 'pnpm', 'yarn' => 'Yarn', 'bun' => 'Bun'];
    $lockfile = $locks[$id] ?? null;
    $command = match ($id) {
        'npm' => $lockfile ? 'npm ci' : 'npm install',
        'pnpm' => $lockfile ? 'pnpm install --frozen-lockfile' : 'pnpm install',
        'yarn' => projectFileExists($files, '.yarnrc.yml') ? 'yarn install --immutable'
            : ($lockfile ? 'yarn install --frozen-lockfile' : 'yarn install'),
        'bun' => $lockfile ? 'bun install --frozen-lockfile' : 'bun install',
    };
    return array_filter([
        'id' => $id,
        'label' => $labels[$id],
        'available' => findSiteTool($home, $id) !== null,
        'lockfile' => $lockfile,
        'detail' => $command,
    ], static fn($value) => $value !== null);
}

// Same idea for Python: an explicit lockfile (uv.lock, poetry.lock,
// Pipfile.lock) selects the tool; without one the manifest decides, and pip
// with requirements.txt into a project-owned .venv is the fallback.
function detectPythonManager(array $files, string $home): ?array
{
    $locks = [];
    if (projectFileExists($files, 'uv.lock')) $locks['uv'] = 'uv.lock';
    if (projectFileExists($files, 'poetry.lock')) $locks['poetry'] = 'poetry.lock';
    if (projectFileExists($files, 'Pipfile.lock')) $locks['pipenv'] = 'Pipfile.lock';
    if (count($locks) > 1) {
        return [
            'id' => 'unknown',
            'label' => 'Python dependency manager',
            'available' => false,
            'ambiguous' => true,
            'detail' => 'Multiple Python lockfiles were found (' . implode(', ', $locks)
                . '). Keep the lockfile of one tool only.',
        ];
    }
    $pyproject = (string) projectFileText($files, 'pyproject.toml', true);
    $id = count($locks) === 1 ? array_key_first($locks) : null;
    if ($id === null && $pyproject !== '' && str_contains($pyproject, '[tool.poetry]')) $id = 'poetry';
    if ($id === null && projectFileExists($files, 'Pipfile')) $id = 'pipenv';
    if ($id === null && projectFileExists($files, 'requirements.txt')) $id = 'pip';
    if ($id === null && $pyproject !== '') $id = 'uv';
    if ($id === null) return null;
    $labels = ['uv' => 'uv', 'poetry' => 'Poetry', 'pipenv' => 'Pipenv', 'pip' => 'pip'];
    $command = match ($id) {
        'uv' => isset($locks['uv']) ? 'uv sync --frozen' : 'uv sync',
        'poetry' => 'poetry install --only main --no-interaction',
        'pipenv' => isset($locks['pipenv']) ? 'pipenv sync' : 'pipenv install',
        'pip' => '.venv/bin/python -m pip install -r requirements.txt',
    };
    $binary = $id === 'pip' ? 'python3' : $id;
    return array_filter([
        'id' => $id,
        'label' => $labels[$id],
        'available' => findSiteTool($home, $binary) !== null,
        'lockfile' => $locks[$id] ?? null,
        'detail' => $command,
    ], static fn($value) => $value !== null);
}

// Stable, deterministic Compose project name per site so root Compose
// commands always address exactly this site's containers.
function composeProjectName(Site $site): string
{
    $name = trim(strtolower((string) preg_replace('/[^a-z0-9]+/i', '-', $site->getDomainName())), '-');
    return 'panelavo-' . ($name !== '' ? $name : 'site');
}

function validComposeProjectName(string $name): bool
{
    return strlen($name) <= 128 && preg_match('/^[a-z0-9][a-z0-9_-]*$/', $name) === 1;
}

function composeConfigCommand(string $file, string $project): array
{
    return ['docker', 'compose', '-f', $file, '-p', $project, 'config', '--format', 'json'];
}

function composeProjectPathEvidence(string $path, string $workingDirectory, string $root, string $sourceFile, int $uid): ?string
{
    if ($path === '') return null;
    if ($path[0] !== '/' && $workingDirectory !== '') $path = rtrim($workingDirectory, '/') . '/' . $path;
    $normalized = normalizeAbsolutePath($path);
    if ($normalized === null) return null;
    $source = normalizeAbsolutePath($sourceFile);
    if (($source !== null && $normalized === $source) || pathIsContained($normalized, $root)) return 'site-path';
    // The name starts with a hash of the website's address, which changes when
    // the website moves to another server. The folder and the Docker daemon
    // belong to this one website user, so any such file is the website's.
    if (preg_match('#^/run/user/' . $uid . '/panelavo-compose/[a-f0-9]{64}-[a-f0-9]{12}\.json$#D', $normalized) === 1) {
        return 'panelavo-runtime-config';
    }
    return null;
}

// Pure selector used by the live daemon resolver and its fixture tests. A
// project is adopted only when Docker's own Compose labels are tied back to
// this application root (or an exact Panelavo ephemeral config). Matching
// named resources without that proof block a new project instead of risking
// a second empty volume set.
function selectComposeProjectIdentity(string $generated, string $root, string $sourceFile, int $uid, array $config, array $inventory): array
{
    if (($inventory['status'] ?? '') !== 'ok') {
        return ['status' => 'unavailable', 'name' => null, 'source' => null,
            'detail' => (string) ($inventory['detail'] ?? 'The site-user Docker project inventory is unavailable.'), 'candidates' => []];
    }
    $linked = []; $weak = []; $foreign = []; $invalidLinked = [];
    foreach ((array) ($inventory['containers'] ?? []) as $container) {
        if (!is_array($container)) continue;
        $project = (string) ($container['project'] ?? '');
        $working = (string) ($container['workingDirectory'] ?? '');
        $sourceEvidence = []; $bindEvidence = [];
        $hasSourceMetadata = $working !== '' || !empty($container['configFiles']);
        if (($proof = composeProjectPathEvidence($working, '', $root, $sourceFile, $uid)) !== null) $sourceEvidence[] = 'working-directory:' . $proof;
        foreach ((array) ($container['configFiles'] ?? []) as $path) {
            if (($proof = composeProjectPathEvidence((string) $path, $working, $root, $sourceFile, $uid)) !== null) $sourceEvidence[] = 'config:' . $proof;
        }
        foreach ((array) ($container['bindSources'] ?? []) as $path) {
            if (($proof = composeProjectPathEvidence((string) $path, '', $root, $sourceFile, $uid)) !== null) $bindEvidence[] = 'bind:' . $proof;
        }
        if (!$sourceEvidence && $hasSourceMetadata) {
            if (validComposeProjectName($project)) $foreign[$project] = true;
            continue;
        }
        if (!$sourceEvidence && !$bindEvidence) {
            if (!empty($container['bindSources']) && validComposeProjectName($project)) $foreign[$project] = true;
            continue;
        }
        if (!validComposeProjectName($project)) { $invalidLinked[] = $project; continue; }
        if ($sourceEvidence) {
            foreach (array_unique(array_merge($sourceEvidence, $bindEvidence)) as $proof) $linked[$project][$proof] = true;
        } else {
            foreach (array_unique($bindEvidence) as $proof) $weak[$project][$proof] = true;
        }
    }
    if ($invalidLinked) {
        return ['status' => 'unavailable', 'name' => null, 'source' => null,
            'detail' => 'A site-linked Compose container has an invalid project label.', 'candidates' => []];
    }

    $volumeKeys = array_fill_keys(array_map('strval', array_keys((array) ($config['volumes'] ?? []))), true);
    $networkKeys = array_fill_keys(array_map('strval', array_keys((array) ($config['networks'] ?? []))), true);
    $remnants = []; $invalidRemnants = [];
    foreach (['volumes' => $volumeKeys, 'networks' => $networkKeys] as $kind => $declared) {
        foreach ((array) ($inventory[$kind] ?? []) as $resource) {
            if (!is_array($resource)) continue;
            $logicalName = (string) ($resource['logicalName'] ?? '');
            if ($logicalName === '' || !isset($declared[$logicalName])) continue;
            $project = (string) ($resource['project'] ?? '');
            if (!validComposeProjectName($project)) { $invalidRemnants[] = $project; continue; }
            $remnants[$project][$kind . ':' . $logicalName] = true;
        }
    }
    if ($invalidRemnants) {
        return ['status' => 'unavailable', 'name' => null, 'source' => null,
            'detail' => 'A matching Compose volume or network has an invalid project label.', 'candidates' => []];
    }

    $shared = array_values(array_intersect(array_keys($linked), array_keys($foreign)));
    if ($shared) {
        sort($shared, SORT_STRING);
        return ['status' => 'ambiguous', 'name' => null, 'source' => null,
            'detail' => 'One Compose project label is shared by this application and a foreign application path.', 'candidates' => $shared];
    }
    if (isset($foreign[$generated])) {
        return ['status' => 'ambiguous', 'name' => null, 'source' => null,
            'detail' => 'The generated project name is already attached to a foreign application path.', 'candidates' => [$generated]];
    }
    foreach (array_keys($foreign) as $project) unset($remnants[$project]);

    $candidates = array_values(array_unique(array_merge(array_keys($linked), array_keys($weak), array_keys($remnants))));
    sort($candidates, SORT_STRING);
    if (!$linked && $weak) {
        return ['status' => 'ambiguous', 'name' => null, 'source' => null,
            'detail' => 'A Compose project bind-mounts this application, but no source configuration or working directory proves ownership.',
            'candidates' => $candidates];
    }
    // The generated name of an earlier address counts as well (moved websites).
    if (!$linked && count($candidates) === 1 && ($candidates[0] === $generated || preg_match('/^panelavo-site-\d+-/', $candidates[0]) === 1)) {
        $name = $candidates[0];
        $evidence = array_keys($remnants[$name]); sort($evidence, SORT_STRING);
        return ['status' => 'existing', 'name' => $name, 'source' => 'named-resources',
            'detail' => 'Using the deterministic project name already attached to matching named Compose resources.',
            'candidates' => [$name], 'evidenceDigest' => hash('sha256', json_encode([$name, $evidence], JSON_UNESCAPED_SLASHES) ?: '')];
    }
    if (count($candidates) > 1 || (!$linked && $remnants)) {
        return ['status' => 'ambiguous', 'name' => null, 'source' => null,
            'detail' => !$linked
                ? 'Existing named Compose resources match this application, but no site-linked container proves their project identity.'
                : 'More than one existing Compose project is linked to this application or its named resources.',
            'candidates' => $candidates];
    }
    if (count($linked) === 1) {
        $name = (string) array_key_first($linked);
        $evidence = array_keys($linked[$name]); sort($evidence, SORT_STRING);
        return ['status' => 'existing', 'name' => $name, 'source' => 'container-labels',
            'detail' => 'Using the existing Compose project proven by this site user\'s container labels.',
            'candidates' => [$name], 'evidenceDigest' => hash('sha256', json_encode([$name, $evidence], JSON_UNESCAPED_SLASHES) ?: '')];
    }
    return ['status' => 'new', 'name' => $generated, 'source' => 'generated',
        'detail' => 'No existing site-linked Compose project or matching named resources were found.',
        'candidates' => [], 'evidenceDigest' => hash('sha256', 'new:' . $generated)];
}

function rootlessComposeProjectInventory(Site $site): array
{
    $definitions = [
        'containers' => ['docker', 'container', 'ls', '--all', '--filter', 'label=com.docker.compose.project', '--quiet'],
        'volumes' => ['docker', 'volume', 'ls', '--filter', 'label=com.docker.compose.project', '--quiet'],
        'networks' => ['docker', 'network', 'ls', '--filter', 'label=com.docker.compose.project', '--quiet'],
    ];
    $inspected = [];
    foreach ($definitions as $kind => $command) {
        $listed = runRootlessDockerCommand($site, $command, 20);
        if ($listed['code'] !== 0) return ['status' => 'unavailable', 'detail' => 'The site-user Docker ' . rtrim($kind, 's') . ' inventory could not be listed.'];
        $ids = array_values(array_unique(array_filter(preg_split('/\R/', trim($listed['stdout'])) ?: [], 'strlen')));
        if (count($ids) > 200) return ['status' => 'unavailable', 'detail' => 'The site-user Docker Compose inventory exceeds the safe inspection limit.'];
        if (!$ids) { $inspected[$kind] = []; continue; }
        foreach ($ids as $id) {
            if (preg_match($kind === 'containers' ? '/^[a-f0-9]{12,64}$/i' : '/^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/', $id) !== 1) {
                return ['status' => 'unavailable', 'detail' => 'The site-user Docker inventory returned an invalid resource identifier.'];
            }
        }
        $inspect = runRootlessDockerCommand($site, array_merge(['docker', rtrim($kind, 's'), 'inspect'], $ids), 30);
        $decoded = $inspect['code'] === 0 ? json_decode($inspect['stdout'], true) : null;
        if (!is_array($decoded) || count($decoded) !== count($ids)) return ['status' => 'unavailable', 'detail' => 'The site-user Docker ' . rtrim($kind, 's') . ' inventory could not be inspected completely.'];
        $inspected[$kind] = $decoded;
    }
    $containers = [];
    foreach ($inspected['containers'] as $item) {
        $labels = is_array($item['Config']['Labels'] ?? null) ? $item['Config']['Labels'] : [];
        $configFiles = array_values(array_filter(array_map('trim', explode(',', (string) ($labels['com.docker.compose.project.config_files'] ?? ''))), 'strlen'));
        $bindSources = [];
        foreach ((array) ($item['Mounts'] ?? []) as $mount) {
            if (is_array($mount) && strtolower((string) ($mount['Type'] ?? '')) === 'bind' && is_string($mount['Source'] ?? null)) $bindSources[] = $mount['Source'];
        }
        $containers[] = ['project' => (string) ($labels['com.docker.compose.project'] ?? ''),
            'service' => (string) ($labels['com.docker.compose.service'] ?? ''),
            'workingDirectory' => (string) ($labels['com.docker.compose.project.working_dir'] ?? ''),
            'configFiles' => $configFiles, 'bindSources' => array_values(array_unique($bindSources))];
    }
    $resources = static function (array $items, string $label): array {
        $result = [];
        foreach ($items as $item) {
            $labels = is_array($item['Labels'] ?? null) ? $item['Labels'] : [];
            $result[] = ['project' => (string) ($labels['com.docker.compose.project'] ?? ''),
                'logicalName' => (string) ($labels[$label] ?? '')];
        }
        return $result;
    };
    return ['status' => 'ok', 'containers' => $containers,
        'volumes' => $resources($inspected['volumes'], 'com.docker.compose.volume'),
        'networks' => $resources($inspected['networks'], 'com.docker.compose.network')];
}

function resolveRootlessComposeProject(Site $site, string $root, string $sourceFile, array $config): array
{
    $identity = siteIdentity($site);
    $absoluteSource = str_starts_with($sourceFile, '/') ? $sourceFile : rtrim($root, '/') . '/' . $sourceFile;
    return selectComposeProjectIdentity(composeProjectName($site), $root, $absoluteSource, (int) $identity['uid'],
        $config, rootlessComposeProjectInventory($site));
}

function expectedSitePort(Site $site): ?int
{
    $port = $site->getNodejsSettings()?->getPort() ?? $site->getPythonSettings()?->getPort();
    if (is_numeric($port) && (int) $port >= 1 && (int) $port <= 65535) return (int) $port;
    $url = (string) ($site->getReverseProxyUrl() ?? '');
    if ($url === '') return null;
    $parts = parse_url($url);
    $host = strtolower(trim((string) ($parts['host'] ?? ''), '[]'));
    if (!in_array($host, ['127.0.0.1', 'localhost', '::1'], true)) return null;
    $port = $parts['port'] ?? (($parts['scheme'] ?? '') === 'https' ? 443 : 80);
    return is_numeric($port) && (int) $port >= 1 && (int) $port <= 65535 ? (int) $port : null;
}

function hostReservedPorts($manager): array
{
    $ports = [];
    // Public and private listener pools are fixed so adding a database
    // endpoint never restarts the shared proxy. They remain unavailable to
    // website runtimes even while a slot is idle.
    for ($port = 43000; $port <= 43255; $port++) $ports[$port] = true;
    for ($port = 44000; $port <= 44255; $port++) $ports[$port] = true;
    foreach ($manager->getRepository(Site::class)->findAll() as $site) {
        if (!$site instanceof Site) continue;
        $port = expectedSitePort($site);
        if ($port !== null) $ports[$port] = true;
    }
    foreach (glob('/etc/php/*/fpm/pool.d/*.conf') ?: [] as $pool) {
        if (is_link($pool) || !is_file($pool)) continue;
        foreach (preg_split('/\R/', (string) @file_get_contents($pool)) ?: [] as $line) {
            if (!preg_match('/^\s*listen\s*=\s*(?:\[[^]]+\]|[^:;\s]+)?:(\d{1,5})\s*(?:;.*)?$/', $line, $match)
                && !preg_match('/^\s*listen\s*=\s*(\d{1,5})\s*(?:;.*)?$/', $line, $match)) continue;
            $port = (int) $match[1];
            if ($port >= 1 && $port <= 65535) $ports[$port] = true;
        }
    }
    foreach (['/proc/net/tcp', '/proc/net/tcp6'] as $table) {
        foreach (array_slice(preg_split('/\R/', (string) @file_get_contents($table)) ?: [], 1) as $line) {
            $columns = preg_split('/\s+/', trim($line));
            if (count($columns) < 4 || $columns[3] !== '0A' || !str_contains($columns[1], ':')) continue;
            $port = hexdec((string) substr(strrchr($columns[1], ':'), 1));
            if ($port >= 1 && $port <= 65535) $ports[$port] = true;
        }
    }
    $result = array_map('intval', array_keys($ports));
    sort($result);
    return $result;
}

function nextPhpCreationPort(array $poolPorts): ?int
{
    if ($poolPorts === []) return null;
    foreach ($poolPorts as $port) {
        if (!is_int($port) || $port < 1 || $port >= 65535) return null;
    }
    // CloudPanel allocates one above the highest pool for this PHP version.
    return max($poolPorts) + 1;
}

function requestedSitePort(array $siteInput): ?int
{
    if (isset($siteInput['appPort'])) return brokerPortValue($siteInput['appPort']);
    $url = $siteInput['reverseProxyUrl'] ?? null;
    if (!is_string($url)) return null;
    $parts = parse_url($url);
    $host = strtolower(trim((string) ($parts['host'] ?? ''), '[]'));
    if (!in_array($host, ['127.0.0.1', 'localhost', '::1'], true)) return null;
    $port = $parts['port'] ?? (($parts['scheme'] ?? '') === 'https' ? 443 : 80);
    return is_numeric($port) ? brokerPortValue($port) : null;
}

function requestedPortConflict(
    ?int $requested,
    ?int $current,
    array $reserved,
    ?array $probe,
): ?string {
    if ($requested === null || $requested === $current || !in_array($requested, $reserved, true)) return null;
    if ($probe && !empty($probe['owned']) && !empty($probe['loopback']) && !empty($probe['reachable'])) return null;
    return is_string($probe['detail'] ?? null) && $probe['detail'] !== ''
        ? $probe['detail']
        : 'Application port ' . $requested . ' is already reserved or listening on this server.';
}

// Read listening sockets once from the host and mark the processes that are
// owned by this site's Unix user. The UI receives only port numbers and a safe
// summary; PIDs and command lines never leave the bridge.
function hostListeningPortInspection(Site $site): array
{
    $binary = is_executable('/usr/bin/ss') ? '/usr/bin/ss' : (is_executable('/usr/sbin/ss') ? '/usr/sbin/ss' : null);
    if (!$binary) return [
        'available' => false,
        'listeners' => [],
        'detail' => 'Panelavo could not inspect listeners because the ss tool is unavailable.',
    ];
    $result = runSiteCommand($site, [$binary, '-H', '-ltnp'], 15, true);
    if ($result['code'] !== 0) return [
        'available' => false,
        'listeners' => [],
        'detail' => 'Panelavo could not inspect the server listener table. Refresh after checking the ss tool and broker permissions.',
    ];
    $account = function_exists('posix_getpwnam') ? posix_getpwnam((string) $site->getUser()) : false;
    $siteUid = is_array($account) ? (int) ($account['uid'] ?? -1) : -1;
    $root = siteRootPath($site);
    $items = [];
    foreach (preg_split('/\R/', trim($result['stdout'])) ?: [] as $line) {
        $parts = preg_split('/\s+/', trim($line), 6);
        if (count($parts) < 4 || !preg_match('/:(\d+)$/', (string) $parts[3], $match)) continue;
        $port = (int) $match[1];
        if ($port < 1 || $port > 65535) continue;
        $siteOwned = false;
        $process = '';
        if (isset($parts[5])) {
            if (preg_match('/\(\("([^"]{1,80})"/', $parts[5], $name)) $process = $name[1];
            preg_match_all('/pid=(\d+)/', $parts[5], $pids);
            foreach ($pids[1] ?? [] as $pidText) {
                $pid = (int) $pidText;
                $uid = @fileowner('/proc/' . $pid);
                $cwd = @realpath('/proc/' . $pid . '/cwd');
                if (($siteUid >= 0 && $uid === $siteUid) || (is_string($cwd) && pathIsContained($cwd, $root))) {
                    $siteOwned = true;
                    break;
                }
            }
        }
        $items[] = ['port' => $port, 'address' => (string) $parts[3], 'siteOwned' => $siteOwned, 'process' => $process];
    }
    return ['available' => true, 'listeners' => $items, 'detail' => 'Listener ownership was inspected.'];
}

function isSafeEndpointAddress(string $address, int $port): bool
{
    return $address === '127.0.0.1:' . $port
        || $address === '[::1]:' . $port
        || $address === '::1:' . $port;
}

// A project endpoint may expose only a listener demonstrably owned by the
// parent site's Unix boundary. Wildcard/public listeners and foreign
// loopback processes are never eligible for an NGINX reverse proxy.
function manageSiteEndpoint($manager, Site $site, array $operation): array
{
    $action = $operation['action'] ?? null;
    if (!in_array($action, ['list', 'verify'], true)) invalidBrokerRequest();
    $inspection = hostListeningPortInspection($site);
    $listeners = $inspection['listeners'];
    $owned = array_values(array_map(
        static fn(array $item): array => [
            'port' => (int) $item['port'],
            'address' => (string) $item['address'],
            'process' => (string) $item['process'],
        ],
        array_filter(
            $listeners,
            static fn(array $item): bool => !empty($item['siteOwned'])
                && isSafeEndpointAddress((string) $item['address'], (int) $item['port'])
                && (int) $item['port'] >= 1024,
        ),
    ));
    usort($owned, static fn(array $left, array $right): int => $left['port'] <=> $right['port']);
    $result = [
        'ports' => $owned,
        'inspectionAvailable' => $inspection['available'],
        'inspectionDetail' => $inspection['detail'],
        'checkedAt' => gmdate(DATE_ATOM),
    ];
    if ($action === 'list') return $result;

    $port = brokerPortValue($operation['port'] ?? null);
    if (empty($inspection['available'])) return $result + ['probe' => [
        'port' => $port,
        'owned' => false,
        'loopback' => false,
        'reachable' => false,
        'detail' => $inspection['detail'],
    ]];
    $endpointDomain = isset($operation['endpointDomain'])
        ? brokerDomainValue($operation['endpointDomain'])
        : null;
    foreach ($manager->getRepository(Site::class)->findAll() as $candidate) {
        if (!$candidate instanceof Site || $candidate->getId() === $site->getId()) continue;
        if ($endpointDomain !== null && strtolower($candidate->getDomainName()) === $endpointDomain) continue;
        if (expectedSitePort($candidate) === $port) {
            return $result + ['probe' => [
                'port' => $port,
                'owned' => false,
                'loopback' => false,
                'reachable' => false,
                'detail' => 'Port ' . $port . ' is reserved by another CloudPanel website.',
            ]];
        }
    }
    $matching = array_values(array_filter(
        $listeners,
        static fn(array $item): bool => (int) $item['port'] === $port,
    ));
    $eligible = array_values(array_filter(
        $matching,
        static fn(array $item): bool => !empty($item['siteOwned'])
            && isSafeEndpointAddress((string) $item['address'], $port),
    ));
    $ineligible = array_values(array_filter(
        $matching,
        static fn(array $item): bool => empty($item['siteOwned'])
            || !isSafeEndpointAddress((string) $item['address'], $port),
    ));
    if (!$eligible || $ineligible) {
        $detail = !$matching
            ? 'Port ' . $port . ' is not listening yet.'
            : ($eligible
                ? 'Port ' . $port . ' also has a public, wildcard, or foreign listener and cannot be used safely.'
                : 'Port ' . $port . ' is listening, but it is not a loopback listener owned by this project.');
        return $result + ['probe' => [
            'port' => $port,
            'owned' => false,
            'loopback' => false,
            'reachable' => false,
            'detail' => $detail,
        ]];
    }

    $curl = is_executable('/usr/bin/curl') ? '/usr/bin/curl' : findSiteTool('/home/' . $site->getUser(), 'curl');
    if (!$curl) return $result + ['probe' => [
        'port' => $port,
        'owned' => true,
        'loopback' => true,
        'reachable' => false,
        'detail' => 'The port belongs to this project, but curl is unavailable for the health check.',
    ]];
    $probe = runSiteCommand(
        $site,
        [$curl, '--silent', '--show-error', '--output', '/dev/null', '--max-time', '10', '--write-out', '%{http_code}', 'http://127.0.0.1:' . $port . '/'],
        15,
    );
    $status = preg_match('/^\d{3}$/', trim((string) $probe['stdout'])) === 1
        ? (int) trim((string) $probe['stdout'])
        : 0;
    $healthy = $probe['code'] === 0 && $status >= 100 && $status < 500;
    return $result + ['probe' => array_filter([
        'port' => $port,
        'owned' => true,
        'loopback' => true,
        'reachable' => $healthy,
        'httpStatus' => $status ?: null,
        'detail' => $healthy
            ? 'The project-owned loopback endpoint responded with HTTP ' . $status . '.'
            : 'The project owns this loopback port, but its HTTP health check failed.',
    ], static fn($value) => $value !== null)];
}

function sitePortCapability(Site $site, array $inspection): array
{
    $expected = expectedSitePort($site);
    $listeners = (array) ($inspection['listeners'] ?? []);
    if (empty($inspection['available'])) return [
        'expected' => $expected,
        'listening' => false,
        'occupied' => false,
        'owned' => false,
        'projectOwned' => false,
        'conflict' => false,
        'detected' => [],
        'inspectionAvailable' => false,
        'detail' => (string) ($inspection['detail'] ?? 'Panelavo could not inspect server listeners.'),
    ];
    $sitePorts = array_values(array_unique(array_map(
        static fn(array $item): int => (int) $item['port'],
        array_filter($listeners, static fn(array $item): bool => !empty($item['siteOwned'])),
    )));
    sort($sitePorts);
    $matching = $expected === null ? [] : array_values(array_filter(
        $listeners,
        static fn(array $item): bool => (int) $item['port'] === $expected,
    ));
    $owned = array_values(array_filter(
        $matching,
        static fn(array $item): bool => !empty($item['siteOwned'])
            && isSafeEndpointAddress((string) $item['address'], (int) $item['port']),
    ));
    $occupied = count($matching) > 0;
    $listening = count($owned) > 0;
    $projectOwned = $occupied && count(array_filter($matching, static fn(array $item): bool => !empty($item['siteOwned']))) === count($matching);
    $conflict = $occupied && !$listening;
    if ($expected === null) $detail = 'This CloudPanel site is served directly and has no application upstream port.';
    elseif ($listening) $detail = "This site's process owns the configured loopback upstream port $expected.";
    elseif ($projectOwned) $detail = "This site's process owns port $expected, but it is not bound to loopback. Configure the application to listen on 127.0.0.1:$expected and restart it.";
    elseif ($conflict) $detail = "Port $expected is occupied, but Panelavo could not verify a site-owned loopback listener. Check the listener's Unix user and bind address before retrying; do not stop an unrelated process.";
    elseif ($sitePorts) $detail = 'CloudPanel expects port ' . $expected . ', but site-owned processes currently listen on ' . implode(', ', $sitePorts) . '.';
    else $detail = "CloudPanel expects port $expected, but no process is listening there yet.";
    return [
        'expected' => $expected,
        'listening' => $listening,
        'occupied' => $occupied,
        'owned' => $listening,
        'projectOwned' => $projectOwned,
        'conflict' => $conflict,
        'detected' => $sitePorts,
        'inspectionAvailable' => true,
        'detail' => $detail,
    ];
}

function composeLabels(array $service): array
{
    $labels = $service['labels'] ?? [];
    if (!is_array($labels)) return [];
    $normalized = [];
    foreach ($labels as $key => $value) {
        if (is_int($key) && is_string($value) && str_contains($value, '=')) {
            [$key, $value] = explode('=', $value, 2);
        }
        if (is_string($key)) $normalized[strtolower($key)] = is_scalar($value) ? (string) $value : '';
    }
    return $normalized;
}

function composeServicePorts(array $service): array
{
    $targets = [];
    $published = [];
    foreach ((array) ($service['ports'] ?? []) as $port) {
        if (!is_array($port)) continue;
        $target = (int) ($port['target'] ?? 0);
        if ($target < 1 || $target > 65535) continue;
        $targets[] = $target;
        $hostPort = (int) ($port['published'] ?? 0);
        if ($hostPort >= 1 && $hostPort <= 65535) {
            $published[] = [
                'containerPort' => $target,
                'publishedPort' => $hostPort,
                'hostIp' => (string) ($port['host_ip'] ?? ''),
            ];
        }
    }
    foreach ((array) ($service['expose'] ?? []) as $value) {
        if (preg_match('/^(\d{1,5})/', (string) $value, $match)) $targets[] = (int) $match[1];
    }
    $environment = $service['environment'] ?? [];
    if (is_array($environment)) {
        foreach (['PORT', 'APP_PORT', 'HTTP_PORT'] as $key) {
            $value = $environment[$key] ?? null;
            if (is_numeric($value) && (int) $value >= 1 && (int) $value <= 65535) $targets[] = (int) $value;
        }
    }
    $health = $service['healthcheck']['test'] ?? [];
    $healthText = is_array($health) ? implode(' ', array_map('strval', $health)) : (string) $health;
    if (preg_match_all('#https?://(?:localhost|127\.0\.0\.1|\[::1\]):(\d{1,5})#i', $healthText, $matches)) {
        foreach ($matches[1] as $value) $targets[] = (int) $value;
    }
    $targets = array_values(array_unique(array_filter($targets, static fn(int $port): bool => $port >= 1 && $port <= 65535)));
    return ['targets' => $targets, 'published' => $published];
}

// Select the one service that represents this CloudPanel site's public entry
// point. Explicit labels win. Otherwise use an already-correct publication,
// a single candidate, the Compose dependency graph, then conventional gateway
// names. Ambiguity is a blocker rather than a guess.
function composePortRouting(?int $expected, array $config): array
{
    $candidates = [];
    $allPublished = [];
    $dependedOn = [];
    $explicit = [];
    foreach ((array) ($config['services'] ?? []) as $name => $service) {
        if (!is_array($service)) continue;
        $ports = composeServicePorts($service);
        if ($ports['targets']) $candidates[(string) $name] = ['service' => (string) $name] + $ports;
        foreach ($ports['published'] as $port) $allPublished[] = ['service' => (string) $name] + $port;
        foreach (array_keys((array) ($service['depends_on'] ?? [])) as $dependency) $dependedOn[(string) $dependency] = true;
        $labels = composeLabels($service);
        if (in_array(strtolower($labels['io.panelavo.entrypoint'] ?? $labels['panelavo.entrypoint'] ?? ''), ['1', 'true', 'yes'], true)) {
            $explicit[] = (string) $name;
        }
        $labelPort = $labels['io.panelavo.container-port'] ?? $labels['panelavo.container-port'] ?? null;
        if (isset($candidates[(string) $name]) && is_numeric($labelPort)) $candidates[(string) $name]['labelPort'] = (int) $labelPort;
    }

    $selected = null;
    if ($expected !== null) {
        $matches = array_values(array_filter($allPublished, static fn(array $item): bool => (int) $item['publishedPort'] === $expected));
        if (count($matches) === 1) $selected = $matches[0]['service'];
    }
    if ($selected === null && count($explicit) === 1 && isset($candidates[$explicit[0]])) $selected = $explicit[0];
    if ($selected === null && count($candidates) === 1) $selected = array_key_first($candidates);
    if ($selected === null && $candidates) {
        $roots = array_values(array_filter(array_keys($candidates), static fn(string $name): bool => !isset($dependedOn[$name])));
        if (count($roots) === 1) $selected = $roots[0];
    }
    if ($selected === null && $candidates) {
        $rank = ['frontend' => 100, 'web' => 90, 'gateway' => 80, 'proxy' => 70, 'nginx' => 60, 'app' => 50];
        $scores = [];
        foreach (array_keys($candidates) as $name) {
            $lower = strtolower($name);
            foreach ($rank as $needle => $score) {
                if ($lower === $needle || str_contains($lower, $needle)) { $scores[$name] = max($scores[$name] ?? 0, $score); break; }
            }
        }
        if ($scores) {
            arsort($scores);
            $top = (int) reset($scores);
            $leaders = array_keys(array_filter($scores, static fn(int $score): bool => $score === $top));
            if (count($leaders) === 1) $selected = $leaders[0];
        }
    }

    $containerPort = null;
    $publishedPort = null;
    if ($selected !== null) {
        $candidate = $candidates[$selected];
        if (!empty($candidate['labelPort']) && in_array($candidate['labelPort'], $candidate['targets'], true)) {
            $containerPort = (int) $candidate['labelPort'];
        } else {
            $matchingPublished = $expected === null ? [] : array_values(array_filter(
                $candidate['published'],
                static fn(array $item): bool => (int) $item['publishedPort'] === $expected,
            ));
            if (count($matchingPublished) === 1) $containerPort = (int) $matchingPublished[0]['containerPort'];
            elseif (count($candidate['targets']) === 1) $containerPort = (int) $candidate['targets'][0];
            else {
                $environmentPort = null;
                $service = $config['services'][$selected] ?? [];
                foreach (['PORT', 'APP_PORT', 'HTTP_PORT'] as $key) {
                    $value = is_array($service['environment'] ?? null) ? ($service['environment'][$key] ?? null) : null;
                    if (is_numeric($value) && in_array((int) $value, $candidate['targets'], true)) { $environmentPort = (int) $value; break; }
                }
                if ($environmentPort !== null) $containerPort = $environmentPort;
            }
        }
        if ($containerPort !== null) {
            foreach ($candidate['published'] as $port) {
                if ((int) $port['containerPort'] === $containerPort) { $publishedPort = (int) $port['publishedPort']; break; }
            }
        }
    }
    $portMatches = $expected !== null && $containerPort !== null && count(array_filter(
        $allPublished,
        static fn(array $item): bool => $item['service'] === $selected
            && (int) $item['containerPort'] === $containerPort
            && (int) $item['publishedPort'] === $expected
            && in_array((string) ($item['hostIp'] ?? ''), ['127.0.0.1', '::1', 'localhost'], true),
    )) > 0;
    $canAutoRemap = $expected !== null && $selected !== null && $containerPort !== null && !$portMatches;
    $additional = array_values(array_filter($allPublished, static fn(array $item): bool => !(
        $item['service'] === $selected && (int) $item['containerPort'] === $containerPort
    )));
    if ($expected === null) $detail = 'CloudPanel has no local reverse-proxy port configured for this project.';
    elseif ($selected === null) $detail = 'CloudPanel expects port ' . $expected . ', but the Compose entry service is ambiguous. Add label io.panelavo.entrypoint=true to exactly one service.';
    elseif ($containerPort === null) $detail = 'Entry service "' . $selected . '" was detected, but its container port is ambiguous. Add label io.panelavo.container-port=<port>.';
    elseif ($portMatches) $detail = 'Entry service "' . $selected . '" maps container port ' . $containerPort . ' to 127.0.0.1:' . $expected . ', matching CloudPanel.';
    else $detail = 'Entry service "' . $selected . '" currently uses host port ' . ($publishedPort ?: 'none') . '; deployment will map container port ' . $containerPort . ' to 127.0.0.1:' . $expected . ' for CloudPanel.';
    return [
        'expectedPort' => $expected,
        'entryService' => $selected,
        'containerPort' => $containerPort,
        'publishedPort' => $publishedPort,
        'portMatches' => $portMatches,
        'canAutoRemap' => $canAutoRemap,
        'portDetail' => $detail,
        'additionalPorts' => $additional,
    ];
}

function remapResolvedCompose(array $config, array $routing): array
{
    // Compose versions emit either `ipam: null` or `ipam: {}` for networks
    // without custom IPAM settings. Associative json_decode() turns the empty
    // object into [], which Compose rejects when the resolved JSON is loaded
    // again because ipam must be a mapping. Drop both synthetic empty shapes
    // while preserving every non-empty operator-defined IPAM mapping.
    foreach ((array) ($config['networks'] ?? []) as $name => $network) {
        if (is_array($network) && array_key_exists('ipam', $network)
            && ($network['ipam'] === null || $network['ipam'] === [])) {
            unset($config['networks'][$name]['ipam']);
        }
    }
    // Long-syntax mounts carry option sub-keys (`volume`, `bind`, `tmpfs`,
    // `cluster`) that Compose emits as empty objects when no options are set —
    // e.g. a named volume `postgres-data:/data` resolves to
    // `{type: volume, source, target, volume: {}}`. Associative json_decode()
    // collapses `{}` to [], and reloading the resolved JSON then fails with
    // "volumes.N.volume must be a mapping". Drop the synthetic empty sub-keys
    // (absent means the same defaults) while preserving any real options.
    foreach ((array) ($config['services'] ?? []) as $name => $service) {
        if (!is_array($service) || !isset($service['volumes']) || !is_array($service['volumes'])) continue;
        foreach ($service['volumes'] as $index => $mount) {
            if (!is_array($mount)) continue;
            foreach (['volume', 'bind', 'tmpfs', 'cluster'] as $option) {
                if (array_key_exists($option, $mount) && $mount[$option] === []) {
                    unset($config['services'][$name]['volumes'][$index][$option]);
                }
            }
        }
    }
    // Rootful Compose is always forced onto loopback at runtime, including
    // secondary service ports. The source file remains untouched.
    foreach ((array) ($config['services'] ?? []) as $name => $service) {
        if (!is_array($service)) continue;
        foreach ((array) ($service['ports'] ?? []) as $index => $port) {
            if (is_array($port) && isset($port['published'])) {
                $config['services'][$name]['ports'][$index]['host_ip'] = '127.0.0.1';
            }
        }
    }
    if (empty($routing['canAutoRemap'])) return $config;
    $service = (string) $routing['entryService'];
    $target = (int) $routing['containerPort'];
    $expected = (int) $routing['expectedPort'];
    if (!isset($config['services'][$service]) || !is_array($config['services'][$service])) return $config;
    $ports = array_values(array_filter(
        (array) ($config['services'][$service]['ports'] ?? []),
        static fn($port): bool => !is_array($port) || (int) ($port['target'] ?? 0) !== $target,
    ));
    $ports[] = ['mode' => 'ingress', 'target' => $target, 'published' => (string) $expected, 'protocol' => 'tcp', 'host_ip' => '127.0.0.1'];
    $config['services'][$service]['ports'] = $ports;
    return $config;
}

// A grant is stored outside site-writable files and covers one exact set of
// service/socket mounts. Image and environment updates do not widen it.
function rootlessSocketGrantPath(Site $site, bool $create = false): ?string
{
    $base = PANELAVO_ROOTLESS_SOCKET_ROOT;
    foreach ([dirname($base), $base] as $directory) {
        if (is_link($directory)) return null;
        if (!is_dir($directory) && (!$create || !@mkdir($directory, $directory === $base ? 0700 : 0755))) return null;
        $stat = @lstat($directory);
        if (realpath($directory) !== $directory || !is_array($stat) || (int) $stat['uid'] !== 0 || ($stat['mode'] & 0022) !== 0) return null;
    }
    if ((((int) @fileperms($base)) & 0077) !== 0) return null;
    return $base . '/' . hash('sha256', (string) $site->getId() . "\n" . strtolower((string) $site->getDomainName())) . '.json';
}

function rootlessSocketGrant(Site $site): ?array
{
    $path = rootlessSocketGrantPath($site);
    if ($path === null || is_link($path) || !is_file($path)) return null;
    $stat = @lstat($path);
    if (!is_array($stat) || (int) $stat['uid'] !== 0 || ($stat['mode'] & 0077) !== 0 || $stat['size'] > 65536) return null;
    $grant = json_decode((string) @file_get_contents($path), true);
    return is_array($grant) ? $grant : null;
}

function rootlessSocketStatReady(array $identity, array|false $directory, array|false $stat, string|false $runtimeReal, string|false $socketReal): bool
{
    $uid = (int) $identity['uid'];
    if ($uid <= 0) return false;
    $runtime = '/run/user/' . $uid;
    $socket = $runtime . '/docker.sock';
    return $runtimeReal === $runtime && $socketReal === $socket
        && is_array($directory) && ($directory['mode'] & 0170000) === 0040000
        && (int) $directory['uid'] === $uid && ($directory['mode'] & 0777) === 0700
        && is_array($stat) && ($stat['mode'] & 0170000) === 0140000
        // Rootless Docker may give its socket a subordinate mapped GID.
        // The site-owned 0700 parent denies traversal to every other group.
        && (int) $stat['uid'] === $uid && ($stat['mode'] & 0007) === 0;
}

function rootlessSocketFilesystemReady(array $identity): bool
{
    $runtime = '/run/user/' . $identity['uid'];
    $socket = $runtime . '/docker.sock';
    clearstatcache();
    return rootlessSocketStatReady($identity, @lstat($runtime), @lstat($socket), realpath($runtime), realpath($socket));
}

function rootlessSocketMounts(array $config, string $socket): array
{
    $mounts = [];
    foreach ((array) ($config['services'] ?? []) as $name => $service) {
        if (!is_array($service)) continue;
        foreach ((array) ($service['volumes'] ?? []) as $mount) {
            if (is_array($mount) && ($mount['type'] ?? '') === 'bind' && ($mount['source'] ?? '') === $socket) {
                $mounts[] = ['service' => (string) $name, 'source' => $socket, 'target' => (string) ($mount['target'] ?? '')];
            }
        }
    }
    usort($mounts, static fn(array $a, array $b): int => strcmp(json_encode($a), json_encode($b)));
    return $mounts;
}

function rootlessSocketBinding(array $identity, string $siteId, string $domain, string $root, string $file, array $mounts): array
{
    return ['version' => 1, 'siteId' => $siteId, 'domain' => strtolower($domain),
        'user' => $identity['user'], 'uid' => $identity['uid'], 'gid' => $identity['gid'], 'root' => $root, 'composeFile' => $file, 'mounts' => $mounts];
}

function rootlessSocketDigest(array $binding): string
{
    return hash('sha256', json_encode($binding, JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR));
}

function rootlessSocketAccess(Site $site, string $root, string $file, array $config, array $rootless): array
{
    $identity = siteIdentity($site);
    $socket = '/run/user/' . $identity['uid'] . '/docker.sock';
    $mounts = rootlessSocketMounts($config, $socket);
    $filePath = realpath($root . '/' . $file);
    $grant = rootlessSocketGrant($site);
    $binding = rootlessSocketBinding($identity, (string) $site->getId(), (string) $site->getDomainName(), $root, $filePath ?: '', $mounts);
    $digest = rootlessSocketDigest($binding);
    $validMounts = $mounts !== [] && count(array_filter($mounts, static fn(array $mount): bool => $mount['target'] !== '/var/run/docker.sock')) === 0;
    $ready = $validMounts && $filePath !== false && pathIsContained($filePath, $root)
        && !empty($rootless['ready']) && !empty($rootless['securityRootless']) && rootlessSocketFilesystemReady($identity);
    $authorized = $ready && empty($grant['revokedAt']) && is_string($grant['requestDigest'] ?? null) && hash_equals($digest, $grant['requestDigest']);
    return ['requested' => $mounts !== [], 'authorized' => $authorized, 'canAuthorize' => $ready,
        'hasAuthorization' => $grant !== null && empty($grant['revokedAt']), 'socket' => $socket,
        'user' => $identity['user'], 'uid' => $identity['uid'], 'services' => array_values(array_unique(array_column($mounts, 'service'))),
        'requestDigest' => $digest,
        'detail' => $authorized ? 'The reviewed services are authorized to control this site user\'s entire private Docker daemon.'
            : ($ready ? 'Authorize the exact site-owned Docker socket in the native Panelavo browser before deploying these services.'
                : 'Socket access requires the exact site-owned rootless socket, private runtime directory, rootless daemon, and /var/run/docker.sock container target.'),
        '_binding' => $binding];
}

function changeRootlessSocketAccess(Site $site, User $user, string $fix, string $requestDigest, array &$results): void
{
    $path = rootlessSocketGrantPath($site, true);
    if ($path === null || is_link($path)) respond(['ok' => false, 'code' => 'BROKER_INTEGRITY_FAILED']);
    if ($fix === 'revoke-rootless-socket') {
        $grant = rootlessSocketGrant($site);
        if ($grant === null) respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE']);
        $grant['revokedAt'] = gmdate(DATE_ATOM);
        $grant['revokedBy'] = (string) $user->getId();
        unset($grant['requestDigest']);
    } else {
        $root = siteRootPath($site);
        $file = findComposeFile($root);
        $capability = $file ? composeCapability($site, $root, $file) : null;
        $access = $capability['socketAccess'] ?? null;
        if (!is_array($access) || empty($access['canAuthorize']) || !preg_match('/^[a-f0-9]{64}$/', $requestDigest)
            || !hash_equals((string) $access['requestDigest'], $requestDigest)) {
            respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE', 'message' => 'The socket request changed or its ownership/rootless checks failed. Refresh preflight and review it again.']);
        }
        $grant = $capability['_socketBinding'] + ['requestDigest' => $requestDigest, 'approvedAt' => gmdate(DATE_ATOM), 'approvedBy' => (string) $user->getId()];
    }
    $temporary = $path . '.' . bin2hex(random_bytes(6));
    $previousUmask = umask(0077);
    try {
        $encoded = json_encode($grant, JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);
        if (@file_put_contents($temporary, $encoded, LOCK_EX) !== strlen($encoded) || !@chmod($temporary, 0600) || !@rename($temporary, $path)) {
            respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'The Docker socket authorization could not be saved.']);
        }
    } finally {
        umask($previousUmask);
        @unlink($temporary);
    }
    syntheticFixStep($results, $fix, 'Save Docker socket authorization', 'record exact site-user socket grant', true,
        $fix === 'revoke-rootless-socket' ? 'Future Panelavo deployments can no longer mount this socket. Existing containers were not stopped; remove their socket mount and recreate them to end their access.'
            : 'The reviewed services may mount the private site-user socket. No container was started or restarted.');
}

// Host-safety policy for Compose: everything the project touches must
// stay inside the site root, published ports must bind to loopback only, and
// no privilege- or namespace-escalating feature is accepted. All violations
// are collected so Panelavo can tell the difference between a project whose
// only problem is public port bindings (which it can safely rewrite to
// loopback) and one that also uses a feature only the operator can resolve.
// Warnings are advisory only.
function composeSafetyScan(array $config, string $root, ?array $socketAccess = null): array
{
    $warnings = [];
    $portViolation = null;
    $otherViolation = null;
    $inRoot = static function ($path) use ($root): bool {
        return is_string($path) && $path !== '' && pathIsContained($path, $root);
    };
    $other = static function (string $detail) use (&$otherViolation): void {
        $otherViolation ??= $detail;
    };
    foreach (($config['services'] ?? []) as $name => $service) {
        if (!is_array($service)) continue;
        if (!empty($service['privileged'])) $other("Service \"$name\" requests privileged mode.");
        if (!empty($service['cap_add'])) $other("Service \"$name\" adds Linux capabilities.");
        if (!empty($service['devices'])) $other("Service \"$name\" maps host devices.");
        if (!empty($service['sysctls'])) $other("Service \"$name\" sets host sysctls.");
        foreach (['network_mode', 'pid', 'ipc', 'userns_mode', 'cgroup'] as $key) {
            $value = $service[$key] ?? null;
            if (is_string($value) && ($value === 'host' || str_starts_with($value, 'container:') || str_starts_with($value, 'service:'))) {
                $other("Service \"$name\" shares the host or another container's $key namespace.");
            }
        }
        foreach ((array) ($service['security_opt'] ?? []) as $option) {
            if (!is_string($option) || !str_starts_with($option, 'no-new-privileges')) {
                $other("Service \"$name\" sets a security option Panelavo will not run as root.");
            }
        }
        foreach ((array) ($service['ports'] ?? []) as $port) {
            $hostIp = is_array($port) ? (string) ($port['host_ip'] ?? '') : '';
            $published = is_array($port) ? ($port['published'] ?? null) : $port;
            if ($published === null || $published === '') continue;
            if (!in_array($hostIp, ['127.0.0.1', '::1', 'localhost'], true)) {
                $portViolation ??= "Service \"$name\" publishes a port without binding it to 127.0.0.1.";
            }
        }
        foreach ((array) ($service['volumes'] ?? []) as $volume) {
            if (is_array($volume) && ($volume['type'] ?? '') === 'bind' && !$inRoot($volume['source'] ?? '')) {
                $ownSocket = !empty($socketAccess['authorized'])
                    && ($volume['source'] ?? '') === ($socketAccess['socket'] ?? null)
                    && ($volume['target'] ?? '') === '/var/run/docker.sock'
                    && in_array((string) $name, $socketAccess['services'] ?? [], true);
                if (!$ownSocket) $other(($volume['source'] ?? '') === ($socketAccess['socket'] ?? null)
                    ? "Service \"$name\" requests the site-user Docker socket. " . ($socketAccess['detail'] ?? 'Explicit authorization is required.')
                    : "Service \"$name\" bind-mounts a path outside the website root.");
            }
        }
        $build = $service['build'] ?? null;
        $context = is_array($build) ? ($build['context'] ?? '') : (is_string($build) ? $build : null);
        if ($context !== null && $context !== '' && !$inRoot($context)) {
            $other("Service \"$name\" builds from a context outside the website root.");
        }
        if (empty($service['restart'])) {
            $warnings[] = "Service \"$name\" declares no restart policy; it will not come back after a host reboot.";
        }
    }
    foreach ((array) ($config['volumes'] ?? []) as $name => $volume) {
        if (!empty($volume['driver_opts'])) $other("Volume \"$name\" uses driver options that can bypass bind-mount safety checks.");
    }
    foreach (['secrets', 'configs'] as $section) {
        foreach ((array) ($config[$section] ?? []) as $name => $entry) {
            if (is_array($entry) && isset($entry['file']) && !$inRoot($entry['file'])) {
                $other(ucfirst($section) . " entry \"$name\" reads a file outside the website root.");
            }
        }
    }
    // A non-fixable violation is reported first so the operator sees the
    // blocker the port rewrite will not resolve; port-only projects surface
    // the port message together with the one-click fix.
    $detail = $otherViolation ?? $portViolation;
    return [
        'safe' => $detail === null,
        'detail' => $detail,
        'warnings' => $warnings,
        'portFixable' => $portViolation !== null && $otherViolation === null,
    ];
}

// Full Compose readiness probe: CLI, v2 plugin, daemon, resolved
// configuration, and host-safety policy — each reported separately so the
// preflight can show exactly which layer is missing.
function composeCapability(Site $site, string $root, ?string $file): array
{
    $cli = null;
    foreach (['/usr/bin/docker', '/usr/local/bin/docker'] as $candidate) {
        if (is_executable($candidate)) { $cli = $candidate; break; }
    }
    $rootless = rootlessCapability($site);
    $capability = [
        'file' => $file,
        'expectedPort' => expectedSitePort($site),
        'cliAvailable' => $cli !== null,
        'pluginAvailable' => false,
        'daemonAvailable' => false,
        'engineMode' => 'rootless',
        'rootless' => $rootless,
        'warnings' => [],
    ];
    if (!$file || !$cli) return $capability;
    $version = runRootlessDockerCommand($site, ['docker', 'compose', 'version', '--short'], 15);
    if ($version['code'] !== 0) return $capability;
    $capability['pluginAvailable'] = true;
    $capability['version'] = trim($version['stdout']);
    $capability['daemonAvailable'] = !empty($rootless['ready']);
    $generatedProject = composeProjectName($site);
    $config = runRootlessDockerCommand($site, composeConfigCommand($file, $generatedProject), 60);
    if ($config['code'] !== 0) {
        $capability['configValid'] = false;
        $detail = trim($config['stderr'] !== '' ? $config['stderr'] : $config['stdout']);
        $capability['detail'] = $detail !== '' ? substr($detail, 0, 500) : 'The Compose configuration could not be validated.';
        return $capability;
    }
    $parsed = json_decode($config['stdout'], true);
    if (!is_array($parsed)) {
        $capability['configValid'] = false;
        $capability['detail'] = 'The resolved Compose configuration could not be parsed for the host-safety review.';
        return $capability;
    }
    $projectIdentity = resolveRootlessComposeProject($site, $root, $file, $parsed);
    $capability['projectIdentity'] = $projectIdentity;
    $projectName = is_string($projectIdentity['name'] ?? null) ? $projectIdentity['name'] : null;
    if (($projectIdentity['status'] ?? '') === 'existing' && $projectName !== $generatedProject) {
        // Project name affects generated volume and network names. Resolve a
        // second time with the adopted legacy identity so safety review and
        // execution use the same exact data-bearing resources.
        $adopted = runRootlessDockerCommand($site, composeConfigCommand($file, $projectName), 60);
        $adoptedModel = $adopted['code'] === 0 ? json_decode($adopted['stdout'], true) : null;
        if (!is_array($adoptedModel)) {
            $capability['configValid'] = false;
            $capability['detail'] = 'The existing Compose project configuration could not be resolved with its preserved project name.';
            return $capability;
        }
        $revalidatedIdentity = resolveRootlessComposeProject($site, $root, $file, $adoptedModel);
        if (($revalidatedIdentity['status'] ?? '') !== 'existing' || !hash_equals($projectName, (string) ($revalidatedIdentity['name'] ?? ''))) {
            $capability['configValid'] = false;
            $capability['projectIdentity'] = $revalidatedIdentity;
            $capability['detail'] = 'The existing Compose project identity changed while its configuration was being resolved.';
            return $capability;
        }
        $parsed = $adoptedModel;
        $projectIdentity = $revalidatedIdentity;
        $capability['projectIdentity'] = $projectIdentity;
    }
    $capability['configValid'] = true;
    $capability['_projectName'] = $projectName;
    $capability['_configDigest'] = hash('sha256', json_encode($parsed, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE) ?: '');
    $capability['services'] = array_map('strval', array_keys($parsed['services'] ?? []));
    $routing = composePortRouting(expectedSitePort($site), $parsed);
    $capability = array_merge($capability, $routing);
    $socketAccess = rootlessSocketAccess($site, $root, $file, $parsed, $rootless);
    $capability['_socketBinding'] = $socketAccess['_binding'];
    unset($socketAccess['_binding']);
    // Authorization can waive only the eligible socket mount, never another
    // host-safety violation in the same model.
    $eligibleSafety = composeSafetyScan(remapResolvedCompose($parsed, $routing), $root, array_merge($socketAccess, ['authorized' => $socketAccess['canAuthorize']]));
    $socketAccess['canAuthorize'] = $socketAccess['canAuthorize'] && $eligibleSafety['safe'];
    $capability['socketAccess'] = $socketAccess;
    $sourceSafety = composeSafetyScan($parsed, $root, $socketAccess);
    $runtimeConfig = remapResolvedCompose($parsed, $routing);
    foreach ((array) ($runtimeConfig['services'] ?? []) as $name => $service) {
        foreach ((array) ($service['volumes'] ?? []) as $index => $mount) {
            if (is_array($mount) && ($mount['type'] ?? '') === 'bind' && ($mount['source'] ?? '') === $socketAccess['socket']) {
                $runtimeConfig['services'][$name]['volumes'][$index]['bind']['create_host_path'] = false;
            }
        }
    }
    $runtimeSafety = composeSafetyScan($runtimeConfig, $root, $socketAccess);
    $capability['safe'] = $runtimeSafety['safe'];
    if (!$runtimeSafety['safe']) $capability['detail'] = $runtimeSafety['detail'];
    $capability['portFixable'] = false;
    $capability['runtimeOverride'] = $runtimeConfig !== $parsed || $socketAccess['requested'];
    $capability['warnings'] = array_values(array_unique(array_merge($sourceSafety['warnings'], $runtimeSafety['warnings'])));
    if (!$sourceSafety['safe'] && $sourceSafety['portFixable'] && $runtimeSafety['safe']) {
        $capability['warnings'][] = 'Published Compose ports will be restricted to 127.0.0.1 in Panelavo\'s ephemeral runtime model; the source Compose file is not edited.';
    }
    if (!empty($routing['additionalPorts'])) {
        $summary = implode(', ', array_map(
            static fn(array $port): string => $port['service'] . ':' . $port['containerPort'] . ' on ' . (($port['hostIp'] ?? '') !== '' ? $port['hostIp'] : '*') . ':' . $port['publishedPort'],
            $routing['additionalPorts'],
        ));
        $capability['warnings'][] = 'Additional loopback service ports were detected (' . $summary . '). Create a connected reverse-proxy site for each additional public service endpoint.';
    }
    // Internal only: Operations uses this resolved model to apply an ephemeral
    // port mapping. actionsSection() removes it before any browser response.
    $capability['_runtimeConfig'] = $runtimeConfig;
    $capability['_resolvedConfig'] = $parsed;
    return $capability;
}

function textMentionsPort(string $text, int $port): bool
{
    return preg_match('/(?<!\d)' . preg_quote((string) $port, '/') . '(?!\d)/', $text) === 1;
}

function directPortSourceHints(array $files, int $port, ?array $package, ?string $ecosystem): array
{
    $hints = [];
    foreach (['.env', '.env.local', '.env.production'] as $name) {
        $content = (string) projectFileText($files, $name, false, true);
        if ($content !== '' && preg_match('/^\s*(?:export\s+)?PORT\s*=/mi', $content)) {
            $hints[] = $name . ' PORT';
        }
    }
    if ($ecosystem) {
        $content = (string) projectFileText($files, $ecosystem, true, true);
        if (preg_match('/\bPORT\b\s*[:=]/i', $content)) {
            $hints[] = $ecosystem . ' PORT';
        }
    }
    foreach (($package['scripts'] ?? []) as $command) {
        if (is_string($command) && preg_match('/(?:^|\s)(?:--port(?:=|\s)|-p(?:=|\s)|PORT\s*=)/i', $command)) {
            $hints[] = 'package.json script';
            break;
        }
    }
    foreach (array_merge(['Dockerfile'], (array) ($files['dockerfiles'] ?? [])) as $name) {
        $content = projectFileText($files, (string) $name, false, true);
        if ($content !== null && textMentionsPort($content, $port)) {
            $hints[] = (string) $name;
        }
    }
    return array_values(array_unique($hints));
}

function portRepairCapability(
    Site $site,
    array $files,
    array $port,
    ?string $composeFile,
    ?array $compose,
    ?array $package,
    ?string $ecosystem,
): array {
    $expected = isset($port['expected']) && is_numeric($port['expected']) ? (int) $port['expected'] : null;
    if (!$expected) return ['canApply' => false, 'detail' => 'This website has no configurable local application port.'];

    if ($composeFile !== null) {
        if (!is_array($compose) || ($compose['configValid'] ?? false) !== true) {
            return ['canApply' => false, 'expectedPort' => $expected, 'file' => $composeFile,
                'detail' => 'Validate the Compose configuration first; Panelavo will not edit an unresolved port mapping.'];
        }
        if (!empty($compose['portMatches'])) {
            return ['canApply' => false, 'expectedPort' => $expected, 'file' => $composeFile,
                'detail' => 'The Compose source already publishes the CloudPanel port on loopback.'];
        }
        if (($compose['safe'] ?? false) !== true) {
            return ['canApply' => false, 'expectedPort' => $expected, 'file' => $composeFile,
                'detail' => 'Resolve the reported Compose host-safety violation before changing its port mapping. Panelavo will not partially rewrite an unsafe project.'];
        }
        $service = (string) ($compose['entryService'] ?? '');
        $container = (int) ($compose['containerPort'] ?? 0);
        $published = (int) ($compose['publishedPort'] ?? 0);
        $source = (string) projectFileText($files, $composeFile, false, true);
        $loopback = $source !== '' ? rewriteComposePorts($source) : '';
        $rewritten = $loopback !== '' && $service !== '' && $container > 0 && $published > 0
            ? rewriteComposeEntryPort($loopback, $published, $container, $expected)
            : null;
        if (!empty($compose['canAutoRemap']) && is_string($rewritten) && $rewritten !== $source) {
            return [
                'canApply' => true,
                'kind' => 'compose',
                'expectedPort' => $expected,
                'detectedPort' => $published,
                'containerPort' => $container,
                'file' => $composeFile,
                'detail' => 'Panelavo can update ' . $composeFile . ' so entry service "' . $service . '" publishes container port ' . $container . ' privately as 127.0.0.1:' . $expected . '. Dockerfile EXPOSE and the in-container port remain ' . $container . '.',
            ];
        }
        $instruction = $service !== '' && $container > 0
            ? 'In ' . $composeFile . ', set entry service "' . $service . '" to `127.0.0.1:' . $expected . ':' . $container . '`. Keep Dockerfile EXPOSE and the in-container PORT at ' . $container . '.'
            : 'Label exactly one service `io.panelavo.entrypoint=true` and, if needed, `io.panelavo.container-port=<port>`, then map it to `127.0.0.1:' . $expected . ':<container-port>`.';
        return ['canApply' => false, 'expectedPort' => $expected, 'detectedPort' => $published ?: null, 'file' => $composeFile,
            'detail' => $instruction . ' Panelavo found no single literal short mapping it could change without guessing, so it made no source edit.'];
    }

    if (!in_array($site->getType(), [Site::TYPE_NODEJS, Site::TYPE_PYTHON], true)) {
        return ['canApply' => false, 'expectedPort' => $expected,
            'detail' => 'Start the application on 127.0.0.1:' . $expected . ' or update the website upstream in Settings.'];
    }
    if (!empty($port['listening'])) {
        return ['canApply' => false, 'expectedPort' => $expected,
            'detail' => 'The application is already listening on the CloudPanel port.'];
    }

    $source = (string) projectFileText($files, '.env', false, true);
    $dotenv = $source !== '' ? rewriteDotenvPort($source, $expected) : null;
    $from = is_array($dotenv) ? (int) $dotenv['from'] : 0;
    $hints = $from > 0 ? directPortSourceHints($files, $from, $package, $ecosystem) : [];
    $blockingHints = array_values(array_filter($hints, static fn(string $hint): bool => $hint !== '.env PORT' && !str_starts_with($hint, 'Dockerfile')));
    $detected = array_values(array_filter((array) ($port['detected'] ?? []), 'is_numeric'));
    $listenerMatches = !$detected || (count($detected) === 1 && (int) $detected[0] === $from);
    if (is_array($dotenv) && $from !== $expected && !$blockingHints && $listenerMatches) {
        return [
            'canApply' => true,
            'kind' => 'dotenv',
            'expectedPort' => $expected,
            'detectedPort' => $from,
            'file' => '.env',
            'detail' => 'Panelavo can update the one unambiguous .env PORT assignment from ' . $from . ' to ' . $expected . '. The application must read PORT; restart it after the edit.',
        ];
    }
    $observed = $hints ?: array_map(static fn($value): string => 'listener ' . (int) $value, $detected);
    $where = $observed ? ' Detected: ' . implode(', ', $observed) . '.' : '';
    return [
        'canApply' => false,
        'expectedPort' => $expected,
        'detectedPort' => $from ?: (isset($detected[0]) ? (int) $detected[0] : null),
        'file' => projectFileText($files, '.env', true, true) !== null ? '.env' : null,
        'detail' => 'Set `PORT=' . $expected . '` in .env, remove any hard-coded `--port`/`-p` or ecosystem PORT override, and make the application read PORT before restarting it.' . $where . ' Panelavo found more than one possible authority or no unique editable setting, so it made no change.',
    ];
}

// One server-owned snapshot of everything Operations needs: manifests,
// lockfiles, runtimes, managers, and the Compose capability. The same
// snapshot backs the preflight response and every execution precondition, so
// what the UI shows and what the server enforces can never drift apart.
// Any pm2 command starts the user's PM2 daemon when none runs, and that daemon
// never exits. Reading a process list must not leave one behind for a website
// with no PM2 apps, so look for the daemon in /proc (root reads only /proc,
// never a path in the site home) and skip pm2 when it is not running: then
// the user has no PM2 processes.
function sitePm2DaemonRunning(Site $site): bool
{
    $account = function_exists('posix_getpwnam') ? posix_getpwnam((string) $site->getUser()) : false;
    $uid = is_array($account) ? (int) ($account['uid'] ?? -1) : -1;
    if ($uid < 1) return false;
    foreach (glob('/proc/[0-9]*') ?: [] as $directory) {
        if (@fileowner($directory) !== $uid) continue;
        $title = (string) @file_get_contents($directory . '/cmdline');
        if (str_starts_with($title, 'PM2 v') && str_contains($title, 'God Daemon')) return true;
    }
    return false;
}

function operationsState(Site $site, User $user): array
{
    $root = siteRootPath($site);
    $home = '/home/' . $site->getUser();
    $files = projectFiles($root, true);
    $package = projectJson($files, 'package.json');
    $scripts = [];
    foreach (($package['scripts'] ?? []) as $name => $command) {
        if (is_string($command)) $scripts[] = ['name' => (string) $name, 'command' => $command];
    }
    $composeFile = $files['composeFile'] ?? null;
    $ecosystem = null;
    foreach (['ecosystem.config.js', 'ecosystem.config.cjs', 'ecosystem.config.json'] as $candidate) {
        if (projectFileExists($files, $candidate)) { $ecosystem = $candidate; break; }
    }
    $venvPython = null;
    foreach (['.venv/bin/python', 'venv/bin/python'] as $candidate) {
        if (projectFileExists($files, $candidate)) { $venvPython = $root . '/' . $candidate; break; }
    }
    $tools = [];
    foreach ([
        'node' => ['Node.js', 'node'], 'npm' => ['npm', 'npm'], 'pnpm' => ['pnpm', 'pnpm'],
        'yarn' => ['Yarn', 'yarn'], 'bun' => ['Bun', 'bun'], 'pm2' => ['PM2', 'pm2'],
        'php' => ['PHP', 'php'], 'composer' => ['Composer', 'composer'], 'wp' => ['WP-CLI', 'wp'],
        'python' => ['Python', 'python3'], 'uv' => ['uv', 'uv'], 'poetry' => ['Poetry', 'poetry'],
        'pipenv' => ['Pipenv', 'pipenv'], 'docker' => ['Docker', 'docker'], 'curl' => ['curl', 'curl'],
    ] as $id => [$label, $binary]) {
        $path = findSiteTool($home, $binary);
        $tools[$id] = ['id' => $id, 'label' => $label, 'available' => $path !== null];
    }
    $pm2ProcessNames = [];
    $pm2List = null;
    $pm2Running = $tools['pm2']['available'] && sitePm2DaemonRunning($site);
    if ($ecosystem === null && $composeFile === null && !empty($package['scripts']['start']) && $pm2Running && is_dir($root)) {
        $processResult = runSiteCommand($site, ['pm2', 'jlist'], 20);
        preg_match('/(\[(?:\{.*\}|\s*)\])\s*$/s', $processResult['stdout'], $processMatch);
        $processList = isset($processMatch[1]) ? json_decode($processMatch[1], true) : null;
        if ($processResult['code'] !== 0 || !is_array($processList)) respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE', 'message' => 'The application process list could not be read. Check PM2 before deploying.']);
        $pm2ProcessNames = array_values(array_filter(array_column($processList, 'name'), 'is_string'));
        $pm2List = $processList;
    }
    $nodeBin = nodeBinPath($home);
    if ($nodeBin && preg_match('#/node/v?([0-9.]+)/bin$#', $nodeBin, $match)) $tools['node']['version'] = $match[1];
    $pythonManifest = projectFileExists($files, 'requirements.txt') || projectFileExists($files, 'pyproject.toml') || projectFileExists($files, 'Pipfile');
    $listenerInspection = hostListeningPortInspection($site);
    $listeners = $listenerInspection['listeners'];
    $port = sitePortCapability($site, $listenerInspection);
    $compose = $composeFile !== null ? composeCapability($site, $root, $composeFile) : null;
    $portRepair = portRepairCapability($site, $files, $port, $composeFile, $compose, $package, $ecosystem);
    return [
        'type' => $site->getType(),
        'path' => $root,
        'structure' => array_merge($files['structure'], [
            'servingRoot' => $home . '/htdocs/' . trim((string) $site->getRootDirectory(), '/'),
        ]),
        'framework' => detectFramework($files, $package),
        'domain' => $site->getDomainName(),
        'processName' => nodeProcessName((string) $site->getDomainName(), $pm2ProcessNames),
        'pm2ProcessNames' => $pm2ProcessNames,
        'reverseProxyUrl' => $site->getReverseProxyUrl(),
        'expectedPort' => $port['expected'],
        'port' => $port,
        'portRepair' => $portRepair,
        'listeners' => array_values(array_map(
            static fn(array $item): array => ['port' => (int) $item['port'], 'address' => (string) $item['address'], 'process' => (string) $item['process']],
            array_filter($listeners, static fn(array $item): bool => !empty($item['siteOwned'])),
        )),
        'checkedAt' => gmdate(DATE_ATOM),
        'hasPackageJson' => $package !== null,
        'hasPackageLock' => projectFileExists($files, 'package-lock.json'),
        'hasBuildScript' => is_string($package['scripts']['build'] ?? null),
        'hasStartScript' => is_string($package['scripts']['start'] ?? null),
        'scripts' => $scripts,
        'hasComposer' => projectFileExists($files, 'composer.json'),
        'hasComposerLock' => projectFileExists($files, 'composer.lock'),
        'hasArtisan' => projectFileExists($files, 'artisan'),
        'hasSymfonyConsole' => projectFileExists($files, 'bin/console'),
        'hasWordPress' => projectFileExists($files, 'wp-config.php') || projectFileExists($files, 'wp-load.php'),
        'hasRequirements' => projectFileExists($files, 'requirements.txt'),
        'hasPyproject' => projectFileExists($files, 'pyproject.toml'),
        'hasPipfile' => projectFileExists($files, 'Pipfile'),
        'hasPythonVenv' => $venvPython !== null,
        'hasManagePy' => projectFileExists($files, 'manage.py'),
        'hasCompose' => $composeFile !== null,
        'hasEcosystem' => $ecosystem !== null,
        'hasIndexHtml' => projectFileExists($files, 'index.html'),
        'hasWorkspace' => isset($package['workspaces']) || projectFileExists($files, 'pnpm-workspace.yaml'),
        'hasEnvFile' => projectFileExists($files, '.env'),
        'packageManager' => $package !== null ? detectNodeManager($files, $package, $home) : null,
        'pythonManager' => $pythonManifest ? detectPythonManager($files, $home) : null,
        'tools' => $tools,
        'compose' => $compose,
        'permissions' => [
            'manage' => in_array($user->getRole(), [User::ROLE_ADMIN, User::ROLE_SITE_MANAGER], true),
            'docker' => $user->getRole() === User::ROLE_ADMIN,
            'hostAdmin' => $user->getRole() === User::ROLE_ADMIN,
        ],
        '_rootlessEnv' => rootlessDockerEnvironment($site),
        'ecosystemFile' => $ecosystem,
        'venvPython' => $venvPython,
        'composeProject' => is_array($compose) ? ($compose['_projectName'] ?? null) : null,
        'pm2Available' => $tools['pm2']['available'],
        'pm2Running' => $pm2Running,
        '_pm2List' => $pm2List,
        'dockerAvailable' => $tools['docker']['available'],
    ];
}

// Compares the site's configured .env against the environment a running
// process actually has. Only key names and a sync verdict leave the bridge —
// values never reach the browser through the Operations payload.
function envDriftForRunning(array $configured, array $runningSets): array
{
    $keys = [];
    foreach (array_slice(array_keys($configured), 0, 50) as $key) {
        $status = 'unknown';
        foreach ($runningSets as $running) {
            if (!array_key_exists($key, $running)) { $status = 'missing'; break; }
            $status = (string) $running[$key] === (string) $configured[$key]
                ? ($status === 'unknown' ? 'match' : $status)
                : 'differs';
            if ($status === 'differs') break;
        }
        $keys[] = ['key' => (string) $key, 'status' => $status];
    }
    return $keys;
}

function actionsSection(Site $site, User $user): array
{
    $state = operationsState($site, $user);
    $projectFiles = projectFiles($state['path']);
    $dotenvText = projectFileText($projectFiles, '.env');
    $dotenv = $dotenvText !== null ? parseEnvContent($dotenvText) : [];
    $runningEnvSets = [];
    $configuredEnv = $dotenv;
    if (empty($state['hasCompose']) && !empty($state['expectedPort']) && array_key_exists('PORT', $configuredEnv)) $configuredEnv['PORT'] = (string) $state['expectedPort'];

    $processes = [];
    if (!empty($state['pm2Running']) && is_dir($state['path'])) {
        $list = $state['_pm2List'];
        if (!is_array($list)) {
            $pm2 = runSiteCommand($site, ['pm2', 'jlist'], 20);
            $start = strpos($pm2['stdout'], '[');
            $list = $start === false ? null : json_decode(substr($pm2['stdout'], $start), true);
        }
        foreach (is_array($list) ? $list : [] as $proc) {
            if (!is_array($proc)) continue;
            $env = is_array($proc['pm2_env'] ?? null) ? $proc['pm2_env'] : [];
            if (!pathIsContained((string) ($env['pm_cwd'] ?? ''), $state['path']) && (string) ($proc['name'] ?? '') !== $state['processName']) continue;
            $status = (string) ($env['status'] ?? 'unknown');
            $uptimeMs = is_numeric($env['pm_uptime'] ?? null) ? (int) $env['pm_uptime'] : 0;
            $processes[] = [
                'name' => (string) ($proc['name'] ?? ''),
                'status' => $status,
                'cpu' => (float) ($proc['monit']['cpu'] ?? 0),
                'memory' => (int) ($proc['monit']['memory'] ?? 0),
                'restarts' => (int) ($env['restart_time'] ?? 0),
                'pid' => (int) ($proc['pid'] ?? 0),
                'uptimeSeconds' => $status === 'online' && $uptimeMs > 0
                    ? max(0, (int) round((microtime(true) * 1000 - $uptimeMs) / 1000))
                    : 0,
            ];
            // pm2 jlist merges the spawn-time environment into pm2_env, so the
            // configured keys can be checked for drift against the live process.
            if ($status === 'online' && $dotenv) {
                $running = [];
                foreach (array_keys($dotenv) as $key) {
                    if (array_key_exists($key, $env) && is_scalar($env[$key])) $running[$key] = (string) $env[$key];
                }
                $runningEnvSets[] = $running;
            }
        }
    }

    // Live Docker Compose state for this site's project: container status,
    // health, and published ports, plus the entry service's real environment.
    $containers = [];
    $compose = $state['compose'] ?? null;
    if (is_array($compose)) {
        $configuredEnv = (array) ($compose['_runtimeConfig']['services'][$compose['entryService'] ?? '']['environment'] ?? []);
        $configuredEnv = array_filter($configuredEnv, static fn($value) => is_scalar($value));
        $runningEnvSets = [];
    }
    if (is_array($compose) && !empty($compose['daemonAvailable']) && !empty($compose['pluginAvailable']) && !empty($compose['file']) && !empty($state['composeProject'])) {
        $ps = runRootlessDockerCommand($site, ['docker', 'compose', '-f', $compose['file'], '-p', $state['composeProject'], 'ps', '-a', '--format', 'json'], 20);
        if ($ps['code'] === 0) {
            $rows = json_decode(trim($ps['stdout']), true);
            if (!is_array($rows) || array_is_list($rows) === false) {
                $rows = [];
                foreach (preg_split('/\R/', trim($ps['stdout'])) ?: [] as $line) {
                    $row = json_decode($line, true);
                    if (is_array($row)) $rows[] = $row;
                }
            }
            $entryContainerId = null;
            foreach ($rows as $row) {
                if (!is_array($row)) continue;
                $ports = [];
                foreach ((array) ($row['Publishers'] ?? []) as $publisher) {
                    if (!is_array($publisher) || empty($publisher['PublishedPort'])) continue;
                    $ports[] = (($publisher['URL'] ?? '') !== '' ? $publisher['URL'] . ':' : '')
                        . $publisher['PublishedPort'] . '→' . ($publisher['TargetPort'] ?? '?');
                }
                $containers[] = [
                    'name' => (string) ($row['Name'] ?? ''),
                    'service' => (string) ($row['Service'] ?? ''),
                    'state' => (string) ($row['State'] ?? 'unknown'),
                    'health' => (string) ($row['Health'] ?? ''),
                    'status' => (string) ($row['Status'] ?? ''),
                    'ports' => array_values(array_unique($ports)),
                ];
                if (($row['Service'] ?? null) === ($compose['entryService'] ?? '') && ($row['State'] ?? '') === 'running') {
                    $entryContainerId = (string) ($row['ID'] ?? '');
                }
            }
            if ($configuredEnv && $entryContainerId !== null && preg_match('/^[0-9a-f]{12,64}$/i', $entryContainerId)) {
                $inspect = runRootlessDockerCommand($site, ['docker', 'inspect', '--format', '{{json .Config.Env}}', $entryContainerId], 15);
                $containerEnv = $inspect['code'] === 0 ? json_decode(trim($inspect['stdout']), true) : null;
                if (is_array($containerEnv)) {
                    $running = [];
                    foreach ($containerEnv as $pair) {
                        if (is_string($pair) && ($eq = strpos($pair, '=')) !== false) $running[substr($pair, 0, $eq)] = substr($pair, $eq + 1);
                    }
                    $runningEnvSets[] = $running;
                }
            }
        }
    }

    $runtime = [
        'containers' => $containers,
        'listeners' => $state['listeners'],
        'envFile' => projectFileExists($projectFiles, '.env') ? '.env' : null,
        'env' => $runningEnvSets ? envDriftForRunning($configuredEnv, $runningEnvSets) : [],
        'checkedAt' => gmdate(DATE_ATOM),
    ];
    if (is_array($state['compose'] ?? null)) $state['migration'] = migrationStatus($site, $state['compose']);
    unset($state['ecosystemFile'], $state['venvPython'], $state['composeProject'], $state['_rootlessEnv'], $state['_pm2List']);
    if (is_array($state['compose'] ?? null)) unset($state['compose']['_runtimeConfig'], $state['compose']['_resolvedConfig'], $state['compose']['_socketBinding'], $state['compose']['_projectName'], $state['compose']['_configDigest']);
    return $state + ['pm2' => $processes, 'runtime' => $runtime];
}

/** The PM2 name of the website's application: its address, or the generated address it was started under before it moved. */
function nodeProcessName(string $domain, array $running): string
{
    $name = (string) preg_replace('/[^a-zA-Z0-9._-]/', '-', $domain);
    if (in_array($name, $running, true)) return $name;
    $earlier = array_values(array_unique(preg_grep('/^site-\d+(?:\.\d{1,3}){4}\./', $running) ?: []));
    return count($earlier) === 1 ? $earlier[0] : $name;
}

// Maps one validated operation identifier to an exact executable argument
// array with a fixed working directory, bounded timeout, and no shell. Every
// precondition the preflight reports is re-verified here at execution time:
// a stale UI can never run a command whose manifest, tool, or safety check
// has since disappeared.

function resolveOperationStep(Site $site, array $state, string $command, array $operation): array
{
    $root = $state['path'];
    $tools = $state['tools'];
    $available = static fn(string $id): bool => !empty($tools[$id]['available']);
    $require = static function (bool $ok, string $code = 'ACTION_UNAVAILABLE'): void {
        if (!$ok) respond(['ok' => false, 'code' => $code]);
    };
    $manager = $state['packageManager'];
    $python = $state['pythonManager'];
    $py = $state['venvPython'] ?? 'python3';
    $step = static fn(string $label, array $args, int $timeout = 300, bool $asRoot = false) => [
        'command' => $command,
        'label' => $label,
        'args' => $args,
        'timeout' => $timeout,
        'asRoot' => $asRoot,
    ];

    // PM2 launches receive the site's .env variables plus CloudPanel's
    // expected port, so the live process environment matches the configured
    // one even when the application never parses .env itself. CloudPanel's
    // port always wins over a conflicting .env PORT.
    $portEnv = !empty($state['expectedPort'])
        ? ['PORT' => (string) $state['expectedPort'], 'HOST' => '127.0.0.1', 'HOSTNAME' => '127.0.0.1']
        : [];
    $withRuntimeEnv = static function (array $definition) use ($site, $root, $portEnv): array {
        $env = array_merge(dotenvOperationEnv($site, $root), $portEnv);
        if ($env) $definition['env'] = $env;
        return $definition;
    };
    $nodeManagerArgs = static function (array $verb) use ($state, $manager, $require, $available): array {
        $require($state['hasPackageJson'] && is_array($manager) && empty($manager['ambiguous']));
        $require($available($manager['id']), 'TOOL_UNAVAILABLE');
        return array_merge([$manager['id']], $verb, $manager['id'] === 'npm' ? ['--no-audit', '--no-fund'] : []);
    };
    $composeStep = static function (string $label, array $verb, int $timeout, bool $needsDaemon = true, bool $needsSafety = true) use ($state, $require, $command): array {
        $compose = $state['compose'];
        $require(is_array($compose) && $state['hasCompose']);
        $require($compose['cliAvailable'] && $compose['pluginAvailable'], 'TOOL_UNAVAILABLE');
        if ($needsDaemon) $require($compose['daemonAvailable'], 'TOOL_UNAVAILABLE');
        if ($needsSafety) {
            $require($compose['configValid'] === true);
            if (($compose['safe'] ?? false) !== true) respond(['ok' => false, 'code' => 'UNSAFE_COMPOSE']);
        }
        $identityStatus = (string) ($compose['projectIdentity']['status'] ?? 'unavailable');
        $projectName = (string) ($compose['_projectName'] ?? '');
        if (!in_array($identityStatus, ['existing', 'new'], true) || !validComposeProjectName($projectName)) {
            respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE',
                'message' => (string) ($compose['projectIdentity']['detail'] ?? 'The Compose project identity could not be resolved safely.')]);
        }
        if (in_array($command, ['compose-up', 'compose-deploy'], true)) {
            $require(!empty($compose['portMatches']) || !empty($compose['canAutoRemap']));
            $require(empty($state['port']['conflict']), 'PORT_IN_USE');
        }
        $mapped = !empty($compose['runtimeOverride']) && is_array($compose['_runtimeConfig'] ?? null);
        return [
            'command' => $command,
            'label' => $label,
            'args' => array_merge(['docker', 'compose', '-f', $mapped ? '@PANELAVO_COMPOSE_CONFIG@' : $compose['file'], '-p', $projectName], $verb),
            'timeout' => $timeout,
            'asRoot' => false,
            'env' => $state['_rootlessEnv'],
            'composeProjectExpected' => $projectName,
            'composeProjectStatusExpected' => $identityStatus,
            'composeSourceFile' => $compose['file'],
            'composeConfigDigest' => (string) ($compose['_configDigest'] ?? ''),
        ] + ($mapped ? ['composeConfig' => $compose['_runtimeConfig']] : [])
            + (!empty($compose['socketAccess']['requested']) ? ['composeSourceFile' => $compose['file']] : []);
    };
    $script = (string) ($operation['script'] ?? '');
    $declaredScripts = array_column($state['scripts'], 'command', 'name');

    switch ($command) {
        case 'node-install':
            $verb = match ($manager['id'] ?? '') {
                'npm' => isset($manager['lockfile']) ? ['ci'] : ['install'],
                'pnpm' => isset($manager['lockfile']) ? ['install', '--frozen-lockfile'] : ['install'],
                'yarn' => projectFileExists(projectFiles($root), '.yarnrc.yml') ? ['install', '--immutable']
                    : (isset($manager['lockfile']) ? ['install', '--frozen-lockfile'] : ['install']),
                'bun' => isset($manager['lockfile']) ? ['install', '--frozen-lockfile'] : ['install'],
                default => null,
            };
            $require($verb !== null);
            return $step('Install Node.js dependencies', $nodeManagerArgs($verb), 900);
        case 'node-run':
            $require(preg_match('/^[A-Za-z0-9:._-]{1,64}$/', $script) === 1, 'INVALID_REQUEST');
            $require(isset($declaredScripts[$script]));
            return $step('Run script: ' . $script, $nodeManagerArgs(['run', $script]), 900);
        case 'npm-install':
            $require($state['hasPackageJson']);
            $require($available('npm'), 'TOOL_UNAVAILABLE');
            return $step('Install Node.js dependencies', ['npm', 'install', '--no-audit', '--no-fund'], 900);
        case 'npm-ci':
            $require($state['hasPackageJson'] && $state['hasPackageLock']);
            $require($available('npm'), 'TOOL_UNAVAILABLE');
            return $step('Install locked Node.js dependencies', ['npm', 'ci', '--no-audit', '--no-fund'], 900);
        case 'npm-run':
            $require(preg_match('/^[A-Za-z0-9:._-]{1,64}$/', $script) === 1, 'INVALID_REQUEST');
            $require(isset($declaredScripts[$script]));
            $require($available('npm'), 'TOOL_UNAVAILABLE');
            return $step('Run script: ' . $script, ['npm', 'run', $script], 900);
        case 'composer-install':
            $require($state['hasComposer']);
            $require($available('composer'), 'TOOL_UNAVAILABLE');
            return $step('Install PHP dependencies', ['composer', 'install', '--no-interaction', '--no-progress'], 900);
        case 'composer-install-production':
            $require($state['hasComposer'] && $state['hasComposerLock']);
            $require($available('composer'), 'TOOL_UNAVAILABLE');
            return $step('Install PHP dependencies', ['composer', 'install', '--no-dev', '--prefer-dist', '--optimize-autoloader', '--no-interaction', '--no-progress'], 900);
        case 'composer-validate':
            $require($state['hasComposer']);
            $require($available('composer'), 'TOOL_UNAVAILABLE');
            return $step('Validate Composer files', ['composer', 'validate', '--no-check-publish', '--no-interaction'], 120);
        case 'python-create-venv':
            $require($available('python'), 'TOOL_UNAVAILABLE');
            return $step('Create virtual environment', ['python3', '-m', 'venv', '.venv'], 120);
        case 'python-install':
            $require(is_array($python) && empty($python['ambiguous']));
            $require(!empty($python['available']), 'TOOL_UNAVAILABLE');
            [$label, $args] = match ($python['id']) {
                'uv' => ['Sync Python dependencies', isset($python['lockfile']) ? ['uv', 'sync', '--frozen'] : ['uv', 'sync']],
                'poetry' => ['Install Python dependencies', ['poetry', 'install', '--only', 'main', '--no-interaction']],
                'pipenv' => ['Sync Python dependencies', isset($python['lockfile']) ? ['pipenv', 'sync'] : ['pipenv', 'install']],
                'pip' => ['Install Python dependencies', [$py, '-m', 'pip', 'install', '-r', 'requirements.txt']],
                default => [null, null],
            };
            $require($args !== null);
            if ($python['id'] === 'pip') $require($state['hasPythonVenv']);
            return $step($label, $args, 900);
        case 'pip-install':
            $require($state['hasRequirements']);
            $require($available('python'), 'TOOL_UNAVAILABLE');
            return $step('Install Python dependencies', ['python3', '-m', 'pip', 'install', '--user', '-r', 'requirements.txt'], 900);
        case 'artisan-optimize':
        case 'artisan-optimize-clear':
        case 'artisan-migrate-status':
        case 'artisan-migrate':
        case 'artisan-storage-link':
        case 'artisan-queue-restart':
            $require($state['hasArtisan']);
            $require($available('php'), 'TOOL_UNAVAILABLE');
            [$label, $args] = match ($command) {
                'artisan-optimize' => ['Build Laravel caches', ['php', 'artisan', 'optimize']],
                'artisan-optimize-clear' => ['Clear Laravel caches', ['php', 'artisan', 'optimize:clear']],
                'artisan-migrate-status' => ['Migration status', ['php', 'artisan', 'migrate:status']],
                'artisan-migrate' => ['Apply migrations', ['php', 'artisan', 'migrate', '--force']],
                'artisan-storage-link' => ['Create storage link', ['php', 'artisan', 'storage:link']],
                'artisan-queue-restart' => ['Restart queue workers', ['php', 'artisan', 'queue:restart']],
            };
            return $step($label, $args, $command === 'artisan-migrate' ? 600 : 300);
        case 'symfony-cache-clear':
            $require($state['hasSymfonyConsole']);
            $require($available('php'), 'TOOL_UNAVAILABLE');
            return $step('Clear Symfony cache', ['php', 'bin/console', 'cache:clear', '--env=prod', '--no-debug'], 300);
        case 'wp-core-checksums':
        case 'wp-cache-flush':
        case 'wp-cron-run':
            $require($state['hasWordPress']);
            $require($available('wp'), 'TOOL_UNAVAILABLE');
            [$label, $args] = match ($command) {
                'wp-core-checksums' => ['Verify WordPress core', ['wp', 'core', 'verify-checksums']],
                'wp-cache-flush' => ['Flush WordPress cache', ['wp', 'cache', 'flush']],
                'wp-cron-run' => ['Run due WordPress cron events', ['wp', 'cron', 'event', 'run', '--due-now']],
            };
            return $step($label, $args, 300);
        case 'django-check-deploy':
        case 'django-migrate-status':
        case 'django-migrate':
        case 'django-collectstatic':
            $require($state['hasManagePy']);
            $require($available('python'), 'TOOL_UNAVAILABLE');
            if (is_array($python) && ($python['id'] ?? '') === 'pip') $require($state['hasPythonVenv']);
            [$label, $args] = match ($command) {
                'django-check-deploy' => ['Run Django deployment checks', [$py, 'manage.py', 'check', '--deploy']],
                'django-migrate-status' => ['Django migration plan', [$py, 'manage.py', 'migrate', '--plan']],
                'django-migrate' => ['Apply Django migrations', [$py, 'manage.py', 'migrate', '--noinput']],
                'django-collectstatic' => ['Collect Django static files', [$py, 'manage.py', 'collectstatic', '--noinput']],
            };
            return $step($label, $args, $command === 'django-check-deploy' ? 120 : 600);
        case 'compose-validate':
            return $composeStep('Validate configuration', ['config', '--quiet'], 60, false, false);
        case 'compose-up':
            return $composeStep('Start services', ['up', '-d', '--wait', '--wait-timeout', '90', '--remove-orphans'], 900);
        case 'compose-deploy':
            return $composeStep('Build and start services', ['up', '-d', '--build', '--wait', '--wait-timeout', '90', '--remove-orphans'], 900);
        case 'compose-restart':
            return $composeStep('Restart services', ['restart'], 300);
        case 'compose-pull':
            return $composeStep('Pull service images', ['pull', '--ignore-buildable'], 900);
        case 'compose-wait':
            return $composeStep('Wait for healthy services', ['ps', '-a', '--format', 'json'], 10) + ['waitForServices' => $state['compose']['services'] ?? [], 'entryService' => $state['compose']['entryService'] ?? '', 'serviceConfiguration' => $state['compose']['_runtimeConfig']['services'] ?? []];
        case 'compose-ps':
            return $composeStep('Verify service state', ['ps'], 60);
        case 'compose-logs':
            return $composeStep('Recent service logs', ['logs', '--tail', '200', '--no-color'], 60);
        case 'compose-down':
            return $composeStep('Stop project', ['down'], 300);
        case 'compose-port-verify':
        case 'runtime-port-verify':
            $expected = (int) ($state['expectedPort'] ?? 0);
            $require($expected >= 1 && $expected <= 65535);
            $require($available('curl'), 'TOOL_UNAVAILABLE');
            return $step(
                'Verify configured upstream port',
                ['curl', '--fail', '--silent', '--show-error', '--output', '/dev/null', '--retry', '12', '--retry-delay', '5', '--retry-all-errors', '--connect-timeout', '3', '--max-time', '10', '--retry-max-time', '90', ...(empty($state['domain']) ? [] : ['--header', 'Host: ' . $state['domain']]), '--write-out', 'HTTP %{http_code} from 127.0.0.1:' . $expected . "\n", 'http://127.0.0.1:' . $expected . ($state['healthPath'] ?? '/')],
                120,
            ) + ['verifyOwnedPort' => $expected];
        case 'pm2-start':
            $require($available('pm2'), 'TOOL_UNAVAILABLE');
            if ($state['ecosystemFile'] !== null) {
                return $withRuntimeEnv($step('Start or reload ecosystem', ['pm2', 'startOrReload', $state['ecosystemFile']], 300));
            }
            $require($state['hasStartScript'] && is_array($manager) && empty($manager['ambiguous']));
            $require($available($manager['id']), 'TOOL_UNAVAILABLE');
            if (in_array($state['processName'], ($state['pm2ProcessNames'] ?? []), true)) return $withRuntimeEnv($step('Reload application', ['pm2', 'restart', $state['processName'], '--update-env'], 300));
            return $withRuntimeEnv($step('Start or reload application', ['pm2', 'start', $manager['id'], '--name', $state['processName'], '--', 'start'], 300));
        case 'pm2-restart':
            $require($available('pm2'), 'TOOL_UNAVAILABLE');
            return $withRuntimeEnv($step('Restart processes', ['pm2', 'restart', 'all', '--update-env'], 300));
        case 'pm2-stop':
            $require($available('pm2'), 'TOOL_UNAVAILABLE');
            return $step('Stop processes', ['pm2', 'stop', 'all'], 300);
        case 'pm2-delete':
            $require($available('pm2'), 'TOOL_UNAVAILABLE');
            return $step('Delete processes', ['pm2', 'delete', 'all'], 300);
        case 'pm2-restart-one':
        case 'pm2-stop-one':
        case 'pm2-delete-one':
            $require($available('pm2'), 'TOOL_UNAVAILABLE');
            $target = (string) ($operation['name'] ?? '');
            $require(preg_match('/^[A-Za-z0-9._-]{1,100}$/', $target) === 1, 'INVALID_REQUEST');
            $verb = substr($command, 4, -4);
            $definition = $step(ucfirst($verb) . ' process', ['pm2', $verb, $target, ...($verb === 'restart' ? ['--update-env'] : [])], 300);
            return $verb === 'restart' ? $withRuntimeEnv($definition) : $definition;
        case 'pm2-save':
            $require($available('pm2'), 'TOOL_UNAVAILABLE');
            return $step('Persist process state', ['pm2', 'save', '--force'], 60);
        case 'pm2-status':
            $require($available('pm2'), 'TOOL_UNAVAILABLE');
            return $step('Process status', ['pm2', 'status'], 60);
        case 'pm2-logs':
            $require($available('pm2'), 'TOOL_UNAVAILABLE');
            return $step('Recent PM2 logs', ['pm2', 'logs', '--nostream', '--lines', '200'], 30);
        case 'upstream-check':
            $url = (string) $state['reverseProxyUrl'];
            $require(preg_match('#^https?://\S+$#', $url) === 1);
            $require($available('curl'), 'TOOL_UNAVAILABLE');
            return $step('Check upstream', ['curl', '--fail', '-sS', '-o', '/dev/null', '--max-time', '10', '-w', 'HTTP %{http_code} in %{time_total}s\n', $url], 30);
    }
    respond(['ok' => false, 'code' => 'INVALID_ACTION']);
}

// Server-owned deployment plans. The client only names a plan; the exact
// steps, order, and arguments are decided here from the current detection
// snapshot and CloudPanel's configured site type. Destructive steps
// (database migrations) are deliberately never part of a plan.
function resolveDeploymentPlan(Site $site, array $state, string $plan): array
{
    $steps = static function (array $pairs) use ($site, &$state): array {
        $resolved = [];
        foreach ($pairs as [$command, $label, $operation]) {
            $step = resolveOperationStep($site, $state, $command, $operation ?? []);
            $step['label'] = $label;
            $resolved[] = $step;
        }
        return $resolved;
    };
    switch ($plan) {
        case 'compose':
            return $steps(array_merge([
                ['compose-validate', 'Validate configuration', null],
                ['compose-deploy', 'Build and start services', null],
                ['compose-wait', 'Wait for healthy services', null],
            ], !empty($state['expectedPort']) ? [
                ['compose-port-verify', 'Verify website entry port', null],
            ] : []));
        case 'node':
            if ($site->getType() !== Site::TYPE_NODEJS) respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE']);
            return $steps(array_merge(
                [['node-install', 'Install dependencies', null]],
                $state['hasBuildScript'] ? [['node-run', 'Build application', ['script' => 'build']]] : [],
                array_merge([
                    ['pm2-start', 'Start or reload process', null],
                    ['pm2-save', 'Persist process state', null],
                ], !empty($state['expectedPort']) ? [
                    ['runtime-port-verify', 'Verify application port', null],
                ] : []),
            ));
        case 'static-build':
            if ($site->getType() !== Site::TYPE_STATIC) respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE']);
            return $steps([
                ['node-install', 'Install dependencies', null],
                ['node-run', 'Build static assets', ['script' => 'build']],
            ]);
        case 'php':
            if ($site->getType() !== Site::TYPE_PHP) respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE']);
            $pairs = [];
            if ($state['hasPackageJson']) {
                $pairs[] = ['node-install', 'Install frontend dependencies', null];
                if ($state['hasBuildScript']) $pairs[] = ['node-run', 'Build frontend assets', ['script' => 'build']];
            }
            if ($state['hasComposer']) $pairs[] = ['composer-install-production', 'Install PHP dependencies', null];
            if ($state['hasArtisan']) $pairs[] = ['artisan-optimize', 'Build Laravel caches', null];
            if (!$pairs) respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE']);
            return $steps($pairs);
        case 'python':
            if ($site->getType() !== Site::TYPE_PYTHON) respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE']);
            $python = $state['pythonManager'];
            if (!is_array($python)) respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE']);
            $pairs = [];
            if (($python['id'] ?? '') === 'pip' && !$state['hasPythonVenv']) {
                $pairs[] = ['python-create-venv', 'Create virtual environment', null];
                // The venv is created by the first step; let the install step
                // resolve against the state it will find at execution time.
                $state['hasPythonVenv'] = true;
                $state['venvPython'] = $state['path'] . '/.venv/bin/python';
            }
            $pairs[] = ['python-install', 'Sync Python dependencies', null];
            if ($state['hasManagePy']) $pairs[] = ['django-check-deploy', 'Run Django deployment checks', null];
            if ($state['hasEcosystem']) {
                $pairs[] = ['pm2-start', 'Start or reload process', null];
                $pairs[] = ['pm2-save', 'Persist process state', null];
                if (!empty($state['expectedPort'])) $pairs[] = ['runtime-port-verify', 'Verify application port', null];
            }
            return $steps($pairs);
    }
    respond(['ok' => false, 'code' => 'INVALID_ACTION']);
}

function executeOperationSteps(Site $site, array $steps): array
{
    $results = [];
    foreach ($steps as $stepIndex => $stepDefinition) {
        $applicationHealth = null;
        $portVerification = null;
        deploymentEvent(['type' => 'step', 'index' => $stepIndex, 'label' => $stepDefinition['label'], 'status' => 'running']);
        $args = $stepDefinition['args'];
        $displayArgs = $args;
        $temporaryCompose = null;
        if (isset($stepDefinition['composeProjectExpected'], $stepDefinition['composeSourceFile'])) {
            $expectedProject = (string) $stepDefinition['composeProjectExpected'];
            $sourceFile = (string) $stepDefinition['composeSourceFile'];
            $root = siteRootPath($site);
            $freshConfig = runRootlessDockerCommand($site, composeConfigCommand($sourceFile, $expectedProject), 60, $root);
            $freshModel = $freshConfig['code'] === 0 ? json_decode($freshConfig['stdout'], true) : null;
            $freshDigest = is_array($freshModel) ? hash('sha256', json_encode($freshModel, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE) ?: '') : '';
            if (!is_array($freshModel) || $freshDigest === '' || !hash_equals((string) ($stepDefinition['composeConfigDigest'] ?? ''), $freshDigest)) {
                respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE', 'message' => 'The resolved Compose configuration changed after preflight. Run preflight again.']);
            }
            $freshIdentity = resolveRootlessComposeProject($site, $root, $sourceFile, $freshModel);
            $freshStatus = (string) ($freshIdentity['status'] ?? 'unavailable');
            $expectedStatus = (string) ($stepDefinition['composeProjectStatusExpected'] ?? 'unavailable');
            $statusMatches = $freshStatus === $expectedStatus || ($expectedStatus === 'new' && $freshStatus === 'existing');
            if (!$statusMatches || !hash_equals($expectedProject, (string) ($freshIdentity['name'] ?? ''))) {
                respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE', 'message' => 'The existing Compose project identity changed after preflight. Run preflight again.']);
            }
        }
        if (isset($stepDefinition['composeConfig'])) {
            $encoded = json_encode($stepDefinition['composeConfig'], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
            if (!is_string($encoded)) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
            $temporaryCompose = writeRuntimeComposeFile($site, hash('sha256', (string) $site->getDomainName()) . '-' . bin2hex(random_bytes(6)) . '.json', $encoded);
            if ($temporaryCompose === null) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
            $args = array_map(static fn(string $arg): string => $arg === '@PANELAVO_COMPOSE_CONFIG@' ? $temporaryCompose : $arg, $args);
            $displayArgs = array_map(static fn(string $arg): string => $arg === '@PANELAVO_COMPOSE_CONFIG@' ? '[ephemeral port-mapped config]' : $arg, $displayArgs);
        }
        try {
            if (isset($stepDefinition['composeConfig'], $stepDefinition['composeSourceFile'])) {
                $root = siteRootPath($site);
                $access = rootlessSocketAccess($site, $root, $stepDefinition['composeSourceFile'], $stepDefinition['composeConfig'], rootlessCapability($site));
                $safety = composeSafetyScan($stepDefinition['composeConfig'], $root, $access);
                if (!$safety['safe']) {
                    if ($temporaryCompose !== null) removeAsSiteUser($site, $temporaryCompose);
                    respond(['ok' => false, 'code' => 'UNSAFE_COMPOSE', 'message' => $safety['detail']]);
                }
            }
            if (isset($stepDefinition['waitForServices'])) {
                $deadline = microtime(true) + 90;
                do {
                    $result = runSiteCommand($site, $args, 10, false, (array) ($stepDefinition['env'] ?? []));
                    if ($result['code'] !== 0) break;
                    $ready = composeDeploymentReady($result['stdout'], (array) $stepDefinition['waitForServices'], (array) ($stepDefinition['serviceConfiguration'] ?? []), (string) ($stepDefinition['entryService'] ?? ''));
                    if ($ready) break;
                    usleep(2000000);
                } while (microtime(true) < $deadline);
                if (empty($ready)) { $result['code'] = 1; $result['stderr'] = 'Required services did not become running and healthy within 90 seconds. Review container logs and health checks.'; }
            } elseif (isset($stepDefinition['verifyOwnedPort'])) {
                $expectedPort = (int) $stepDefinition['verifyOwnedPort'];
                $capability = null;
                for ($attempt = 0; $attempt < 12; $attempt++) {
                    $capability = sitePortCapability($site, hostListeningPortInspection($site));
                    if (empty($capability['inspectionAvailable'])
                        || !empty($capability['listening'])
                        || !empty($capability['conflict'])) break;
                    usleep(5000000);
                }
                if (!empty($capability['conflict']) || empty($capability['listening'])) {
                    $portVerification = 'failed';
                    $applicationHealth = 'not_checked';
                    // Probe only a proven site-owned listener, even when its bind address fails policy.
                    if (!empty($capability['projectOwned'])) {
                        $probe = runSiteCommand($site, $args, $stepDefinition['timeout'], false, (array) ($stepDefinition['env'] ?? []));
                        $applicationHealth = $probe['code'] === 0 && deploymentHttpSucceeded($probe['stdout']) ? 'healthy' : 'unhealthy';
                    }
                    $result = [
                        'code' => 1,
                        'timedOut' => false,
                        'stdout' => '',
                        'stderr' => (string) ($capability['detail'] ?? ('Port ' . $expectedPort . ' did not become site-owned.')),
                    ];
                } else {
                    $portVerification = 'passed';
                    $result = runSiteCommand($site, $args, $stepDefinition['timeout'], !empty($stepDefinition['asRoot']), (array) ($stepDefinition['env'] ?? []));
                    $applicationHealth = $result['code'] === 0 && deploymentHttpSucceeded($result['stdout']) ? 'healthy' : 'unhealthy';
                }
            } else {
                $result = runSiteCommand($site, $args, $stepDefinition['timeout'], !empty($stepDefinition['asRoot']), (array) ($stepDefinition['env'] ?? []));
            }
        } finally {
            if ($temporaryCompose !== null) removeAsSiteUser($site, $temporaryCompose);
        }
        if ($result['code'] === 0 && in_array($stepDefinition['command'], ['health-check', 'runtime-port-verify', 'compose-port-verify', 'upstream-check'], true) && !deploymentHttpSucceeded($result['stdout'])) { $result['code'] = 1; $result['stderr'] = 'The health check did not return HTTP 200–399.'; }
        $results[] = [
            'command' => $stepDefinition['command'], 'label' => $stepDefinition['label'],
            'display' => implode(' ', $displayArgs), 'exitCode' => $result['code'],
            'timedOut' => $result['timedOut'],
            ...($applicationHealth === null ? [] : ['applicationHealth' => $applicationHealth, 'portVerification' => $portVerification]),
            'output' => redactDeploymentText(trim($result['stdout'] . ($result['stderr'] !== '' ? "\n" . $result['stderr'] : ''))),
        ];
        deploymentEvent(['type' => 'step', 'index' => $stepIndex, 'label' => $stepDefinition['label'], 'status' => $result['code'] === 0 ? 'succeeded' : 'failed', 'exitCode' => $result['code'], 'output' => substr(redactDeploymentText((string) end($results)['output']), 0, 8000), 'truncated' => strlen((string) end($results)['output']) > 8000]);
        if ($result['code'] !== 0) break;
    }
    return $results;
}

// --- Host software fixes -----------------------------------------------------
// One-click remediations for failed preflight checks. Super Admin-only, exact
// argument arrays, and installs always come from the official upstream source
// (Docker's APT repository, getcomposer.org with signature verification) so
// the latest supported release is installed instead of a stale distribution
// package. Each helper appends per-step results and returns false on the
// first failure.

function runFixStep(Site $site, array &$results, string $command, string $label, array $args, int $timeout): bool
{
    $result = runSiteCommand($site, $args, $timeout, true);
    $results[] = [
        'command' => $command,
        'label' => $label,
        'display' => implode(' ', $args),
        'exitCode' => $result['code'],
        'timedOut' => $result['timedOut'],
        'output' => redactDeploymentText(trim($result['stdout'] . ($result['stderr'] !== '' ? "\n" . $result['stderr'] : ''))),
    ];
    return $result['code'] === 0;
}

function syntheticFixStep(array &$results, string $command, string $label, string $display, bool $ok, string $output): bool
{
    $results[] = [
        'command' => $command,
        'label' => $label,
        'display' => $display,
        'exitCode' => $ok ? 0 : 1,
        'timedOut' => false,
        'output' => $output,
    ];
    return $ok;
}

// Configures Docker's official APT repository for the detected Debian/Ubuntu
// release so the newest Docker Engine and Compose plugin are installed, not
// the distribution's snapshot.
function configureDockerRepository(Site $site, string $fix, array &$results): bool
{
    $os = @parse_ini_file('/etc/os-release') ?: [];
    $id = strtolower((string) ($os['ID'] ?? ''));
    $codename = strtolower((string) ($os['VERSION_CODENAME'] ?? ''));
    if (!in_array($id, ['ubuntu', 'debian'], true) || !preg_match('/^[a-z]+$/', $codename)) {
        return syntheticFixStep($results, $fix, 'Detect operating system', 'read /etc/os-release', false,
            'Automatic Docker installation supports Debian and Ubuntu only.');
    }
    if (!runFixStep($site, $results, $fix, 'Prepare repository keyring', ['install', '-m', '0755', '-d', '/etc/apt/keyrings'], 60)) return false;
    if (!runFixStep($site, $results, $fix, "Download Docker's signing key", ['curl', '-fsSL', "https://download.docker.com/linux/$id/gpg", '-o', '/etc/apt/keyrings/docker.asc'], 120)) return false;
    @chmod('/etc/apt/keyrings/docker.asc', 0644);
    $arch = runSiteCommand($site, ['dpkg', '--print-architecture'], 30, true);
    $architecture = trim($arch['stdout']);
    if ($arch['code'] !== 0 || !preg_match('/^[a-z0-9]+$/', $architecture)) {
        return syntheticFixStep($results, $fix, 'Detect CPU architecture', 'dpkg --print-architecture', false, trim($arch['stderr']) ?: 'The package architecture could not be detected.');
    }
    $line = "deb [arch=$architecture signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/$id $codename stable\n";
    $written = @file_put_contents('/etc/apt/sources.list.d/docker.list', $line) !== false;
    if (!syntheticFixStep($results, $fix, 'Configure Docker repository', 'write /etc/apt/sources.list.d/docker.list', $written, $written ? trim($line) : 'The repository definition could not be written.')) return false;
    return runFixStep($site, $results, $fix, 'Refresh package index', ['apt-get', 'update'], 600);
}

function initializeRootlessDocker(Site $site, string $fix, array &$results): void
{
    $identity = siteIdentity($site);
    $systemdHost = trim((string) @file_get_contents('/proc/1/comm')) === 'systemd';
    $cgroupV2Host = is_file('/sys/fs/cgroup/cgroup.controllers');
    if (!syntheticFixStep($results, $fix, 'Verify cgroup host', 'inspect PID 1 and /sys/fs/cgroup/cgroup.controllers', $systemdHost && $cgroupV2Host,
        $systemdHost && $cgroupV2Host ? 'The host uses systemd with cgroup v2.' : 'Rootless Docker requires systemd as PID 1 and cgroup v2.')) return;
    $subuid = subordinateRange('/etc/subuid', $identity['user']);
    $subgid = subordinateRange('/etc/subgid', $identity['user']);
    if (!$subuid || !$subgid) {
        if ((!$subuid && hasSubordinateEntry('/etc/subuid', $identity['user']))
            || (!$subgid && hasSubordinateEntry('/etc/subgid', $identity['user']))) {
            syntheticFixStep($results, $fix, 'Verify subordinate IDs', 'inspect /etc/subuid and /etc/subgid', false,
                'The site user has overlapping, duplicate, or undersized subordinate ranges. Correct them before initialization.');
            return;
        }
        $uidStart = nextSubordinateStart('/etc/subuid');
        $gidStart = nextSubordinateStart('/etc/subgid');
        if (!runFixStep($site, $results, $fix, 'Allocate subordinate IDs', [
            'usermod',
            '--add-subuids', $uidStart . '-' . ($uidStart + 65535),
            '--add-subgids', $gidStart . '-' . ($gidStart + 65535),
            $identity['user'],
        ], 60)) return;
        $subuid = subordinateRange('/etc/subuid', $identity['user']);
        $subgid = subordinateRange('/etc/subgid', $identity['user']);
        if (!syntheticFixStep($results, $fix, 'Verify subordinate IDs', 'inspect /etc/subuid and /etc/subgid', $subuid !== null && $subgid !== null,
            $subuid && $subgid ? 'Non-overlapping subordinate UID/GID ranges are ready.' : 'A safe subordinate UID/GID range could not be allocated.')) return;
    }
    bringUpRootlessUserDaemon($site, $fix, $results, true);
}

function configureRootlessDockerLogLimits(Site $site, string $fix, array &$results): bool
{
    $identity = siteIdentity($site);
    $directory = $identity['home'] . '/.config/docker';
    foreach ([$identity['home'] . '/.config', $directory] as $path) {
        if (is_link($path)) {
            return syntheticFixStep($results, $fix, 'Bound Docker container logs', 'write ~/.config/docker/daemon.json', false,
                'The Docker configuration path is a symbolic link.');
        }
    }
    // The site user's own configuration: created, read and replaced as that user.
    if (!siteUserRun($site, ['/usr/bin/mkdir', '-p', '-m', '0700', '--', $directory])) {
        return syntheticFixStep($results, $fix, 'Bound Docker container logs', 'write ~/.config/docker/daemon.json', false,
            'The Docker configuration directory could not be created.');
    }
    siteUserRun($site, ['/usr/bin/chmod', '0700', '--', $identity['home'] . '/.config', $directory]);
    $file = $directory . '/daemon.json';
    if (is_link($file)) {
        return syntheticFixStep($results, $fix, 'Bound Docker container logs', 'write ~/.config/docker/daemon.json', false,
            'The Docker daemon configuration is a symbolic link.');
    }
    [$existing] = readFilesAsSiteUser($site, [$file], 1048576);
    $configuration = [];
    if ($existing !== null) {
        $decoded = is_string($existing) ? json_decode($existing, true) : null;
        if (!is_array($decoded) || array_is_list($decoded)) {
            return syntheticFixStep($results, $fix, 'Bound Docker container logs', 'write ~/.config/docker/daemon.json', false,
                'The existing Docker daemon configuration is not a JSON object.');
        }
        $configuration = $decoded;
    }
    $driver = (string) ($configuration['log-driver'] ?? 'local');
    if (!in_array($driver, ['local', 'json-file'], true)) {
        return syntheticFixStep($results, $fix, 'Bound Docker container logs', 'write ~/.config/docker/daemon.json', true,
            'The configured ' . $driver . ' logging driver owns its external retention policy.');
    }
    $configuration['log-driver'] = $driver;
    $options = is_array($configuration['log-opts'] ?? null) ? $configuration['log-opts'] : [];
    $options['max-size'] = $options['max-size'] ?? '20m';
    $options['max-file'] = $options['max-file'] ?? '5';
    $configuration['log-opts'] = $options;
    $temporary = $file . '.tmp-' . bin2hex(random_bytes(4));
    $encoded = json_encode($configuration, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES);
    $written = is_string($encoded)
        && writeFileAsSiteUser($site, $temporary, $encoded . "\n", 0600)
        && siteUserRun($site, ['/usr/bin/mv', '-T', '--', $temporary, $file]);
    if (!$written) removeAsSiteUser($site, $temporary);
    return syntheticFixStep($results, $fix, 'Bound Docker container logs', 'write ~/.config/docker/daemon.json', $written,
        $written ? 'Container logs retain at most five 20 MB files unless the site declares a stricter Compose policy.' : 'The Docker log policy could not be saved.');
}

// Per-user rootless bring-up: enable the site user's linger, start their user
// manager, install and start their private daemon, then verify readiness. Every
// command touches only the requesting site user's own runtime and login
// persistence, so this is safe for a site-write user, not just a Super Admin.
// $allowHostStorageFallback gates the single host-level step (installing
// fuse-overlayfs): the Super Admin host path allows it; the self-service path
// never installs packages and instead reports that a Super Admin must supply a
// storage driver.
function bringUpRootlessUserDaemon(Site $site, string $fix, array &$results, bool $allowHostStorageFallback): void
{
    $identity = siteIdentity($site);
    if (!runFixStep($site, $results, $fix, 'Enable user service persistence', ['loginctl', 'enable-linger', $identity['user']], 60)) return;
    if (!runFixStep($site, $results, $fix, 'Start the user manager', ['systemctl', 'start', 'user@' . $identity['uid'] . '.service'], 60)) return;
    $runtime = '/run/user/' . $identity['uid'];
    $ready = false;
    for ($attempt = 0; $attempt < 50; $attempt++) {
        clearstatcache(true, $runtime . '/bus');
        if (is_dir($runtime) && pathIsSocket($runtime . '/bus')
            && (int) (@fileowner($runtime) ?: -1) === $identity['uid']
            && (((int) @fileperms($runtime)) & 0777) === 0700
            && (int) (@fileowner($runtime . '/bus') ?: -1) === $identity['uid']) {
            $ready = true;
            break;
        }
        usleep(100000);
    }
    if (!syntheticFixStep($results, $fix, 'Verify user D-Bus', 'inspect ' . $runtime . '/bus', $ready,
        $ready ? 'The site user runtime directory and D-Bus socket are ready.' : 'The site user manager did not create a safe runtime directory and D-Bus socket.')) return;
    if (!configureRootlessDockerLogLimits($site, $fix, $results)) return;
    $setup = runSiteCommand(
        $site,
        ['/usr/bin/dockerd-rootless-setuptool.sh', 'install', '--force'],
        300,
        false,
        rootlessDockerEnvironment($site, true),
        $identity['home'],
    );
    $results[] = [
        'command' => $fix,
        'label' => 'Install the site user daemon',
        'display' => 'dockerd-rootless-setuptool.sh install --force',
        'exitCode' => $setup['code'],
        'timedOut' => $setup['timedOut'],
        'output' => trim($setup['stdout'] . ($setup['stderr'] !== '' ? "\n" . $setup['stderr'] : '')),
    ];
    if ($setup['code'] !== 0) return;
    $enable = runRootlessSystemdCommand($site, ['systemctl', '--user', 'enable', '--now', 'docker.service'], 120);
    $results[] = [
        'command' => $fix,
        'label' => 'Enable and start the site user daemon',
        'display' => 'systemctl --user enable --now docker.service',
        'exitCode' => $enable['code'],
        'timedOut' => $enable['timedOut'],
        'output' => trim($enable['stdout'] . ($enable['stderr'] !== '' ? "\n" . $enable['stderr'] : '')),
    ];
    if ($enable['code'] !== 0) return;
    for ($attempt = 0; $attempt < 100 && !pathIsSocket($runtime . '/docker.sock'); $attempt++) usleep(100000);
    $capability = rootlessCapability($site);
    if (!empty($capability['daemonAvailable']) && empty($capability['storageReady'])) {
        if (!$allowHostStorageFallback) {
            syntheticFixStep($results, $fix, 'Verify rootless storage', 'inspect the daemon storage driver', false,
                'The rootless daemon started but no supported storage driver is available. Ask a Super Admin to install fuse-overlayfs on the host.');
            return;
        }
        if (!runFixStep($site, $results, $fix, 'Install rootless storage fallback', ['apt-get', 'install', '-y', 'fuse-overlayfs'], 600)) return;
        $restart = runRootlessSystemdCommand($site, ['systemctl', '--user', 'restart', 'docker.service'], 120);
        $results[] = migrationStep($fix, 'Restart the site user daemon', 'systemctl --user restart docker.service', $restart);
        if ($restart['code'] !== 0) return;
        $capability = rootlessCapability($site);
    }
    syntheticFixStep($results, $fix, 'Verify rootless daemon', 'docker info on the site-user socket', !empty($capability['ready']),
        !empty($capability['ready'])
            ? 'Rootless Docker is ready with ' . ($capability['storageDriver'] ?? 'an available storage driver') . '.'
            : 'The daemon started but did not pass the complete rootless readiness check.');
}

// Site-write self-service rootless bring-up. Requires the host to already be
// provisioned (by setup.sh or a Super Admin host fix) and refuses — without
// mutating anything — when it is not. It never installs host packages or
// allocates subordinate ranges; it only starts the requesting site user's own
// daemon, which is why it is authorized for site-write users rather than a
// Super Admin.
function initializeRootlessRuntime(Site $site, string $fix, array &$results): void
{
    $provisioned = rootlessHostProvisioned($site);
    if (!syntheticFixStep($results, $fix, 'Verify host rootless support', 'inspect installed rootless packages and subordinate ranges', $provisioned['ready'],
        $provisioned['ready']
            ? 'The host already provides the rootless Docker prerequisites.'
            : 'The host is missing rootless prerequisites (' . implode(', ', $provisioned['missing']) . '). A Super Admin must provision the host before this runtime can start.')) return;
    bringUpRootlessUserDaemon($site, $fix, $results, false);
}

function rootfulComposeModel(Site $site, string $file): array
{
    $result = runSiteCommand($site, ['docker', 'compose', '-f', $file, '-p', composeProjectName($site), 'config', '--format', 'json'], 60, true);
    $model = $result['code'] === 0 ? json_decode(trim($result['stdout']), true) : null;
    if (!is_array($model)) respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE', 'message' => 'The legacy rootful Compose project could not be resolved.']);
    return $model;
}

function migrationManifest(Site $site): ?array
{
    $path = rootlessMigrationPath($site);
    if (!is_file($path) || is_link($path)) return null;
    $value = json_decode((string) @file_get_contents($path), true);
    return is_array($value) ? $value : null;
}

function writeMigrationManifest(Site $site, array $manifest): void
{
    $path = rootlessMigrationPath($site);
    $temporary = $path . '.tmp-' . bin2hex(random_bytes(4));
    $encoded = json_encode($manifest, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES);
    if (!is_string($encoded) || @file_put_contents($temporary, $encoded, LOCK_EX) === false || !@chmod($temporary, 0600) || !@rename($temporary, $path)) {
        @unlink($temporary);
        respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
    }
}

function migrationTreeEntries(string $source): Generator
{
    $real = realpath($source);
    if (!$real || is_link($source)) return;
    yield $real;
    $iterator = new RecursiveIteratorIterator(
        new RecursiveDirectoryIterator($real, FilesystemIterator::SKIP_DOTS),
        RecursiveIteratorIterator::SELF_FIRST,
    );
    foreach ($iterator as $entry) {
        $path = $entry->getPathname();
        if ($entry->isLink()) continue;
        yield $path;
    }
}

function migrationTreeContainsSymlink(string $source): bool
{
    $real = realpath($source);
    if (!$real || is_link($source)) return true;
    $iterator = new RecursiveIteratorIterator(
        new RecursiveDirectoryIterator($real, FilesystemIterator::SKIP_DOTS),
        RecursiveIteratorIterator::SELF_FIRST,
    );
    foreach ($iterator as $entry) if ($entry->isLink()) return true;
    return false;
}

function ownershipInventory(string $source, array $allowedUids, array $allowedGids): array
{
    if (migrationTreeContainsSymlink($source)) {
        return ['valid' => false, 'detail' => 'A bind source contains a symbolic link; automatic ownership translation requires a physical tree.', 'count' => 0];
    }
    $uids = []; $gids = []; $unknownUids = []; $unknownGids = []; $count = 0;
    foreach (migrationTreeEntries($source) as $path) {
        if (++$count > 200000) return ['valid' => false, 'detail' => 'A bind source contains more than 200,000 paths; migrate it manually.', 'count' => $count];
        $stat = @lstat($path);
        if (!is_array($stat)) return ['valid' => false, 'detail' => 'A bind-mounted path changed during ownership inspection.', 'count' => $count];
        $uid = (int) $stat['uid']; $gid = (int) $stat['gid'];
        $uids[$uid] = ($uids[$uid] ?? 0) + 1; $gids[$gid] = ($gids[$gid] ?? 0) + 1;
        if (!in_array($uid, $allowedUids, true)) $unknownUids[$uid] = true;
        if (!in_array($gid, $allowedGids, true)) $unknownGids[$gid] = true;
    }
    return [
        'valid' => !$unknownUids && !$unknownGids,
        'detail' => $unknownUids || $unknownGids
            ? 'Unclassified owners were found (UIDs: ' . implode(', ', array_keys($unknownUids)) . '; GIDs: ' . implode(', ', array_keys($unknownGids)) . ').'
            : 'Every inode owner has a deterministic rootless mapping.',
        'count' => $count,
        'uids' => $uids,
        'gids' => $gids,
    ];
}

function revalidateManifestOwnership(array $manifest): bool
{
    $identity = (array) ($manifest['identity'] ?? []);
    foreach ((array) ($manifest['sources'] ?? []) as $source => $definition) {
        $inventory = ownershipInventory(
            (string) $source,
            array_values(array_unique([0, (int) ($identity['uid'] ?? -1), (int) ($definition['runtimeUid'] ?? -1)])),
            array_values(array_unique([0, (int) ($identity['gid'] ?? -1), (int) ($definition['runtimeGid'] ?? -1)])),
        );
        if (empty($inventory['valid']) || json_encode($inventory) !== json_encode($definition['inventory'] ?? null)) return false;
    }
    return true;
}

function rootlessMappedId(int $containerId, int $siteId, int $subordinateStart): int
{
    return $containerId === 0 ? $siteId : $subordinateStart + $containerId - 1;
}

function mappedBindAncestors(Site $site, string $source): array
{
    $home = realpath(siteIdentity($site)['home']);
    $parent = realpath(dirname($source));
    if (!$home || !$parent || ($parent !== $home && !pathIsContained($parent, $home))) return [];
    $paths = [];
    while ($parent === $home || pathIsContained($parent, $home)) {
        $paths[] = $parent;
        if ($parent === $home) break;
        $next = dirname($parent);
        if ($next === $parent) return [];
        $parent = $next;
    }
    return array_reverse($paths);
}

function mappedBindAclIsAvailable(Site $site, string $source, int $mappedUid): bool
{
    $getfacl = findSiteTool('/root', 'getfacl', true);
    $ancestors = mappedBindAncestors($site, $source);
    if (!$getfacl || !$ancestors) return false;
    $treeAcl = runSiteCommand($site, [$getfacl, '--numeric', '--recursive', '--absolute-names', $source], 900, true);
    $ancestorAcl = runSiteCommand($site, array_merge([$getfacl, '--numeric', '--absolute-names'], $ancestors), 300, true);
    $output = $treeAcl['stdout'] . "\n" . $ancestorAcl['stdout'];
    return $treeAcl['code'] === 0 && $ancestorAcl['code'] === 0
        && !str_contains($output, '[stdout truncated by Panelavo]')
        && preg_match('/^(?:default:)?user:' . preg_quote((string) $mappedUid, '/') . ':/m', $output) !== 1;
}

function changeMappedBindAccess(Site $site, array $manifest, bool $grant): bool
{
    $setfacl = findSiteTool('/root', 'setfacl', true);
    if (!$setfacl) return false;
    $identity = $manifest['identity']; $subuid = $manifest['subuid'];
    $ok = true;
    foreach ((array) ($manifest['sources'] ?? []) as $source => $definition) {
        $mappedUid = rootlessMappedId((int) ($definition['runtimeUid'] ?? 0), (int) $identity['uid'], (int) $subuid['start']);
        if ($mappedUid === (int) $identity['uid']) continue;
        $ancestors = mappedBindAncestors($site, (string) $source);
        if (!$ancestors) return false;
        $ancestorArgs = $grant
            ? [$setfacl, '--modify', 'u:' . $mappedUid . ':--x']
            : [$setfacl, '--remove', 'u:' . $mappedUid];
        $ancestorResult = runSiteCommand($site, array_merge($ancestorArgs, $ancestors), 300, true);
        $accessResult = siteAclWalk($site, (string) $source, $setfacl, [(int) $identity['uid'], $mappedUid], $grant,
            $grant ? 'u:' . $mappedUid . ':rwX' : 'u:' . $mappedUid, $grant ? 'd:u:' . $mappedUid . ':rwx' : 'd:u:' . $mappedUid);
        if ($ancestorResult['code'] !== 0 || $accessResult['code'] !== 0) $ok = false;
    }
    return $ok;
}

function effectiveContainerRuntimeIdentity(array $primary, array $processes): ?array
{
    $primaryUid = (int) ($primary['uid'] ?? -1);
    $primaryGid = (int) ($primary['gid'] ?? -1);
    if ($primaryUid < 0 || $primaryGid < 0) return null;
    if ($primaryUid !== 0 || $primaryGid !== 0) return ['uid' => $primaryUid, 'gid' => $primaryGid];
    $nonRoot = [];
    foreach ($processes as $process) {
        $uid = (int) ($process['uid'] ?? -1); $gid = (int) ($process['gid'] ?? -1);
        if ($uid < 0 || $gid < 0 || ($uid === 0 && $gid === 0)) continue;
        $nonRoot[$uid . ':' . $gid] = ['uid' => $uid, 'gid' => $gid];
    }
    if (count($nonRoot) > 1) return null;
    return $nonRoot ? array_values($nonRoot)[0] : ['uid' => 0, 'gid' => 0];
}

function processNumericIdentity(int $pid): ?array
{
    $status = $pid > 1 ? @file('/proc/' . $pid . '/status', FILE_IGNORE_NEW_LINES) : false;
    $uid = null; $gid = null;
    foreach (is_array($status) ? $status : [] as $line) {
        if (preg_match('/^Uid:\s+(\d+)/', $line, $match)) $uid = (int) $match[1];
        if (preg_match('/^Gid:\s+(\d+)/', $line, $match)) $gid = (int) $match[1];
    }
    return $uid === null || $gid === null ? null : ['uid' => $uid, 'gid' => $gid];
}

function rootfulServiceIdentity(Site $site, string $file, string $service): array
{
    $id = runSiteCommand($site, ['docker', 'compose', '-f', $file, '-p', composeProjectName($site), 'ps', '-q', $service], 20, true);
    $container = trim($id['stdout']);
    if ($id['code'] !== 0 || !preg_match('/^[0-9a-f]{12,64}$/i', $container)) {
        respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE', 'message' => 'Legacy service "' . $service . '" must be running so its numeric runtime identity can be verified.']);
    }
    $pidResult = runSiteCommand($site, ['docker', 'inspect', '--format', '{{.State.Pid}}', $container], 20, true);
    $pid = (int) trim($pidResult['stdout']);
    $primary = processNumericIdentity($pid);
    if ($primary === null) respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE', 'message' => 'The runtime UID/GID for service "' . $service . '" could not be resolved.']);
    $processes = [];
    if ($primary['uid'] === 0 && $primary['gid'] === 0) {
        // `init: true` and privilege-dropping entrypoints leave PID 1 as root
        // while the long-running application child uses the effective bind UID.
        $top = runSiteCommand($site, ['docker', 'top', $container, '-eo', 'pid'], 20, true);
        foreach (preg_split('/\R/', trim($top['stdout'])) ?: [] as $line) {
            $candidate = trim($line);
            if (!ctype_digit($candidate)) continue;
            $identity = processNumericIdentity((int) $candidate);
            if ($identity !== null) $processes[] = $identity;
        }
    }
    $effective = effectiveContainerRuntimeIdentity($primary, $processes);
    if ($effective === null) respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE', 'message' => 'Service "' . $service . '" has multiple non-root runtime identities, so bind ownership cannot be translated safely.']);
    return ['container' => $container] + $effective;
}

function analyzeRootlessMigration(Site $site, array $model): array
{
    $root = realpath(siteRootPath($site));
    $identity = siteIdentity($site);
    $subuid = subordinateRange('/etc/subuid', $identity['user']);
    $subgid = subordinateRange('/etc/subgid', $identity['user']);
    if (!$root || !$subuid || !$subgid) respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE', 'message' => 'The site user has no valid subordinate UID/GID ranges.']);
    foreach ((array) ($model['networks'] ?? []) as $network) {
        if (is_array($network) && !empty($network['external'])) respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE', 'message' => 'External networks are not supported by automatic rootless migration.']);
    }
    $sources = [];
    $services = [];
    $file = findComposeFile($root);
    if ($file === null) respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE']);
    foreach ((array) ($model['services'] ?? []) as $name => $service) {
        if (!is_array($service)) continue;
        $binds = [];
        foreach ((array) ($service['volumes'] ?? []) as $volume) {
            if (!is_array($volume)) continue;
            if (($volume['type'] ?? '') !== 'bind') respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE', 'message' => 'Named and external volumes are not supported by automatic rootless migration.']);
            if (!empty($volume['read_only'])) continue;
            $source = realpath((string) ($volume['source'] ?? ''));
            if (!$source || !pathIsContained($source, $root) || is_link((string) $volume['source'])) respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE', 'message' => 'Every writable bind source must be a physical path inside the site root.']);
            $binds[] = $source;
        }
        $runtime = $binds ? rootfulServiceIdentity($site, $file, (string) $name) : ['container' => '', 'uid' => 0, 'gid' => 0];
        if (($runtime['uid'] !== 0 && $runtime['uid'] === $identity['uid']) || ($runtime['gid'] !== 0 && $runtime['gid'] === $identity['gid'])) {
            respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE', 'message' => 'A container runtime UID/GID collides with the site user host identity.']);
        }
        $services[(string) $name] = $runtime + ['binds' => $binds];
        foreach ($binds as $source) {
            $sources[$source]['services'][] = (string) $name;
            $sources[$source]['uids'][$runtime['uid']] = true;
            $sources[$source]['gids'][$runtime['gid']] = true;
        }
    }
    $sourcePaths = array_keys($sources);
    foreach ($sourcePaths as $index => $source) {
        foreach (array_slice($sourcePaths, $index + 1) as $other) {
            if (pathIsContained($source, $other) || pathIsContained($other, $source)) {
                respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE', 'message' => 'Overlapping writable bind sources cannot be translated safely: ' . $source . ' and ' . $other . '.']);
            }
        }
    }
    foreach ($sources as $source => &$definition) {
        $runtimeUids = array_map('intval', array_keys($definition['uids']));
        $runtimeGids = array_map('intval', array_keys($definition['gids']));
        if (count($runtimeUids) > 1 || count($runtimeGids) > 1) respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE', 'message' => 'Services with conflicting runtime identities share bind source ' . $source . '.']);
        $definition['runtimeUid'] = $runtimeUids[0] ?? 0;
        $definition['runtimeGid'] = $runtimeGids[0] ?? 0;
        $mappedUid = rootlessMappedId($definition['runtimeUid'], $identity['uid'], (int) $subuid['start']);
        if ($mappedUid !== $identity['uid'] && !mappedBindAclIsAvailable($site, $source, $mappedUid)) {
            respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE', 'message' => $source . ': the mapped runtime UID already has an ACL entry or the ACL inventory could not be completed safely.']);
        }
        $definition['inventory'] = ownershipInventory($source, array_values(array_unique([0, $identity['uid'], $definition['runtimeUid']])), array_values(array_unique([0, $identity['gid'], $definition['runtimeGid']])));
        if (empty($definition['inventory']['valid'])) respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE', 'message' => $source . ': ' . $definition['inventory']['detail']]);
        unset($definition['uids'], $definition['gids']);
    }
    unset($definition);
    return ['identity' => $identity, 'subuid' => $subuid, 'subgid' => $subgid, 'services' => $services, 'sources' => $sources];
}

function migrationStatus(Site $site, ?array $compose): array
{
    $manifest = migrationManifest($site);
    $expired = is_array($manifest) && time() - (int) ($manifest['updatedAt'] ?? 0) > PANELAVO_ROOTLESS_MIGRATION_TTL;
    $rootful = false;
    if (is_array($compose) && !empty($compose['file']) && is_executable('/usr/bin/docker')) {
        $legacy = runSiteCommand($site, ['docker', 'compose', '-f', $compose['file'], '-p', composeProjectName($site), 'ps', '-q'], 15, true);
        $rootful = $legacy['code'] === 0 && trim($legacy['stdout']) !== '';
    }
    return [
        'legacyRootfulDetected' => $rootful,
        'preparedServices' => $expired ? [] : array_values(array_keys((array) ($manifest['prepared'] ?? []))),
        'allServicesPrepared' => !$expired && !empty($manifest['allPrepared']),
        'preparedAt' => !$expired ? ($manifest['updatedAtIso'] ?? null) : null,
        'expiresAt' => !$expired && isset($manifest['updatedAt']) ? gmdate(DATE_ATOM, (int) $manifest['updatedAt'] + PANELAVO_ROOTLESS_MIGRATION_TTL) : null,
        'recoveryRequired' => is_file(rootlessMigrationPath($site, 'ownership.journal')),
    ];
}

function rootlessServiceImageId(Site $site, string $file, string $service, array $model): ?string
{
    $configured = trim((string) ($model['services'][$service]['image'] ?? ''));
    if ($configured !== '') {
        $inspect = runRootlessDockerCommand($site, ['docker', 'image', 'inspect', '--format', '{{.Id}}', $configured], 30);
        $id = trim($inspect['stdout']);
        return $inspect['code'] === 0 && preg_match('/^sha256:[0-9a-f]{64}$/i', $id) ? $id : null;
    }
    $resolved = runRootlessDockerCommand($site, [
        'docker', 'compose', '-f', $file, '-p', composeProjectName($site),
        'config', '--images', $service,
    ], 30);
    $names = array_values(array_unique(array_filter(preg_split('/\R/', trim($resolved['stdout'])) ?: [], 'strlen')));
    if ($resolved['code'] !== 0 || !$names) return null;
    $matches = [];
    foreach ($names as $name) {
        $inspect = runRootlessDockerCommand($site, ['docker', 'image', 'inspect', '--format', '{{.Id}} {{index .Config.Labels "com.docker.compose.service"}}', $name], 30);
        if ($inspect['code'] !== 0) continue;
        $parts = preg_split('/\s+/', trim($inspect['stdout']), 2) ?: [];
        if (($parts[1] ?? '') === $service && preg_match('/^sha256:[0-9a-f]{64}$/i', (string) ($parts[0] ?? ''))) $matches[$parts[0]] = true;
    }
    return count($matches) === 1 ? (string) array_key_first($matches) : null;
}

function prepareRootlessMigration(Site $site, string $service): array
{
    $root = siteRootPath($site);
    $file = findComposeFile($root);
    if (!$file || !preg_match('/^[A-Za-z0-9._-]{1,100}$/', $service)) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
    $rootless = rootlessCapability($site);
    if (empty($rootless['ready'])) respond(['ok' => false, 'code' => 'TOOL_UNAVAILABLE', 'message' => 'Initialize the site user rootless daemon first.']);
    $model = rootfulComposeModel($site, $file);
    if (!isset($model['services'][$service])) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
    $analysis = analyzeRootlessMigration($site, $model);
    $digest = hash('sha256', json_encode($model, JSON_UNESCAPED_SLASHES) ?: '');
    $manifest = migrationManifest($site) ?? [];
    if (($manifest['configDigest'] ?? $digest) !== $digest
        || (($manifest['subuid'] ?? $analysis['subuid']) !== $analysis['subuid'])
        || (($manifest['subgid'] ?? $analysis['subgid']) !== $analysis['subgid'])
        || (($manifest['expectedPort'] ?? expectedSitePort($site)) !== expectedSitePort($site))) {
        $manifest = [];
    }
    foreach ((array) ($manifest['prepared'] ?? []) as $preparedService => $expectedImage) {
        $imageId = rootlessServiceImageId($site, $file, (string) $preparedService, $model);
        if ($imageId === null || !hash_equals((string) $expectedImage, $imageId)) respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE', 'message' => 'The prepared image for service "' . $preparedService . '" changed or is missing.']);
    }
    foreach ((array) ($analysis['services'] ?? []) as $serviceName => $definition) {
        $previous = (string) ($manifest['services'][$serviceName]['container'] ?? '');
        if ($previous !== '' && !hash_equals($previous, (string) ($definition['container'] ?? ''))) respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE', 'message' => 'A legacy container changed after preparation. Prepare again.']);
    }
    $pull = runRootlessDockerCommand($site, ['docker', 'compose', '-f', $file, '-p', composeProjectName($site), 'pull', '--ignore-buildable', $service], 900);
    if ($pull['code'] !== 0) return ['steps' => [['command' => 'prepare-rootless-migration', 'label' => 'Pull ' . $service, 'display' => 'docker compose pull ' . $service, 'exitCode' => $pull['code'], 'timedOut' => $pull['timedOut'], 'output' => trim($pull['stdout'] . "\n" . $pull['stderr'])]]];
    $build = runRootlessDockerCommand($site, ['docker', 'compose', '-f', $file, '-p', composeProjectName($site), 'build', $service], 900);
    $steps = [
        ['command' => 'prepare-rootless-migration', 'label' => 'Pull ' . $service, 'display' => 'docker compose pull ' . $service, 'exitCode' => 0, 'timedOut' => false, 'output' => trim($pull['stdout'] . "\n" . $pull['stderr'])],
        ['command' => 'prepare-rootless-migration', 'label' => 'Build ' . $service, 'display' => 'docker compose build ' . $service, 'exitCode' => $build['code'], 'timedOut' => $build['timedOut'], 'output' => trim($build['stdout'] . "\n" . $build['stderr'])],
    ];
    if ($build['code'] !== 0) return ['steps' => $steps];
    $imageId = rootlessServiceImageId($site, $file, $service, $model);
    if ($imageId === null) {
        $steps[] = ['command' => 'prepare-rootless-migration', 'label' => 'Verify ' . $service . ' image', 'display' => 'inspect the prepared service image', 'exitCode' => 1, 'timedOut' => false, 'output' => 'No unique prepared image ID was found.'];
        return ['steps' => $steps];
    }
    $manifest = array_replace($manifest, [
        'domain' => (string) $site->getDomainName(), 'file' => $file, 'configDigest' => $digest,
        'services' => $analysis['services'], 'sources' => $analysis['sources'], 'identity' => $analysis['identity'],
        'subuid' => $analysis['subuid'], 'subgid' => $analysis['subgid'], 'expectedPort' => expectedSitePort($site),
        'updatedAt' => time(), 'updatedAtIso' => gmdate(DATE_ATOM),
    ]);
    $manifest['prepared'][$service] = $imageId;
    $manifest['allPrepared'] = count(array_diff(array_keys((array) $model['services']), array_keys((array) $manifest['prepared']))) === 0;
    writeMigrationManifest($site, $manifest);
    return ['steps' => $steps, 'message' => $service . ' is prepared in the rootless image store.'];
}

/**
 * Writes a resolved Compose file into the site user's private runtime folder
 * (/run/user/<uid>/panelavo-compose) as that user; null when it cannot. Root
 * never creates or changes anything in that folder.
 */
function writeRuntimeComposeFile(Site $site, string $name, string $content): ?string
{
    $identity = siteIdentity($site);
    $runtime = '/run/user/' . $identity['uid'];
    if (!is_dir($runtime) || (int) (@fileowner($runtime) ?: -1) !== $identity['uid']) {
        respond(['ok' => false, 'code' => 'TOOL_UNAVAILABLE', 'message' => 'The rootless Docker user runtime directory is unavailable.']);
    }
    $path = $runtime . '/panelavo-compose/' . $name;
    $write = 'umask(077); [$d, $f] = [dirname($argv[1]), $argv[1]];'
        . 'if (!is_dir($d) && !@mkdir($d, 0700)) exit(1);'
        . 'if (is_link($d) || !@chmod($d, 0700)) exit(1);'
        . '$o = @fopen($f, "x"); if (!$o) exit(1);'
        . '$ok = stream_copy_to_stream(STDIN, $o) !== false; fclose($o);'
        . 'if (!$ok || !@chmod($f, 0600)) { @unlink($f); exit(1); }';
    $home = realSiteDirectory($site);
    return $home && runSiteCommand($site, [PHP_BINARY, '-n', '-r', $write, '--', $path], 30, false, [], $home, $content)['code'] === 0 ? $path : null;
}

function writeRootlessComposeConfig(Site $site, array $config): string
{
    $encoded = json_encode($config, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    $path = is_string($encoded) ? writeRuntimeComposeFile($site, 'migration-' . bin2hex(random_bytes(8)) . '.json', $encoded) : null;
    if ($path === null) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
    return $path;
}

function translateMigrationOwnership(Site $site, array $manifest): string
{
    $journal = rootlessMigrationPath($site, 'ownership.journal');
    if (is_file($journal)) respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE', 'message' => 'An ownership recovery journal already exists. Recover it before retrying cutover.']);
    $handle = @fopen($journal, 'xb');
    if (!$handle || !@chmod($journal, 0600)) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
    $identity = $manifest['identity']; $subuid = $manifest['subuid']; $subgid = $manifest['subgid'];
    try {
        foreach ((array) ($manifest['sources'] ?? []) as $source => $definition) {
            foreach (migrationTreeEntries((string) $source) as $path) {
                $stat = @lstat($path);
                if (!is_array($stat)) throw new RuntimeException('A bind path changed during ownership translation.');
                $oldUid = (int) $stat['uid']; $oldGid = (int) $stat['gid'];
                $newUid = $oldUid === (int) $identity['uid'] ? $oldUid : rootlessMappedId($oldUid, (int) $identity['uid'], (int) $subuid['start']);
                $newGid = $oldGid === (int) $identity['gid'] ? $oldGid : rootlessMappedId($oldGid, (int) $identity['gid'], (int) $subgid['start']);
                if ($newUid === $oldUid && $newGid === $oldGid) continue;
                if (fwrite($handle, base64_encode($path) . "\t" . $oldUid . "\t" . $oldGid . "\n") === false) throw new RuntimeException('The ownership journal could not be written.');
                if (($newUid !== $oldUid && !@lchown($path, $newUid)) || ($newGid !== $oldGid && !@lchgrp($path, $newGid))) {
                    throw new RuntimeException('Ownership translation failed for a bind-mounted path.');
                }
            }
        }
    } catch (Throwable $error) {
        fclose($handle);
        restoreMigrationOwnership($site, $manifest);
        throw $error;
    }
    fclose($handle);
    ensureSiteProjectAccess($site);
    if (!changeMappedBindAccess($site, $manifest, true)) {
        restoreMigrationOwnership($site, $manifest);
        throw new RuntimeException('Mapped runtime ACL access could not be applied safely.');
    }
    return $journal;
}

function restoreMigrationOwnership(Site $site, array $manifest): bool
{
    $journal = rootlessMigrationPath($site, 'ownership.journal');
    if (!is_file($journal) || is_link($journal)) return true;
    $lines = @file($journal, FILE_IGNORE_NEW_LINES);
    if (!is_array($lines)) return false;
    $ok = changeMappedBindAccess($site, $manifest, false); $journaled = [];
    foreach (array_reverse($lines) as $line) {
        $parts = explode("\t", $line);
        $path = isset($parts[0]) ? base64_decode($parts[0], true) : false;
        if (!is_string($path) || !isset($parts[1], $parts[2]) || !ctype_digit($parts[1]) || !ctype_digit($parts[2])) { $ok = false; continue; }
        $journaled[$path] = true;
        $contained = false;
        foreach (array_keys((array) ($manifest['sources'] ?? [])) as $source) if ($path === $source || pathIsContained($path, (string) $source)) { $contained = true; break; }
        if (!$contained || is_link($path) || !file_exists($path)) continue;
        if (!@lchown($path, (int) $parts[1]) || !@lchgrp($path, (int) $parts[2])) $ok = false;
    }
    // Files created after translation are not in the journal. Reverse any
    // subordinate owner deterministically; site-user ownership is retained
    // because it is also the valid rootless representation of container root.
    $subuidStart = (int) ($manifest['subuid']['start'] ?? 0); $subuidCount = (int) ($manifest['subuid']['count'] ?? 0);
    $subgidStart = (int) ($manifest['subgid']['start'] ?? 0); $subgidCount = (int) ($manifest['subgid']['count'] ?? 0);
    foreach (array_keys((array) ($manifest['sources'] ?? [])) as $source) {
        foreach (migrationTreeEntries((string) $source) as $path) {
            if (isset($journaled[$path])) continue;
            $stat = @lstat($path); if (!is_array($stat)) { $ok = false; continue; }
            $uid = (int) $stat['uid']; $gid = (int) $stat['gid'];
            if ($uid >= $subuidStart && $uid < $subuidStart + $subuidCount && !@lchown($path, $uid - $subuidStart + 1)) $ok = false;
            if ($gid >= $subgidStart && $gid < $subgidStart + $subgidCount && !@lchgrp($path, $gid - $subgidStart + 1)) $ok = false;
        }
    }
    ensureSiteProjectAccess($site);
    if ($ok) @unlink($journal);
    return $ok;
}

function migrationStep(string $command, string $label, string $display, array $result): array
{
    return ['command' => $command, 'label' => $label, 'display' => $display, 'exitCode' => $result['code'], 'timedOut' => $result['timedOut'] ?? false,
        'output' => trim((string) ($result['stdout'] ?? '') . (!empty($result['stderr']) ? "\n" . $result['stderr'] : ''))];
}

function decodeComposePsRows(string $output): array
{
    $decoded = json_decode(trim($output), true);
    if (is_array($decoded)) return array_is_list($decoded) ? $decoded : [$decoded];
    $rows = [];
    foreach (preg_split('/\R/', trim($output)) ?: [] as $line) {
        $row = json_decode($line, true);
        if (is_array($row)) $rows[] = $row;
    }
    return $rows;
}

function composeMigrationRowsReady(array $rows, int $serviceCount): bool
{
    if (count($rows) !== $serviceCount) return false;
    foreach ($rows as $row) {
        $health = strtolower((string) ($row['Health'] ?? ''));
        if (($row['State'] ?? '') !== 'running' || $health === 'starting' || $health === 'unhealthy') return false;
    }
    return true;
}

function waitForRootlessCompose(Site $site, string $file, int $serviceCount): array
{
    $last = ['code' => 1, 'timedOut' => false, 'stdout' => '', 'stderr' => 'No service-state probe ran.'];
    for ($attempt = 0; $attempt < 45; $attempt++) {
        $last = runRootlessDockerCommand($site, ['docker', 'compose', '-f', $file, '-p', composeProjectName($site), 'ps', '-a', '--format', 'json'], 30);
        $rows = $last['code'] === 0 ? decodeComposePsRows($last['stdout']) : [];
        if ($last['code'] === 0 && composeMigrationRowsReady($rows, $serviceCount)) return $last;
        if (count(array_filter($rows, static fn(array $row): bool => strtolower((string) ($row['Health'] ?? '')) === 'unhealthy')) > 0) break;
        usleep(1000000);
    }
    $last['code'] = 1;
    $last['stderr'] = trim((string) ($last['stderr'] ?? '') . "\nOne or more rootless services did not become running and healthy.");
    return $last;
}

function waitForLoopbackHttp(Site $site, int $port): array
{
    $last = ['code' => 1, 'timedOut' => false, 'stdout' => '', 'stderr' => 'No HTTP readiness probe ran.'];
    for ($attempt = 0; $attempt < 30; $attempt++) {
        $last = runSiteCommand($site, ['curl', '--fail', '--silent', '--show-error', '--max-time', '5', 'http://127.0.0.1:' . $port . '/'], 10, true);
        if ($last['code'] === 0) return $last;
        usleep(1000000);
    }
    return $last;
}

function cutoverRootlessMigration(Site $site): array
{
    $manifest = migrationManifest($site);
    if (!$manifest || empty($manifest['allPrepared']) || time() - (int) ($manifest['updatedAt'] ?? 0) > PANELAVO_ROOTLESS_MIGRATION_TTL) {
        respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE', 'message' => 'Prepare every service again before cutover.']);
    }
    $file = (string) $manifest['file'];
    $model = rootfulComposeModel($site, $file);
    $digest = hash('sha256', json_encode($model, JSON_UNESCAPED_SLASHES) ?: '');
    if (!hash_equals((string) $manifest['configDigest'], $digest)) respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE', 'message' => 'The Compose configuration changed after preparation.']);
    $analysis = analyzeRootlessMigration($site, $model);
    if (($manifest['subuid'] ?? null) !== $analysis['subuid'] || ($manifest['subgid'] ?? null) !== $analysis['subgid']) {
        respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE', 'message' => 'The site user subordinate UID/GID ranges changed after preparation.']);
    }
    if (($manifest['expectedPort'] ?? null) !== expectedSitePort($site)) {
        respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE', 'message' => 'The CloudPanel entry port changed after preparation.']);
    }
    foreach ((array) ($analysis['services'] ?? []) as $service => $definition) {
        $expectedContainer = (string) ($manifest['services'][$service]['container'] ?? '');
        if ($expectedContainer !== (string) ($definition['container'] ?? '')) respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE', 'message' => 'A legacy rootful container changed after preparation.']);
        $expectedImage = (string) ($manifest['prepared'][$service] ?? '');
        $imageId = rootlessServiceImageId($site, $file, (string) $service, $model);
        if ($expectedImage === '' || $imageId === null || !hash_equals($expectedImage, $imageId)) {
            respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE', 'message' => 'A prepared rootless image changed or is missing.']);
        }
    }
    foreach ($analysis['sources'] as $source => $definition) {
        if (json_encode($definition['inventory']) !== json_encode($manifest['sources'][$source]['inventory'] ?? null)) respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE', 'message' => 'Bind-mounted ownership changed after preparation. Prepare again.']);
    }
    $composeCapability = composeCapability($site, siteRootPath($site), $file);
    if (empty($composeCapability['ready']) && empty($composeCapability['daemonAvailable'])) respond(['ok' => false, 'code' => 'TOOL_UNAVAILABLE']);
    $runtimeConfig = $composeCapability['_runtimeConfig'] ?? null;
    if (!is_array($runtimeConfig)) respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE']);
    $runtimeFile = writeRootlessComposeConfig($site, $runtimeConfig);
    $steps = [];
    $rootfulStop = runSiteCommand($site, ['docker', 'compose', '-f', $file, '-p', composeProjectName($site), 'stop'], 300, true);
    $steps[] = migrationStep('cutover-rootless-migration', 'Stop legacy rootful project', 'docker compose stop', $rootfulStop);
    if ($rootfulStop['code'] !== 0) { removeAsSiteUser($site, $runtimeFile); return ['steps' => $steps]; }
    if (!revalidateManifestOwnership($manifest)) {
        $restart = runSiteCommand($site, ['docker', 'compose', '-f', $file, '-p', composeProjectName($site), 'start'], 300, true);
        $steps[] = migrationStep('cutover-rootless-migration', 'Restart legacy rootful project', 'docker compose start', $restart);
        removeAsSiteUser($site, $runtimeFile);
        $steps[] = [
            'command' => 'cutover-rootless-migration', 'label' => 'Revalidate bind ownership',
            'display' => 'rescan stopped bind sources', 'exitCode' => 1, 'timedOut' => false,
            'output' => 'Bind ownership changed or a symlink appeared after preparation. The legacy project was restarted without translating ownership.',
        ];
        return ['steps' => $steps];
    }
    try {
        translateMigrationOwnership($site, $manifest);
        $steps[] = ['command' => 'cutover-rootless-migration', 'label' => 'Translate bind ownership', 'display' => 'journaled UID/GID translation and ACL repair', 'exitCode' => 0, 'timedOut' => false, 'output' => 'Bind ownership was translated and the site-user ACL invariant was reapplied.'];
        foreach ((array) ($manifest['sources'] ?? []) as $source => $definition) {
            $mappedUid = rootlessMappedId((int) ($definition['runtimeUid'] ?? 0), (int) $manifest['identity']['uid'], (int) $manifest['subuid']['start']);
            $mappedGid = rootlessMappedId((int) ($definition['runtimeGid'] ?? 0), (int) $manifest['identity']['gid'], (int) $manifest['subgid']['start']);
            $access = runSiteCommand($site, ['setpriv', '--reuid=' . $mappedUid, '--regid=' . $mappedGid, '--clear-groups', '/usr/bin/test', '-r', (string) $source], 30, true);
            if ($access['code'] === 0) $access = runSiteCommand($site, ['setpriv', '--reuid=' . $mappedUid, '--regid=' . $mappedGid, '--clear-groups', '/usr/bin/test', '-w', (string) $source], 30, true);
            $steps[] = migrationStep('cutover-rootless-migration', 'Verify bind access', 'test read/write access as mapped UID ' . $mappedUid, $access);
            if ($access['code'] !== 0) throw new RuntimeException('Mapped runtime identity cannot read and write bind source ' . $source . '.');
        }
        $up = runRootlessDockerCommand($site, ['docker', 'compose', '-f', $runtimeFile, '-p', composeProjectName($site), 'up', '-d', '--no-build', '--remove-orphans'], 300);
        $steps[] = migrationStep('cutover-rootless-migration', 'Start prepared rootless project', 'docker compose up -d --no-build --remove-orphans', $up);
        $ps = $up['code'] === 0
            ? waitForRootlessCompose($site, $runtimeFile, count((array) $model['services']))
            : ['code' => 1, 'timedOut' => false, 'stdout' => '', 'stderr' => 'Rootless start failed.'];
        $steps[] = migrationStep('cutover-rootless-migration', 'Verify rootless service state', 'docker compose ps -a', $ps);
        $verify = $up['code'] === 0 && $ps['code'] === 0 && !empty($composeCapability['expectedPort'])
            ? waitForLoopbackHttp($site, (int) $composeCapability['expectedPort'])
            : ['code' => 1, 'timedOut' => false, 'stdout' => '', 'stderr' => 'Rootless service-state verification failed.'];
        $steps[] = migrationStep('cutover-rootless-migration', 'Verify website entry port', 'HTTP probe on the CloudPanel loopback port', $verify);
        if ($up['code'] === 0 && $ps['code'] === 0 && $verify['code'] === 0) {
            $cleanup = runSiteCommand($site, ['docker', 'compose', '-f', $file, '-p', composeProjectName($site), 'down', '--remove-orphans', '--rmi', 'local'], 300, true);
            $steps[] = migrationStep('cutover-rootless-migration', 'Remove legacy rootful project', 'docker compose down --remove-orphans --rmi local', $cleanup);
            if ($cleanup['code'] === 0) {
                @unlink(rootlessMigrationPath($site, 'ownership.journal'));
                @unlink(rootlessMigrationPath($site));
            }
            return ['steps' => $steps];
        }
    } catch (Throwable $error) {
        $steps[] = ['command' => 'cutover-rootless-migration', 'label' => 'Translate bind ownership', 'display' => 'journaled UID/GID translation', 'exitCode' => 1, 'timedOut' => false, 'output' => $error->getMessage()];
    } finally {
        removeAsSiteUser($site, $runtimeFile);
    }
    $down = runRootlessDockerCommand($site, ['docker', 'compose', '-f', $file, '-p', composeProjectName($site), 'down', '--remove-orphans'], 300);
    $steps[] = migrationStep('cutover-rootless-migration', 'Remove incomplete rootless project', 'docker compose down --remove-orphans', $down);
    $restored = restoreMigrationOwnership($site, $manifest);
    $steps[] = ['command' => 'cutover-rootless-migration', 'label' => 'Restore original ownership', 'display' => 'restore ownership journal and ACLs', 'exitCode' => $restored ? 0 : 1, 'timedOut' => false, 'output' => $restored ? 'Original ownership and ACL access were restored.' : 'Ownership recovery is incomplete; the recovery blocker remains.'];
    if ($restored) {
        $restart = runSiteCommand($site, ['docker', 'compose', '-f', $file, '-p', composeProjectName($site), 'start'], 300, true);
        $steps[] = migrationStep('cutover-rootless-migration', 'Restart legacy rootful project', 'docker compose start', $restart);
        $rollbackVerify = $restart['code'] === 0 && !empty($manifest['expectedPort'])
            ? waitForLoopbackHttp($site, (int) $manifest['expectedPort'])
            : ['code' => 1, 'timedOut' => false, 'stdout' => '', 'stderr' => 'The legacy project did not restart.'];
        $steps[] = migrationStep('cutover-rootless-migration', 'Verify restored website endpoint', 'HTTP probe on the original loopback port', $rollbackVerify);
    }
    $steps[] = [
        'command' => 'cutover-rootless-migration', 'label' => 'Cutover result',
        'display' => 'rootless cutover with automatic rollback', 'exitCode' => 1, 'timedOut' => false,
        'output' => $restored ? 'Rootless cutover failed; the ownership rollback completed. Review the preceding verification steps.' : 'Rootless cutover and ownership rollback are incomplete. Run migration recovery.',
    ];
    return ['steps' => $steps];
}

function recoverRootlessMigration(Site $site): array
{
    $manifest = migrationManifest($site);
    if (!$manifest) respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE']);
    $restored = restoreMigrationOwnership($site, $manifest);
    $steps = [['command' => 'recover-rootless-migration', 'label' => 'Restore ownership journal', 'display' => 'restore ownership and ACLs', 'exitCode' => $restored ? 0 : 1, 'timedOut' => false, 'output' => $restored ? 'Ownership recovery completed.' : 'Ownership recovery remains incomplete.']];
    if ($restored) {
        $restart = runSiteCommand($site, ['docker', 'compose', '-f', (string) $manifest['file'], '-p', composeProjectName($site), 'start'], 300, true);
        $steps[] = migrationStep('recover-rootless-migration', 'Restart legacy rootful project', 'docker compose start', $restart);
        $verify = $restart['code'] === 0 && !empty($manifest['expectedPort'])
            ? runSiteCommand($site, ['curl', '--fail', '--silent', '--show-error', '--max-time', '10', 'http://127.0.0.1:' . (int) $manifest['expectedPort'] . '/'], 20, true)
            : ['code' => 1, 'timedOut' => false, 'stdout' => '', 'stderr' => 'The legacy project did not restart.'];
        $steps[] = migrationStep('recover-rootless-migration', 'Verify restored website endpoint', 'HTTP probe on the original loopback port', $verify);
    }
    return ['steps' => $steps];
}

function executeFix(Site $site, string $fix, array &$results): void
{
    switch ($fix) {
        case 'align-application-port':
            alignApplicationPort($site, $results);
            return;
        case 'initialize-rootless-runtime':
            // Site-write self-service: per-user daemon bring-up only. No host
            // package installs or subordinate-range changes ever run here.
            initializeRootlessRuntime($site, $fix, $results);
            return;
        case 'initialize-rootless-docker':
            if (!runFixStep($site, $results, $fix, 'Install rootless prerequisites', ['apt-get', 'install', '-y', 'uidmap', 'dbus-user-session', 'slirp4netns'], 900)) return;
            if (!is_executable('/usr/bin/docker') || !is_executable('/usr/bin/dockerd-rootless-setuptool.sh')) {
                if (!runFixStep($site, $results, $fix, 'Install repository prerequisites', ['apt-get', 'install', '-y', 'ca-certificates', 'curl'], 600)) return;
                if (!configureDockerRepository($site, $fix, $results)) return;
                if (!runFixStep($site, $results, $fix, 'Install Docker rootless runtime', ['apt-get', 'install', '-y', 'docker-ce', 'docker-ce-cli', 'containerd.io', 'docker-buildx-plugin', 'docker-compose-plugin', 'docker-ce-rootless-extras'], 900)) return;
            } elseif (!runFixStep($site, $results, $fix, 'Verify Docker rootless packages', ['apt-get', 'install', '-y', 'docker-buildx-plugin', 'docker-compose-plugin', 'docker-ce-rootless-extras'], 900)) return;
            initializeRootlessDocker($site, $fix, $results);
            return;
        case 'install-docker':
            if (!runFixStep($site, $results, $fix, 'Install prerequisites', ['apt-get', 'install', '-y', 'ca-certificates', 'curl'], 600)) return;
            if (!configureDockerRepository($site, $fix, $results)) return;
            if (!runFixStep($site, $results, $fix, 'Install Docker Engine and Compose plugin', ['apt-get', 'install', '-y', 'docker-ce', 'docker-ce-cli', 'containerd.io', 'docker-buildx-plugin', 'docker-compose-plugin', 'docker-ce-rootless-extras', 'uidmap', 'dbus-user-session', 'slirp4netns'], 900)) return;
            if (!runFixStep($site, $results, $fix, 'Enable and start the daemon', ['systemctl', 'enable', '--now', 'docker'], 120)) return;
            runFixStep($site, $results, $fix, 'Verify installation', ['docker', 'compose', 'version'], 60);
            return;
        case 'install-compose-plugin':
            if (!runFixStep($site, $results, $fix, 'Install prerequisites', ['apt-get', 'install', '-y', 'ca-certificates', 'curl'], 600)) return;
            if (!configureDockerRepository($site, $fix, $results)) return;
            if (!runFixStep($site, $results, $fix, 'Install Compose v2 plugin', ['apt-get', 'install', '-y', 'docker-compose-plugin', 'docker-buildx-plugin'], 900)) return;
            runFixStep($site, $results, $fix, 'Verify installation', ['docker', 'compose', 'version'], 60);
            return;
        case 'start-docker':
            if (!runFixStep($site, $results, $fix, 'Enable and start the daemon', ['systemctl', 'enable', '--now', 'docker'], 120)) return;
            runFixStep($site, $results, $fix, 'Verify daemon', ['docker', 'info', '--format', '{{.ServerVersion}}'], 60);
            return;
        case 'install-composer':
            $setup = '/tmp/panelavo-composer-setup.php';
            $signature = '/tmp/panelavo-composer-setup.sig';
            try {
                if (!runFixStep($site, $results, $fix, 'Download installer signature', ['curl', '-fsSL', 'https://composer.github.io/installer.sig', '-o', $signature], 120)) return;
                if (!runFixStep($site, $results, $fix, 'Download Composer installer', ['curl', '-fsSL', 'https://getcomposer.org/installer', '-o', $setup], 120)) return;
                $expected = trim((string) @file_get_contents($signature));
                $actual = is_file($setup) ? hash_file('sha384', $setup) : '';
                $verified = $expected !== '' && $actual !== '' && hash_equals($expected, $actual);
                if (!syntheticFixStep($results, $fix, 'Verify installer signature', 'sha384(installer) == installer.sig', $verified,
                    $verified ? 'The installer matches the published signature.' : 'The downloaded installer does not match the published signature; installation aborted.')) return;
                if (!runFixStep($site, $results, $fix, 'Install Composer', ['php', $setup, '--quiet', '--install-dir=/usr/local/bin', '--filename=composer'], 300)) return;
                runFixStep($site, $results, $fix, 'Verify installation', ['composer', '--version'], 60);
            } finally {
                @unlink($setup);
                @unlink($signature);
            }
            return;
    }
    respond(['ok' => false, 'code' => 'INVALID_ACTION']);
}

// --- Compose port loopback rewrite ------------------------------------------
// Binds a short-syntax published port to 127.0.0.1 without changing the port
// number that the site's reverse proxy targets. Returns the rewritten value,
// or null when the entry is already loopback-bound or in a form Panelavo will
// not rewrite textually (IPv6 host, non-numeric host). The published port is
// never altered — only the host interface it binds to.
function rewriteShortPort(string $value): ?string
{
    $proto = '';
    $core = $value;
    if (($slash = strrpos($value, '/')) !== false) {
        $proto = substr($value, $slash);
        $core = substr($value, 0, $slash);
    }
    if (str_contains($core, '[')) return null; // bracketed IPv6 host — leave to the operator
    $parts = explode(':', $core);
    $loopback = ['127.0.0.1', '::1'];
    if (count($parts) === 3) {
        if (in_array($parts[0], $loopback, true)) return null;
        if ($parts[0] === '' || $parts[0] === '*' || $parts[0] === '0.0.0.0' || $parts[0] === '::'
            || filter_var($parts[0], FILTER_VALIDATE_IP) !== false) {
            $parts[0] = '127.0.0.1';
            return implode(':', $parts) . $proto;
        }
        return null;
    }
    if (count($parts) === 2) {
        return preg_match('/^\d/', $parts[0]) ? '127.0.0.1:' . $core . $proto : null;
    }
    if (count($parts) === 1) {
        return preg_match('/^\d/', $parts[0]) ? '127.0.0.1::' . $core . $proto : null;
    }
    return null;
}

// Line-oriented rewrite that only touches entries inside a `ports:` block, so
// container ports, environment values, and comments are never modified. Short
// list syntax and long-syntax `host_ip:` lines are handled; anything else is
// left untouched and caught by the post-rewrite validation before any change
// is committed.
function rewriteComposePorts(string $text): string
{
    $lines = explode("\n", $text);
    $portsIndent = null;
    $loopback = ['127.0.0.1', '::1'];
    foreach ($lines as $index => $rawLine) {
        $eol = '';
        $line = $rawLine;
        if (str_ends_with($line, "\r")) { $eol = "\r"; $line = substr($line, 0, -1); }
        $indent = strlen($line) - strlen(ltrim($line, ' '));
        $trimmed = trim($line);

        if ($portsIndent !== null && $trimmed !== '' && $indent <= $portsIndent) {
            $portsIndent = null;
        }
        if ($portsIndent === null) {
            if (preg_match('/^(\s*)ports:\s*(#.*)?$/', $line, $m)) $portsIndent = strlen($m[1]);
            continue;
        }
        if ($indent <= $portsIndent) continue;

        if (preg_match('/^(\s*host_ip:\s*)(["\']?)([^"\'#\s]+)\2(\s*(?:#.*)?)$/', $line, $m)) {
            if (!in_array($m[3], $loopback, true)) {
                $lines[$index] = $m[1] . $m[2] . '127.0.0.1' . $m[2] . $m[4] . $eol;
            }
            continue;
        }
        if (preg_match('/^(\s*-\s*)(["\']?)([^"\'#]+?)\2(\s*(?:#.*)?)$/', $line, $m)) {
            $val = trim($m[3]);
            if (preg_match('/^[A-Za-z_]+:\s/', $val)) continue; // long-syntax key line (e.g. "target: 80")
            $rewritten = rewriteShortPort($val);
            if ($rewritten !== null && $rewritten !== $val) {
                $lines[$index] = $m[1] . $m[2] . $rewritten . $m[2] . $m[4] . $eol;
            }
        }
    }
    return implode("\n", $lines);
}

// Changes exactly one literal short-syntax entry mapping. The container port
// and protocol stay intact; only the host-side publication is aligned with
// CloudPanel and restricted to IPv4 loopback. Variables, ranges, flow syntax,
// and duplicate matches are intentionally left for operator instructions.
function rewriteComposeEntryPort(string $text, int $published, int $container, int $expected): ?string
{
    $lines = explode("\n", $text);
    $portsIndent = null;
    $candidates = [];
    foreach ($lines as $index => $rawLine) {
        $eol = '';
        $line = $rawLine;
        if (str_ends_with($line, "\r")) { $eol = "\r"; $line = substr($line, 0, -1); }
        $indent = strlen($line) - strlen(ltrim($line, ' '));
        $trimmed = trim($line);
        if ($portsIndent !== null && $trimmed !== '' && $indent <= $portsIndent) $portsIndent = null;
        if ($portsIndent === null) {
            if (preg_match('/^(\s*)ports:\s*(#.*)?$/', $line, $match)) $portsIndent = strlen($match[1]);
            continue;
        }
        if ($indent <= $portsIndent
            || !preg_match('/^(\s*-\s*)(["\']?)([^"\'#]+?)\2(\s*(?:#.*)?)$/', $line, $match)) continue;
        $value = trim($match[3]);
        $protocol = '';
        if (($slash = strrpos($value, '/')) !== false) {
            $protocol = substr($value, $slash);
            $value = substr($value, 0, $slash);
        }
        if (str_contains($value, '[')) continue;
        $parts = explode(':', $value);
        if (count($parts) === 2) [$host, $source, $target] = ['', $parts[0], $parts[1]];
        elseif (count($parts) === 3) [$host, $source, $target] = $parts;
        else continue;
        if (!ctype_digit($source) || !ctype_digit($target)
            || (int) $source !== $published || (int) $target !== $container) continue;
        $replacement = '127.0.0.1:' . $expected . ':' . $container . $protocol;
        $candidates[] = [$index, $match[1] . $match[2] . $replacement . $match[2] . $match[4] . $eol];
    }
    if (count($candidates) !== 1) return null;
    [$index, $replacement] = $candidates[0];
    $lines[$index] = $replacement;
    return implode("\n", $lines);
}

// Rewrites only one plain numeric PORT assignment while preserving its
// spacing, export prefix, quoting, comments, and every unrelated line.
function rewriteDotenvPort(string $text, int $expected): ?array
{
    $lines = explode("\n", $text);
    $candidates = [];
    foreach ($lines as $index => $rawLine) {
        $eol = '';
        $line = $rawLine;
        if (str_ends_with($line, "\r")) { $eol = "\r"; $line = substr($line, 0, -1); }
        if (!preg_match('/^(\s*(?:export\s+)?PORT\s*=\s*)(["\']?)(\d{1,5})\2(\s*(?:#.*)?)$/', $line, $match)) continue;
        $port = (int) $match[3];
        if ($port < 1 || $port > 65535) return null;
        $candidates[] = [
            'index' => $index,
            'from' => $port,
            'line' => $match[1] . $match[2] . $expected . $match[2] . $match[4] . $eol,
        ];
    }
    if (count($candidates) !== 1) return null;
    $candidate = $candidates[0];
    $lines[$candidate['index']] = $candidate['line'];
    return ['from' => $candidate['from'], 'text' => implode("\n", $lines)];
}

function composeDiffSummary(string $before, string $after): string
{
    $old = explode("\n", $before);
    $new = explode("\n", $after);
    $changes = [];
    foreach ($old as $i => $line) {
        if (($new[$i] ?? null) !== $line) {
            $changes[] = '- ' . trim((string) $line);
            $changes[] = '+ ' . trim((string) ($new[$i] ?? ''));
        }
        if (count($changes) >= 40) { $changes[] = '…'; break; }
    }
    return $changes ? implode("\n", $changes) : '(no line changes)';
}

function portRepairPlanForSite(Site $site): array
{
    $root = siteRootPath($site);
    $files = projectFiles($root, true);
    $composeFile = $files['composeFile'] ?? null;
    $compose = $composeFile !== null ? composeCapability($site, $root, $composeFile) : null;
    $package = projectJson($files, 'package.json');
    $ecosystem = null;
    foreach (['ecosystem.config.js', 'ecosystem.config.cjs', 'ecosystem.config.json'] as $candidate) {
        if (projectFileExists($files, $candidate)) { $ecosystem = $candidate; break; }
    }
    $port = sitePortCapability($site, hostListeningPortInspection($site));
    return portRepairCapability($site, $files, $port, $composeFile, $compose, $package, $ecosystem);
}

function portBackupDirectory(Site $site, bool $create): ?string
{
    $base = PANELAVO_PORT_BACKUP_ROOT;
    $parent = dirname($base);
    if (is_link($parent)) return null;
    if (!is_dir($parent) && (!$create || !@mkdir($parent, 0755, true))) return null;
    $parentReal = realpath($parent);
    $parentStat = @lstat($parent);
    if ($parentReal !== $parent || !is_array($parentStat) || (int) ($parentStat['uid'] ?? -1) !== 0) return null;
    if (is_link($base)) return null;
    if (!is_dir($base) && (!$create || !@mkdir($base, 0700, true))) return null;
    $real = realpath($base);
    $stat = @lstat($base);
    if ($real !== $base || !is_array($stat) || (int) ($stat['uid'] ?? -1) !== 0) return null;
    @chmod($base, 0700);
    $directory = $base . '/' . hash('sha256', strtolower((string) $site->getId() . "\n" . (string) $site->getDomainName()));
    if (is_link($directory)) return null;
    if (!is_dir($directory) && (!$create || !@mkdir($directory, 0700))) return null;
    $real = realpath($directory);
    $stat = @lstat($directory);
    if ($real !== $directory || !is_array($stat) || (int) ($stat['uid'] ?? -1) !== 0) return null;
    @chmod($directory, 0700);
    return $directory;
}

function commitPortSourceRewrite(
    Site $site,
    array &$results,
    string $relative,
    string $path,
    string $staged,
    string $original,
    string $rewritten,
): bool {
    $fix = 'align-application-port';
    // Read again as the site user: the source must still hold what was checked.
    [$current] = readFilesAsSiteUser($site, [$path], 1048576);
    if (!is_string($current) || !hash_equals(hash('sha256', $original), hash('sha256', $current))) {
        removeAsSiteUser($site, $staged);
        return syntheticFixStep($results, $fix, 'Revalidate source file', 'verify ' . $relative, false,
            'The source file changed while the repair was being prepared. Refresh preflight and try again; no change was made.');
    }
    $backupDirectory = portBackupDirectory($site, true);
    if (!$backupDirectory) {
        removeAsSiteUser($site, $staged);
        return syntheticFixStep($results, $fix, 'Create protected backup', 'backup ' . $relative, false,
            'The root-owned backup directory could not be prepared; no change was made.');
    }
    $backup = $backupDirectory . '/' . gmdate('Ymd-His') . '-' . hash('sha256', $relative) . '.bak';
    if (file_exists($backup)) $backup .= '-' . bin2hex(random_bytes(3));
    $backupOk = @file_put_contents($backup, $original, LOCK_EX) !== false
        && hash_file('sha256', $backup) === hash('sha256', $original);
    if (!$backupOk) {
        @unlink($backup);
        removeAsSiteUser($site, $staged);
        return syntheticFixStep($results, $fix, 'Create protected backup', 'backup ' . $relative, false,
            'The source backup could not be verified; no change was made.');
    }
    @chmod($backup, 0600);
    // The site user renames the staged file, written with the source's mode,
    // over the source.
    $committed = siteUserRun($site, ['/usr/bin/mv', '-T', '--', $staged, $path]);
    if (!$committed) {
        @unlink($backup);
        removeAsSiteUser($site, $staged);
    }
    return syntheticFixStep($results, $fix, 'Save aligned port source', 'edit ' . $relative, $committed,
        $committed
            ? 'Updated ' . $relative . ' after validation. A verified root-owned backup was retained. Restart or deploy the website to apply the new source setting.' . "\n" . composeDiffSummary($original, $rewritten)
            : 'The validated source could not be atomically installed; the original file was left unchanged.');
}

// Site-scoped source repair. It never guesses: the preflight plan and this
// execution pass must independently find the same unique literal setting.
// Compose is resolved and safety-scanned before the staged file replaces the
// source; dotenv rewrites preserve every unrelated byte. No service restarts.
// The source is read, staged and replaced as the site user.
function alignApplicationPort(Site $site, array &$results): void
{
    $fix = 'align-application-port';
    $root = siteRootPath($site);
    $plan = portRepairPlanForSite($site);
    if (empty($plan['canApply']) || !in_array($plan['kind'] ?? null, ['compose', 'dotenv'], true)) {
        syntheticFixStep($results, $fix, 'Revalidate port repair', 'inspect detected port sources', false,
            (string) ($plan['detail'] ?? 'No unambiguous source setting is available.'));
        return;
    }
    $relative = (string) $plan['file'];
    $path = $root . '/' . $relative;
    $sourceStat = @lstat($path);
    if (!pathIsContained($path, $root) || !is_array($sourceStat) || ($sourceStat['mode'] & 0170000) !== 0100000) {
        syntheticFixStep($results, $fix, 'Revalidate source file', 'verify ' . $relative, false, 'The planned source file is unavailable or unsafe; no change was made.');
        return;
    }
    if ((int) $sourceStat['uid'] !== siteIdentity($site)['uid']) {
        syntheticFixStep($results, $fix, 'Revalidate source file', 'verify ' . $relative, false, 'The planned source file belongs to another user, so the site user cannot replace it; no change was made.');
        return;
    }
    [$original] = readFilesAsSiteUser($site, [$path], 1048576);
    if (!is_string($original)) {
        syntheticFixStep($results, $fix, 'Revalidate source file', 'verify ' . $relative, false, 'The planned source file is unavailable or unsafe; no change was made.');
        return;
    }
    $mode = (int) $sourceStat['mode'] & 0777;
    $expected = (int) $plan['expectedPort'];
    $directoryRelative = dirname($relative) === '.' ? '' : dirname($relative) . '/';
    $stagedRelative = $directoryRelative . '.panelavo-port-check-' . bin2hex(random_bytes(6)) . (($plan['kind'] ?? '') === 'compose' ? '.yaml' : '.env');
    $staged = $root . '/' . $stagedRelative;

    if ($plan['kind'] === 'compose') {
        $rewritten = rewriteComposeEntryPort(
            rewriteComposePorts($original),
            (int) $plan['detectedPort'],
            (int) $plan['containerPort'],
            $expected,
        );
        if (!is_string($rewritten) || $rewritten === $original || !writeFileAsSiteUser($site, $staged, $rewritten, $mode)) {
            removeAsSiteUser($site, $staged);
            syntheticFixStep($results, $fix, 'Stage Compose port repair', 'rewrite ' . $relative, false, 'The unique Compose mapping could not be reproduced; no change was made.');
            return;
        }
        $config = runRootlessDockerCommand($site, ['docker', 'compose', '-f', $stagedRelative, '-p', composeProjectName($site), 'config', '--format', 'json'], 60, $root);
        $parsed = $config['code'] === 0 ? json_decode($config['stdout'], true) : null;
        $routing = is_array($parsed) ? composePortRouting($expected, $parsed) : [];
        $socketAccess = is_array($parsed) ? rootlessSocketAccess($site, $root, $relative, $parsed, rootlessCapability($site)) : null;
        $safety = is_array($parsed) ? composeSafetyScan($parsed, $root, $socketAccess) : ['safe' => false];
        $valid = $config['code'] === 0 && !empty($routing['portMatches']) && !empty($safety['safe']);
        syntheticFixStep($results, $fix, 'Validate aligned Compose', 'docker compose config and host-safety scan', $valid,
            $valid ? 'The staged source resolves to the CloudPanel port on loopback and passes the host-safety policy.' : 'The staged Compose source did not resolve to one safe matching loopback entry. No change was made.');
        if (!$valid) { removeAsSiteUser($site, $staged); return; }
        commitPortSourceRewrite($site, $results, $relative, $path, $staged, $original, $rewritten);
        return;
    }

    $dotenv = rewriteDotenvPort($original, $expected);
    $rewritten = is_array($dotenv) ? (string) $dotenv['text'] : '';
    $valid = $rewritten !== '' && (parseEnvContent($rewritten)['PORT'] ?? null) === (string) $expected;
    if (!$valid || !writeFileAsSiteUser($site, $staged, $rewritten, $mode)) {
        removeAsSiteUser($site, $staged);
        syntheticFixStep($results, $fix, 'Stage .env port repair', 'rewrite .env PORT', false, 'The unique .env PORT assignment could not be reproduced; no change was made.');
        return;
    }
    syntheticFixStep($results, $fix, 'Validate aligned .env', 'parse .env PORT', true, 'The staged .env contains exactly one numeric PORT matching CloudPanel.');
    commitPortSourceRewrite($site, $results, $relative, $path, $staged, $original, $rewritten);
}

function readMeminfo(): array
{
    $values = [];
    foreach (preg_split('/\R/', (string) @file_get_contents('/proc/meminfo')) ?: [] as $line) {
        if (preg_match('/^(\w+):\s+(\d+)\s*kB/', $line, $m)) $values[$m[1]] = (int) $m[2] * 1024;
    }
    return $values;
}

// One shared ~500 ms sampling window measures the machine total AND each
// user's share the same way (utime+stime tick deltas from /proc), so the
// header percentage and the per-user rows are the same quantity and add up.
// ps's %cpu is a per-process LIFETIME average, which made idle machines show
// busy users — never use it for "current" CPU.
//
// Each scan stores its tick readings (root-owned, in /var/lib/panelavo), so the
// next scan within five minutes measures the window since then (an average over
// the page's one-minute refresh) instead of sleeping 500 ms for a second pass.
//
// A process that started inside the window counts all its ticks (PHP-FPM
// `ondemand` workers live only seconds). Processes that started and exited
// between two readings cannot be traced to anyone: `untrackedPercent` is the
// process CPU the machine counters saw that no live process accounts for
// (busy time minus steal, irq and softirq, minus every counted process), and
// `stealAndInterruptsPercent` that steal, irq and softirq time, so the parts add
// up to the machine's busy time.
function sampleCpuStateFile(): string
{
    return '/var/lib/panelavo/resource-cpu.json';
}

function sampleCpu(): array
{
    $readStat = function (): ?array {
        $line = strtok((string) @file_get_contents('/proc/stat'), "\n");
        if (!$line || !preg_match('/^cpu\s+(.+)$/', $line, $m)) return null;
        $parts = array_map('intval', preg_split('/\s+/', trim($m[1])));
        $idle = ($parts[3] ?? 0) + ($parts[4] ?? 0);
        // irq, softirq and steal: busy time that belongs to no process.
        return [array_sum($parts), $idle, ($parts[5] ?? 0) + ($parts[6] ?? 0) + ($parts[7] ?? 0)];
    };
    $readProcs = function (): array {
        $ticks = [];
        foreach (glob('/proc/[0-9]*/stat') ?: [] as $file) {
            $stat = @file_get_contents($file);
            if ($stat === false) continue;
            $close = strrpos($stat, ')');
            if ($close === false) continue;
            $fields = preg_split('/\s+/', trim(substr($stat, $close + 1)));
            $uid = @fileowner(dirname($file));
            if ($uid === false) continue;
            // Fields after the closing paren: state=0 … utime=11, stime=12, starttime=19.
            $ticks[(int) basename(dirname($file))] =
                [(int) $uid, (int) ($fields[11] ?? 0) + (int) ($fields[12] ?? 0), (int) ($fields[19] ?? 0)];
        }
        return $ticks;
    };

    $previous = @json_decode((string) @file_get_contents(sampleCpuStateFile()), true);
    $now = microtime(true);
    if (
        is_array($previous)
        && is_numeric($previous['at'] ?? null)
        && $now - (float) $previous['at'] >= 5
        && $now - (float) $previous['at'] <= 300
        && is_array($previous['stat'] ?? null)
        && is_array($previous['procs'] ?? null)
    ) {
        $statA = array_map('intval', $previous['stat']);
        $procA = [];
        foreach ($previous['procs'] as $pid => $entry) {
            // Readings stored before v0.1.341 have no start time.
            if (is_array($entry) && in_array(count($entry), [2, 3], true))
                $procA[(int) $pid] = [(int) $entry[0], (int) $entry[1], isset($entry[2]) ? (int) $entry[2] : null];
        }
        $t0 = (float) $previous['at'];
    } else {
        $statA = $readStat();
        $procA = $readProcs();
        $t0 = microtime(true);
        usleep(500000);
    }
    $statB = $readStat();
    $procB = $readProcs();
    $t1 = microtime(true);
    $elapsed = max(0.05, $t1 - $t0);
    if ($statB) {
        $directory = dirname(sampleCpuStateFile());
        if (!is_dir($directory)) @mkdir($directory, 0711, true);
        $temporary = sampleCpuStateFile() . '.' . bin2hex(random_bytes(6)) . '.tmp';
        if (@file_put_contents($temporary, json_encode(['at' => $t1, 'stat' => $statB, 'procs' => $procB]), LOCK_EX) !== false) {
            @chmod($temporary, 0600);
            @rename($temporary, sampleCpuStateFile());
        }
    }

    $usedPercent = 0.0;
    if ($statA && $statB && $statB[0] > $statA[0]) {
        $total = $statB[0] - $statA[0];
        $idle = $statB[1] - $statA[1];
        $usedPercent = round(max(0, min(100, (1 - $idle / max(1, $total)) * 100)), 1);
    }

    $hertz = (int) trim((string) shell_exec('getconf CLK_TCK 2>/dev/null'));
    if ($hertz <= 0) $hertz = 100;
    // Process start times are in ticks since boot; the window start in the same unit.
    $bootTime = preg_match('/^btime\s+(\d+)$/m', (string) @file_get_contents('/proc/stat'), $btime) ? (int) $btime[1] : 0;
    $windowStart = $bootTime > 0 ? ($t0 - $bootTime) * $hertz : null;
    $byUid = [];
    $byPid = [];
    $countedTicks = 0;
    foreach ($procB as $pid => [$uid, $t, $started]) {
        $previous = $procA[$pid] ?? null;
        // The same process in both readings: the same owner and, when known, start time.
        $same = $previous !== null && $previous[0] === $uid && ($previous[2] === null || $previous[2] === $started);
        if ($same) $delta = $t - $previous[1];
        // New since the first reading (or a reused PID): every tick it used is in the window.
        elseif ($windowStart !== null && $started >= $windowStart) $delta = $t;
        else continue;
        if ($delta <= 0) continue;
        // Unrounded: the website, user and remainder totals are rounded once.
        $byPid[$pid] = $delta / $hertz / $elapsed * 100;
        $byUid[$uid] = ($byUid[$uid] ?? 0) + $delta;
        $countedTicks += $delta;
    }
    $untrackedPercent = null;
    $stealAndInterruptsPercent = null;
    if ($statA && $statB && isset($statA[2], $statB[2]) && $statB[0] > $statA[0]) {
        $nonProcessTicks = max(0, $statB[2] - $statA[2]);
        $processTicks = ($statB[0] - $statA[0]) - ($statB[1] - $statA[1]) - $nonProcessTicks;
        $untrackedPercent = round(max(0, $processTicks - $countedTicks) / $hertz / $elapsed * 100, 1);
        $stealAndInterruptsPercent = round($nonProcessTicks / $hertz / $elapsed * 100, 1);
    }
    $byUser = [];
    foreach ($byUid as $uid => $ticksDelta) {
        $name = function_exists('posix_getpwuid')
            ? ((posix_getpwuid($uid)['name'] ?? null) ?: (string) $uid)
            : (string) $uid;
        // Single-core units (100 = one full core), matching capacity cores×100.
        $byUser[$name] = round($ticksDelta / $hertz / $elapsed * 100, 1);
    }
    return ['usedPercent' => $usedPercent, 'byUser' => $byUser, 'byPid' => $byPid, 'untrackedPercent' => $untrackedPercent, 'stealAndInterruptsPercent' => $stealAndInterruptsPercent];
}

function resourceCommand(array $args, int $seconds = 3): array
{
    $command = array_merge(['/usr/bin/timeout', '--signal=KILL', (string) $seconds], $args);
    $process = @proc_open($command, [0 => ['pipe', 'r'], 1 => ['pipe', 'w'], 2 => ['pipe', 'w']], $pipes);
    if (!is_resource($process)) return ['code' => -1, 'stdout' => '', 'stderr' => ''];
    fclose($pipes[0]);
    $stdout = stream_get_contents($pipes[1]); fclose($pipes[1]);
    $stderr = stream_get_contents($pipes[2]); fclose($pipes[2]);
    return ['code' => proc_close($process), 'stdout' => $stdout ?: '', 'stderr' => $stderr ?: ''];
}

function resourceFilesystemUsage(): array
{
    $df = is_executable('/usr/bin/df') ? '/usr/bin/df' : '/bin/df';
    $result = resourceCommand([$df, '-B1', '--output=size,used,avail,target', '/'], 3);
    $lines = array_values(array_filter(preg_split('/\R/', trim($result['stdout'])) ?: []));
    $line = $lines ? end($lines) : '';
    if (is_string($line) && preg_match('/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/', $line, $match)) {
        $total = (int) $match[1];
        $used = (int) $match[2];
        $available = (int) $match[3];
        return [
            'totalBytes' => $total,
            'usedBytes' => $used,
            'availableBytes' => $available,
            'reservedBytes' => max(0, $total - $used - $available),
            'mount' => trim($match[4]),
        ];
    }
    $total = (int) disk_total_space('/');
    $available = (int) disk_free_space('/');
    return [
        'totalBytes' => $total,
        'usedBytes' => max(0, $total - $available),
        'availableBytes' => $available,
        'reservedBytes' => 0,
        'mount' => '/',
    ];
}

// --- Database gateway --------------------------------------------------------
// CloudPanel remains authoritative for databases and database users. Panelavo
// stores only the public endpoint mapping under a root-owned directory. Each
// endpoint receives a dedicated CloudPanel user whose grants cover one schema;
// the main MySQL listener never needs to be public.

function databaseGatewayState(): array
{
    $fallback = [
        'version' => 1,
        'enabled' => false,
        'suffix' => '',
        'publicPortStart' => 43000,
        'proxyPortStart' => 44000,
        'slots' => 256,
        'tlsTrust' => 'panelavo-ca',
        'endpoints' => [],
    ];
    $value = json_decode((string) @file_get_contents(PANELAVO_DATABASE_GATEWAY_STATE), true);
    if (!is_array($value)) return $fallback;
    $value = array_replace($fallback, $value);
    $value['endpoints'] = is_array($value['endpoints'] ?? null) ? $value['endpoints'] : [];
    return $value;
}

function saveDatabaseGatewayState(array $state): void
{
    if (!is_dir(PANELAVO_DATABASE_GATEWAY_ROOT)
        && !mkdir(PANELAVO_DATABASE_GATEWAY_ROOT, 0700, true)) {
        throw new RuntimeException('The database gateway state directory could not be created.');
    }
    $temporary = PANELAVO_DATABASE_GATEWAY_STATE . '.tmp-' . bin2hex(random_bytes(6));
    $encoded = json_encode($state, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR);
    if (file_put_contents($temporary, $encoded) === false) throw new RuntimeException('The database gateway state could not be written.');
    chmod($temporary, 0600);
    if (!rename($temporary, PANELAVO_DATABASE_GATEWAY_STATE)) {
        @unlink($temporary);
        throw new RuntimeException('The database gateway state could not be activated.');
    }
}

function databaseGatewayReady(array $state): bool
{
    if (($state['enabled'] ?? false) !== true) return false;
    if (!preg_match('/^(?=.{1,253}$)(?!-)[a-z0-9-]{1,63}(?<!-)(?:\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/', (string) ($state['suffix'] ?? ''))) return false;
    if (!is_readable(PANELAVO_DATABASE_GATEWAY_ADMIN)) return false;
    if (!is_executable('/usr/bin/proxysql') || !is_executable('/usr/sbin/nginx')) return false;
    foreach (['proxysql-ca.pem', 'proxysql-cert.pem', 'proxysql-key.pem'] as $file) {
        if (!is_readable(PANELAVO_DATABASE_GATEWAY_ROOT . '/proxysql/' . $file)) return false;
    }
    return true;
}

function databaseGatewayServiceReady(): bool
{
    foreach (['panelavo-database-gateway.service', 'nginx.service'] as $service) {
        $result = resourceCommand(['/usr/bin/systemctl', 'is-active', '--quiet', $service], 5);
        if ($result['code'] !== 0) return false;
    }
    try {
        $pdo = databaseGatewayAdmin();
        $status = $pdo->query('SELECT status FROM runtime_mysql_servers WHERE hostgroup_id=10 AND hostname=\'127.0.0.1\' AND port=3306 LIMIT 1')?->fetchColumn();
        return is_string($status) && strtoupper($status) === 'ONLINE';
    } catch (Throwable) {
        return false;
    }
}

function databaseGatewayDatabase(Site $site, string $name)
{
    foreach ($site->getDatabases()->toArray() as $database) {
        if ((string) $database->getName() === $name) return $database;
    }
    return null;
}

function databaseGatewayUser($database, string $username)
{
    foreach ($database->getUsers()->toArray() as $candidate) {
        if ((string) $candidate->getUserName() === $username) return $candidate;
    }
    return null;
}

function databaseGatewayCidr(string $value): ?string
{
    $value = trim($value);
    $parts = explode('/', $value, 2);
    $ip = $parts[0] ?? '';
    if (filter_var($ip, FILTER_VALIDATE_IP, FILTER_FLAG_IPV4)) {
        $prefix = isset($parts[1]) ? filter_var($parts[1], FILTER_VALIDATE_INT, ['options' => ['min_range' => 0, 'max_range' => 32]]) : 32;
    } elseif (filter_var($ip, FILTER_VALIDATE_IP, FILTER_FLAG_IPV6)) {
        $prefix = isset($parts[1]) ? filter_var($parts[1], FILTER_VALIDATE_INT, ['options' => ['min_range' => 0, 'max_range' => 128]]) : 128;
    } else return null;
    if ($prefix === false) return null;
    return strtolower($ip) . '/' . $prefix;
}

function databaseGatewayAllowlist($input, string $mode): array
{
    if (!is_array($input) || count($input) > 32) invalidBrokerRequest();
    $values = [];
    foreach ($input as $value) {
        if (!is_string($value)) invalidBrokerRequest();
        $cidr = databaseGatewayCidr($value);
        if ($cidr === null) invalidBrokerRequest();
        $values[] = $cidr;
    }
    $values = array_values(array_unique($values));
    if ($mode === 'allowlist' && !$values) invalidBrokerRequest();
    if ($mode === 'internet' && $values) invalidBrokerRequest();
    return $values;
}

function databaseGatewayLabel($input): string
{
    $label = strtolower(trim((string) $input));
    if (!preg_match('/^(?!-)[a-z0-9-]{3,40}(?<!-)$/', $label)) invalidBrokerRequest();
    return $label;
}

function databaseGatewayHostname(array $state, string $label): string
{
    return 'db-' . $label . '.' . strtolower((string) $state['suffix']);
}

function databaseGatewayAdmin(): PDO
{
    $raw = trim((string) @file_get_contents(PANELAVO_DATABASE_GATEWAY_ADMIN));
    [$username, $password] = array_pad(explode(':', $raw, 2), 2, '');
    if (!preg_match('/^[A-Za-z0-9_-]{8,64}$/', $username) || strlen($password) < 24) {
        throw new RuntimeException('The database gateway administrator credential is invalid.');
    }
    return new PDO('mysql:host=127.0.0.1;port=16032;dbname=main', $username, $password, [
        PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_TIMEOUT => 5,
        PDO::ATTR_EMULATE_PREPARES => true,
    ]);
}

function databaseGatewayPasswordHash(string $password): string
{
    return '*' . strtoupper(sha1(sha1($password, true)));
}

function databaseGatewayRuleIds(int $slot): array
{
    return [200000 + $slot * 2, 200001 + $slot * 2];
}

function configureDatabaseGatewayProxy(array $endpoint, string $password): void
{
    $pdo = databaseGatewayAdmin();
    $username = (string) $endpoint['username'];
    $database = (string) $endpoint['databaseName'];
    $proxyPort = (int) $endpoint['proxyPort'];
    $slot = (int) $endpoint['slot'];
    [$allowRule, $denyRule] = databaseGatewayRuleIds($slot);
    $qUser = $pdo->quote($username);
    $qDatabase = $pdo->quote($database);
    $qPassword = $pdo->quote(databaseGatewayPasswordHash($password));
    $comment = $pdo->quote('panelavo database endpoint ' . (string) $endpoint['hostname']);
    // Reconciliation calls this for every endpoint every five minutes. When the
    // running user and both rules already match, skip the rewrite and the
    // SAVE ... TO DISK it would cost.
    // A failed check only means the full rewrite below runs.
    try {
        $current = $pdo->query('SELECT COUNT(*) FROM runtime_mysql_users WHERE username = ' . $qUser
            . ' AND password = ' . $qPassword . ' AND default_schema = ' . $qDatabase
            . ' AND active = 1 AND use_ssl = 1 AND default_hostgroup = 10 AND schema_locked = 1')->fetchColumn();
        $rules = $pdo->query('SELECT COUNT(*) FROM runtime_mysql_query_rules WHERE active = 1 AND username = ' . $qUser
            . ' AND ((rule_id = ' . $allowRule . ' AND proxy_port = ' . $proxyPort . ' AND destination_hostgroup = 10)'
            . ' OR (rule_id = ' . $denyRule . ' AND proxy_port IS NULL AND error_msg IS NOT NULL))')->fetchColumn();
        if ((int) $current > 0 && (int) $rules === 2) return;
    } catch (Throwable) {
    }
    $pdo->exec('DELETE FROM mysql_users WHERE username = ' . $qUser);
    $pdo->exec("INSERT INTO mysql_users (username,password,active,use_ssl,default_hostgroup,default_schema,schema_locked,transaction_persistent,fast_forward,backend,frontend,max_connections,attributes,comment) VALUES ({$qUser},{$qPassword},1,1,10,{$qDatabase},1,1,0,1,1,20,'',{$comment})");
    $pdo->exec('DELETE FROM mysql_query_rules WHERE rule_id IN (' . $allowRule . ',' . $denyRule . ') OR comment = ' . $comment);
    $pdo->exec("INSERT INTO mysql_query_rules (rule_id,active,username,proxy_port,match_digest,destination_hostgroup,apply,comment) VALUES ({$allowRule},1,{$qUser},{$proxyPort},'.*',10,1,{$comment})");
    $pdo->exec("INSERT INTO mysql_query_rules (rule_id,active,username,match_digest,error_msg,apply,comment) VALUES ({$denyRule},1,{$qUser},'.*','This database credential is not valid on that endpoint.',1,{$comment})");
    $pdo->exec('LOAD MYSQL USERS TO RUNTIME');
    $pdo->exec('SAVE MYSQL USERS TO DISK');
    $pdo->exec('LOAD MYSQL QUERY RULES TO RUNTIME');
    $pdo->exec('SAVE MYSQL QUERY RULES TO DISK');
}

function removeDatabaseGatewayProxy(array $endpoint): void
{
    $pdo = databaseGatewayAdmin();
    $qUser = $pdo->quote((string) $endpoint['username']);
    [$allowRule, $denyRule] = databaseGatewayRuleIds((int) $endpoint['slot']);
    try {
        $rows = $pdo->query('SELECT SessionID FROM stats_mysql_processlist WHERE user = ' . $qUser)?->fetchAll(PDO::FETCH_COLUMN) ?: [];
        foreach ($rows as $sessionId) if (is_numeric($sessionId)) {
            try { $pdo->exec('KILL CONNECTION ' . (int) $sessionId); } catch (Throwable) {}
        }
    } catch (Throwable) {}
    $pdo->exec('DELETE FROM mysql_users WHERE username = ' . $qUser);
    $pdo->exec('DELETE FROM mysql_query_rules WHERE rule_id IN (' . $allowRule . ',' . $denyRule . ')');
    $pdo->exec('LOAD MYSQL USERS TO RUNTIME');
    $pdo->exec('SAVE MYSQL USERS TO DISK');
    $pdo->exec('LOAD MYSQL QUERY RULES TO RUNTIME');
    $pdo->exec('SAVE MYSQL QUERY RULES TO DISK');
}

function writeDatabaseGatewayStream(array $endpoint, bool $enabled): void
{
    if (!is_dir(PANELAVO_DATABASE_GATEWAY_STREAMS)
        && !mkdir(PANELAVO_DATABASE_GATEWAY_STREAMS, 0755, true)) {
        throw new RuntimeException('The Nginx database gateway directory could not be created.');
    }
    $slot = (int) $endpoint['slot'];
    $path = PANELAVO_DATABASE_GATEWAY_STREAMS . '/database-' . $slot . '.conf';
    if (is_link($path)) throw new RuntimeException('The database endpoint configuration is unsafe.');
    $previous = is_file($path) ? (string) file_get_contents($path) : null;
    if ($enabled) {
        $publicPort = (int) $endpoint['port'];
        $proxyPort = (int) $endpoint['proxyPort'];
        $access = '';
        if (($endpoint['accessMode'] ?? '') === 'allowlist') {
            foreach ((array) ($endpoint['allowlist'] ?? []) as $cidr) $access .= '        allow ' . $cidr . ";\n";
            $access .= "        deny all;\n";
        }
        $content = "# Managed by Panelavo. Do not edit.\n"
            . "server {\n"
            . "        listen {$publicPort};\n"
            . "        listen [::]:{$publicPort};\n"
            . "        proxy_connect_timeout 10s;\n"
            . "        proxy_timeout 10m;\n"
            . "        proxy_protocol on;\n"
            . "        proxy_pass 127.0.0.1:{$proxyPort};\n"
            . "        limit_conn panelavo_database_per_ip 20;\n"
            . "        access_log /var/log/nginx/panelavo-database-gateway.log panelavo_database;\n"
            . $access
            . "}\n";
        // Reconciliation rewrites every endpoint every five minutes: an
        // unchanged file needs no Nginx test or reload.
        if ($previous === $content) return;
        $temporary = $path . '.tmp-' . bin2hex(random_bytes(4));
        if (file_put_contents($temporary, $content) === false || !rename($temporary, $path)) {
            @unlink($temporary);
            throw new RuntimeException('The database endpoint configuration could not be written.');
        }
        chmod($path, 0644);
    } else {
        if ($previous === null) return;
        @unlink($path);
    }
    $test = resourceCommand(['/usr/sbin/nginx', '-t'], 15);
    if ($test['code'] !== 0) {
        if ($previous === null) @unlink($path); else file_put_contents($path, $previous);
        throw new RuntimeException('Nginx rejected the database endpoint configuration.');
    }
    $reload = resourceCommand(['/usr/bin/systemctl', 'reload', 'nginx'], 15);
    if ($reload['code'] !== 0) {
        if ($previous === null) @unlink($path); else file_put_contents($path, $previous);
        resourceCommand(['/usr/bin/systemctl', 'reload', 'nginx'], 15);
        throw new RuntimeException('Nginx could not activate the database endpoint configuration.');
    }
}

function publicDatabaseGatewayEndpoint(array $state, ?array $endpoint, bool $serviceReady): array
{
    if (!$endpoint) return ['status' => 'private'];
    $ready = ($endpoint['status'] ?? '') === 'public'
        && $serviceReady
        && is_file(PANELAVO_DATABASE_GATEWAY_STREAMS . '/database-' . (int) $endpoint['slot'] . '.conf');
    return [
        'status' => $ready ? 'public' : (($endpoint['status'] ?? '') === 'provisioning' ? 'provisioning' : 'degraded'),
        'hostname' => (string) ($endpoint['hostname'] ?? ''),
        'port' => (int) ($endpoint['port'] ?? 0),
        'username' => (string) ($endpoint['username'] ?? ''),
        'permissions' => (string) ($endpoint['permissions'] ?? 'ro'),
        'accessMode' => (string) ($endpoint['accessMode'] ?? 'allowlist'),
        'allowlist' => array_values((array) ($endpoint['allowlist'] ?? [])),
        'tlsTrust' => (string) ($state['tlsTrust'] ?? 'panelavo-ca'),
        'createdAt' => (string) ($endpoint['createdAt'] ?? ''),
        'verifiedAt' => (string) ($endpoint['verifiedAt'] ?? ''),
        ...(!$ready ? ['message' => 'The endpoint is fail-closed until its gateway configuration is healthy.'] : []),
    ];
}

function databaseGatewaySection(Site $site): array
{
    $state = databaseGatewayState();
    $serviceReady = databaseGatewayReady($state) && databaseGatewayServiceReady();
    $items = [];
    $sizes = siteDatabaseSizes($site->getDatabases()->toArray());
    foreach ($site->getDatabases()->toArray() as $database) {
        $key = (string) $database->getId();
        $endpoint = is_array($state['endpoints'][$key] ?? null) ? $state['endpoints'][$key] : null;
        $remoteUsername = (string) ($endpoint['username'] ?? '');
        $items[] = [
            'id' => $key,
            'name' => $database->getName(),
            'users' => array_values(array_map(
                static fn($candidate) => (string) $candidate->getUserName(),
                array_filter($database->getUsers()->toArray(), static fn($candidate) => (string) $candidate->getUserName() !== $remoteUsername),
            )),
            'createdAt' => $database->getCreatedAt()?->format(DATE_ATOM),
            'exposure' => publicDatabaseGatewayEndpoint($state, $endpoint, $serviceReady),
        ] + ($sizes[(string) $database->getName()] ?? []);
    }
    return [
        'items' => $items,
        'gateway' => [
            'ready' => $serviceReady,
            'suffix' => (string) ($state['suffix'] ?? ''),
            'tlsTrust' => (string) ($state['tlsTrust'] ?? 'panelavo-ca'),
            'caAvailable' => is_readable(PANELAVO_DATABASE_GATEWAY_ROOT . '/proxysql/proxysql-ca.pem'),
            'capacity' => (int) ($state['slots'] ?? 0),
            'active' => count((array) ($state['endpoints'] ?? [])),
        ],
    ];
}

/**
 * Size in bytes and table count of each database, from information_schema on
 * its database server (InnoDB sizes are estimates). Databases on a server
 * that cannot be reached are left out.
 */
function siteDatabaseSizes(array $databases): array
{
    $servers = [];
    foreach ($databases as $database) {
        $server = $database->getDatabaseServer();
        if ($server === null) continue;
        $servers[spl_object_id($server)]['server'] = $server;
        $servers[spl_object_id($server)]['names'][] = (string) $database->getName();
    }
    $sizes = [];
    foreach ($servers as $entry) {
        $names = $entry['names'];
        try {
            $rows = (new DatabaseConnection($entry['server']))->connect(5)->executeQuery(
                'SELECT table_schema, COUNT(*), COALESCE(SUM(data_length + index_length), 0) FROM information_schema.tables WHERE table_schema IN ('
                    . implode(', ', array_fill(0, count($names), '?')) . ') GROUP BY table_schema',
                $names,
            )->fetchAllNumeric();
        } catch (Throwable) {
            continue; // Sizes are informational; the list shows without them.
        }
        foreach ($names as $name) $sizes[$name] = ['bytes' => 0, 'tables' => 0];
        foreach ($rows as [$schema, $tables, $bytes]) {
            if (isset($sizes[(string) $schema])) $sizes[(string) $schema] = ['bytes' => (int) $bytes, 'tables' => (int) $tables];
        }
    }
    return $sizes;
}

/**
 * Gives one of a site database's users a new random password and returns it
 * once. The gateway's own endpoint user is rotated with its endpoint instead.
 */
function rotateDatabaseUserPassword($manager, Site $site, array $operation): array
{
    $name = brokerString($operation, 'name', 2, 50, '/^[A-Za-z][A-Za-z0-9-]+$/');
    $userName = brokerString($operation, 'user', 1, 64, '/^[A-Za-z0-9._-]+$/');
    $database = databaseGatewayDatabase($site, $name);
    if (!$database) throw new RuntimeException('That database does not belong to this website.');
    $endpointUser = (string) (databaseGatewayState()['endpoints'][(string) $database->getId()]['username'] ?? '');
    $account = null;
    foreach ($database->getUsers()->toArray() as $candidate) {
        if ((string) $candidate->getUserName() === $userName && $userName !== $endpointUser) $account = $candidate;
    }
    if (!$account) throw new RuntimeException('That user does not belong to this database.');
    $previous = (string) $account->getDecryptedPassword();
    // Mixed case, a digit and a symbol, so a password-strength policy on the
    // database server accepts it.
    $password = strongRandomPassword();
    setDatabaseUserPassword($manager, $database, $account, $password, $previous);
    return ['user' => $userName, 'password' => $password];
}

/** A random password with mixed case, a digit and a symbol, so strength policies accept it. */
function strongRandomPassword(): string
{
    do {
        $password = databaseGatewayRandomPassword();
    } while (preg_match('/^(?=.*[A-Z])(?=.*[a-z])(?=.*\d)(?=.*[-_])/', $password) !== 1);
    return $password;
}

/**
 * Stores a CloudPanel user's password hash directly, with the same hashing
 * algorithm as the account's current hash, so the password never appears on a
 * command line.
 */
function setPanelUserPassword($manager, string $username, string $password): void
{
    $target = $manager->getRepository(User::class)->findOneBy(['userName' => $username]);
    if (!$target) respond(['ok' => false, 'code' => 'INVALID_REQUEST', 'message' => 'That user does not exist.']);
    $current = (string) $target->getPassword();
    $info = password_get_info($current);
    $algorithm = in_array($info['algo'] ?? null, [PASSWORD_BCRYPT, PASSWORD_ARGON2I, PASSWORD_ARGON2ID], true) ? $info['algo'] : PASSWORD_BCRYPT;
    $hash = password_hash($password, $algorithm, is_array($info['options'] ?? null) ? $info['options'] : []);
    if (!is_string($hash) || !password_verify($password, $hash)) {
        respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'The password could not be hashed.']);
    }
    $target->setPassword($hash);
    $manager->flush();
}

/** Sets a Unix account's password through chpasswd on standard input. */
function setUnixPassword(string $username, string $password): bool
{
    $identity = function_exists('posix_getpwnam') ? posix_getpwnam($username) : false;
    if (preg_match('/^[A-Za-z_][A-Za-z0-9._-]{0,63}$/', $username) !== 1 || !is_array($identity) || (int) $identity['uid'] < 1000
        || preg_match('/[\x00-\x1f\x7f]/', $password)) {
        return false;
    }
    $chpasswd = is_executable('/usr/sbin/chpasswd') ? '/usr/sbin/chpasswd' : '/sbin/chpasswd';
    $process = proc_open([$chpasswd], [0 => ['pipe', 'r'], 1 => ['pipe', 'w'], 2 => ['pipe', 'w']], $pipes);
    if (!is_resource($process)) return false;
    fwrite($pipes[0], $username . ':' . $password . "\n");
    fclose($pipes[0]);
    stream_get_contents($pipes[1]);
    stream_get_contents($pipes[2]);
    fclose($pipes[1]);
    fclose($pipes[2]);
    return proc_close($process) === 0;
}

/**
 * Sets a database user's password with ALTER USER over the server
 * connection, never on a command line, and stores it in CloudPanel. $previous
 * is put back on the server when CloudPanel cannot store the new one.
 */
function setDatabaseUserPassword($manager, $database, $account, string $password, string $previous): void
{
    $userName = (string) $account->getUserName();
    try {
        $connection = (new DatabaseConnection($database->getDatabaseServer()))->connect(10);
        $plugin = (string) $connection->fetchOne("SELECT plugin FROM mysql.user WHERE user = ? AND host = '%'", [$userName]);
        $mariaDb = stripos((string) $connection->fetchOne('SELECT VERSION()'), 'mariadb') !== false;
    } catch (Throwable) {
        throw new RuntimeException('The database server could not be reached. Nothing was changed.');
    }
    // CloudPanel creates database users as 'name'@'%' with
    // mysql_native_password. The statement names the account's own sign-in
    // method rather than relying on how a server version treats a bare
    // IDENTIFIED BY. ALTER USER keeps grants and open sessions; only the
    // password changes.
    if (preg_match('/^(mysql_native_password|caching_sha2_password|sha256_password)$/', $plugin) !== 1 || ($mariaDb && $plugin !== 'mysql_native_password')) {
        throw new RuntimeException($userName . ' signs in with ' . ($plugin !== '' ? $plugin : 'an unknown method') . ', which Panelavo does not change. Nothing was changed.');
    }
    $setPassword = static fn(string $secret) => $connection->executeStatement(
        'ALTER USER ' . $connection->quote($userName) . "@'%' IDENTIFIED " . ($mariaDb ? '' : 'WITH ' . $plugin . ' ') . 'BY ' . $connection->quote($secret),
    );
    try {
        $setPassword($password);
    } catch (Throwable) {
        throw new RuntimeException('The database server refused the new password for ' . $userName . '. Nothing was changed.');
    }
    try {
        $account->setPassword(Crypto::encrypt($password));
        $manager->flush();
    } catch (Throwable $error) {
        try {
            $setPassword($previous);
        } catch (Throwable) {}
        throw new RuntimeException('The new password could not be saved in CloudPanel, so the previous password was put back.', 0, $error);
    }
}

/** A dump path relative to the site home: a .sql or .sql.gz file with no empty, "." or ".." parts. */
function databaseImportPath(mixed $value): ?string
{
    if (!is_string($value)) return null;
    $path = trim($value, '/');
    if ($path === '' || strlen($path) > 1024 || str_contains($path, "\0") || preg_match('/\.sql(\.gz)?$/i', $path) !== 1) return null;
    foreach (explode('/', $path) as $part) {
        if ($part === '' || $part === '.' || $part === '..') return null;
    }
    return $path;
}

/**
 * Imports a .sql or .sql.gz file from the site home into one of the site's
 * databases, always with the database user's rights (see
 * importDumpAsDatabaseUser()): its SQL comes from the site user. A
 * database-only backup is taken first, so the import can be undone from
 * Backups.
 */
function importDatabaseDump(Site $site, array $operation): array
{
    $name = brokerString($operation, 'name', 2, 50, '/^[A-Za-z][A-Za-z0-9-]+$/');
    $path = databaseImportPath($operation['path'] ?? null) ?? invalidBrokerRequest();
    if (!in_array($name, siteDatabaseNames($site), true)) respond(['ok' => false, 'code' => 'FORBIDDEN']);
    $home = realSiteDirectory($site);
    if ($home === null) respond(['ok' => false, 'code' => 'SITE_NOT_FOUND']);
    $lock = @fopen(panelavoRuntimeDir() . '/panelavo-operations-' . $site->getUser() . '.lock', 'c');
    if (!$lock || !flock($lock, LOCK_EX | LOCK_NB)) respond(['ok' => false, 'code' => 'OPERATION_BUSY']);
    // Root never opens the file: the site user checks it here and the mysql
    // client, also running as the site user, reads it.
    $check = runSiteCommand($site, ['/bin/sh', '-c', 'test -f "$1" && test -r "$1" && stat -L -c %s -- "$1"', 'sh', './' . $path], 30, false, [], $home);
    $bytes = trim($check['stdout']);
    if ($check['code'] !== 0 || preg_match('/^\d+$/', $bytes) !== 1) throw new RuntimeException('The site user cannot read a file at ' . $path . '. Upload the dump with Files first.');
    if ($bytes === '0') throw new RuntimeException($path . ' is empty.');
    $backup = createBackup($site, ['files' => false, 'databases' => [$name], 'prune' => false, 'note' => 'Automatic backup before importing ' . $path]);
    $backupId = (string) ($backup['createdBackupId'] ?? '');
    try {
        importDumpAsDatabaseUser($site, $name, $path, 'Database import');
    } catch (RuntimeException $error) {
        throw new RuntimeException($error->getMessage() . ' The database may be partly imported; backup ' . $backupId . ' holds it as it was before.');
    }
    return ['name' => $name, 'path' => $path, 'bytes' => (int) $bytes, 'backupId' => $backupId];
}

function databaseGatewaySlot(array $state): int
{
    $used = [];
    foreach ((array) $state['endpoints'] as $endpoint) if (is_array($endpoint)) $used[(int) ($endpoint['slot'] ?? -1)] = true;
    $slots = max(1, min(256, (int) ($state['slots'] ?? 256)));
    for ($slot = 0; $slot < $slots; $slot++) if (!isset($used[$slot])) return $slot;
    throw new RuntimeException('This server has no free database endpoint slots.');
}

function databaseGatewayRandomPassword(): string
{
    return rtrim(strtr(base64_encode(random_bytes(32)), '+/', '-_'), '=');
}

function revokeDatabaseGatewayEndpoint($manager, $database, array $endpoint, array &$state): void
{
    try { writeDatabaseGatewayStream($endpoint, false); } catch (Throwable) {
        throw new RuntimeException('The database endpoint could not be closed safely.');
    }
    // The public Stream listener is already gone. If ProxySQL itself is down,
    // deleting the authoritative database user still invalidates its backend
    // credential and keeps revocation available during gateway recovery.
    try { removeDatabaseGatewayProxy($endpoint); } catch (Throwable) {}
    $databaseUser = databaseGatewayUser($database, (string) $endpoint['username']);
    if ($databaseUser instanceof DatabaseUser) {
        $databaseManager = new DatabaseManager($database->getDatabaseServer());
        $databaseManager->deleteUser($databaseUser);
        $database->removeUser($databaseUser);
        $manager->remove($databaseUser);
        $manager->flush();
    }
    unset($state['endpoints'][(string) $database->getId()]);
    saveDatabaseGatewayState($state);
}

function manageDatabaseGateway($manager, Site $site, array $operation): array
{
    $state = databaseGatewayState();
    $gatewayReady = databaseGatewayReady($state) && databaseGatewayServiceReady();
    $databaseName = brokerString($operation, 'name', 2, 50, '/^[A-Za-z][A-Za-z0-9-]+$/');
    $database = databaseGatewayDatabase($site, $databaseName);
    if (!$database) throw new RuntimeException('That database does not belong to this website.');
    $key = (string) $database->getId();
    $existing = is_array($state['endpoints'][$key] ?? null) ? $state['endpoints'][$key] : null;
    $action = (string) ($operation['action'] ?? '');
    if ($action === 'exposure-create') {
        if (!$gatewayReady) throw new RuntimeException('The private database gateway is not ready on this server. Run trusted setup first.');
        if ($existing) throw new RuntimeException('This database already has a public endpoint.');
        $label = databaseGatewayLabel($operation['label'] ?? null);
        $hostname = databaseGatewayHostname($state, $label);
        if (!hash_equals($hostname, strtolower(trim((string) ($operation['confirmation'] ?? ''))))) invalidBrokerRequest();
        foreach ((array) $state['endpoints'] as $candidate) if (is_array($candidate) && ($candidate['hostname'] ?? null) === $hostname) {
            throw new RuntimeException('That database endpoint hostname is already in use.');
        }
        $permissions = (string) ($operation['permissions'] ?? 'ro');
        if (!in_array($permissions, ['ro', 'rw'], true)) invalidBrokerRequest();
        $accessMode = (string) ($operation['accessMode'] ?? 'allowlist');
        if (!in_array($accessMode, ['allowlist', 'internet'], true)) invalidBrokerRequest();
        $allowlist = databaseGatewayAllowlist($operation['allowlist'] ?? [], $accessMode);
        $slot = databaseGatewaySlot($state);
        do {
            $username = 'pa-' . $database->getId() . '-' . bin2hex(random_bytes(4));
        } while ($manager->getRepository(DatabaseUser::class)->findOneBy(['userName' => $username]));
        $password = databaseGatewayRandomPassword();
        $endpoint = [
            'status' => 'provisioning',
            'slot' => $slot,
            'siteDomain' => (string) $site->getDomainName(),
            'databaseId' => (int) $database->getId(),
            'databaseName' => (string) $database->getName(),
            'label' => $label,
            'hostname' => $hostname,
            'port' => (int) $state['publicPortStart'] + $slot,
            'proxyPort' => (int) $state['proxyPortStart'] + $slot,
            'username' => $username,
            'permissions' => $permissions,
            'accessMode' => $accessMode,
            'allowlist' => $allowlist,
            'createdAt' => gmdate(DATE_ATOM),
        ];
        $state['endpoints'][$key] = $endpoint;
        saveDatabaseGatewayState($state);
        $databaseUser = new DatabaseUser();
        $databaseUser->setDatabase($database);
        $databaseUser->setUserName($username);
        $databaseUser->setPassword(Crypto::encrypt($password));
        $databaseUser->setPermissions($permissions === 'ro' ? DatabaseUser::PERMISSIONS_READ_ONLY : DatabaseUser::PERMISSIONS_READ_WRITE);
        $database->addUser($databaseUser);
        try {
            (new DatabaseManager($database->getDatabaseServer()))->createUser($databaseUser);
            $manager->persist($databaseUser);
            $manager->flush();
            configureDatabaseGatewayProxy($endpoint, $password);
            writeDatabaseGatewayStream($endpoint, true);
            $endpoint['status'] = 'public';
            $endpoint['verifiedAt'] = gmdate(DATE_ATOM);
            $state['endpoints'][$key] = $endpoint;
            saveDatabaseGatewayState($state);
            return ['endpoint' => publicDatabaseGatewayEndpoint($state, $endpoint, true), 'password' => $password];
        } catch (Throwable $error) {
            try { writeDatabaseGatewayStream($endpoint, false); } catch (Throwable) {}
            try { removeDatabaseGatewayProxy($endpoint); } catch (Throwable) {}
            try {
                (new DatabaseManager($database->getDatabaseServer()))->deleteUser($databaseUser);
                $database->removeUser($databaseUser);
                $manager->remove($databaseUser);
                $manager->flush();
            } catch (Throwable) {}
            unset($state['endpoints'][$key]);
            saveDatabaseGatewayState($state);
            throw new RuntimeException('The database endpoint could not be provisioned; every partial public component was removed.', 0, $error);
        }
    }
    if (!$existing) throw new RuntimeException('This database is already private.');
    if (!hash_equals((string) $existing['hostname'], strtolower(trim((string) ($operation['confirmation'] ?? ''))))) invalidBrokerRequest();
    if ($action === 'exposure-revoke') {
        revokeDatabaseGatewayEndpoint($manager, $database, $existing, $state);
        return ['endpoint' => ['status' => 'private']];
    }
    if (!$gatewayReady) throw new RuntimeException('The database gateway is unavailable. The endpoint remains fail-closed; restore the gateway before changing or rotating it.');
    $databaseUser = databaseGatewayUser($database, (string) $existing['username']);
    if (!$databaseUser instanceof DatabaseUser) throw new RuntimeException('The endpoint credential is missing; the endpoint remains fail-closed.');
    if ($action === 'exposure-rotate') {
        $oldPassword = (string) $databaseUser->getDecryptedPassword();
        $newPassword = databaseGatewayRandomPassword();
        try {
            $databaseUser->setPassword(Crypto::encrypt($newPassword));
            (new DatabaseManager($database->getDatabaseServer()))->createUser($databaseUser);
            $manager->flush();
            configureDatabaseGatewayProxy($existing, $newPassword);
            return ['endpoint' => publicDatabaseGatewayEndpoint($state, $existing, true), 'password' => $newPassword];
        } catch (Throwable $error) {
            $databaseUser->setPassword(Crypto::encrypt($oldPassword));
            try {
                (new DatabaseManager($database->getDatabaseServer()))->createUser($databaseUser);
                $manager->flush();
                configureDatabaseGatewayProxy($existing, $oldPassword);
            } catch (Throwable) {}
            throw new RuntimeException('The endpoint credential rotation failed and the previous credential was restored.', 0, $error);
        }
    }
    if ($action === 'exposure-update') {
        $permissions = (string) ($operation['permissions'] ?? $existing['permissions']);
        if (!in_array($permissions, ['ro', 'rw'], true)) invalidBrokerRequest();
        $accessMode = (string) ($operation['accessMode'] ?? $existing['accessMode']);
        if (!in_array($accessMode, ['allowlist', 'internet'], true)) invalidBrokerRequest();
        $allowlist = databaseGatewayAllowlist($operation['allowlist'] ?? [], $accessMode);
        $updated = $existing;
        $updated['permissions'] = $permissions;
        $updated['accessMode'] = $accessMode;
        $updated['allowlist'] = $allowlist;
        $oldEntityPermissions = (string) $databaseUser->getPermissions();
        try {
            if ($permissions !== ($existing['permissions'] ?? 'ro')) {
                $databaseUser->setPermissions($permissions === 'ro' ? DatabaseUser::PERMISSIONS_READ_ONLY : DatabaseUser::PERMISSIONS_READ_WRITE);
                (new DatabaseManager($database->getDatabaseServer()))->createUser($databaseUser);
                $manager->flush();
            }
            writeDatabaseGatewayStream($updated, true);
            try {
                $pdo = databaseGatewayAdmin();
                $qUser = $pdo->quote((string) $existing['username']);
                $rows = $pdo->query('SELECT SessionID FROM stats_mysql_processlist WHERE user = ' . $qUser)?->fetchAll(PDO::FETCH_COLUMN) ?: [];
                foreach ($rows as $sessionId) if (is_numeric($sessionId)) try { $pdo->exec('KILL CONNECTION ' . (int) $sessionId); } catch (Throwable) {}
            } catch (Throwable) {}
            $updated['verifiedAt'] = gmdate(DATE_ATOM);
            $state['endpoints'][$key] = $updated;
            saveDatabaseGatewayState($state);
            return ['endpoint' => publicDatabaseGatewayEndpoint($state, $updated, true)];
        } catch (Throwable $error) {
            try {
                $databaseUser->setPermissions($oldEntityPermissions);
                (new DatabaseManager($database->getDatabaseServer()))->createUser($databaseUser);
                $manager->flush();
                writeDatabaseGatewayStream($existing, true);
            } catch (Throwable) {
                try { writeDatabaseGatewayStream($existing, false); } catch (Throwable) {}
            }
            throw new RuntimeException('The endpoint update failed; its previous policy was restored or the endpoint was closed.', 0, $error);
        }
    }
    invalidBrokerRequest();
}

function reconcileDatabaseGateway($manager): array
{
    $state = databaseGatewayState();
    if (!databaseGatewayReady($state) || !databaseGatewayServiceReady()) return ['ready' => false, 'checkedAt' => gmdate(DATE_ATOM), 'repaired' => 0, 'degraded' => count((array) $state['endpoints']), 'endpoints' => count((array) $state['endpoints'])];
    $repaired = 0;
    $degraded = 0;
    foreach ((array) $state['endpoints'] as $key => $endpoint) {
        if (!is_array($endpoint)) { unset($state['endpoints'][$key]); continue; }
        $site = $manager->getRepository(Site::class)->findOneBy(['domainName' => (string) ($endpoint['siteDomain'] ?? '')]);
        $database = $site instanceof Site ? databaseGatewayDatabase($site, (string) ($endpoint['databaseName'] ?? '')) : null;
        $databaseUser = $database ? databaseGatewayUser($database, (string) ($endpoint['username'] ?? '')) : null;
        if (!$site || !$database || !$databaseUser instanceof DatabaseUser) {
            try { writeDatabaseGatewayStream($endpoint, false); } catch (Throwable) {}
            try { removeDatabaseGatewayProxy($endpoint); } catch (Throwable) {}
            unset($state['endpoints'][$key]);
            $repaired++;
            continue;
        }
        try {
            configureDatabaseGatewayProxy($endpoint, (string) $databaseUser->getDecryptedPassword());
            writeDatabaseGatewayStream($endpoint, true);
            $state['endpoints'][$key]['status'] = 'public';
            $state['endpoints'][$key]['verifiedAt'] = gmdate(DATE_ATOM);
            $repaired++;
        } catch (Throwable) {
            try { writeDatabaseGatewayStream($endpoint, false); } catch (Throwable) {}
            $state['endpoints'][$key]['status'] = 'degraded';
            $degraded++;
        }
    }
    saveDatabaseGatewayState($state);
    return ['ready' => $degraded === 0, 'checkedAt' => gmdate(DATE_ATOM), 'repaired' => $repaired, 'degraded' => $degraded, 'endpoints' => count((array) $state['endpoints'])];
}

function resourceDirectoryUsage(array $paths, int $seconds = 240): array
{
    $du = is_executable('/usr/bin/du') ? '/usr/bin/du' : '/bin/du';
    $timeout = is_executable('/usr/bin/timeout') ? '/usr/bin/timeout' : '/bin/timeout';
    $paths = array_values(array_unique(array_filter($paths, static fn($path) => is_string($path) && (is_dir($path) || is_file($path)))));
    $processes = [];
    foreach (array_slice($paths, 0, 32) as $path) {
        $command = [$timeout, '--signal=KILL', (string) $seconds];
        if (is_executable('/usr/bin/nice')) array_push($command, '/usr/bin/nice', '-n', '15');
        if (is_executable('/usr/bin/ionice')) array_push($command, '/usr/bin/ionice', '-c', '3');
        array_push($command, $du, '-x', '-B1', '-s', '--', $path);
        $process = @proc_open(
            $command,
            [0 => ['file', '/dev/null', 'r'], 1 => ['pipe', 'w'], 2 => ['file', '/dev/null', 'a']],
            $pipes,
        );
        if (is_resource($process)) $processes[$path] = ['process' => $process, 'stdout' => $pipes[1]];
    }
    $usage = [];
    foreach ($processes as $path => $running) {
        $stdout = stream_get_contents($running['stdout']);
        fclose($running['stdout']);
        proc_close($running['process']);
        if (is_string($stdout) && preg_match('/^(\d+)\s+/', trim($stdout), $match)) $usage[$path] = (int) $match[1];
    }
    return $usage;
}

function resourceRootPath(string $path): ?string
{
    if (!file_exists($path) || is_link($path)) return null;
    $rootStat = @stat('/');
    $pathStat = @stat($path);
    if (!is_array($rootStat) || !is_array($pathStat) || ($rootStat['dev'] ?? null) !== ($pathStat['dev'] ?? null)) return null;
    return $path;
}

function resourceRootlessDockerCommand(string $user, array $arguments, int $seconds): ?array
{
    if (!preg_match('/^[A-Za-z0-9._-]{1,64}$/', $user)) return null;
    $account = function_exists('posix_getpwnam') ? posix_getpwnam($user) : false;
    $uid = is_array($account) ? (int) ($account['uid'] ?? 0) : 0;
    $socket = $uid > 0 ? '/run/user/' . $uid . '/docker.sock' : '';
    $docker = is_executable('/usr/bin/docker') ? '/usr/bin/docker' : (is_executable('/usr/local/bin/docker') ? '/usr/local/bin/docker' : null);
    if (!$docker || !$socket || !pathIsSocket($socket)) return null;
    $home = '/home/' . $user;
    return resourceCommand(array_merge([
        '/usr/bin/sudo', '-n', '-u', $user, '--',
        '/usr/bin/env', '-i',
        'PATH=/usr/local/bin:/usr/bin:/bin',
        'HOME=' . $home,
        'USER=' . $user,
        'LOGNAME=' . $user,
        'XDG_RUNTIME_DIR=/run/user/' . $uid,
        'DOCKER_HOST=unix://' . $socket,
        $docker,
    ], $arguments), $seconds);
}

function resourceRootlessDockerMetrics(string $user): array
{
    $result = resourceRootlessDockerCommand($user, ['system', 'df', '--format', '{{json .}}'], 8);
    if ($result === null) return [];
    $metrics = [];
    foreach (preg_split('/\R/', trim($result['stdout'])) ?: [] as $line) {
        $row = json_decode($line, true);
        if (!is_array($row) || !is_string($row['Type'] ?? null) || !is_string($row['Size'] ?? null)) continue;
        $metrics[] = [
            'label' => (string) $row['Type'],
            'value' => (string) $row['Size'],
            'reclaimable' => is_string($row['Reclaimable'] ?? null) ? (string) $row['Reclaimable'] : null,
        ];
    }
    return $metrics;
}

function reclaimServerBuildCache($manager): array
{
    $directory = '/var/lib/panelavo';
    if (!is_dir($directory)) @mkdir($directory, 0700, true);
    $lock = @fopen($directory . '/storage-cleanup.lock', 'c');
    if (!is_resource($lock) || !flock($lock, LOCK_EX | LOCK_NB)) {
        if (is_resource($lock)) fclose($lock);
        respond(['ok' => false, 'code' => 'BUSY', 'message' => 'Another safe storage cleanup is already running.']);
    }
    @chmod($directory . '/storage-cleanup.lock', 0600);

    $retainedBytes = 5000000000;
    $before = resourceFilesystemUsage();
    $siteUsers = [];
    foreach (resourceSites($manager) as $site) {
        $user = (string) $site['user'];
        if (!preg_match('/^[A-Za-z0-9._-]{1,64}$/', $user)) continue;
        $siteUsers[$user][] = (string) $site['domain'];
    }
    ksort($siteUsers);
    $sites = [];
    foreach ($siteUsers as $user => $domains) {
        $help = resourceRootlessDockerCommand($user, ['builder', 'prune', '--help'], 8);
        if ($help === null) {
            $sites[] = ['user' => $user, 'domains' => array_values(array_unique($domains)), 'status' => 'skipped', 'reclaimed' => '0B', 'message' => 'The private Docker daemon is not running.'];
            continue;
        }
        if ($help['code'] !== 0 || !str_contains($help['stdout'], '--max-used-space')) {
            $sites[] = ['user' => $user, 'domains' => array_values(array_unique($domains)), 'status' => 'skipped', 'reclaimed' => '0B', 'message' => 'This Docker version does not support bounded build-cache cleanup.'];
            continue;
        }
        $result = resourceRootlessDockerCommand($user, [
            'builder', 'prune', '--all', '--force', '--max-used-space', (string) $retainedBytes,
        ], 600);
        if ($result === null || $result['code'] !== 0) {
            $detail = trim((string) (($result['stderr'] ?? '') !== '' ? $result['stderr'] : ($result['stdout'] ?? '')));
            $sites[] = ['user' => $user, 'domains' => array_values(array_unique($domains)), 'status' => 'failed', 'reclaimed' => '0B', 'message' => $detail !== '' ? substr($detail, 0, 240) : 'Docker did not complete the cleanup.'];
            continue;
        }
        $reclaimed = '0B';
        if (preg_match('/^Total:\s*(.+)$/mi', $result['stdout'], $match)) $reclaimed = trim($match[1]);
        $unchanged = preg_match('/^0(?:\.0+)?\s*(?:B|kB|KB|MB|GB|TB)$/i', $reclaimed) === 1;
        $sites[] = [
            'user' => $user,
            'domains' => array_values(array_unique($domains)),
            'status' => $unchanged ? 'unchanged' : 'cleaned',
            'reclaimed' => $reclaimed,
            'message' => $unchanged ? 'No disposable build cache exceeded the retained allowance.' : 'Unused build layers were removed; containers, images, volumes, and application files were preserved.',
        ];
    }
    $after = resourceFilesystemUsage();
    @unlink($directory . '/resource-storage.json');
    flock($lock, LOCK_UN);
    fclose($lock);
    return [
        'generatedAt' => gmdate(DATE_ATOM),
        'reclaimedBytes' => max(0, (int) $before['usedBytes'] - (int) $after['usedBytes']),
        'retainedBuildCacheBytes' => $retainedBytes,
        'sites' => $sites,
        'note' => 'Only unused BuildKit cache was considered. Running containers, images, volumes, databases, backups, and application files were not pruned.',
    ];
}

function storageHygieneFile(): string
{
    return '/var/lib/panelavo/storage-hygiene.json';
}

function storagePressureState(?array $stored = null): array
{
    $filesystem = resourceFilesystemUsage();
    $total = max(1, (int) $filesystem['totalBytes']);
    $used = max(0, (int) $filesystem['usedBytes']);
    $available = max(0, (int) $filesystem['availableBytes']);
    $percent = round($used / $total * 100, 1);
    $reserve = max(2000000000, min(10000000000, (int) floor($total * 0.10)));
    $blocked = $percent >= 92 || $available < $reserve;
    return array_merge(is_array($stored) ? $stored : [], [
        'checkedAt' => gmdate(DATE_ATOM),
        'beforePercent' => $stored['beforePercent'] ?? $percent,
        'afterPercent' => $percent,
        'blocked' => $blocked,
        'reason' => $blocked
            ? 'Disk growth is paused until at least ' . number_format($reserve / 1000000000, 1) . ' GB is available and usage is below 92%.'
            : null,
        'availableBytes' => $available,
        'requiredAvailableBytes' => $reserve,
    ]);
}

function saveStorageHygieneState(array $state): void
{
    $file = storageHygieneFile();
    $temporary = $file . '.' . bin2hex(random_bytes(6)) . '.tmp';
    if (@file_put_contents($temporary, json_encode($state, JSON_PRETTY_PRINT), LOCK_EX) === false) return;
    @chmod($temporary, 0600);
    @rename($temporary, $file);
}

function loadStorageHygieneState(): array
{
    $stored = @json_decode((string) @file_get_contents(storageHygieneFile()), true);
    return storagePressureState(is_array($stored) ? $stored : null);
}

function runStorageHygiene($manager): array
{
    $directory = '/var/lib/panelavo';
    if (!is_dir($directory)) @mkdir($directory, 0711, true);
    $before = resourceFilesystemUsage();
    $beforePercent = round((int) $before['usedBytes'] / max(1, (int) $before['totalBytes']) * 100, 1);
    $existing = @json_decode((string) @file_get_contents(storageHygieneFile()), true);
    $existing = is_array($existing) ? $existing : [];
    if ($beforePercent < 75) {
        $state = storagePressureState($existing);
        $state['beforePercent'] = $beforePercent;
        saveStorageHygieneState($state);
        return $state;
    }

    $mode = $beforePercent >= 90 ? 'emergency' : 'normal';
    $cooldown = $mode === 'emergency' ? 3600 : 21600;
    $lastCleanup = isset($existing['lastCleanupAt']) ? strtotime((string) $existing['lastCleanupAt']) : false;
    if (is_int($lastCleanup) && time() - $lastCleanup < $cooldown) {
        $state = storagePressureState(array_merge($existing, ['mode' => $mode, 'beforePercent' => $beforePercent]));
        saveStorageHygieneState($state);
        return $state;
    }

    $lock = @fopen($directory . '/storage-hygiene.lock', 'c');
    if (!is_resource($lock) || !flock($lock, LOCK_EX | LOCK_NB)) {
        if (is_resource($lock)) fclose($lock);
        return storagePressureState(array_merge($existing, [
            'mode' => $mode,
            'beforePercent' => $beforePercent,
            'reason' => 'Storage cleanup is already running.',
        ]));
    }
    @chmod($directory . '/storage-hygiene.lock', 0600);

    $retainedBytes = $mode === 'emergency' ? 1000000000 : 5000000000;
    $users = [];
    foreach (resourceSites($manager) as $site) {
        $user = (string) $site['user'];
        if (preg_match('/^[A-Za-z0-9._-]{1,64}$/', $user)) $users[$user] = true;
    }
    foreach (array_keys($users) as $user) {
        $help = resourceRootlessDockerCommand($user, ['builder', 'prune', '--help'], 8);
        if ($help !== null && $help['code'] === 0 && str_contains($help['stdout'], '--max-used-space')) {
            resourceRootlessDockerCommand($user, [
                'builder', 'prune', '--all', '--force', '--max-used-space', (string) $retainedBytes,
            ], 600);
        }
        if ($mode === 'emergency') {
            // Docker preserves images referenced by running or stopped
            // containers. The age filter avoids deleting fresh rollback images.
            resourceRootlessDockerCommand($user, [
                'image', 'prune', '--all', '--force', '--filter', 'until=720h',
            ], 600);
        }
    }
    $after = resourceFilesystemUsage();
    $state = storagePressureState([
        'lastCleanupAt' => gmdate(DATE_ATOM),
        'mode' => $mode,
        'beforePercent' => $beforePercent,
        'reclaimedBytes' => max(0, (int) $before['usedBytes'] - (int) $after['usedBytes']),
    ]);
    saveStorageHygieneState($state);
    @unlink($directory . '/resource-storage.json');
    flock($lock, LOCK_UN);
    fclose($lock);
    return $state;
}

function serverStorage($manager, bool $refresh = false): array
{
    $directory = '/var/lib/panelavo';
    if (!is_dir($directory)) @mkdir($directory, 0700, true);
    $file = $directory . '/resource-storage.json';
    $requestedAt = time();
    $cache = is_file($file) ? json_decode((string) @file_get_contents($file), true) : null;
    $ttl = !empty($cache['complete']) ? 1800 : 60;
    if (!$refresh && is_array($cache) && isset($cache['generatedUnix'], $cache['data']) && time() - (int) $cache['generatedUnix'] < $ttl && is_array($cache['data'])) {
        return $cache['data'];
    }
    $lock = @fopen($directory . '/resource-storage.lock', 'c');
    if (is_resource($lock)) {
        @chmod($directory . '/resource-storage.lock', 0600);
        flock($lock, LOCK_EX);
        $cache = is_file($file) ? json_decode((string) @file_get_contents($file), true) : null;
        $ttl = !empty($cache['complete']) ? 1800 : 60;
        $fresh = is_array($cache) && isset($cache['generatedUnix'], $cache['data']) && is_array($cache['data']);
        if ($fresh && ((!$refresh && time() - (int) $cache['generatedUnix'] < $ttl) || (int) $cache['generatedUnix'] >= $requestedAt)) {
            flock($lock, LOCK_UN); fclose($lock);
            return $cache['data'];
        }
    }

    $filesystem = resourceFilesystemUsage();
    $sites = resourceSites($manager);
    $siteUsers = [];
    foreach ($sites as $site) {
        $user = (string) $site['user'];
        if (!preg_match('/^[A-Za-z0-9._-]{1,64}$/', $user)) continue;
        $siteUsers[$user]['domains'][] = (string) $site['domain'];
    }
    ksort($siteUsers);

    $paths = [];
    foreach (array_keys($siteUsers) as $user) {
        $path = resourceRootPath('/home/' . $user);
        if ($path) { $siteUsers[$user]['path'] = $path; $paths[] = $path; }
    }
    $otherHome = [];
    $homeEntries = array_merge(glob('/home/*') ?: [], glob('/home/.[!.]*') ?: []);
    foreach (array_values(array_unique($homeEntries)) as $path) {
        if (is_link($path) || dirname($path) !== '/home' || in_array($path, array_column($siteUsers, 'path'), true)) continue;
        $path = resourceRootPath($path);
        if ($path) { $otherHome[] = $path; $paths[] = $path; }
    }
    $osPaths = array_values(array_filter(array_map('resourceRootPath', ['/usr', '/etc', '/opt'])));
    $servicePaths = array_values(array_filter(array_map('resourceRootPath', ['/var'])));
    $adminPaths = array_values(array_filter(array_map('resourceRootPath', ['/root'])));
    $temporaryPaths = array_values(array_filter(array_map('resourceRootPath', ['/tmp'])));
    $miscPaths = array_values(array_filter(array_map('resourceRootPath', ['/srv', '/mnt', '/media'])));
    $paths = array_values(array_unique(array_merge($paths, $osPaths, $servicePaths, $adminPaths, $temporaryPaths, $miscPaths)));
    $usage = resourceDirectoryUsage($paths);

    $detailsForPaths = static function (array $groupPaths) use ($usage): array {
        $details = [];
        foreach ($groupPaths as $path) if (isset($usage[$path])) $details[] = ['label' => $path, 'bytes' => $usage[$path]];
        usort($details, static fn($a, $b) => $b['bytes'] <=> $a['bytes']);
        return $details;
    };
    $siteDetails = [];
    foreach ($siteUsers as $user => $metadata) {
        $path = $metadata['path'] ?? null;
        if (!$path || !isset($usage[$path])) continue;
        $domains = array_values(array_unique($metadata['domains'] ?? []));
        $siteDetails[] = [
            'label' => $user,
            'bytes' => $usage[$path],
            'note' => ($domains ? implode(', ', $domains) . '. ' : '') . 'Includes application roots, rootless Docker data, backups, caches, and other files in this site user home.',
            'metrics' => resourceRootlessDockerMetrics($user),
        ];
    }
    usort($siteDetails, static fn($a, $b) => $b['bytes'] <=> $a['bytes']);

    $makeGroup = static function (string $id, string $label, string $description, array $details): array {
        return [
            'id' => $id,
            'label' => $label,
            'bytes' => array_sum(array_column($details, 'bytes')),
            'description' => $description,
            'details' => $details,
        ];
    };
    $groups = [
        $makeGroup('site-users', 'Site users', 'Complete site-user home directories, including application roots, Docker data, backups, and caches.', $siteDetails),
        $makeGroup('system-users', 'Other users and home data', 'Panel services, database helpers, swap files, and other data stored directly under /home.', $detailsForPaths($otherHome)),
        $makeGroup('operating-system', 'Operating system', 'Installed system software and configuration on this filesystem.', $detailsForPaths($osPaths)),
        $makeGroup('system-services', 'System and service data', 'Databases, logs, package state, and other service data under /var.', $detailsForPaths($servicePaths)),
        $makeGroup('administrator', 'Administrator data', 'Files, caches, and tools under the root administrator home.', $detailsForPaths($adminPaths)),
        $makeGroup('temporary', 'Temporary files', 'Temporary data on the root filesystem.', $detailsForPaths($temporaryPaths)),
    ];
    $knownBytes = array_sum(array_column($groups, 'bytes')) + array_sum(array_map(static fn($path) => $usage[$path] ?? 0, $miscPaths));
    $otherBytes = max(0, (int) $filesystem['usedBytes'] - $knownBytes);
    $otherDetails = $detailsForPaths($miscPaths);
    if ($otherBytes > 0) $otherDetails[] = [
        'label' => 'Filesystem overhead and unclassified data',
        'bytes' => $otherBytes,
        'note' => 'Includes filesystem metadata and files outside the measured top-level groups.',
    ];
    $groups[] = $makeGroup('other', 'Other and filesystem overhead', 'Allocated space not assigned to the explicit groups above.', $otherDetails);
    $missing = count(array_diff($paths, array_keys($usage)));
    $data = [
        'generatedAt' => gmdate(DATE_ATOM),
        'totalBytes' => (int) $filesystem['totalBytes'],
        'usedBytes' => (int) $filesystem['usedBytes'],
        'availableBytes' => (int) $filesystem['availableBytes'],
        'reservedBytes' => (int) $filesystem['reservedBytes'],
        'accountedBytes' => $knownBytes,
        'groups' => $groups,
        'hygiene' => loadStorageHygieneState(),
        'note' => 'Directory totals use allocated blocks on the root filesystem. Docker image, volume, and build-cache figures are Docker-reported drill-down values and may overlap because layers are shared.' . ($missing ? ' ' . $missing . ' path(s) did not finish within the bounded scan and remain in Other.' : ''),
    ];
    $temporary = $file . '.' . bin2hex(random_bytes(6)) . '.tmp';
    $stored = ['generatedUnix' => time(), 'complete' => $missing === 0, 'data' => $data];
    if (@file_put_contents($temporary, json_encode($stored), LOCK_EX) !== false) { @chmod($temporary, 0600); @rename($temporary, $file); }
    if (is_resource($lock)) { flock($lock, LOCK_UN); fclose($lock); }
    return $data;
}

function resourceSiteRoot(Site $site, array $overrides): ?string
{
    $user = (string) $site->getUser();
    if (!preg_match('/^[A-Za-z0-9._-]{1,64}$/', $user)) return null;
    $base = realSiteDirectory($site, 'htdocs');
    if (!$base) return null;
    $domain = strtolower((string) $site->getDomainName());
    $relative = trim(str_replace('\\', '/', (string) ($overrides[$domain] ?? $site->getRootDirectory())), '/');
    if (strlen($relative) > 200 || str_contains($relative, "\0")) return null;
    foreach ($relative === '' ? [] : explode('/', $relative) as $part) {
        if ($part === '' || $part === '.' || $part === '..' || !preg_match('/^[A-Za-z0-9._-]+$/', $part)) return null;
    }
    $candidate = $base . ($relative === '' ? '' : '/' . $relative);
    if (!pathIsContained($candidate, $base)) return null;
    return realpath($candidate) ?: (is_dir($candidate) ? $candidate : null);
}

function resourceSites($manager): array
{
    global $input;
    $roots = is_array($input['siteRoots'] ?? null) ? $input['siteRoots'] : [];
    $types = is_array($input['siteTypes'] ?? null) ? $input['siteTypes'] : [];
    $sites = [];
    foreach ($manager->getRepository(Site::class)->findAll() as $site) {
        $domain = strtolower((string) $site->getDomainName());
        $type = (string) ($types[$domain] ?? $site->getType());
        if (!in_array($type, ['php', 'nodejs', 'static', 'python', 'reverse-proxy', 'docker'], true)) $type = 'reverse-proxy';
        $sites[] = [
            'id' => (string) $site->getId(),
            'domain' => $domain,
            'user' => (string) $site->getUser(),
            'type' => $type,
            'root' => resourceSiteRoot($site, $roots),
            'port' => expectedSitePort($site),
        ];
    }
    return $sites;
}

function resourceProcesses(array $cpuByPid): array
{
    $items = [];
    foreach (glob('/proc/[0-9]*') ?: [] as $directory) {
        $pid = (int) basename($directory);
        $uid = @fileowner($directory);
        if ($pid < 1 || $uid === false) continue;
        $status = (string) @file_get_contents($directory . '/status');
        preg_match('/^VmRSS:\s+(\d+)\s+kB$/mi', $status, $rssMatch);
        $rss = (int) ($rssMatch[1] ?? 0) * 1024;
        $pss = null;
        $rollup = @file_get_contents($directory . '/smaps_rollup');
        if (is_string($rollup) && preg_match('/^Pss:\s+(\d+)\s+kB$/mi', $rollup, $pssMatch)) {
            $pss = (int) $pssMatch[1] * 1024;
        }
        $cwd = @readlink($directory . '/cwd');
        $cmdline = @file_get_contents($directory . '/cmdline');
        $cgroup = (string) @file_get_contents($directory . '/cgroup');
        $items[] = [
            'pid' => $pid,
            'uid' => (int) $uid,
            'cpuPercent' => (float) ($cpuByPid[$pid] ?? 0),
            'memoryBytes' => $pss ?? $rss,
            'pss' => $pss !== null,
            'cwd' => is_string($cwd) ? preg_replace('/ \(deleted\)$/', '', $cwd) : '',
            'cmdline' => is_string($cmdline) ? str_replace("\0", ' ', substr($cmdline, 0, 4096)) : '',
            'cgroup' => $cgroup,
        ];
    }
    return $items;
}

function resourceRootContainers(array $processes): array
{
    $docker = is_executable('/usr/bin/docker') ? '/usr/bin/docker' : (is_executable('/usr/local/bin/docker') ? '/usr/local/bin/docker' : null);
    if (!$docker) return [];
    $ids = [];
    foreach ($processes as $process) {
        if (preg_match('/user-\d+\.slice/', $process['cgroup'])) continue;
        if (preg_match('/(?:docker[-\/]|cri-containerd[-\/])([a-f0-9]{12,64})(?:\.scope)?/i', $process['cgroup'], $match)) $ids[] = strtolower($match[1]);
    }
    $ids = array_values(array_unique($ids));
    if (!$ids) return [];
    $inspected = resourceCommand(array_merge([$docker, 'inspect'], array_slice($ids, 0, 200)), 3);
    $decoded = json_decode($inspected['stdout'], true);
    return is_array($decoded) ? $decoded : [];
}

function resourceContainerSites(array $sites, array $processes): array
{
    $result = [];
    foreach (resourceRootContainers($processes) as $container) {
        $id = strtolower((string) ($container['Id'] ?? ''));
        if (!preg_match('/^[a-f0-9]{12,64}$/', $id)) continue;
        $labels = is_array($container['Config']['Labels'] ?? null) ? $container['Config']['Labels'] : [];
        $paths = [];
        foreach (['com.docker.compose.project.working_dir', 'com.docker.compose.project.config_files'] as $key) {
            if (is_string($labels[$key] ?? null)) $paths[] = $labels[$key];
        }
        foreach (($container['Mounts'] ?? []) as $mount) if (is_string($mount['Source'] ?? null)) $paths[] = $mount['Source'];
        $ports = [];
        foreach (($container['NetworkSettings']['Ports'] ?? []) as $bindings) {
            foreach (is_array($bindings) ? $bindings : [] as $binding) {
                $port = (int) ($binding['HostPort'] ?? 0);
                if ($port > 0) $ports[] = $port;
            }
        }
        $project = strtolower((string) ($labels['com.docker.compose.project'] ?? ''));
        $scores = [];
        $sources = [];
        foreach ($sites as $index => $site) {
            $score = 0;
            if ($project !== '' && $project === composeProjectNameForDomain($site['domain'])) { $score += 8; $sources[$index][] = 'container'; }
            foreach ($paths as $path) {
                if ($site['root'] && pathIsContained((string) $path, $site['root'])) { $score += 6; $sources[$index][] = 'path'; break; }
            }
            if ($site['port'] && in_array((int) $site['port'], $ports, true)) { $score += 5; $sources[$index][] = 'port'; }
            if ($score > 0) $scores[$index] = $score;
        }
        if (!$scores) continue;
        arsort($scores);
        $indexes = array_keys($scores);
        if (count($indexes) > 1 && $scores[$indexes[0]] === $scores[$indexes[1]]) continue;
        $result[$id] = ['site' => $indexes[0], 'sources' => array_values(array_unique($sources[$indexes[0]] ?? ['container']))];
    }
    return $result;
}

function composeProjectNameForDomain(string $domain): string
{
    $name = trim(strtolower((string) preg_replace('/[^a-z0-9]+/i', '-', $domain)), '-');
    return 'panelavo-' . ($name !== '' ? $name : 'site');
}

function resourceDiskUsage(array $sites): array
{
    $directory = '/var/lib/panelavo';
    if (!is_dir($directory)) @mkdir($directory, 0700, true);
    $file = $directory . '/resource-disk.json';
    $cache = is_file($file) ? json_decode((string) @file_get_contents($file), true) : null;
    if (!is_array($cache)) $cache = ['updatedAt' => 0, 'bytes' => [], 'cursor' => 0, 'complete' => false];
    if (!is_array($cache['bytes'] ?? null)) $cache['bytes'] = [];
    $roots = array_values(array_unique(array_filter(array_column($sites, 'root'), 'is_string')));
    $ttl = !empty($cache['complete']) ? 600 : 15;
    if (time() - (int) ($cache['updatedAt'] ?? 0) >= $ttl && $roots) {
        $missing = array_values(array_diff($roots, array_keys(is_array($cache['bytes'] ?? null) ? $cache['bytes'] : [])));
        $priority = $missing ?: $roots;
        $cursor = (int) ($cache['cursor'] ?? 0) % count($priority);
        $priority = array_merge(array_slice($priority, $cursor), array_slice($priority, 0, $cursor));
        $scanRoots = array_values(array_unique(array_merge($priority, $roots)));
        $du = is_executable('/usr/bin/du') ? '/usr/bin/du' : '/bin/du';
        // Low CPU and idle I/O priority, like the other directory walks.
        $prefix = [];
        if (is_executable('/usr/bin/nice')) array_push($prefix, '/usr/bin/nice', '-n', '15');
        if (is_executable('/usr/bin/ionice')) array_push($prefix, '/usr/bin/ionice', '-c', '3');
        $scan = resourceCommand(array_merge($prefix, [$du, '-sb', '--one-file-system', '--'], $scanRoots), 3);
        $completed = 0;
        foreach (preg_split('/\R/', trim($scan['stdout'])) ?: [] as $line) {
            if (preg_match('/^(\d+)\s+(.+)$/', $line, $match)) { $cache['bytes'][$match[2]] = (int) $match[1]; $completed++; }
        }
        $cache['updatedAt'] = time();
        $cache['cursor'] = ($cursor + max(1, $completed)) % count($priority);
        $cache['complete'] = count(array_diff($roots, array_keys($cache['bytes']))) === 0;
        $temporary = $file . '.' . bin2hex(random_bytes(6)) . '.tmp';
        if (@file_put_contents($temporary, json_encode($cache), LOCK_EX) !== false) { @chmod($temporary, 0600); @rename($temporary, $file); }
    }
    return is_array($cache['bytes'] ?? null) ? $cache['bytes'] : [];
}

function resourceBucket(): array
{
    return ['cpuPercent' => 0.0, 'memoryBytes' => 0, 'processes' => 0];
}

function addResourceProcess(array &$bucket, array $process): void
{
    $bucket['cpuPercent'] += (float) $process['cpuPercent'];
    $bucket['memoryBytes'] += (int) $process['memoryBytes'];
    $bucket['processes']++;
}

function resourceCommandReferencesRoot(string $command, string $root): bool
{
    return preg_match('/(?:^|[\s=:\"\'])' . preg_quote($root, '/') . '(?:\/|$|[\s:\"\'])/', $command) === 1;
}

function serverResources($manager): array
{
    $load = sys_getloadavg() ?: [0, 0, 0];
    $cores = max(1, (int) trim((string) shell_exec('nproc 2>/dev/null')));
    $mem = readMeminfo();
    $memTotal = $mem['MemTotal'] ?? 0;
    $memAvailable = $mem['MemAvailable'] ?? 0;
    $diskTotal = (float) disk_total_space('/');
    $diskFree = (float) disk_free_space('/');
    $uptime = (float) strtok((string) @file_get_contents('/proc/uptime'), ' ');

    // Current CPU, machine total and per user, from one sampling window.
    $cpuSample = sampleCpu();

    $sites = resourceSites($manager);
    $processes = resourceProcesses($cpuSample['byPid']);
    $containerSites = resourceContainerSites($sites, $processes);
    $diskByRoot = resourceDiskUsage($sites);

    $siteIndexesByUser = [];
    $uidToUser = [];
    foreach ($sites as $index => $site) {
        $siteIndexesByUser[$site['user']][] = $index;
        $account = function_exists('posix_getpwnam') ? posix_getpwnam($site['user']) : false;
        if (is_array($account)) $uidToUser[(int) $account['uid']] = $site['user'];
    }
    $websiteBuckets = array_fill(0, count($sites), null);
    foreach ($websiteBuckets as $index => $_) $websiteBuckets[$index] = resourceBucket();
    $websiteSources = array_fill(0, count($sites), []);
    $shared = resourceBucket();
    $system = resourceBucket();

    foreach ($processes as $process) {
        $siteIndex = null;
        $sources = [];
        $containerized = preg_match('/(?:docker[-\/]|cri-containerd[-\/])([a-f0-9]{12,64})(?:\.scope)?/i', $process['cgroup'], $match) === 1;
        if ($containerized) {
            $containerId = strtolower($match[1]);
            foreach ($containerSites as $knownId => $matchData) {
                if (str_starts_with($knownId, $containerId) || str_starts_with($containerId, $knownId)) {
                    $siteIndex = $matchData['site']; $sources = $matchData['sources']; break;
                }
            }
        }
        if ($siteIndex === null) {
            $pathMatches = [];
            foreach ($sites as $index => $site) {
                if (!$site['root']) continue;
                if (($process['cwd'] !== '' && pathIsContained($process['cwd'], $site['root'])) || resourceCommandReferencesRoot($process['cmdline'], $site['root'])) {
                    $pathMatches[$index] = strlen($site['root']);
                }
            }
            if ($pathMatches) { arsort($pathMatches); $siteIndex = array_key_first($pathMatches); $sources[] = 'path'; }
        }
        $siteUser = $uidToUser[$process['uid']] ?? null;
        if ($siteIndex === null && preg_match('/user-(\d+)\.slice/', $process['cgroup'], $uidMatch)) {
            $siteUser = $uidToUser[(int) $uidMatch[1]] ?? $siteUser;
            if ($siteUser) $sources[] = 'container';
        }
        // A rootful container's internal UID can numerically equal an
        // unrelated host site UID. If Docker/path/port evidence did not match
        // it, keep it in System instead of falling back to that coincidence.
        if ($siteIndex === null && $containerized && !preg_match('/user-\d+\.slice/', $process['cgroup'])) {
            addResourceProcess($system, $process);
            continue;
        }
        if ($siteIndex === null && $siteUser) {
            $candidates = $siteIndexesByUser[$siteUser] ?? [];
            if (count($candidates) === 1) { $siteIndex = $candidates[0]; $sources[] = 'owner'; }
            else { addResourceProcess($shared, $process); continue; }
        }
        if ($siteIndex === null) addResourceProcess($system, $process);
        else {
            addResourceProcess($websiteBuckets[$siteIndex], $process);
            $websiteSources[$siteIndex] = array_values(array_unique(array_merge($websiteSources[$siteIndex], $sources)));
        }
    }

    $websites = [];
    foreach ($sites as $index => $site) {
        $bucket = $websiteBuckets[$index];
        $diskShared = false;
        if ($site['root']) foreach ($sites as $otherIndex => $other) {
            if ($index === $otherIndex || !$other['root']) continue;
            if (pathIsContained($site['root'], $other['root']) || pathIsContained($other['root'], $site['root'])) { $diskShared = true; break; }
        }
        $websites[] = [
            // The panel matches its site labels by CloudPanel id.
            'siteId' => $site['id'],
            'domain' => $site['domain'],
            'siteUser' => $site['user'],
            'type' => $site['type'],
            'cpuPercent' => round($bucket['cpuPercent'], 1),
            'memoryBytes' => $bucket['memoryBytes'],
            'processes' => $bucket['processes'],
            'diskBytes' => $site['root'] !== null && isset($diskByRoot[$site['root']]) ? $diskByRoot[$site['root']] : null,
            'diskShared' => $diskShared,
            'sources' => $websiteSources[$index],
        ];
    }
    usort($websites, fn($a, $b) => ($b['memoryBytes'] <=> $a['memoryBytes']) ?: strcmp($a['domain'], $b['domain']));

    // Backward-compatible per-user totals for MCP clients released before the
    // website attribution model. Memory is PSS when the kernel exposes it.
    $byUser = [];
    foreach ($processes as $process) {
        $account = function_exists('posix_getpwuid') ? posix_getpwuid($process['uid']) : false;
        $name = is_array($account) ? (string) ($account['name'] ?? $process['uid']) : (string) $process['uid'];
        $byUser[$name] ??= ['user' => $name, 'cpuPercent' => 0.0, 'memoryPercent' => 0.0, 'memoryBytes' => 0, 'processes' => 0];
        $byUser[$name]['cpuPercent'] += $process['cpuPercent'];
        $byUser[$name]['memoryBytes'] += $process['memoryBytes'];
        $byUser[$name]['processes']++;
    }
    $domainsByUser = [];
    foreach ($sites as $site) $domainsByUser[$site['user']][] = $site['domain'];
    foreach ($domainsByUser as $siteUser => $domains) {
        $byUser[$siteUser] ??= ['user' => $siteUser, 'cpuPercent' => 0.0, 'memoryPercent' => 0.0, 'memoryBytes' => 0, 'processes' => 0];
        $byUser[$siteUser]['domains'] = $domains;
        $uniqueRoots = array_values(array_unique(array_filter(array_map(static fn($site) => $site['user'] === $siteUser ? $site['root'] : null, $sites), 'is_string')));
        $known = array_filter(array_map(static fn($root) => $diskByRoot[$root] ?? null, $uniqueRoots), 'is_int');
        if ($known) $byUser[$siteUser]['diskBytes'] = array_sum($known);
    }
    $users = array_values($byUser);
    usort($users, fn($a, $b) => ($b['memoryBytes'] <=> $a['memoryBytes']));
    foreach ($users as &$entry) {
        $entry['cpuPercent'] = round($entry['cpuPercent'], 1);
        $entry['memoryPercent'] = $memTotal ? round($entry['memoryBytes'] / $memTotal * 100, 1) : 0;
    }
    unset($entry);

    return [
        'generatedAt' => gmdate(DATE_ATOM),
        'uptimeSeconds' => (int) $uptime,
        'cpu' => [
            'cores' => $cores,
            'load1' => round((float) $load[0], 2),
            'load5' => round((float) $load[1], 2),
            'load15' => round((float) $load[2], 2),
            'usedPercent' => $cpuSample['usedPercent'],
        ],
        'memory' => [
            'totalBytes' => $memTotal,
            'usedBytes' => max(0, $memTotal - $memAvailable),
            'availableBytes' => $memAvailable,
            'usedPercent' => $memTotal ? round(($memTotal - $memAvailable) / $memTotal * 100, 1) : 0,
        ],
        'swap' => [
            'totalBytes' => $mem['SwapTotal'] ?? 0,
            'usedBytes' => max(0, ($mem['SwapTotal'] ?? 0) - ($mem['SwapFree'] ?? 0)),
        ],
        'disk' => [
            'totalBytes' => $diskTotal,
            'usedBytes' => max(0, $diskTotal - $diskFree),
            'availableBytes' => $diskFree,
            'usedPercent' => $diskTotal ? round(($diskTotal - $diskFree) / $diskTotal * 100, 1) : 0,
            'mount' => '/',
        ],
        'users' => array_slice($users, 0, 40),
        'websites' => $websites,
        'shared' => [
            'cpuPercent' => round($shared['cpuPercent'], 1),
            'memoryBytes' => $shared['memoryBytes'],
            'processes' => $shared['processes'],
        ],
        'system' => [
            'cpuPercent' => round($system['cpuPercent'], 1),
            'memoryBytes' => $system['memoryBytes'],
            'processes' => $system['processes'],
        ],
        // Null when the window has no earlier reading of the irq/softirq/steal counters.
        'untracked' => ['cpuPercent' => $cpuSample['untrackedPercent'], 'stealAndInterruptsPercent' => $cpuSample['stealAndInterruptsPercent']],
        'attribution' => [
            'memoryMethod' => count(array_filter($processes, static fn($process) => !$process['pss'] && $process['memoryBytes'] > 0)) === 0 ? 'pss' : 'rss',
            'note' => 'Processes are assigned only by Unix ownership, application-root evidence, rootless cgroup ownership, or uniquely matched root-Docker metadata. Unresolved and shared processes are kept separate instead of guessed.',
        ],
    ];
}

function softwareVersion(string $command, string $pattern = '/(\d+\.\d+(?:\.\d+)*)/'): string
{
    $output = (string) shell_exec('timeout 5 ' . $command . ' 2>&1');
    return preg_match($pattern, $output, $m) ? $m[1] : '';
}

function hostMaintenanceStatus(bool $refresh = false): array
{
    $cacheFile = '/var/lib/panelavo/host-maintenance.json';
    $cached = @json_decode((string) @file_get_contents($cacheFile), true);
    if (!$refresh && is_array($cached) && isset($cached['checkedAt'])
        && time() - strtotime((string) $cached['checkedAt']) < 3600) return $cached;
    $simulation = resourceCommand([
        '/usr/bin/apt-get', '-s', '-o', 'Debug::NoLocking=true', 'upgrade',
    ], 45);
    $updates = 0;
    $security = 0;
    foreach (preg_split('/\R/', $simulation['stdout']) ?: [] as $line) {
        if (!str_starts_with($line, 'Inst ')) continue;
        $updates++;
        if (preg_match('/(?:-security|UbuntuESMApps|UbuntuESMInfra)/i', $line)) $security++;
    }
    $unattended = resourceCommand([
        '/usr/bin/systemctl', 'is-enabled', 'unattended-upgrades.service',
    ], 5);
    $timer = resourceCommand([
        '/usr/bin/systemctl', 'is-enabled', 'apt-daily-upgrade.timer',
    ], 5);
    $stamp = '/var/lib/apt/periodic/update-success-stamp';
    if (!is_file($stamp)) {
        $lists = glob('/var/lib/apt/lists/*InRelease') ?: [];
        usort($lists, static fn($a, $b) => (int) @filemtime($b) <=> (int) @filemtime($a));
        $stamp = $lists[0] ?? '';
    }
    $rebootRequired = is_file('/var/run/reboot-required');
    $automation = $unattended['code'] === 0 && $timer['code'] === 0;
    $status = [
        'checkedAt' => gmdate(DATE_ATOM),
        'availableUpdates' => $updates,
        'securityUpdates' => $security,
        'rebootRequired' => $rebootRequired,
        'unattendedUpgrades' => $automation,
        'lastPackageIndexAt' => $stamp !== '' && is_file($stamp) ? gmdate(DATE_ATOM, (int) filemtime($stamp)) : null,
        'status' => $rebootRequired ? 'reboot-required' : ($security > 0 || !$automation ? 'attention' : 'current'),
    ];
    $temporary = $cacheFile . '.tmp-' . bin2hex(random_bytes(4));
    if (@file_put_contents($temporary, json_encode($status, JSON_PRETTY_PRINT), LOCK_EX) !== false) {
        @chmod($temporary, 0600);
        @rename($temporary, $cacheFile);
    }
    return $status;
}

function serverInfo(): array
{
    $osRelease = @parse_ini_file('/etc/os-release');
    $cpuModel = '';
    foreach (preg_split('/\R/', (string) @file_get_contents('/proc/cpuinfo')) ?: [] as $line) {
        if (preg_match('/^model name\s*:\s*(.+)$/', $line, $m)) { $cpuModel = trim($m[1]); break; }
    }
    $mem = readMeminfo();
    $ip = trim((string) shell_exec("timeout 5 hostname -I 2>/dev/null | awk '{print $1}'"));
    $software = [];
    foreach ([
        ['CloudPanel', 'clpctl --version'],
        ['NGINX', 'nginx -v'],
        ['Node.js', 'node --version'],
        ['npm', 'npm --version'],
        ['PM2', 'pm2 --version'],
        ['PHP', 'php --version'],
        ['MySQL / MariaDB', 'mysql --version'],
        ['Git', 'git --version'],
        ['Docker', 'docker --version'],
        ['Docker Compose', 'docker compose version'],
        ['Python', 'python3 --version'],
        ['Composer', 'composer --version --no-ansi'],
        ['Redis', 'redis-server --version'],
        ['ProFTPD', 'proftpd --version'],
    ] as [$name, $command]) {
        $nodeBin = nodeBinPath('/root');
        $version = softwareVersion('env PATH=' . ($nodeBin ? $nodeBin . ':' : '') . '/usr/local/bin:/usr/bin:/usr/sbin:/bin:/sbin ' . $command);
        if ($version !== '') $software[] = ['name' => $name, 'version' => $version];
    }
    return [
        'hostname' => (string) gethostname(),
        'os' => (string) ($osRelease['PRETTY_NAME'] ?? php_uname('s')),
        'kernel' => php_uname('r'),
        'arch' => php_uname('m'),
        'ip' => $ip,
        'uptimeSeconds' => (int) (float) strtok((string) @file_get_contents('/proc/uptime'), ' '),
        'cpuModel' => $cpuModel ?: 'unknown',
        'cpuCores' => max(1, (int) trim((string) shell_exec('nproc 2>/dev/null'))),
        'memoryTotalBytes' => $mem['MemTotal'] ?? 0,
        'diskTotalBytes' => (float) disk_total_space('/'),
        'software' => $software,
        'maintenance' => hostMaintenanceStatus(),
    ];
}

function runGit(Site $site, array $args, bool $allowFailure = false): array
{
    $cwd = realpath(siteRootPath($site));
    if (!$cwd) respond(['ok' => false, 'code' => 'SITE_NOT_FOUND']);
    $home = '/home/' . $site->getUser();
    $ssh = $home . '/.ssh';
    // The site user keeps their own SSH folder private. Root only looks at it,
    // without following links, and never creates or changes it.
    $sshStat = @lstat($ssh);
    if (!is_array($sshStat) || ($sshStat['mode'] & 0170777) !== 0040700 || (int) $sshStat['uid'] !== siteIdentity($site)['uid']) {
        $realHome = realSiteDirectory($site);
        if ($realHome) {
            runSiteCommand($site, ['/usr/bin/mkdir', '-p', '-m', '0700', '--', $realHome . '/.ssh'], 30, false, [], $realHome);
            runSiteCommand($site, ['/usr/bin/chmod', '0700', '--', $realHome . '/.ssh'], 30, false, [], $realHome);
        }
    }
    $knownHosts = $ssh . '/known_hosts';
    // Set the environment after sudo. Variables passed to proc_open can be
    // reset by sudo, causing SSH to use root's home or default host-key policy.
    $env = [
        '/usr/bin/env',
        'HOME=' . $home,
        'PATH=/usr/local/bin:/usr/bin:/bin',
        // Git runs without a terminal in the bridge. Trust a new SSH host on
        // first use, persist its key for later verification, and fail instead
        // of hanging when repository credentials are unavailable.
        'GIT_SSH_COMMAND=/usr/bin/ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=' . $knownHosts,
        'GIT_TERMINAL_PROMPT=0',
    ];
    $command = array_merge(['/usr/bin/timeout', '--signal=KILL', '285', '/usr/bin/sudo', '-n', '-u', $site->getUser(), '--'], $env, ['/usr/bin/git', '-c', 'safe.directory=' . $cwd], $args);
    $process = proc_open($command, [0 => ['pipe', 'r'], 1 => ['pipe', 'w'], 2 => ['pipe', 'w']], $pipes, $cwd);
    if (!is_resource($process)) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
    fclose($pipes[0]); $stdout = stream_get_contents($pipes[1]); fclose($pipes[1]); $stderr = stream_get_contents($pipes[2]); fclose($pipes[2]); $code = proc_close($process);
    if ($code !== 0 && !$allowFailure) respond(['ok' => false, 'code' => 'GIT_FAILED', 'message' => redactDeploymentText(trim($stderr ?: $stdout))]);
    return ['code' => $code, 'stdout' => substr($stdout ?: '', 0, 500000), 'stderr' => redactDeploymentText(substr($stderr ?: '', 0, 50000))];
}

// Inspects and rearranges a site's application root for a Git clone as the
// site user, so root never lists, hashes, copies, moves or deletes files
// there. Run with: <action> [args]. Exit codes: 2 invalid request, 3 failed,
// 5 partly deleted, 20-31 clone promotion steps (see gitPromotionFailure()).
const GIT_FILES_SCRIPT = <<<'PHP'
ini_set('display_errors', 'stderr');
error_reporting(E_ALL);

function kind(string $path): int
{
    $stat = @lstat($path);
    return is_array($stat) ? $stat['mode'] & 0170000 : 0;
}

/** Deletes an item without following links. */
function removeItem(string $path): bool
{
    $type = kind($path);
    if ($type !== 0040000) return $type === 0 || @unlink($path);
    $removed = true;
    foreach (@scandir($path) ?: [] as $name) {
        if ($name !== '.' && $name !== '..') $removed = removeItem($path . '/' . $name) && $removed;
    }
    return $removed && @rmdir($path);
}

/** Up to ten small top-level regular files, or null when the folder holds anything else. */
function inventory(string $root, array $ignored): ?array
{
    $names = @scandir($root);
    if ($names === false) return null;
    $entries = array_values(array_diff($names, ['.', '..', '.well-known'], $ignored));
    sort($entries, SORT_STRING);
    if (!$entries || count($entries) > 10) return null;
    $files = [];
    $total = 0;
    foreach ($entries as $name) {
        $path = $root . '/' . $name;
        if (kind($path) !== 0100000) return null;
        $size = @filesize($path);
        if (!is_int($size) || $size > 1048576) return null;
        $total += $size;
        if ($total > 2097152) return null;
        $sha256 = @hash_file('sha256', $path);
        if (!is_string($sha256)) return null;
        $files[] = ['name' => $name, 'size' => $size, 'sha256' => $sha256];
    }
    return $files;
}

/** Keeps the site's ACME challenge folder out of a cloned repository's status. */
function addExclude(string $repository): bool
{
    $info = $repository . '/.git/info';
    $exclude = $info . '/exclude';
    if (kind($repository . '/.git') !== 0040000 || kind($info) !== 0040000 || kind($exclude) !== 0100000) return false;
    $content = @file_get_contents($exclude);
    if (!is_string($content)) return false;
    foreach (preg_split('/\R/', $content) ?: [] as $line) {
        if (trim($line) === '/.well-known/') return true;
    }
    $temporary = $info . '/.panelavo-exclude-' . bin2hex(random_bytes(6));
    $updated = ($content === '' || str_ends_with($content, "\n") ? $content : $content . "\n") . "/.well-known/\n";
    if (@file_put_contents($temporary, $updated) === false) return false;
    $mode = @fileperms($exclude);
    @chmod($temporary, is_int($mode) ? $mode & 0777 : 0644);
    if (@rename($temporary, $exclude)) return true;
    @unlink($temporary);
    return false;
}

/** Copies preserved files back into the root, never over a changed file. */
function restorePreserved(string $root, array $files, string $backup): bool
{
    $restored = true;
    foreach ($files as $file) {
        $name = (string) ($file['name'] ?? '');
        $source = $backup . '/files/' . $name;
        $target = $root . '/' . $name;
        if ($name === '' || kind($source) !== 0100000) {
            $restored = false;
            continue;
        }
        if (kind($target) !== 0) {
            $hash = kind($target) === 0100000 ? @hash_file('sha256', $target) : false;
            if (!is_string($hash) || !hash_equals((string) ($file['sha256'] ?? ''), $hash)) $restored = false;
            continue;
        }
        if (!@copy($source, $target)) {
            $restored = false;
            continue;
        }
        $mode = @fileperms($source);
        if (is_int($mode)) @chmod($target, $mode & 0777);
    }
    return $restored;
}

$action = (string) ($argv[1] ?? '');
$args = array_map('strval', array_slice($argv, 2));
foreach ($args as $arg) {
    if ($arg === '') exit(2);
}

switch ($action) {
    case 'inspect':
        $directory = $args[0] ?? '';
        if ($directory === '' || $directory[0] !== '/') exit(2);
        if (kind($directory) !== 0040000) {
            echo json_encode(['exists' => false]);
            break;
        }
        $entries = array_values(array_diff(@scandir($directory) ?: [], ['.', '..']));
        sort($entries, SORT_STRING);
        $wellKnown = kind($directory . '/.well-known');
        echo json_encode([
            'exists' => true,
            'entries' => $entries,
            'wellKnown' => $wellKnown === 0 ? 'missing' : ($wellKnown === 0040000 ? 'directory' : 'other'),
            'inventory' => inventory($directory, array_slice($args, 1)),
        ], JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE);
        break;
    case 'exclude':
        if (!addExclude($args[0] ?? '')) exit(3);
        break;
    case 'remove':
        $path = $args[0] ?? '';
        if ($path === '' || $path[0] !== '/') exit(2);
        if (!removeItem($path)) exit(5);
        break;
    case 'promote':
        // Moves a finished clone from <root>/<temporary> into <root>. Scaffold
        // files are set aside and deleted afterwards; preserved files are first
        // copied into a private folder in the backups folder. Any failure puts
        // the original files back.
        [$root, $temporary, $style] = [$args[0] ?? '', $args[1] ?? '', $args[2] ?? ''];
        if ($root === '' || $root[0] !== '/' || kind($root) !== 0040000
            || preg_match('/^\.panelavo-clone-[a-f0-9]{16}$/', $temporary) !== 1
            || !in_array($style, ['none', 'scaffold', 'preserve'], true)) exit(2);
        $request = json_decode((string) stream_get_contents(STDIN), true);
        $expected = is_array($request) && is_array($request['files'] ?? null) ? array_values($request['files']) : [];
        $backups = is_array($request) ? (string) ($request['backups'] ?? '') : '';
        $clone = $root . '/' . $temporary;
        $fail = static function (int $code) use ($clone): never {
            removeItem($clone);
            exit($code);
        };
        if (kind($clone) !== 0040000) exit(20);
        $cloned = array_values(array_diff(@scandir($clone) ?: [], ['.', '..']));
        if (!in_array('.git', $cloned, true)) $fail(20);
        if (kind($root . '/.well-known') === 0040000 && !addExclude($clone)) $fail(21);
        $names = array_map(static fn($file): string => is_array($file) ? (string) ($file['name'] ?? '') : '', $expected);
        foreach ($cloned as $name) {
            if (kind($root . '/' . $name) !== 0 && !in_array($name, $names, true)) $fail(22);
        }
        if ($style !== 'none' && json_encode(inventory($root, [$temporary])) !== json_encode($expected)) $fail(23);

        $backup = null;
        if ($style === 'preserve') {
            $folder = $backups . '/preserved-git';
            $backup = $folder . '/' . gmdate('Ymd-His') . '-' . bin2hex(random_bytes(4));
            if ($backups === '' || $backups[0] !== '/' || kind($backups) !== 0040000
                || (kind($folder) === 0 && !@mkdir($folder, 0700)) || kind($folder) !== 0040000
                || !@mkdir($backup, 0700) || !@mkdir($backup . '/files', 0700)) $fail(24);
            @chmod($folder, 0700);
            $files = [];
            foreach ($expected as $file) {
                $name = (string) $file['name'];
                $source = $root . '/' . $name;
                $target = $backup . '/files/' . $name;
                $mode = @fileperms($source);
                $mode = is_int($mode) ? $mode & 0777 : 0600;
                if (kind($source) !== 0100000 || !@copy($source, $target)
                    || !hash_equals((string) ($file['sha256'] ?? ''), (string) @hash_file('sha256', $target))) {
                    removeItem($backup);
                    $fail(24);
                }
                @chmod($target, $mode);
                $files[] = $file + ['mode' => $mode];
            }
            $manifest = json_encode(['createdAt' => gmdate(DATE_ATOM), 'files' => $files], JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES);
            if (!is_string($manifest) || @file_put_contents($backup . '/manifest.json', $manifest) === false) {
                removeItem($backup);
                $fail(24);
            }
            @chmod($backup . '/manifest.json', 0600);
        }

        $staged = [];
        $scaffoldBackup = null;
        if ($style === 'scaffold') {
            $scaffoldBackup = $root . '/.panelavo-scaffold-' . bin2hex(random_bytes(8));
            if (!@mkdir($scaffoldBackup, 0700)) $fail(25);
            foreach ($names as $name) {
                if ($name === '' || !@rename($root . '/' . $name, $scaffoldBackup . '/' . $name)) {
                    $restored = true;
                    foreach (array_reverse($staged) as $done) {
                        if (!@rename($scaffoldBackup . '/' . $done, $root . '/' . $done)) $restored = false;
                    }
                    if ($restored) removeItem($scaffoldBackup);
                    $fail($restored ? 26 : 27);
                }
                $staged[] = $name;
            }
        } elseif ($style === 'preserve') {
            foreach ($names as $name) {
                if ($name === '' || !@unlink($root . '/' . $name)) $fail(restorePreserved($root, $expected, (string) $backup) ? 28 : 29);
                $staged[] = $name;
            }
        }

        $promoted = [];
        foreach ($cloned as $name) {
            if (@rename($clone . '/' . $name, $root . '/' . $name)) {
                $promoted[] = $name;
                continue;
            }
            $restored = true;
            foreach (array_reverse($promoted) as $done) {
                if (!@rename($root . '/' . $done, $clone . '/' . $done)) $restored = false;
            }
            if ($scaffoldBackup !== null) {
                foreach (array_reverse($staged) as $done) {
                    if (!@rename($scaffoldBackup . '/' . $done, $root . '/' . $done)) $restored = false;
                }
            } elseif ($style === 'preserve' && !restorePreserved($root, $expected, (string) $backup)) {
                $restored = false;
            }
            if (!$restored) exit(31);
            if ($scaffoldBackup !== null) removeItem($scaffoldBackup);
            $fail(30);
        }
        @rmdir($clone);
        if ($scaffoldBackup !== null) removeItem($scaffoldBackup);
        echo json_encode(['backup' => $backup], JSON_UNESCAPED_SLASHES);
        break;
    default:
        exit(2);
}
PHP;

function runGitFiles(Site $site, string $action, array $args, ?string $stdin = null): array
{
    $home = realSiteDirectory($site);
    if (!$home) respond(['ok' => false, 'code' => 'SITE_NOT_FOUND']);
    return runSiteCommand($site, array_merge([PHP_BINARY, '-n', '-r', GIT_FILES_SCRIPT, '--', $action], $args), 300, false, [], $home, $stdin);
}

/** An application root's entries and top-level file inventory, read as the site user. */
function siteRootInspection(Site $site, string $root, array $ignored = []): ?array
{
    $result = runGitFiles($site, 'inspect', array_merge([$root], $ignored));
    $state = $result['code'] === 0 ? json_decode($result['stdout'], true) : null;
    return is_array($state) && is_bool($state['exists'] ?? null) ? $state : null;
}

/** The response for a failed clone promotion (GIT_FILES_SCRIPT exit codes). */
function gitPromotionFailure(int $code): array
{
    [$status, $message] = [
        20 => ['GIT_FAILED', null],
        21 => ['GIT_FAILED', 'The cloned repository could not be set to ignore the ACME challenge folder.'],
        22 => ['GIT_FAILED', 'The repository conflicts with preserved website files.'],
        23 => ['DIRECTORY_NOT_EMPTY', 'The existing files changed while the repository was being staged. Nothing was replaced.'],
        24 => ['GIT_FAILED', 'The existing files could not be copied into the private backup.'],
        25 => ['GIT_FAILED', null],
        26 => ['GIT_FAILED', 'The original website files could not be staged and were restored.'],
        27 => ['SITE_UPDATE_FAILED', 'The original website files remain in protected staging because automatic restoration could not complete.'],
        28 => ['GIT_FAILED', 'The existing files could not be staged and were restored from the private backup.'],
        29 => ['SITE_UPDATE_FAILED', 'The existing files remain in the private backup because automatic restoration could not complete.'],
        30 => ['GIT_FAILED', 'The repository checkout could not be promoted; the original files were restored.'],
        31 => ['SITE_UPDATE_FAILED', 'Repository promotion failed and protected staging was retained because automatic restoration could not complete.'],
    ][$code] ?? ['GIT_FAILED', 'The repository could not be moved into place as the site user.'];
    return array_filter(['ok' => false, 'code' => $status, 'message' => $message], static fn($value): bool => $value !== null);
}

function freshSiteScaffoldPath(Site $site, bool $create): ?string
{
    $parent = dirname(PANELAVO_FRESH_SITE_SCAFFOLD_ROOT);
    foreach ([$parent, PANELAVO_FRESH_SITE_SCAFFOLD_ROOT] as $index => $directory) {
        if (is_link($directory)) return null;
        if (!is_dir($directory)) {
            if (!$create || !@mkdir($directory, $index === 0 ? 0755 : 0700, true)) return null;
        }
        $real = realpath($directory);
        $stat = @lstat($directory);
        if ($real !== $directory || !is_array($stat) || (int) ($stat['uid'] ?? -1) !== 0) return null;
    }
    @chmod(PANELAVO_FRESH_SITE_SCAFFOLD_ROOT, 0700);
    $identity = strtolower((string) $site->getId() . "\n" . (string) $site->getDomainName());
    return PANELAVO_FRESH_SITE_SCAFFOLD_ROOT . '/' . hash('sha256', $identity) . '.json';
}

function captureFreshSiteScaffold(Site $site): void
{
    $root = realpath(siteRootPath($site));
    if (!$root || !is_dir($root)) return;
    $files = siteRootInspection($site, $root)['inventory'] ?? null;
    $path = is_array($files) && $files ? freshSiteScaffoldPath($site, true) : null;
    if (!$path) return;
    $encoded = json_encode([
        'version' => 1,
        'siteId' => (string) $site->getId(),
        'domain' => strtolower((string) $site->getDomainName()),
        'root' => $root,
        'files' => $files,
    ], JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES);
    if (!is_string($encoded)) return;
    $temporary = $path . '.tmp-' . bin2hex(random_bytes(6));
    if (@file_put_contents($temporary, $encoded, LOCK_EX) === false) return;
    @chmod($temporary, 0600);
    if (!@rename($temporary, $path)) @unlink($temporary);
}

/** The scaffold manifest recorded at site creation, when $current (the root's inventory now) still matches it. */
function loadFreshSiteScaffold(Site $site, string $root, ?array $current): ?array
{
    $path = freshSiteScaffoldPath($site, false);
    if ($current === null || !$path || is_link($path) || !is_file($path)) return null;
    $manifest = json_decode((string) @file_get_contents($path), true);
    if (!is_array($manifest)
        || (int) ($manifest['version'] ?? 0) !== 1
        || (string) ($manifest['siteId'] ?? '') !== (string) $site->getId()
        || strtolower((string) ($manifest['domain'] ?? '')) !== strtolower((string) $site->getDomainName())
        || (string) ($manifest['root'] ?? '') !== $root
        || !is_array($manifest['files'] ?? null)) {
        return null;
    }
    return hash_equals(
        hash('sha256', json_encode($manifest['files'], JSON_UNESCAPED_SLASHES) ?: ''),
        hash('sha256', json_encode($current, JSON_UNESCAPED_SLASHES) ?: ''),
    ) ? ['path' => $path, 'files' => $current] : null;
}

function gitCloneReadiness(Site $site, ?string $root = null, array $ignored = []): array
{
    $root ??= siteRootPath($site);
    if (!is_dir($root)) return ['status' => 'empty', 'files' => [], 'detail' => 'The application folder will be created for the repository.'];
    $real = realpath($root);
    $state = $real ? siteRootInspection($site, $real, $ignored) : null;
    if (!$real || !$state) return ['status' => 'blocked', 'files' => [], 'detail' => 'The application folder could not be inspected safely.'];
    return gitCloneReadinessOf($site, $real, $state, $ignored);
}

/** Clone readiness from a siteRootInspection() of the real application root. */
function gitCloneReadinessOf(Site $site, string $real, array $state, array $ignored = []): array
{
    if (!$state['exists']) return ['status' => 'empty', 'files' => [], 'detail' => 'The application folder will be created for the repository.'];
    $entries = array_values(array_diff((array) ($state['entries'] ?? []), ['.well-known'], $ignored));
    if (!$entries) return ['status' => 'empty', 'files' => [], 'detail' => 'The application folder is empty.'];
    $inventory = is_array($state['inventory'] ?? null) ? $state['inventory'] : null;
    $scaffold = loadFreshSiteScaffold($site, $real, $inventory);
    if ($scaffold) return [
        'status' => 'scaffold',
        'files' => array_values(array_map(static fn(array $file): string => (string) $file['name'], $scaffold['files'])),
        'detail' => 'Only the unchanged website placeholder files created with this site are present.',
    ];
    if ($inventory) return [
        'status' => 'files',
        'files' => array_values(array_map(static fn(array $file): string => (string) $file['name'], $inventory)),
        'detail' => 'Small top-level files are present. They can be preserved in a private backup when explicitly requested.',
    ];
    return ['status' => 'blocked', 'files' => $entries, 'detail' => 'The folder contains directories, links, large files, or too many files to replace safely.'];
}

function gitChanges(Site $site): array
{
    $raw = runGit($site, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])['stdout'];
    if ($raw === '') return [];
    $records = explode("\0", $raw);
    $changes = [];
    for ($index = 0; $index < count($records); $index++) {
        $record = $records[$index];
        if ($record === '') continue;
        $status = substr($record, 0, 2);
        $path = substr($record, 3);
        $change = ['status' => $status, 'path' => $path];
        if (str_contains($status, 'R') || str_contains($status, 'C')) {
            $change['originalPath'] = $records[++$index] ?? '';
        }
        $changes[] = $change;
    }
    return $changes;
}

// A CloudPanel site user must be able to manage every path in its application
// root even when a rootful container or another runtime owns the inode. Keep
// ownership intact and grant only that site user read/write/traverse access.
// Default ACLs on every existing directory make the same access inherit onto
// future files and directories, including bind-mount writes from containers.
/**
 * Changes ACL entries on every entry of the current folder's tree. Links,
 * other filesystems, special files and hard-linked files owned by anyone but
 * the listed uids are skipped; each entry is opened relative to its open
 * parent and changed through its open handle, so swapping a name for a link
 * during the walk cannot redirect it. Run it through siteAclWalk().
 * Arguments: setfacl path, allowed owner uids (comma list), modify|remove,
 * the entries for every entry, the default entries for folders ("-": none).
 */
const SITE_ACL_REPAIR_SCRIPT = <<<'PY'
import os, stat, subprocess, sys
setfacl, owners, mode, access, defaults = sys.argv[1], set(int(x) for x in sys.argv[2].split(",")), sys.argv[3], sys.argv[4], sys.argv[5]
if mode not in ("modify", "remove"):
    sys.exit(2)
try:
    import resource
    soft, hard = resource.getrlimit(resource.RLIMIT_NOFILE)
    resource.setrlimit(resource.RLIMIT_NOFILE, (min(hard, 65536), hard))
except Exception:
    pass
PATH_FLAGS = getattr(os, "O_PATH", 0o10000000) | os.O_NOFOLLOW | os.O_CLOEXEC
DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
pid = os.getpid()
pending = []
errors = []
def flush():
    if not pending:
        return
    every = ["/proc/%d/fd/%d" % (pid, fd) for fd, _ in pending]
    folders = ["/proc/%d/fd/%d" % (pid, fd) for fd, isdir in pending if isdir]
    for spec, paths in ((access, every), (defaults, folders)):
        if paths and spec != "-":
            done = subprocess.run([setfacl, "--" + mode, spec, "--"] + paths, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
            if done.returncode != 0:
                errors.append(done.stderr.decode("utf-8", "replace").strip()[:300])
    for fd, _ in pending:
        os.close(fd)
    del pending[:]
def add(fd, isdir):
    pending.append((fd, isdir))
    if len(pending) >= 200:
        flush()
def same(fd, st):
    now = os.fstat(fd)
    return now.st_dev == st.st_dev and now.st_ino == st.st_ino
root = os.open(".", DIR_FLAGS)
device = os.fstat(root).st_dev
add(os.open(".", PATH_FLAGS), True)
stack = [root]
while stack:
    folder = stack.pop()
    try:
        names = [entry.name for entry in os.scandir(folder)]
    except OSError as error:
        errors.append(str(error)); os.close(folder); continue
    for name in names:
        try:
            st = os.stat(name, dir_fd=folder, follow_symlinks=False)
            if st.st_dev != device:
                continue
            if stat.S_ISDIR(st.st_mode):
                walk = os.open(name, DIR_FLAGS, dir_fd=folder)
                if not same(walk, st):
                    os.close(walk); continue
                handle = os.open(name, PATH_FLAGS, dir_fd=folder)
                if not same(handle, st):
                    os.close(handle); os.close(walk); continue
                add(handle, True)
                stack.append(walk)
            elif stat.S_ISREG(st.st_mode):
                # A hard link to a file the site user does not own may point
                # outside the tree; never widen access to it.
                if st.st_nlink > 1 and st.st_uid not in owners:
                    continue
                handle = os.open(name, PATH_FLAGS, dir_fd=folder)
                now = os.fstat(handle)
                if not same(handle, st) or not stat.S_ISREG(now.st_mode) or (now.st_nlink > 1 and now.st_uid not in owners):
                    os.close(handle); continue
                add(handle, False)
        except FileNotFoundError:
            continue
        except OSError as error:
            errors.append("%s: %s" % (name, error))
    os.close(folder)
flush()
if errors:
    sys.stderr.write("\n".join(errors[:5]) + "\n")
    sys.exit(1)
PY;

/** Runs SITE_ACL_REPAIR_SCRIPT as root from the real folder $directory. */
function siteAclWalk(Site $site, string $directory, string $setfacl, array $owners, bool $grant, string $access, string $defaults): array
{
    $owners = array_values(array_unique(array_map('intval', $owners)));
    return runPinnedAsRoot($site, $directory, [
        '/usr/bin/python3', '-I', '-S', '-c', SITE_ACL_REPAIR_SCRIPT,
        $setfacl, implode(',', $owners), $grant ? 'modify' : 'remove', $access, $defaults,
    ]);
}

function ensureSiteProjectAccess(Site $site): void
{
    $root = realpath(siteRootPath($site));
    if (!$root || !is_dir($root)) return;
    $user = (string) $site->getUser();
    $homeRoot = realSiteDirectory($site, 'htdocs');
    if (!$homeRoot || ($root !== $homeRoot && !str_starts_with($root, $homeRoot . '/'))) {
        respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
    }
    $setfacl = findSiteTool('/root', 'setfacl', true);
    $getfacl = findSiteTool('/root', 'getfacl', true);
    if (!$setfacl || !$getfacl) {
        respond([
            'ok' => false,
            'code' => 'TOOL_UNAVAILABLE',
            'message' => 'Project access enforcement requires the acl package. Run the trusted Panelavo setup.sh as root.',
        ]);
    }

    // The root default entry is the initialization marker. Once present, all
    // descendants created under the managed tree inherit the invariant, so
    // ordinary workspace reads do not repeatedly traverse large repositories.
    $current = runSiteCommand($site, [$getfacl, '--absolute-names', '--omit-header', $root], 30, true);
    $quotedUser = preg_quote($user, '/');
    if ($current['code'] === 0
        && preg_match('/^user:' . $quotedUser . ':rwx$/m', $current['stdout'])
        && preg_match('/^default:user:' . $quotedUser . ':rwx$/m', $current['stdout'])) {
        return;
    }

    // Root walks a tree the site user can change while it runs, so it never
    // acts on a path name there: siteAclWalk() opens every entry
    // relative to its open parent without following links and hands setfacl
    // the open handle (/proc/<pid>/fd/N).
    $identity = function_exists('posix_getpwnam') ? posix_getpwnam($user) : false;
    if (!is_array($identity) || (int) $identity['uid'] < 1000) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
    $repair = siteAclWalk($site, $root, $setfacl, [(int) $identity['uid']], true, 'u:' . $user . ':rwX,m::rwX', 'd:u:' . $user . ':rwx,d:m::rwx');
    if ($repair['code'] !== 0) {
        respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'Could not grant the site user project access: ' . trim($repair['stderr'] ?: $repair['stdout'])]);
    }
}

// Sections whose reads run as the site user inside the application tree. Only
// these need the project ACL invariant checked first; other section reads use
// CloudPanel's database, fixed system paths, or root-only reads.
const SITE_SECTIONS_READING_PROJECT_TREE = ['file-manager', 'git', 'actions', 'env', 'backups'];
const MAX_BATCHED_SITE_SECTIONS = 4;

/**
 * The section names one site-section request asks for: either the legacy
 * single `section` or a `sections` list of 1-4 unique, well-formed names.
 */
function requestedSiteSections(array $input): array
{
    if (!array_key_exists('sections', $input)) return [(string) ($input['section'] ?? '')];
    $sections = $input['sections'];
    if (!is_array($sections) || !array_is_list($sections) || $sections === []
        || count($sections) > MAX_BATCHED_SITE_SECTIONS || array_key_exists('section', $input)) {
        invalidBrokerRequest();
    }
    foreach ($sections as $section) {
        if (!is_string($section) || preg_match('/^[a-z][a-z0-9-]{0,31}$/', $section) !== 1) invalidBrokerRequest();
    }
    if (count(array_unique($sections)) !== count($sections)) invalidBrokerRequest();
    return $sections;
}

function siteSectionData(Site $site, User $user, string $section): array
{
    return match ($section) {
        'vhost' => ['content' => @file_get_contents('/etc/nginx/sites-enabled/' . $site->getDomainName() . '.conf') ?: ''],
        'databases' => databaseGatewaySection($site),
        'certificates' => ['items' => array_map(fn($cert) => [
            'id' => (string) $cert->getId(),
            'type' => certificateType((int) $cert->getType()),
            'domains' => $cert->getDomains(),
            'expiresAt' => $cert->getExpiresAt()?->format(DATE_ATOM),
            'default' => isServedCertificate($site, $cert),
        ], $site->getCertificates()->toArray())],
        'security' => [
            'blockedIps' => array_map(fn($item) => $item->getIp(), $site->getBlockedIps()->toArray()),
            'blockedBots' => array_map(fn($item) => $item->getName(), $site->getBlockedBots()->toArray()),
            'basicAuth' => $site->getBasicAuth() ? [
                'active' => $site->getBasicAuth()->getIsActive(),
                'username' => $site->getBasicAuth()->getUserName(),
            ] : null,
            'cloudflareOnly' => $site->allowTrafficFromCloudflareOnly(),
        ],
        'users' => [
            'primary' => $site->getUser(),
            'ssh' => array_map(fn($item) => $item->getUserName(), $site->getSshUsers()->toArray()),
            'ftp' => array_map(fn($item) => ['username' => $item->getUserName(), 'home' => $item->getHomeDirectory()], $site->getFtpUsers()->toArray()),
            'keyPair' => siteKeyPair($site),
        ],
        'file-manager' => fileManagerListing($site, null),
        'git' => gitSection($site),
        'actions' => actionsSection($site, $user),
        'env' => envSection($site),
        'backups' => backupsSection($site),
        'terminal' => [
            'user' => $site->getUser(),
            'home' => '/home/' . $site->getUser(),
            'root' => siteRootPath($site),
        ],
        'cloud-ssh-host' => cloudSshHostIdentity(),
        'cron-jobs' => ['sitePath' => siteRootPath($site), 'items' => array_map('cronJobView', $site->getCronJobs()->toArray())],
        'logs' => (function () use ($site) {
            $listing = siteLogs($site, 'list');
            $files = is_array($listing['files'] ?? null) ? $listing['files'] : [];
            return array_filter([
                'path' => '/home/' . $site->getUser() . '/logs',
                'items' => array_column($files, 'name'),
                'files' => $files,
                'error' => $listing['error'] ?? null,
            ], static fn($value) => $value !== null);
        })(),
        default => ['site' => publicSite($site)],
    };
}

/**
 * A cron command's paused state. CloudPanel has no paused flag, so a paused
 * job keeps its line in /etc/cron.d with the command commented out: cron
 * still starts /bin/sh, which ignores the comment. Returns [paused, the
 * command without the comment mark].
 */
function cronCommandState(string $command): array
{
    $paused = str_starts_with(ltrim($command), '#');
    return [$paused, $paused ? ltrim(substr(ltrim($command), 1)) : $command];
}

/**
 * The five schedule fields and the command lines joined with &&, or null
 * when either is invalid. Fields hold only cron syntax (digits, names, *,
 * commas, slashes, hyphens), and neither can carry a line break, so no input
 * can add a line to the site's crontab.
 */
function cronJobInput(array $operation): ?array
{
    if (!is_string($operation['schedule'] ?? null) || !is_string($operation['command'] ?? null)) return null;
    if (str_contains($operation['schedule'] . $operation['command'], "\0")) return null;
    $fields = preg_split('/\s+/', trim($operation['schedule'])) ?: [];
    if (count($fields) !== 5) return null;
    foreach ($fields as $field) {
        if (preg_match('#^[0-9A-Za-z*,/-]{1,64}$#', $field) !== 1) return null;
    }
    $lines = array_values(array_filter(array_map('trim', preg_split('/\R/', $operation['command']) ?: []), static fn(string $line): bool => $line !== ''));
    $command = implode(' && ', $lines);
    if ($lines === [] || count($lines) > 20 || strlen($command) > 10000) return null;
    return [$fields, $command];
}

/**
 * Newest start per job in `journalctl -t CRON -o short-unix -r` output for
 * $user. $jobs maps job id => the command as cron logs it; a long command may
 * be logged cut short, so a logged prefix of 200 bytes or more also matches.
 * Returns [['id' => id, 'startedAt' => Unix time], ...].
 */
function cronRunsFromJournal(string $output, string $user, array $jobs): array
{
    $pattern = '/^(\d+)(?:\.\d+)? \S+ CRON\[\d+\]: \(' . preg_quote($user, '/') . '\) CMD \((.*)\)$/';
    $runs = [];
    foreach (explode("\n", $output) as $line) {
        if (count($runs) === count($jobs)) break;
        if (preg_match($pattern, rtrim($line, "\r"), $match) !== 1) continue;
        foreach ($jobs as $id => $command) {
            if (isset($runs[$id])) continue;
            if ($match[2] === $command || (strlen($match[2]) >= 200 && str_starts_with($command, $match[2]))) $runs[$id] = (int) $match[1];
        }
    }
    return array_map(static fn($id, int $at): array => ['id' => (string) $id, 'startedAt' => $at], array_keys($runs), array_values($runs));
}

/**
 * A crontab command as cron runs it: an unescaped % ends the command and the
 * rest is sent on standard input with each further % read as a line break;
 * \% stands for a literal %. Returns [command, standard input or null].
 */
function cronShellCommand(string $command): array
{
    $parts = [''];
    $length = strlen($command);
    for ($index = 0; $index < $length; $index++) {
        $character = $command[$index];
        $last = count($parts) - 1;
        if ($character === '\\' && ($command[$index + 1] ?? '') === '%') {
            $parts[$last] .= '%';
            $index++;
        } elseif ($character === '%') {
            $parts[] = '';
        } else {
            $parts[$last] .= $character;
        }
    }
    $shell = array_shift($parts);
    return [$shell, $parts === [] ? null : implode("\n", $parts) . "\n"];
}

/** A cron job as the panel shows it; a paused job's command is shown without its comment mark. */
function cronJobView(CronJob $job): array
{
    [$paused, $command] = cronCommandState((string) $job->getCommand());
    return [
        'id' => (string) $job->getId(),
        'schedule' => $job->getSchedule(),
        'command' => $command,
        'expression' => $job->getCrontabExpression(),
        'paused' => $paused,
    ];
}

/** The cron job with this id when it belongs to $site. */
function siteCronJob($manager, Site $site, mixed $id): CronJob
{
    $job = is_int($id) || (is_string($id) && ctype_digit($id)) ? $manager->getRepository(CronJob::class)->find((int) $id) : null;
    if (!$job instanceof CronJob || $job->getSite()?->getId() !== $site->getId()) {
        respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'That cron job no longer exists. Refresh the list.']);
    }
    return $job;
}

/**
 * Runs a job's command once now, as cron would: /bin/sh -c as the site user,
 * from its home folder, with cron's default PATH. Output is capped at 64 KiB
 * and the run at five minutes.
 */
function runCronJobNow(Site $site, string $command): array
{
    $home = realSiteDirectory($site);
    if ($home === null) respond(['ok' => false, 'code' => 'SITE_NOT_FOUND']);
    $started = microtime(true);
    [$shell, $input] = cronShellCommand($command);
    $result = runSiteCommand($site, ['/bin/sh', '-c', $shell], 300, false, ['SHELL' => '/bin/sh', 'PATH' => '/usr/bin:/bin'], $home, $input, 65536);
    return ['run' => [
        'exitCode' => $result['code'],
        'timedOut' => $result['timedOut'],
        'stdout' => $result['stdout'],
        'stderr' => $result['stderr'],
        'durationMs' => (int) round((microtime(true) - $started) * 1000),
    ]];
}

/** When cron last started each of the site's jobs in the past eight days, from the system journal. */
function cronJobRuns(Site $site): array
{
    $user = (string) $site->getUser();
    $journal = array_values(array_filter(['/usr/bin/journalctl', '/bin/journalctl'], 'is_executable'))[0] ?? null;
    $jobs = [];
    // Cron logs the shell part of a command (see cronShellCommand()). A paused
    // job still starts /bin/sh with its commented line, so match the command
    // without the mark: the last start shown is the last real run.
    foreach ($site->getCronJobs() as $job) $jobs[(string) $job->getId()] = cronShellCommand(cronCommandState((string) $job->getCommand())[1])[0];
    if ($journal === null || $jobs === [] || preg_match('/^[A-Za-z0-9._-]{1,64}$/', $user) !== 1) return [];
    $result = runAsAccount(null, '', [
        '/usr/bin/timeout', '--signal=KILL', '30s', $journal, '-t', 'CRON', '--since', '-192h', '-r', '-n', '5000', '-o', 'short-unix', '-q', '--no-pager',
        '--grep', '^\(' . preg_quote($user, '/') . '\) CMD \(',
    ], '', 30, 8388608);
    return cronRunsFromJournal($result['stdout'], $user, $jobs);
}

function runDumpSigningSelfTest(): never
{
    $assert = static function (bool $condition, string $message): void {
        if (!$condition) throw new RuntimeException($message);
    };
    $key = str_repeat('ab', 32);
    $fields = ['site-1', 'app', 'databases/app.sql.gz', 120, str_repeat('c', 64)];
    $signature = databaseDumpSignature($key, ...$fields);
    $assert(preg_match('/^[a-f0-9]{64}$/', $signature) === 1, 'a signature is a SHA-256 HMAC');
    $assert($signature === databaseDumpSignature($key, ...$fields), 'signatures are stable');
    $assert($signature === databaseDumpSignature($key, 'site-1', 'app', 'databases/app.sql.gz', 120, str_repeat('C', 64)), 'the digest is compared in lower case');
    foreach ([[0, 'site-2'], [1, 'other'], [2, 'databases/other.sql.gz'], [3, 121], [4, str_repeat('d', 64)]] as [$index, $value]) {
        $changed = $fields;
        $changed[$index] = $value;
        $assert(!hash_equals($signature, databaseDumpSignature($key, ...$changed)), 'field ' . $index . ' must be signed');
    }
    $assert(!hash_equals($signature, databaseDumpSignature(str_repeat('ef', 32), ...$fields)), 'another key gives another signature');
    $payloads = backupPayloads(['databases' => [
        ['name' => 'app', 'file' => 'databases/app.sql.gz', 'bytes' => 120, 'sha256' => str_repeat('c', 64), 'signature' => $signature],
        ['name' => 'old', 'file' => 'databases/old.sql.gz', 'bytes' => 1, 'sha256' => str_repeat('e', 64)],
    ]], 'databases');
    $assert(($payloads[0]['signature'] ?? null) === $signature && array_key_exists('signature', $payloads[1]) && $payloads[1]['signature'] === null, 'payloads carry their signature, or null');
    foreach (['dump.sql', '/htdocs/app/db.SQL.GZ/', 'backups/old/app.sql.gz'] as $valid) {
        $assert(databaseImportPath($valid) === trim($valid, '/'), 'import path ' . $valid . ' is valid');
    }
    foreach (['', '/', 'dump.txt', 'dump.sql.zip', '../x.sql', 'a/../b.sql', 'a//b.sql', './a.sql', "a\0.sql", str_repeat('a', 1021) . '.sql', ['a.sql'], null] as $invalid) {
        $assert(databaseImportPath($invalid) === null, 'import path ' . json_encode($invalid) . ' is refused');
    }
    echo "Database dump signing self-test passed.\n";
    exit(0);
}

function runCronSelfTest(): never
{
    $assert = static function (bool $condition, string $message): void {
        if (!$condition) throw new RuntimeException($message);
    };
    $assert(cronCommandState('# php artisan schedule:run') === [true, 'php artisan schedule:run'], 'a commented command is paused');
    $assert(cronCommandState('  #php a') === [true, 'php a'], 'leading space and no gap still pause');
    $assert(cronCommandState('php a # note') === [false, 'php a # note'], 'a trailing comment does not pause');

    $valid = cronJobInput(['schedule' => ' */5  1-5 * jan mon-fri ', 'command' => "cd /home/site/htdocs/app\r\n\nphp artisan schedule:run\n0"]);
    $assert($valid === [['*/5', '1-5', '*', 'jan', 'mon-fri'], 'cd /home/site/htdocs/app && php artisan schedule:run && 0'], 'valid input must normalize: ' . json_encode($valid));
    foreach ([
        ['schedule' => '* * * *', 'command' => 'true'],
        ['schedule' => '* * * * * *', 'command' => 'true'],
        ['schedule' => '* * * * ;rm', 'command' => 'true'],
        ['schedule' => '* * * * *', 'command' => " \n "],
        ['schedule' => '* * * * *', 'command' => implode("\n", array_fill(0, 21, 'true'))],
        ['schedule' => '* * * * *', 'command' => str_repeat('x', 10001)],
        ['schedule' => '* * * * *', 'command' => "true\0"],
        ['schedule' => '* * * * *', 'command' => "tr\0ue"],
        ['schedule' => "* * * * *\0", 'command' => 'true'],
        ['schedule' => ['*'], 'command' => 'true'],
        ['schedule' => '* * * * *'],
    ] as $invalid) {
        $assert(cronJobInput($invalid) === null, 'invalid input must be refused: ' . json_encode($invalid));
    }

    $assert(cronShellCommand('php a.php') === ['php a.php', null], 'a plain command has no input');
    $assert(cronShellCommand('date +\\%F > out') === ['date +%F > out', null], 'an escaped % stays in the command');
    $assert(cronShellCommand('mail -s hi root%line one%line \\%2') === ['mail -s hi root', "line one\nline %2\n"], 'an unescaped % starts the input');
    $assert(cronShellCommand('a \\b') === ['a \\b', null], 'other backslashes are kept');

    $long = '/bin/sh -c ' . str_repeat('a', 300);
    $journal = implode("\n", [
        '1796942701.917362 host CRON[3]: (site-1) CMD (/bin/sh run.sh > /dev/null 2>&1)',
        '1796942700.100000 host CRON[2]: (site-10) CMD (php artisan schedule:run)',
        '1796942600.100000 host CRON[2]: (site-1) CMD (' . substr($long, 0, 250) . ')',
        '1796942401.803028 host CRON[1]: (site-1) CMD (/bin/sh run.sh > /dev/null 2>&1)',
        '1796942000.000000 host CRON[1]: (site-1) CMD (php artisan schedule:run)',
    ]);
    $runs = cronRunsFromJournal($journal, 'site-1', ['7' => '/bin/sh run.sh > /dev/null 2>&1', '8' => 'php artisan schedule:run', '9' => $long, '10' => 'never']);
    $assert($runs === [
        ['id' => '7', 'startedAt' => 1796942701],
        ['id' => '9', 'startedAt' => 1796942600],
        ['id' => '8', 'startedAt' => 1796942000],
    ], 'the newest start per job, for this user only, with long commands matched by prefix: ' . json_encode($runs));
    echo "Cron job self-test passed.\n";
    exit(0);
}

function invalidBrokerRequest(): never
{
    respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
}

function brokerString(
    array $input,
    string $key,
    int $minimum,
    int $maximum,
    ?string $pattern = null,
): string {
    $value = $input[$key] ?? null;
    if (!is_string($value) || strlen($value) < $minimum || strlen($value) > $maximum) {
        invalidBrokerRequest();
    }
    if ($pattern !== null && preg_match($pattern, $value) !== 1) invalidBrokerRequest();
    return $value;
}

function brokerDomainValue(mixed $value): string
{
    if (!is_string($value)) invalidBrokerRequest();
    $domain = strtolower(trim($value));
    if (strlen($domain) > 253 || preg_match('/^(?=.{1,253}$)(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/', $domain) !== 1) {
        invalidBrokerRequest();
    }
    return $domain;
}

function brokerPassword(mixed $value): string
{
    if (!is_string($value) || strlen($value) < 12 || strlen($value) > 128 || preg_match('/[\x00-\x1f\x7f]/', $value)) {
        invalidBrokerRequest();
    }
    return $value;
}

function brokerRuntimeValue(mixed $value): string
{
    if (!is_string($value) || preg_match('/^[A-Za-z0-9._-]{1,32}$/', $value) !== 1) invalidBrokerRequest();
    return $value;
}

function brokerPortValue(mixed $value): int
{
    if (!is_int($value) && !(is_string($value) && ctype_digit($value))) invalidBrokerRequest();
    $port = (int) $value;
    if ($port < 1024 || $port > 65535) invalidBrokerRequest();
    return $port;
}

function panelavoRuntimeDir(): string
{
    $path = '/run/panelavo';
    if (is_link($path)) respond(['ok' => false, 'code' => 'BROKER_INTEGRITY_FAILED'], 1);
    if (!is_dir($path) && !mkdir($path, 0700, true)) {
        respond(['ok' => false, 'code' => 'BROKER_INTEGRITY_FAILED'], 1);
    }
    $real = realpath($path);
    $mode = @fileperms($path);
    if ($real !== $path || @fileowner($path) !== 0 || $mode === false || (($mode & 0077) !== 0)) {
        respond(['ok' => false, 'code' => 'BROKER_INTEGRITY_FAILED'], 1);
    }
    return $path;
}

function runClpctl(array $args, int $timeout = 90): array
{
    foreach ($args as $arg) {
        if (!is_string($arg) || str_contains($arg, "\0") || strlen($arg) > 4096) invalidBrokerRequest();
    }
    $timeout = max(1, min($timeout, 900));
    $command = array_merge([
        '/usr/bin/timeout', '--signal=KILL', $timeout . 's',
        '/usr/bin/env', '-i',
        'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        'HOME=/root',
        'LANG=C.UTF-8',
        '/usr/bin/clpctl',
    ], $args);
    $process = proc_open(
        $command,
        [0 => ['pipe', 'r'], 1 => ['pipe', 'w'], 2 => ['pipe', 'w']],
        $pipes,
        '/',
    );
    if (!is_resource($process)) respond(['ok' => false, 'code' => 'CLPCTL_FAILED']);
    fclose($pipes[0]);
    $stdout = substr((string) stream_get_contents($pipes[1]), 0, 500000);
    fclose($pipes[1]);
    $stderr = substr((string) stream_get_contents($pipes[2]), 0, 100000);
    fclose($pipes[2]);
    $code = proc_close($process);
    return [
        'code' => $code,
        'timedOut' => in_array($code, [124, 137], true),
        'stdout' => $stdout,
        'stderr' => $stderr,
    ];
}

function finishClpctl(array $result, ?array $data = null): never
{
    if (($result['code'] ?? 1) !== 0) {
        $detail = trim((string) (($result['stderr'] ?? '') ?: ($result['stdout'] ?? '')));
        respond([
            'ok' => false,
            'code' => !empty($result['timedOut']) ? 'REQUEST_TIMEOUT' : 'CLPCTL_FAILED',
            // The Node boundary maps this to a fixed public message. Keeping a
            // bounded detail here preserves duplicate/validation classification.
            'message' => substr($detail, 0, 2000),
        ]);
    }
    respond(['ok' => true] + ($data === null ? [] : ['data' => $data]));
}

/** $duringMove: also while the website is part of a move (see refuseWhileMoving()). */
function requireSiteWriter($manager, User $user, string $domain, bool $panelAdmin, bool $duringMove = false): Site
{
    $site = authorizedSite($manager, $user, $domain);
    if (!in_array($user->getRole(), [User::ROLE_ADMIN, User::ROLE_SITE_MANAGER], true) && !$panelAdmin) {
        respond(['ok' => false, 'code' => 'FORBIDDEN']);
    }
    if (!$duringMove) refuseWhileMoving((string) $site->getDomainName());
    return $site;
}

function gitChangedPath(Site $site, string $requested): array
{
    if ($requested === '' || str_contains($requested, "\0")) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
    foreach (gitChanges($site) as $change) {
        if (hash_equals((string) $change['path'], $requested)) return $change;
    }
    respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
}

function gitFileDiff(Site $site, array $change): string
{
    $path = (string) $change['path'];
    if ($change['status'] === '??') {
        return runGit($site, ['diff', '--no-index', '--no-color', '--', '/dev/null', $path], true)['stdout'];
    }
    $result = runGit($site, ['diff', '--no-color', 'HEAD', '--', $path], true);
    if ($result['code'] === 0) return $result['stdout'];
    $cached = runGit($site, ['diff', '--cached', '--no-color', '--', $path], true)['stdout'];
    $working = runGit($site, ['diff', '--no-color', '--', $path], true)['stdout'];
    return $cached . $working;
}


function deploymentHttpSucceeded(string $output): bool
{
    preg_match_all('/HTTP (\d{3})/', $output, $matches);
    $status = (int) (end($matches[1]) ?: 0);
    return $status >= 200 && $status < 400;
}

function composeDeploymentReady(string $output, array $services, array $configuration, string $entry): bool
{
    $rows = json_decode(trim($output), true);
    if (!is_array($rows) || !array_is_list($rows)) {
        $rows = [];
        foreach (preg_split('/\R/', trim($output)) ?: [] as $line) {
            $row = json_decode($line, true);
            if (is_array($row)) $rows[] = $row;
        }
    }
    $completed = [];
    foreach ($configuration as $service) foreach ((array) ($service['depends_on'] ?? []) as $name => $dependency) {
        if (is_array($dependency) && ($dependency['condition'] ?? '') === 'service_completed_successfully') $completed[] = $name;
    }
    foreach ($services as $service) {
        if (!empty($configuration[$service]['profiles'])) continue;
        $instances = array_values(array_filter($rows, static fn($row): bool => is_array($row) && ($row['Service'] ?? '') === $service));
        if (!$instances) return false;
        foreach ($instances as $row) {
            if ($service !== $entry && in_array($service, $completed, true) && ($row['State'] ?? '') === 'exited' && ($row['ExitCode'] ?? -1) === 0) continue;
            if (($row['State'] ?? '') !== 'running' || !in_array($row['Health'] ?? '', ['', 'healthy'], true)) return false;
        }
    }
    return count($services) > 0;
}

function redactDeploymentText(string $value): string
{
    $value = preg_replace('#\b(Bearer\s+)[A-Za-z0-9._~+/-]+=*#i', '$1[redacted]', $value) ?? '';
    $value = preg_replace('#(https?://)[^\s/]*@#i', '$1[redacted]@', $value) ?? '';
    return preg_replace('/\b((?:password|passwd|token|secret|api[_-]?key|authorization)\s*[:=]\s*)([^\s,;]+)/i', '$1[redacted]', $value) ?? '';
}

function deploymentEvent(array $event): void
{
    if (empty($GLOBALS['panelavoDeploymentEvents'])) return;
    fwrite(STDERR, 'PANELAVO_EVENT ' . json_encode($event, JSON_INVALID_UTF8_SUBSTITUTE | JSON_UNESCAPED_SLASHES) . "\n");
    fflush(STDERR);
}

function deploymentSiteLock(Site $site)
{
    $lock = @fopen(panelavoRuntimeDir() . '/panelavo-operations-' . $site->getUser() . '.lock', 'c');
    if (!$lock || !flock($lock, LOCK_EX | LOCK_NB)) respond(['ok' => false, 'code' => 'OPERATION_BUSY']);
    return $lock;
}

function validateDeploymentBranch(Site $site, string $branch): void
{
    if (!preg_match('#^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$#', $branch) || str_contains($branch, '..') || str_contains($branch, '//') || str_ends_with($branch, '/') || str_ends_with($branch, '.') || preg_match('#(?:^|/)\.|\.lock(?:/|$)#', $branch) || (is_dir(siteRootPath($site)) && runGit($site, ['check-ref-format', 'refs/heads/' . $branch], true)['code'] !== 0)) {
        respond(['ok' => false, 'code' => 'INVALID_REQUEST', 'message' => 'Choose a valid branch name.']);
    }
}

function updateDeploymentSource(Site $site, string $branch, ?string $expected): array
{
    if (gitChanges($site)) respond(['ok' => false, 'code' => 'GIT_CONFLICT', 'message' => 'Local changes or untracked files must be committed, moved, or explicitly discarded before updating. No files were stashed.']);
    $current = trim(runGit($site, ['branch', '--show-current'])['stdout']);
    if ($branch === '') $branch = $current;
    validateDeploymentBranch($site, $branch);
    if ($current !== $branch) respond(['ok' => false, 'code' => 'GIT_CONFLICT', 'message' => 'Check out the configured deployment branch before deploying. Detached checkouts cannot deploy latest changes.']);
    deploymentEvent(['type' => 'source', 'label' => 'Update source files', 'status' => 'running']);
    runGit($site, ['fetch', '--no-tags', 'origin', 'refs/heads/' . $branch]);
    $commit = trim(runGit($site, ['rev-parse', '--verify', 'FETCH_HEAD^{commit}'])['stdout']);
    if ($expected !== null && $commit !== $expected) respond(['ok' => false, 'code' => 'GIT_CONFLICT', 'message' => 'The tested commit is no longer the deployment branch tip. Run checks on the latest commit.']);
    if (runGit($site, ['merge-base', '--is-ancestor', 'HEAD', $commit], true)['code'] !== 0) respond(['ok' => false, 'code' => 'GIT_CONFLICT', 'message' => 'The local branch has diverged. Resolve it in Advanced Git tools before deploying.']);
    runGit($site, ['merge', '--ff-only', '--no-edit', $commit]);
    deploymentEvent(['type' => 'source', 'label' => 'Source files updated', 'status' => 'succeeded', 'commit' => $commit]);
    return ['status' => 'updated', 'commit' => $commit, 'branch' => $branch, 'localChanges' => false];
}

function resolveCustomDeployment(Site $site, array $state, array $operations): array
{
    if (count($operations) > 10) invalidBrokerRequest();
    $allowed = ['node-install','node-run','npm-install','npm-ci','npm-run','composer-install','composer-install-production','composer-validate','python-create-venv','python-install','pip-install','artisan-optimize','artisan-optimize-clear','artisan-migrate','artisan-storage-link','artisan-queue-restart','symfony-cache-clear','wp-cache-flush','wp-cron-run','django-check-deploy','django-migrate','django-collectstatic','compose-validate','compose-pull','compose-deploy','compose-up','compose-restart','compose-ps','pm2-start','pm2-restart','pm2-restart-one','pm2-save','upstream-check'];
    $steps = [];
    foreach ($operations as $operation) {
        if (!is_array($operation) || array_diff(array_keys($operation), ['command','script','name']) || !in_array($operation['command'] ?? '', $allowed, true)) invalidBrokerRequest();
        $command = $operation['command'];
        $step = resolveOperationStep($site, $state, $command, $operation);
        if (!empty($step['asRoot'])) respond(['ok' => false, 'code' => 'FORBIDDEN']);
        $steps[] = $step;
        if ($command === 'python-create-venv') {
            $state['hasPythonVenv'] = true;
            $state['venvPython'] = $state['path'] . '/.venv/bin/python';
        }
    }
    return $steps;
}

function deploymentHealthStep(Site $site, array $state, string $path): array
{
    if (!preg_match('#^/(?!/)[A-Za-z0-9/._~!$&\'()*+,;=:@%?-]*$#', $path) || strlen($path) > 512 || preg_match('/%(?:0[0-9a-f]|1[0-9a-f]|7f)/i', $path)) invalidBrokerRequest();
    $state['healthPath'] = $path;
    if (!empty($state['expectedPort'])) return resolveOperationStep($site, $state, 'runtime-port-verify', []);
    if (empty($state['tools']['curl']['available'])) respond(['ok' => false, 'code' => 'TOOL_UNAVAILABLE']);
    return ['command' => 'health-check', 'label' => 'Check website response', 'args' => ['curl', '--fail', '--silent', '--show-error', '--output', '/dev/null', '--connect-timeout', '3', '--max-time', '10', '--retry', '12', '--retry-all-errors', '--retry-delay', '5', '--retry-max-time', '90', '--resolve', $site->getDomainName() . ':443:127.0.0.1', '--write-out', 'HTTP %{http_code}', 'https://' . $site->getDomainName() . $path], 'timeout' => 120, 'asRoot' => false];
}

function deploymentRun(Site $site, array $steps): array
{
    $started = gmdate(DATE_ATOM);
    $results = executeOperationSteps($site, $steps);
    $last = end($results) ?: ['exitCode' => 1, 'timedOut' => false];
    return ['exitCode' => $last['exitCode'], 'timedOut' => $last['timedOut'], 'startedAt' => $started, 'finishedAt' => gmdate(DATE_ATOM), 'steps' => $results];
}

function manageDeployment(Site $site, User $user, array $operation): array
{
    $lock = deploymentSiteLock($site);
    try {
        $GLOBALS['panelavoDeploymentEvents'] = $operation['action'] === 'deployment';
        $action = (string) ($operation['action'] ?? '');
        $healthPath = (string) ($operation['healthPath'] ?? '/');
        $custom = $operation['deployOperations'] ?? [];
        if (!is_array($custom)) invalidBrokerRequest();
        $resolveSteps = static function () use ($site, $user, $healthPath, $custom): array {
            $state = operationsState($site, $user);
            $health = deploymentHealthStep($site, $state, $healthPath);
            $state['healthPath'] = $healthPath;
            if ($custom) $steps = resolveCustomDeployment($site, $state, $custom);
            else {
                $plan = !empty($state['hasCompose']) ? 'compose' : match ($site->getType()) {
                    Site::TYPE_NODEJS => 'node', Site::TYPE_PYTHON => 'python',
                    Site::TYPE_STATIC => !empty($state['hasBuildScript']) ? 'static-build' : null,
                    Site::TYPE_PHP => (!empty($state['hasComposer']) || !empty($state['hasPackageJson'])) ? 'php' : null,
                    default => null,
                };
                $steps = $plan ? resolveDeploymentPlan($site, $state, $plan) : [];
            }
            if (!empty($state['hasCompose']) && !in_array('compose-wait', array_column($steps, 'command'), true)) $steps[] = resolveOperationStep($site, $state, 'compose-wait', []);
            // Always finish with the configured health path, including custom recipes.
            $steps = array_values(array_filter($steps, static fn(array $step): bool => !in_array($step['command'], ['runtime-port-verify','compose-port-verify'], true)));
            $steps[] = $health;
            return $steps;
        };

        // Resolve the complete plan before the recovery snapshot or live source
        // is touched. Latest-source deployments resolve it again after the
        // fast-forward because the new commit may change its runtime manifest.
        $steps = $resolveSteps();
        if ($action === 'validate-deployment') return ['steps' => array_map(static fn(array $step): array => ['label' => $step['label'], 'command' => $step['command']], $steps)];

        $expected = $operation['expectedCommit'] ?? null;
        if ($expected !== null && (!is_string($expected) || !preg_match('/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/', $expected))) invalidBrokerRequest();
        if (($operation['source'] ?? '') === 'latest') {
            if (gitChanges($site)) respond(['ok' => false, 'code' => 'GIT_CONFLICT', 'message' => 'Local changes or untracked files must be committed, moved, or explicitly discarded before updating. No files were stashed.']);
            $current = trim(runGit($site, ['branch', '--show-current'])['stdout']);
            $branch = (string) ($operation['branch'] ?? '');
            if ($branch === '') $branch = $current;
            validateDeploymentBranch($site, $branch);
            if ($current !== $branch) respond(['ok' => false, 'code' => 'GIT_CONFLICT', 'message' => 'Check out the configured deployment branch before deploying. Detached checkouts cannot deploy latest changes.']);
        }

        deploymentEvent(['type' => 'step', 'label' => 'Create recovery backup', 'status' => 'running']);
        $backup = createBackup($site, [
            'files' => true,
            'databases' => siteDatabaseNames($site),
            'prune' => false,
            'note' => 'Automatic recovery snapshot before in-place deployment.',
        ]);
        $backupId = (string) ($backup['createdBackupId'] ?? '');
        if ($backupId === '') respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'The deployment recovery backup could not be identified.']);
        $recovery = [
            'strategy' => 'in-place-with-recovery-backup',
            'backupId' => $backupId,
            'includes' => 'application-files-and-existing-databases',
            'consistency' => 'live-best-effort',
            'healthPath' => $healthPath,
            'healthGate' => 'required',
            'restoreMode' => 'manual',
            'retained' => true,
            'limitations' => 'Restore is an in-place file overlay plus database import, not an automatic or exact point-in-time rollback.',
        ];
        deploymentEvent(['type' => 'step', 'label' => 'Recovery backup ready', 'status' => 'succeeded', 'backupId' => $backupId, 'recovery' => $recovery]);

        $source = ['status' => 'current'];
        if (($operation['source'] ?? '') === 'latest') {
            $source = updateDeploymentSource($site, (string) ($operation['branch'] ?? ''), $expected);
            $steps = $resolveSteps();
        } elseif (is_dir(siteRootPath($site) . '/.git') || is_file(siteRootPath($site) . '/.git')) {
            $source += ['commit' => trim(runGit($site, ['rev-parse', '--verify', 'HEAD'], true)['stdout']), 'localChanges' => gitChanges($site) !== []];
        }
        return ['source' => $source, 'deployment' => deploymentRun($site, $steps), 'recovery' => $recovery];
    } finally {
        flock($lock, LOCK_UN); fclose($lock);
        $GLOBALS['panelavoDeploymentEvents'] = false;
    }
}

function parseGitRemoteBranches(string $raw): array
{
    $raw = trim($raw);
    if ($raw === '') return [];
    $branches = [];
    foreach (preg_split('/\R/', $raw) ?: [] as $line) {
        [$name, $symbolic] = array_pad(explode("\0", $line, 2), 2, '');
        if ($name !== '' && $symbolic === '') $branches[] = $name;
    }
    sort($branches, SORT_STRING);
    return array_values(array_unique($branches));
}

function gitRemoteBranches(Site $site): array
{
    return parseGitRemoteBranches(runGit($site, ['for-each-ref', '--format=%(refname:short)%00%(symref)', 'refs/remotes'], true)['stdout']);
}

function gitGraphRefs(Site $site): array
{
    $raw = rtrim(runGit($site, [
        'for-each-ref',
        '--format=%(objectname)%00%(*objectname)%00%(refname:short)',
        'refs/heads', 'refs/remotes', 'refs/tags',
    ], true)['stdout']);
    $refs = [];
    foreach ($raw === '' ? [] : (preg_split('/\R/', $raw) ?: []) as $line) {
        [$object, $peeled, $name] = array_pad(explode("\0", $line, 3), 3, '');
        $hash = $peeled !== '' ? $peeled : $object;
        if ($hash !== '' && $name !== '') $refs[$hash][] = $name;
    }
    foreach ($refs as &$names) { sort($names, SORT_STRING); $names = array_values(array_unique($names)); }
    unset($names);
    return $refs;
}

function parseGitGraph(string $raw, array $refs = []): array
{
    if ($raw === '') return [];
    $fields = explode("\0", rtrim($raw, "\0"));
    $graph = [];
    for ($index = 0; $index + 5 < count($fields) && count($graph) < 50; $index += 6) {
        $graph[] = [
            'hash' => $fields[$index],
            'shortHash' => $fields[$index + 1],
            'parents' => $fields[$index + 2] === '' ? [] : preg_split('/\s+/', $fields[$index + 2]),
            'refs' => array_values((array) ($refs[$fields[$index]] ?? [])),
            'author' => $fields[$index + 3],
            'date' => $fields[$index + 4],
            'subject' => $fields[$index + 5],
        ];
    }
    return $graph;
}

function gitValidatedPath(Site $site, string $name): ?string
{
    $gitDirectory = trim(runGit($site, ['rev-parse', '--path-format=absolute', '--absolute-git-dir'], true)['stdout']);
    $path = trim(runGit($site, ['rev-parse', '--path-format=absolute', '--git-path', $name], true)['stdout']);
    $gitReal = $gitDirectory !== '' ? realpath($gitDirectory) : false;
    if (!$gitReal || $path === '' || !file_exists($path)) return null;
    $pathReal = realpath($path);
    if (!$pathReal || ($pathReal !== $gitReal && !str_starts_with($pathReal, $gitReal . '/'))) return null;
    return $pathReal;
}

function classifyGitOperation(array $markers, string $sequencerTodo = ''): ?string
{
    if (!empty($markers['rebase-merge']) || !empty($markers['rebase-apply'])) return 'rebase';
    if (!empty($markers['MERGE_HEAD'])) return 'merge';
    if (!empty($markers['CHERRY_PICK_HEAD'])) return 'cherry-pick';
    if (!empty($markers['REVERT_HEAD'])) return 'revert';
    $line = trim((string) strtok($sequencerTodo, "\r\n"));
    if (preg_match('/^pick\s/', $line)) return 'cherry-pick';
    if (preg_match('/^revert\s/', $line)) return 'revert';
    return null;
}

function gitOperationState(Site $site): array
{
    $markers = [];
    foreach (['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD'] as $marker) {
        $markers[$marker] = gitValidatedPath($site, $marker) !== null;
    }
    $todo = gitValidatedPath($site, 'sequencer/todo');
    $sequencerTodo = $todo ? (string) @file_get_contents($todo, false, null, 0, 4096) : '';
    $operation = classifyGitOperation($markers, $sequencerTodo);
    $raw = runGit($site, ['diff', '--name-only', '--diff-filter=U', '-z'], true)['stdout'];
    $conflicts = array_values(array_filter(explode("\0", $raw), static fn(string $path): bool => $path !== ''));
    return ['operation' => $operation, 'conflictedFiles' => $conflicts];
}

function classifyGitBranchSelection(string $branch, array $locals, array $remotes, bool $remoteAllowed = true): string
{
    $isLocal = in_array($branch, $locals, true);
    $isRemote = $remoteAllowed && in_array($branch, $remotes, true);
    if ($isLocal && $isRemote) return 'ambiguous';
    if ($isLocal) return 'local';
    if ($isRemote) return 'remote';
    return 'missing';
}

function gitKnownBranch(Site $site, string $branch, bool $remoteAllowed = true): array
{
    validateDeploymentBranch($site, $branch);
    $local = trim(runGit($site, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'], true)['stdout']);
    $locals = $local === '' ? [] : preg_split('/\R/', $local);
    $selection = classifyGitBranchSelection($branch, $locals, gitRemoteBranches($site), $remoteAllowed);
    if ($selection === 'ambiguous') respond(['ok' => false, 'code' => 'GIT_CONFLICT', 'message' => 'That name identifies both a local and a remote branch. Rename one branch before continuing.']);
    if ($selection === 'local') return ['name' => $branch, 'remote' => false];
    if ($selection === 'remote') return ['name' => $branch, 'remote' => true];
    respond(['ok' => false, 'code' => 'INVALID_REQUEST', 'message' => 'Choose an existing local branch or an exact fetched remote branch.']);
}

function gitConflictPath(Site $site, string $requested): string
{
    if ($requested === '' || strlen($requested) > 1000 || str_contains($requested, "\0") || str_starts_with($requested, '/') || str_contains($requested, '\\')) invalidBrokerRequest();
    foreach (explode('/', $requested) as $part) if ($part === '' || $part === '.' || $part === '..') invalidBrokerRequest();
    $state = gitOperationState($site);
    if (!in_array($requested, $state['conflictedFiles'], true)) invalidBrokerRequest();
    if (trim(runGit($site, ['ls-files', '--unmerged', '--', $requested], true)['stdout']) === '') invalidBrokerRequest();
    return $requested;
}

function gitIdentityOptions(Site $site): array
{
    $options = [];
    if (trim(runGit($site, ['config', '--get', 'user.name'], true)['stdout']) === '') $options = array_merge($options, ['-c', 'user.name=Panelavo ' . $site->getUser()]);
    if (trim(runGit($site, ['config', '--get', 'user.email'], true)['stdout']) === '') $options = array_merge($options, ['-c', 'user.email=' . $site->getUser() . '@localhost']);
    return $options;
}

function gitSection(Site $site, ?array $selectedChange = null, ?string $notice = null): array
{
    $root = siteRootPath($site);
    $repo = is_dir($root . '/.git') || is_file($root . '/.git');
    if (!$repo) return ['isRepository' => false, 'path' => $root, 'cloneReadiness' => gitCloneReadiness($site, $root)];
    $branch = trim(runGit($site, ['branch', '--show-current'], true)['stdout']);
    $head = trim(runGit($site, ['rev-parse', '--verify', 'HEAD'], true)['stdout']);
    $remotesRaw = redactDeploymentText(trim(runGit($site, ['remote', '-v'], true)['stdout']));
    $upstream = trim(runGit($site, ['rev-parse', '--abbrev-ref', '@{upstream}'], true)['stdout']);
    $counts = $upstream ? preg_split('/\s+/', trim(runGit($site, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'], true)['stdout'])) : [];
    $branchesRaw = trim(runGit($site, ['branch', '--format=%(refname:short)'], true)['stdout']);
    $logRaw = trim(runGit($site, ['log', '-20', '--pretty=format:%h%x09%an%x09%ar%x09%s'], true)['stdout']);
    $graphRaw = runGit($site, ['log', '--all', '--topo-order', '-50', '-z', '--date=iso-strict', '--pretty=format:%H%x00%h%x00%P%x00%an%x00%aI%x00%s'], true)['stdout'];
    $data = ['isRepository' => true, 'path' => $root, 'branch' => $branch, 'head' => $head, 'upstream' => $upstream, 'ahead' => (int) ($counts[0] ?? 0), 'behind' => (int) ($counts[1] ?? 0),
        'cloneReadiness' => ['status' => 'blocked', 'files' => [], 'detail' => 'This application folder is already a Git repository.'],
        'remotes' => array_values(array_filter(array_map(fn($line) => preg_split('/\s+/', $line), explode("\n", $remotesRaw)))),
        'branches' => $branchesRaw === '' ? [] : explode("\n", $branchesRaw),
        'remoteBranches' => gitRemoteBranches($site),
        'changes' => gitChanges($site),
        'graph' => parseGitGraph($graphRaw, gitGraphRefs($site)),
        'state' => gitOperationState($site),
        'commits' => $logRaw === '' ? [] : array_map(function ($line) { $p = explode("\t", $line, 4); return ['hash' => $p[0] ?? '', 'author' => $p[1] ?? '', 'date' => $p[2] ?? '', 'subject' => $p[3] ?? '']; }, explode("\n", $logRaw))];
    if ($selectedChange !== null) $data['selectedDiff'] = ['path' => $selectedChange['path'], 'diff' => substr(gitFileDiff($site, $selectedChange), 0, 300000)];
    if ($notice !== null) $data['notice'] = $notice;
    return $data;
}

// Managed artifact releases keep immutable trees outside the configured
// application root and make that root one atomic symlink pointer. The first
// activation adopts the existing directory as the initial rollback release.
// Docker Compose is deliberately excluded here: bind mounts require the
// separate data-aware deployment contract rather than a code-only swap.
function managedReleasePaths(Site $site): array
{
    $base = realSiteDirectory($site, 'htdocs');
    $relative = configuredSiteRootDirectory($site);
    if (!$base || $relative === '' || str_starts_with($relative, '.panelavo-releases')) {
        respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE', 'message' => 'Managed releases require an application root below the site htdocs directory.']);
    }
    $root = $base . '/' . $relative;
    if (!pathIsContained($root, $base)) invalidBrokerRequest();
    $key = substr(hash('sha256', $relative), 0, 24);
    $managed = $base . '/.panelavo-releases/' . $key;
    return [
        'base' => $base,
        'relative' => $relative,
        'root' => $root,
        'managed' => $managed,
        'releases' => $managed . '/releases',
    ];
}

function safeReleaseRelativePath(mixed $value): string
{
    if (!is_string($value) || strlen($value) < 1 || strlen($value) > 240 || str_contains($value, "\0")) invalidBrokerRequest();
    $path = trim(str_replace('\\', '/', $value), '/');
    if ($path === '') invalidBrokerRequest();
    foreach (explode('/', $path) as $part) {
        if ($part === '' || $part === '.' || $part === '..' || preg_match('/^[A-Za-z0-9._-]+$/', $part) !== 1) invalidBrokerRequest();
    }
    return $path;
}

function validatePanelavoArtifact(array $operation): string
{
    $path = brokerString($operation, 'artifactPath', 1, 1024);
    $name = brokerString($operation, 'artifactName', 1, 255, '/^[^\/\\\\\x00]+\.(tar\.gz|tgz)$/i');
    if (basename($name) !== $name) invalidBrokerRequest();
    $expected = strtolower(brokerString($operation, 'expectedSha256', 64, 64, '/^[a-fA-F0-9]{64}$/'));
    $real = realpath($path);
    $callerUid = (int) (getenv('PANELAVO_CALLER_UID') ?: -1);
    $account = function_exists('posix_getpwuid') ? posix_getpwuid($callerUid) : false;
    $callerHome = is_array($account) ? realpath('/home/' . (string) ($account['name'] ?? '') . '/htdocs') : false;
    if (!$real || !$callerHome || !is_file($real) || is_link($path)
        || @fileowner($real) !== $callerUid
        || !str_starts_with($real, $callerHome . '/')
        || preg_match('#/\.data/mcp-artifacts/[0-9a-f-]{36}\.part$#i', $real) !== 1) {
        respond(['ok' => false, 'code' => 'FORBIDDEN']);
    }
    $actual = hash_file('sha256', $real);
    if (!is_string($actual) || !hash_equals($expected, $actual)) {
        respond(['ok' => false, 'code' => 'INVALID_REQUEST', 'message' => 'The completed artifact no longer matches its declared SHA-256 checksum.']);
    }
    return $real;
}

function assertReleaseRootHasNoMounts(string $root): void
{
    $normalized = normalizeAbsolutePath($root);
    $mountInfo = @file('/proc/self/mountinfo', FILE_IGNORE_NEW_LINES) ?: [];
    foreach ($mountInfo as $line) {
        $parts = explode(' ', $line);
        if (count($parts) < 5) continue;
        $mount = str_replace(['\\040', '\\011', '\\012', '\\134'], [' ', "\t", "\n", '\\'], $parts[4]);
        $mount = normalizeAbsolutePath($mount);
        if ($normalized && $mount && ($mount === $normalized || str_starts_with($mount, $normalized . '/'))) {
            respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE', 'message' => 'Managed code releases cannot adopt an application root containing a mounted filesystem.']);
        }
    }
}

function inspectReleaseArchive(Site $site, string $artifact, int $stripComponents, string $cwd, int $maximumBytes): void
{
    $names = runSiteCommand($site, ['/usr/bin/tar', 'tzf', $artifact], 300, true, [], $cwd);
    $listing = runSiteCommand($site, ['/usr/bin/tar', 'tvzf', $artifact], 300, true, [], $cwd);
    if ($names['code'] !== 0 || $listing['code'] !== 0
        || str_contains($names['stdout'], '[stdout truncated by Panelavo]')
        || str_contains($listing['stdout'], '[stdout truncated by Panelavo]')) {
        respond(['ok' => false, 'code' => 'INVALID_REQUEST', 'message' => 'The tar archive is invalid or too large to validate safely.']);
    }
    $top = null;
    $count = 0;
    foreach (preg_split('/\R/', trim($names['stdout'])) ?: [] as $entry) {
        if ($entry === '') continue;
        $count++;
        if ($count > 10000) respond(['ok' => false, 'code' => 'INVALID_REQUEST', 'message' => 'Managed release archives are limited to 10,000 entries.']);
        $normalized = str_replace('\\', '/', $entry);
        if (str_starts_with($normalized, '/') || str_contains($normalized, "\0") || preg_match('/[\x00-\x1f\x7f]/', $normalized)) invalidBrokerRequest();
        $parts = array_values(array_filter(explode('/', trim($normalized, '/')), static fn(string $part): bool => $part !== '' && $part !== '.'));
        if (!$parts) continue;
        foreach ($parts as $part) if ($part === '..') invalidBrokerRequest();
        if ($stripComponents === 1) {
            if ($top === null) $top = $parts[0];
            if ($parts[0] !== $top) respond(['ok' => false, 'code' => 'INVALID_REQUEST', 'message' => 'stripComponents=1 requires one common top-level archive folder.']);
        }
    }
    if ($count === 0) invalidBrokerRequest();
    $unpackedBytes = 0;
    foreach (preg_split('/\R/', trim($listing['stdout'])) ?: [] as $entry) {
        if ($entry !== '' && !in_array($entry[0], ['-', 'd'], true)) {
            respond(['ok' => false, 'code' => 'INVALID_REQUEST', 'message' => 'Managed releases reject archive links and special filesystem entries.']);
        }
        if ($entry === '') continue;
        if (preg_match('/^\S+\s+\S+\s+(\d+)\s+/', trim($entry), $match) !== 1) invalidBrokerRequest();
        $unpackedBytes += (int) $match[1];
        if ($unpackedBytes > $maximumBytes) {
            respond(['ok' => false, 'code' => 'INVALID_REQUEST', 'message' => 'The unpacked release would exceed the safe storage allowance.']);
        }
    }
}

function preserveReleaseEnvironment(Site $site, string $current, string $staged): void
{
    // Copied as the site user, so a linked or swapped file is only ever read
    // with that user's permissions.
    $copy = 'foreach (array_slice($argv, 3) as $name) {'
        . ' $source = $argv[1] . "/" . $name; $target = $argv[2] . "/" . $name;'
        . ' if (is_link($source) || !is_file($source) || (int) @filesize($source) > 262144) continue;'
        . ' if (is_link($target) || (file_exists($target) && !is_file($target))) exit(2);'
        . ' if (!@copy($source, $target)) exit(3);'
        . ' @chmod($target, @fileperms($source) & 0777);'
        . '}';
    $home = realSiteDirectory($site);
    $result = $home
        ? runSiteCommand($site, array_merge([PHP_BINARY, '-n', '-r', $copy, '--', $current, $staged], PANELAVO_ENV_FILES), 60, false, [], $home)
        : ['code' => 3];
    if ($result['code'] === 2) invalidBrokerRequest();
    if ($result['code'] !== 0) respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'Could not preserve the existing environment file for the staged release.']);
}

function resolveManagedReleasePlan(Site $site, User $user, string $relative, string $plan): array
{
    global $input;
    $previous = $input['applicationRootDirectory'] ?? null;
    $hadPrevious = array_key_exists('applicationRootDirectory', $input);
    $input['applicationRootDirectory'] = $relative;
    try {
        ensureSiteProjectAccess($site);
        $state = operationsState($site, $user);
        return resolveDeploymentPlan($site, $state, $plan);
    } finally {
        if ($hadPrevious) $input['applicationRootDirectory'] = $previous;
        else unset($input['applicationRootDirectory']);
    }
}

function switchManagedRelease(Site $site, string $root, string $target): bool
{
    // The site user swaps the pointer: a new link renamed over the old one.
    $temporary = dirname($root) . '/.panelavo-release-pointer-' . bin2hex(random_bytes(8));
    if (siteUserRun($site, ['/usr/bin/ln', '-s', '--', $target, $temporary])
        && siteUserRun($site, ['/usr/bin/mv', '-T', '--', $temporary, $root])) return true;
    removeAsSiteUser($site, $temporary);
    return false;
}

function currentManagedRelease(array $paths): ?string
{
    if (!is_link($paths['root'])) return null;
    $target = realpath($paths['root']);
    if (!$target || !str_starts_with($target, $paths['releases'] . '/') || dirname($target) !== $paths['releases']) {
        respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE', 'message' => 'The application root is a symlink not managed by Panelavo.']);
    }
    return $target;
}

function runManagedReleasePlan(Site $site, array $steps, string $healthPath): array
{
    $results = executeOperationSteps($site, $steps);
    $last = end($results) ?: ['exitCode' => 1, 'timedOut' => false, 'output' => 'No deployment step ran.'];
    $health = ['code' => 1, 'stdout' => '', 'stderr' => 'Deployment steps failed before the health check.'];
    if ((int) $last['exitCode'] === 0) {
        $domain = (string) $site->getDomainName();
        $health = runSiteCommand($site, [
            'curl', '--fail', '--silent', '--show-error', '--output', '/dev/null',
            '--retry', '12', '--retry-delay', '5', '--retry-all-errors',
            '--connect-timeout', '3', '--max-time', '90',
            '--resolve', $domain . ':443:127.0.0.1',
            'https://' . $domain . $healthPath,
        ], 120);
    }
    return ['steps' => $results, 'health' => $health, 'ok' => (int) $last['exitCode'] === 0 && $health['code'] === 0];
}

function listManagedReleases(Site $site): array
{
    $paths = managedReleasePaths($site);
    $current = is_link($paths['root']) ? currentManagedRelease($paths) : null;
    $items = [];
    foreach (glob($paths['releases'] . '/*', GLOB_ONLYDIR) ?: [] as $directory) {
        $id = basename($directory);
        if (preg_match('/^[A-Za-z0-9._-]{1,100}$/', $id) !== 1) continue;
        $items[] = [
            'id' => $id,
            'current' => $current !== null && hash_equals($current, (string) realpath($directory)),
            'createdAt' => gmdate(DATE_ATOM, (int) (@filemtime($directory) ?: time())),
        ];
    }
    usort($items, static fn(array $a, array $b): int => strcmp($b['createdAt'], $a['createdAt']));
    return ['managed' => is_link($paths['root']), 'items' => $items];
}

function retainManagedReleases(Site $site, array $paths, string $current, int $retain = 10): void
{
    $directories = glob($paths['releases'] . '/*', GLOB_ONLYDIR) ?: [];
    usort($directories, static fn(string $a, string $b): int => ((int) @filemtime($b)) <=> ((int) @filemtime($a)));
    $kept = 0;
    foreach ($directories as $directory) {
        $real = realpath($directory);
        if (!$real || dirname($real) !== $paths['releases']) continue;
        if (hash_equals($real, $current)) continue;
        if ($kept < max(0, $retain - 1)) {
            $kept++;
            continue;
        }
        removeAsSiteUser($site, $real);
    }
}

function manageArtifactRelease(Site $site, User $user, array $operation): array
{
    $action = (string) ($operation['action'] ?? '');
    if ($action === 'list') return listManagedReleases($site);
    $paths = managedReleasePaths($site);
    $releaseId = brokerString($operation, 'releaseId', 1, 100, '/^[A-Za-z0-9._-]+$/');
    $plan = brokerString($operation, 'plan', 1, 32, '/^(node|static-build|php|python)$/');
    $healthPath = brokerString($operation, 'healthPath', 1, 500, '#^/[A-Za-z0-9._~!$&\'()*+,;=:@%/-]*(\?[A-Za-z0-9._~!$&\'()*+,;=:@%/?-]*)?$#');
    // The site user creates the release folders; root never makes or changes
    // folders in a site home.
    if (!siteUserRun($site, ['/usr/bin/mkdir', '-p', '-m', '0750', '--', $paths['releases']])
        || !siteUserRun($site, ['/usr/bin/chmod', '0750', '--', $paths['base'] . '/.panelavo-releases', $paths['managed'], $paths['releases']])
        || realDirectoryBelow($paths['base'], substr($paths['releases'], strlen($paths['base']) + 1)) !== $paths['releases']) {
        respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED']);
    }
    $lock = @fopen(panelavoRuntimeDir() . '/panelavo-operations-' . $site->getUser() . '.lock', 'c');
    if (!$lock || !flock($lock, LOCK_EX | LOCK_NB)) respond(['ok' => false, 'code' => 'OPERATION_BUSY']);
    try {
        if ($action === 'deploy') {
            if (!preg_match('/^[0-9a-f-]{36}$/i', $releaseId)) invalidBrokerRequest();
            $artifact = validatePanelavoArtifact($operation);
            $strip = $operation['stripComponents'] ?? null;
            if (!in_array($strip, [0, 1], true)) invalidBrokerRequest();
            $destination = $paths['releases'] . '/' . $releaseId;
            if (file_exists($destination) || is_link($destination)) invalidBrokerRequest();
            $currentReal = realpath($paths['root']);
            if (!$currentReal || !is_dir($currentReal)) respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE', 'message' => 'The current application root must exist before its first managed release.']);
            if (!is_link($paths['root'])) assertReleaseRootHasNoMounts($paths['root']);
            $freeBytes = (int) (@disk_free_space($paths['releases']) ?: 0);
            $maximumBytes = min(10 * 1024 * 1024 * 1024, (int) floor($freeBytes * 0.7));
            if ($maximumBytes < 1024 * 1024) respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'There is not enough free storage to stage this release safely.']);
            inspectReleaseArchive($site, $artifact, $strip, $currentReal, $maximumBytes);
            $required = array_map(static fn($path): string => safeReleaseRelativePath($path), array_values((array) ($operation['requiredPaths'] ?? [])));
            $staging = $paths['releases'] . '/.staging-' . $releaseId;
            if (!siteUserRun($site, ['/usr/bin/mkdir', '-m', '0700', '--', $staging])) respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED']);
            // The site user unpacks the validated archive, which root reads from
            // the panel's own upload and passes on standard input.
            $extract = runSiteCommand($site, array_merge(
                ['/usr/bin/tar', 'xzf', '-', '--no-same-owner', '--no-same-permissions'],
                $strip === 1 ? ['--strip-components=1'] : [],
                ['-C', $staging],
            ), 900, false, [], $staging, null, 65536, $artifact);
            if ($extract['code'] !== 0) {
                removeAsSiteUser($site, $staging);
                respond(['ok' => false, 'code' => 'INVALID_REQUEST', 'message' => 'The validated release archive could not be extracted.']);
            }
            $listed = runSiteCommand($site, ['/usr/bin/find', $staging, '-mindepth', '1', '-maxdepth', '1', '-print', '-quit'], 60, false, [], $staging);
            if ($listed['code'] !== 0 || trim($listed['stdout']) === '') {
                removeAsSiteUser($site, $staging);
                invalidBrokerRequest();
            }
            foreach ($required as $relative) {
                if (!siteUserRun($site, ['/usr/bin/stat', '--printf=', '--', $staging . '/' . $relative])) {
                    removeAsSiteUser($site, $staging);
                    respond(['ok' => false, 'code' => 'INVALID_REQUEST', 'message' => 'A required release path is missing: ' . $relative]);
                }
            }
            preserveReleaseEnvironment($site, $currentReal, $staging);
            siteUserRun($site, ['/usr/bin/mkdir', '-p', '-m', '0755', '--', $staging . '/.well-known/acme-challenge']);
            if (!siteUserRun($site, ['/usr/bin/mv', '-T', '--', $staging, $destination])) {
                removeAsSiteUser($site, $staging);
                respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED']);
            }
        } elseif ($action === 'rollback') {
            $destination = realpath($paths['releases'] . '/' . $releaseId);
            if (!$destination || dirname($destination) !== $paths['releases'] || !is_dir($destination)) invalidBrokerRequest();
            if (!is_link($paths['root'])) respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE', 'message' => 'This website has not adopted managed releases yet.']);
        } else invalidBrokerRequest();

        $destination = (string) realpath($destination);
        $destinationRelative = substr($destination, strlen($paths['base']) + 1);
        $steps = resolveManagedReleasePlan($site, $user, $destinationRelative, $plan);
        $previous = currentManagedRelease($paths);
        if ($previous === null) {
            $legacyId = 'legacy-' . gmdate('YmdHis') . '-' . bin2hex(random_bytes(4));
            $previous = $paths['releases'] . '/' . $legacyId;
            if (!siteUserRun($site, ['/usr/bin/mv', '-T', '--', $paths['root'], $previous])) respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'Could not adopt the existing application as the rollback release.']);
            if (!switchManagedRelease($site, $paths['root'], $destination)) {
                siteUserRun($site, ['/usr/bin/mv', '-T', '--', $previous, $paths['root']]);
                respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'Could not atomically activate the release pointer.']);
            }
        } else {
            if (hash_equals($previous, $destination)) invalidBrokerRequest();
            if (!switchManagedRelease($site, $paths['root'], $destination)) respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'Could not atomically activate the release pointer.']);
        }
        $run = runManagedReleasePlan($site, $steps, $healthPath);
        if (!$run['ok']) {
            if (!switchManagedRelease($site, $paths['root'], $previous)) {
                respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'The release failed and the previous release pointer could not be restored. Inspect the website immediately.']);
            }
            $previousRelative = substr($previous, strlen($paths['base']) + 1);
            $rollbackSteps = resolveManagedReleasePlan($site, $user, $previousRelative, $plan);
            $rollback = runManagedReleasePlan($site, $rollbackSteps, $healthPath);
            respond([
                'ok' => false,
                'code' => 'SITE_UPDATE_FAILED',
                'message' => $rollback['ok']
                    ? 'The release failed its deployment or health gate and Panelavo restored the previous release.'
                    : 'The release failed and automatic rollback also failed. Inspect the website immediately.',
            ]);
        }
        ensureSiteProjectAccess($site);
        retainManagedReleases($site, $paths, $destination);
        $listing = listManagedReleases($site);
        return ['releaseId' => $releaseId, 'activated' => true, 'run' => $run, 'releases' => $listing['items']];
    } finally {
        flock($lock, LOCK_UN);
        fclose($lock);
    }
}

function recoveryRun(string $command, array $steps, string $startedAt): array
{
    $last = end($steps) ?: ['exitCode' => 1, 'timedOut' => false, 'output' => 'No recovery step ran.'];
    return [
        'command' => $command,
        'display' => count($steps) . ' controlled recovery step(s) executed',
        'exitCode' => (int) ($last['exitCode'] ?? 1),
        'timedOut' => !empty($last['timedOut']),
        'output' => implode("\n\n", array_map(
            static fn(array $item): string => '── ' . ($item['label'] ?? $command) . ' (' . ($item['display'] ?? 'controlled recovery') . ")\n" . (($item['output'] ?? '') !== '' ? $item['output'] : '(no output)'),
            $steps,
        )),
        'startedAt' => $startedAt,
        'finishedAt' => gmdate(DATE_ATOM),
        'steps' => $steps,
    ];
}

function manageSiteRecovery(Site $site, User $user, array $operation): array
{
    $action = (string) ($operation['action'] ?? '');
    if ($action === 'diagnose-proxy') {
        $startedAt = gmdate(DATE_ATOM);
        $state = operationsState($site, $user);
        $steps = executeOperationSteps($site, [resolveOperationStep($site, $state, 'upstream-check', [])]);
        return ['run' => recoveryRun($action, $steps, $startedAt)];
    }
    if (!in_array($action, ['repair-site-acl', 'restart-rootless-runtime', 'recover-rootless-migration'], true)) invalidBrokerRequest();
    if ($action === 'recover-rootless-migration' && $user->getRole() !== User::ROLE_ADMIN) {
        respond(['ok' => false, 'code' => 'FORBIDDEN']);
    }
    $lock = @fopen(panelavoRuntimeDir() . '/panelavo-operations-' . $site->getUser() . '.lock', 'c');
    if (!$lock || !flock($lock, LOCK_EX | LOCK_NB)) respond(['ok' => false, 'code' => 'OPERATION_BUSY']);
    $startedAt = gmdate(DATE_ATOM);
    try {
        if ($action === 'repair-site-acl') {
            $root = realpath(siteRootPath($site));
            if (!$root || !is_dir($root)) respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE', 'message' => 'The application root does not exist.']);
            ensureSiteProjectAccess($site);
            $steps = [[
                'command' => $action,
                'label' => 'Repair site-user project access',
                'display' => 'reapply contained access and inherited directory ACLs',
                'exitCode' => 0,
                'timedOut' => false,
                'output' => 'The site-user ACL invariant is present on the configured application root.',
            ]];
        } elseif ($action === 'restart-rootless-runtime') {
            $steps = [];
            executeFix($site, 'initialize-rootless-runtime', $steps);
        } else {
            $outcome = recoverRootlessMigration($site);
            $steps = (array) ($outcome['steps'] ?? []);
        }
    } finally {
        flock($lock, LOCK_UN);
        fclose($lock);
    }
    return ['run' => recoveryRun($action, $steps, $startedAt)];
}

// Selective LanceDB snapshots deliberately operate at whole-table directory
// boundaries. Lance tables are versioned physical trees; copying individual
// files can create a manifest/data mismatch. Compose is stopped for creation
// and restore so no writer or cached table handle survives a table swap.
function lanceDatastoreDirectory(Site $site, string $relative): array
{
    $relative = safeReleaseRelativePath($relative);
    $root = realpath(siteRootPath($site));
    $directory = $root ? realpath($root . '/' . $relative) : false;
    if (!$root || !$directory || !is_dir($directory) || is_link($root . '/' . $relative)
        || ($directory !== $root && !pathIsContained($directory, $root))) {
        respond(['ok' => false, 'code' => 'INVALID_REQUEST', 'message' => 'The LanceDB path must be a physical directory inside the configured application root.']);
    }
    $cursor = $root;
    foreach (explode('/', $relative) as $part) {
        $cursor .= '/' . $part;
        if (is_link($cursor)) respond(['ok' => false, 'code' => 'INVALID_REQUEST', 'message' => 'The LanceDB path cannot contain symbolic links.']);
    }
    return ['root' => $root, 'relative' => $relative, 'directory' => $directory];
}

function lanceTableSummary(string $directory, string $name): array
{
    $path = $directory . '/' . $name . '.lance';
    $validName = preg_match('/^[A-Za-z0-9_.-]{1,100}$/', $name) === 1;
    $valid = $validName && is_dir($path) && !is_link($path);
    foreach (['_transactions', '_versions', 'data'] as $required) {
        if (!$valid || !is_dir($path . '/' . $required) || is_link($path . '/' . $required)) $valid = false;
    }
    $bytes = 0; $entries = 0;
    if ($valid) {
        $iterator = new RecursiveIteratorIterator(
            new RecursiveDirectoryIterator($path, FilesystemIterator::SKIP_DOTS),
            RecursiveIteratorIterator::SELF_FIRST,
        );
        foreach ($iterator as $entry) {
            if (++$entries > 200000 || $entry->isLink()) { $valid = false; break; }
            if ($entry->isFile()) $bytes += max(0, (int) $entry->getSize());
        }
    }
    return ['name' => $name, 'valid' => $valid, 'bytes' => $bytes, 'entries' => $entries];
}

function lanceTableInventory(string $directory): array
{
    $tables = [];
    foreach (glob($directory . '/*.lance', GLOB_ONLYDIR) ?: [] as $path) {
        $base = basename($path);
        $name = substr($base, 0, -6);
        $tables[] = lanceTableSummary($directory, $name);
    }
    usort($tables, static fn(array $a, array $b): int => strcmp($a['name'], $b['name']));
    return $tables;
}

function lancePatterns(array $operation, string $key, array $default): array
{
    if (!array_key_exists($key, $operation)) return $default;
    $value = $operation[$key];
    if (!is_array($value) || count($value) > 100) invalidBrokerRequest();
    $patterns = [];
    foreach ($value as $pattern) {
        if (!is_string($pattern) || preg_match('/^[A-Za-z0-9_.*?-]{1,100}$/', $pattern) !== 1) invalidBrokerRequest();
        $patterns[] = $pattern;
    }
    return array_values(array_unique($patterns));
}

function selectLanceTables(array $tables, array $include, array $exclude): array
{
    $selected = [];
    foreach ($tables as $table) {
        $name = is_array($table) ? (string) ($table['name'] ?? '') : (string) $table;
        $included = false;
        foreach ($include as $pattern) if (fnmatch($pattern, $name, FNM_NOESCAPE)) { $included = true; break; }
        if (!$included) continue;
        foreach ($exclude as $pattern) if (fnmatch($pattern, $name, FNM_NOESCAPE)) { $included = false; break; }
        if ($included) $selected[] = $name;
    }
    sort($selected, SORT_STRING);
    if (!$selected || count($selected) > 1000) {
        respond(['ok' => false, 'code' => 'INVALID_REQUEST', 'message' => !$selected
            ? 'The include/exclude rules did not select any LanceDB tables.'
            : 'A selective snapshot can contain at most 1,000 LanceDB tables.']);
    }
    return $selected;
}

/**
 * The site's datastore snapshot folder, created as the site user when asked.
 * Null when it is missing or not a real folder below the home.
 */
function lanceSnapshotRoot(Site $site, bool $create = false): ?string
{
    if ($create) {
        $base = backupsBase($site);
        if (!file_exists($base . '/datastores') && !is_link($base . '/datastores')) {
            runSiteCommand($site, ['/usr/bin/mkdir', '-m', '0750', '--', $base . '/datastores'], 30, false, [], $base);
        }
    }
    return realSiteDirectory($site, 'backups/datastores');
}

function lanceSnapshotManifest(Site $site, string $snapshotId, ?string $relative = null): array
{
    if (preg_match('/^[A-Za-z0-9-]{1,64}$/', $snapshotId) !== 1) invalidBrokerRequest();
    $root = lanceSnapshotRoot($site);
    $directory = $root === null ? null : realDirectoryBelow($root, $snapshotId);
    if ($directory === null) {
        respond(['ok' => false, 'code' => 'SITE_NOT_FOUND', 'message' => 'The selective datastore snapshot was not found.']);
    }
    $archive = $directory . '/tables.tar.gz';
    // The site user's own files, so they are read and checksummed as that user.
    [$content] = readFilesAsSiteUser($site, [$directory . '/manifest.json'], 1048576);
    $manifest = is_string($content) ? json_decode($content, true) : null;
    $digest = siteFileDigest($site, $archive);
    if (!is_array($manifest) || ($manifest['driver'] ?? null) !== 'lancedb'
        || ($manifest['snapshotId'] ?? null) !== $snapshotId || $digest === null
        || ($relative !== null && ($manifest['path'] ?? null) !== $relative)) {
        respond(['ok' => false, 'code' => 'INVALID_REQUEST', 'message' => 'The datastore snapshot manifest is invalid or belongs to another path.']);
    }
    if (!hash_equals((string) ($manifest['sha256'] ?? ''), $digest['sha256'])) {
        respond(['ok' => false, 'code' => 'INVALID_REQUEST', 'message' => 'The datastore snapshot checksum does not match its manifest.']);
    }
    return ['directory' => $directory, 'archive' => $archive, 'manifest' => $manifest];
}

function listLanceSnapshots(Site $site, string $relative): array
{
    $root = lanceSnapshotRoot($site);
    $ids = [];
    foreach (($root === null ? [] : glob($root . '/*', GLOB_ONLYDIR)) ?: [] as $directory) {
        $id = basename($directory);
        if (preg_match('/^[A-Za-z0-9-]{1,64}$/', $id) === 1 && !is_link($directory)) $ids[] = $id;
    }
    if (!$ids) return [];
    $contents = readFilesAsSiteUser($site, array_map(static fn(string $id): string => $root . '/' . $id . '/manifest.json', $ids));
    $items = [];
    foreach ($ids as $index => $id) {
        $manifest = is_string($contents[$index] ?? null) ? json_decode($contents[$index], true) : null;
        if (!is_array($manifest) || ($manifest['driver'] ?? null) !== 'lancedb' || ($manifest['path'] ?? null) !== $relative) continue;
        $items[] = [
            'snapshotId' => $id,
            'createdAt' => (string) ($manifest['createdAt'] ?? ''),
            'tables' => array_values((array) ($manifest['tables'] ?? [])),
            'bytes' => (int) ($manifest['bytes'] ?? 0),
            'sha256' => (string) ($manifest['sha256'] ?? ''),
        ];
    }
    usort($items, static fn(array $a, array $b): int => strcmp($b['createdAt'], $a['createdAt']));
    return array_slice($items, 0, 100);
}

function lanceComposeSteps(Site $site, User $user): array
{
    $state = operationsState($site, $user);
    if (empty($state['hasCompose']) || empty($state['compose']['safe']) || empty($state['compose']['daemonAvailable'])) {
        respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE', 'message' => 'Selective LanceDB operations require a safe, ready rootless Compose project.']);
    }
    $start = [resolveOperationStep($site, $state, 'compose-up', [])];
    if (!empty($state['expectedPort'])) $start[] = resolveOperationStep($site, $state, 'compose-port-verify', []);
    return ['stop' => [resolveOperationStep($site, $state, 'compose-down', [])], 'start' => $start];
}

function stepsSucceeded(array $steps): bool
{
    if (!$steps) return false;
    foreach ($steps as $step) if ((int) ($step['exitCode'] ?? 1) !== 0) return false;
    return true;
}

function lanceReadyCheck(Site $site, string $path): array
{
    if (preg_match('#^/[A-Za-z0-9._~!$&\'()*+,;=:@%/-]*(\?[A-Za-z0-9._~!$&\'()*+,;=:@%/?-]*)?$#', $path) !== 1) invalidBrokerRequest();
    $domain = (string) $site->getDomainName();
    return runSiteCommand($site, [
        'curl', '--fail', '--silent', '--show-error', '--output', '/dev/null',
        '--retry', '12', '--retry-delay', '5', '--retry-all-errors',
        '--connect-timeout', '3', '--max-time', '90',
        '--resolve', $domain . ':443:127.0.0.1',
        'https://' . $domain . $path,
    ], 120);
}

function lanceDataChecks(Site $site, array $checks): array
{
    if (count($checks) > 10) invalidBrokerRequest();
    $domain = (string) $site->getDomainName();
    $results = [];
    foreach ($checks as $check) {
        if (!is_array($check)) invalidBrokerRequest();
        $path = brokerString($check, 'path', 1, 500, '#^/[A-Za-z0-9._~!$&\'()*+,;=:@%/-]*(\?[A-Za-z0-9._~!$&\'()*+,;=:@%/?-]*)?$#');
        $field = brokerString($check, 'field', 1, 160, '/^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/');
        $comparison = brokerString($check, 'comparison', 1, 16, '/^(equal|minimum)$/');
        $expected = $check['expected'] ?? null;
        if (!is_int($expected) && !is_float($expected)) invalidBrokerRequest();
        $probe = runSiteCommand($site, [
            'curl', '--fail', '--silent', '--show-error', '--connect-timeout', '3', '--max-time', '30',
            '--resolve', $domain . ':443:127.0.0.1', 'https://' . $domain . $path,
        ], 45);
        $json = $probe['code'] === 0 ? json_decode(trim($probe['stdout']), true) : null;
        $value = $json;
        foreach (explode('.', $field) as $part) $value = is_array($value) && array_key_exists($part, $value) ? $value[$part] : null;
        $passed = is_int($value) || is_float($value);
        if ($passed) $passed = $comparison === 'equal' ? (float) $value === (float) $expected : (float) $value >= (float) $expected;
        $results[] = ['path' => $path, 'field' => $field, 'comparison' => $comparison, 'expected' => $expected, 'actual' => $value, 'passed' => $passed];
    }
    return $results;
}

function createLanceSnapshot(Site $site, User $user, array $paths, array $operation): array
{
    $inventory = lanceTableInventory($paths['directory']);
    $include = lancePatterns($operation, 'include', ['*']);
    $exclude = lancePatterns($operation, 'exclude', []);
    $selected = selectLanceTables($inventory, $include, $exclude);
    $byName = array_column($inventory, null, 'name');
    foreach ($selected as $name) if (empty($byName[$name]['valid'])) {
        respond(['ok' => false, 'code' => 'INVALID_REQUEST', 'message' => 'A selected LanceDB table is not a valid physical table tree: ' . $name]);
    }
    $readyPath = brokerString($operation, 'readyPath', 1, 500, '#^/[A-Za-z0-9._~!$&\'()*+,;=:@%/-]*(\?[A-Za-z0-9._~!$&\'()*+,;=:@%/?-]*)?$#');
    $compose = lanceComposeSteps($site, $user);
    $root = lanceSnapshotRoot($site, true);
    if ($root === null) respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED']);
    $snapshotId = 'ds-' . gmdate('YmdHis') . '-' . bin2hex(random_bytes(4));
    $partial = $root . '/.partial-' . $snapshotId;
    $final = $root . '/' . $snapshotId;
    // The snapshot folder belongs to the site user, who creates, fills,
    // describes and activates it.
    if (!siteUserRun($site, ['/usr/bin/mkdir', '-m', '0700', '--', $partial])) respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED']);
    $lock = @fopen(panelavoRuntimeDir() . '/panelavo-operations-' . $site->getUser() . '.lock', 'c');
    if (!$lock || !flock($lock, LOCK_EX | LOCK_NB)) { removeAsSiteUser($site, $partial); respond(['ok' => false, 'code' => 'OPERATION_BUSY']); }
    try {
        $stopped = executeOperationSteps($site, $compose['stop']);
        if (!stepsSucceeded($stopped)) { removeAsSiteUser($site, $partial); respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'The rootless Compose project could not be quiesced safely.']); }
        $archive = $partial . '/tables.tar.gz';
        $entries = array_map(static fn(string $name): string => $name . '.lance', $selected);
        $tar = runSiteCommand($site, array_merge(['/usr/bin/tar', 'czf', $archive, '--'], $entries), 900, false, [], $paths['directory']);
        $started = executeOperationSteps($site, $compose['start']);
        $ready = stepsSucceeded($started) ? lanceReadyCheck($site, $readyPath) : ['code' => 1, 'stderr' => 'Compose restart failed.'];
        if ($tar['code'] !== 0 || !stepsSucceeded($started) || $ready['code'] !== 0) {
            removeAsSiteUser($site, $partial);
            respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => $tar['code'] !== 0
                ? 'The selected LanceDB tables could not be archived; the website restart was still attempted.'
                : 'The snapshot completed but the website did not pass its restart/readiness gate.']);
        }
        $digest = siteFileDigest($site, $archive);
        $manifest = [
            'version' => 1,
            'snapshotId' => $snapshotId,
            'driver' => 'lancedb',
            'path' => $paths['relative'],
            'tables' => $selected,
            'createdAt' => gmdate(DATE_ATOM),
            'bytes' => (int) ($digest['bytes'] ?? 0),
            'sha256' => (string) ($digest['sha256'] ?? ''),
        ];
        $encoded = json_encode($manifest, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES);
        if (!$manifest['sha256'] || !is_string($encoded)
            || !writeFileAsSiteUser($site, $partial . '/manifest.json', $encoded . "\n", 0600)
            || !siteUserRun($site, ['/usr/bin/mv', '-T', '--', $partial, $final])) {
            removeAsSiteUser($site, $partial);
            respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED']);
        }
        return ['snapshot' => $manifest, 'stop' => $stopped, 'start' => $started, 'ready' => true];
    } finally {
        flock($lock, LOCK_UN); fclose($lock);
    }
}

function inspectLanceSnapshotArchive(Site $site, string $archive, array $tables): void
{
    $allowed = array_fill_keys(array_map(static fn(string $name): string => $name . '.lance', $tables), true);
    $names = runSiteCommand($site, ['/usr/bin/tar', 'tzf', $archive], 300, false, [], dirname($archive));
    $listing = runSiteCommand($site, ['/usr/bin/tar', 'tvzf', $archive], 300, false, [], dirname($archive));
    if ($names['code'] !== 0 || $listing['code'] !== 0
        || str_contains($names['stdout'], '[stdout truncated by Panelavo]')
        || str_contains($listing['stdout'], '[stdout truncated by Panelavo]')) {
        respond(['ok' => false, 'code' => 'INVALID_REQUEST', 'message' => 'The datastore snapshot archive is invalid or too large to inspect safely.']);
    }
    $count = 0;
    foreach (preg_split('/\R/', trim($names['stdout'])) ?: [] as $entry) {
        if ($entry === '') continue;
        if (++$count > 200000) respond(['ok' => false, 'code' => 'INVALID_REQUEST', 'message' => 'The datastore snapshot contains too many filesystem entries.']);
        $normalized = str_replace('\\', '/', $entry);
        if (str_starts_with($normalized, '/') || str_contains($normalized, "\0") || preg_match('/[\x00-\x1f\x7f]/', $normalized)) invalidBrokerRequest();
        $parts = array_values(array_filter(explode('/', trim($normalized, '/')), static fn(string $part): bool => $part !== '' && $part !== '.'));
        if (!$parts || !isset($allowed[$parts[0]])) invalidBrokerRequest();
        foreach ($parts as $part) if ($part === '..') invalidBrokerRequest();
    }
    if ($count === 0) invalidBrokerRequest();
    foreach (preg_split('/\R/', trim($listing['stdout'])) ?: [] as $entry) {
        if ($entry !== '' && !in_array($entry[0], ['-', 'd'], true)) {
            respond(['ok' => false, 'code' => 'INVALID_REQUEST', 'message' => 'Datastore snapshots reject links and special filesystem entries.']);
        }
    }
}

// Staged tables take the numeric owners of the tables they replace, so the
// rootless containers keep access. Root works on each staged table only from
// a working folder pinned to it, on '.', so a link swapped in cannot redirect
// the walk's starting point.
function prepareLanceRestoreOwnership(Site $site, string $datastore, string $staging, array $tables): void
{
    $identity = siteIdentity($site);
    $subuid = subordinateRange('/etc/subuid', $identity['user']);
    $subgid = subordinateRange('/etc/subgid', $identity['user']);
    $setfacl = findSiteTool('/root', 'setfacl', true);
    if (!$setfacl) respond(['ok' => false, 'code' => 'TOOL_UNAVAILABLE', 'message' => 'Selective datastore restore requires the acl package.']);
    foreach ($tables as $name) {
        $target = $datastore . '/' . $name . '.lance';
        $source = is_dir($target) && !is_link($target) ? $target : $datastore;
        $stat = @lstat($source);
        if (!is_array($stat)) invalidBrokerRequest();
        $uid = (int) $stat['uid']; $gid = (int) $stat['gid'];
        $uidAllowed = $uid === (int) $identity['uid'] || ($subuid && $uid >= $subuid['start'] && $uid < $subuid['start'] + $subuid['count']);
        $gidAllowed = $gid === (int) $identity['gid'] || ($subgid && $gid >= $subgid['start'] && $gid < $subgid['start'] + $subgid['count']);
        if (!$uidAllowed || !$gidAllowed) {
            respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE', 'message' => 'A selected table has ownership outside this rootless site user mapping. Repair or migrate ownership before restoring it.']);
        }
        $table = $staging . '/' . $name . '.lance';
        $result = runPinnedAsRoot($site, $table, ['/usr/bin/chown', '-R', '--', $uid . ':' . $gid, '.']);
        if ($result['code'] !== 0) respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'The staged table ownership could not be prepared safely.']);
        $access = siteAclWalk($site, $table, $setfacl, [(int) $identity['uid'], $uid], true, 'u:' . $identity['user'] . ':rwX,m::rwX', 'd:u:' . $identity['user'] . ':rwx,d:m::rwx');
        if ($access['code'] !== 0) {
            respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'The staged table ACL invariant could not be prepared safely.']);
        }
    }
}

function restoreLanceSnapshot(Site $site, User $user, array $paths, array $operation): array
{
    $snapshotId = brokerString($operation, 'snapshotId', 1, 64, '/^[A-Za-z0-9-]+$/');
    $snapshot = lanceSnapshotManifest($site, $snapshotId, $paths['relative']);
    $include = lancePatterns($operation, 'include', ['*']);
    $exclude = lancePatterns($operation, 'exclude', []);
    $selected = selectLanceTables((array) ($snapshot['manifest']['tables'] ?? []), $include, $exclude);
    $readyPath = brokerString($operation, 'readyPath', 1, 500, '#^/[A-Za-z0-9._~!$&\'()*+,;=:@%/-]*(\?[A-Za-z0-9._~!$&\'()*+,;=:@%/?-]*)?$#');
    $checks = $operation['checks'] ?? [];
    if (!is_array($checks)) invalidBrokerRequest();
    $compose = lanceComposeSteps($site, $user);
    $manifestTables = (array) ($snapshot['manifest']['tables'] ?? []);
    foreach ($manifestTables as $name) if (!is_string($name) || preg_match('/^[A-Za-z0-9_.-]{1,100}$/', $name) !== 1) invalidBrokerRequest();
    inspectLanceSnapshotArchive($site, $snapshot['archive'], $manifestTables);
    // Table folders may belong to container users, so root moves and deletes
    // them, but only by name from a working folder pinned to the datastore (or
    // to the staging folder inside it, whose '..' is the datastore).
    $datastore = $paths['directory'];
    $stagingName = '.panelavo-lancedb-stage-' . bin2hex(random_bytes(6));
    $staging = $datastore . '/' . $stagingName;
    $identity = siteIdentity($site);
    $move = static fn(string $directory, string $from, string $to): bool => runPinnedAsRoot($site, $directory, ['/usr/bin/mv', '-T', '--', $from, $to])['code'] === 0;
    $remove = static fn(string $name): bool => runPinnedAsRoot($site, $datastore, ['/usr/bin/rm', '-rf', '--', $name])['code'] === 0;
    if (runPinnedAsRoot($site, $datastore, ['/usr/bin/mkdir', '-m', '0700', '--', $stagingName])['code'] !== 0
        || runPinnedAsRoot($site, $datastore, ['/usr/bin/chown', '-h', '--', $identity['uid'] . ':' . $identity['gid'], $stagingName])['code'] !== 0) {
        $remove($stagingName);
        respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED']);
    }
    $entries = array_map(static fn(string $name): string => $name . '.lance', $selected);
    $extract = runSiteCommand($site, array_merge([
        '/usr/bin/tar', 'xzf', $snapshot['archive'], '--no-same-owner', '--no-same-permissions', '-C', $staging, '--',
    ], $entries), 900, false, [], $staging);
    if ($extract['code'] !== 0) { $remove($stagingName); respond(['ok' => false, 'code' => 'INVALID_REQUEST', 'message' => 'The validated snapshot could not be staged.']); }
    foreach ($selected as $name) if (empty(lanceTableSummary($staging, $name)['valid'])) {
        $remove($stagingName); respond(['ok' => false, 'code' => 'INVALID_REQUEST', 'message' => 'A staged LanceDB table failed structural validation: ' . $name]);
    }
    prepareLanceRestoreOwnership($site, $datastore, $staging, $selected);
    $lock = @fopen(panelavoRuntimeDir() . '/panelavo-operations-' . $site->getUser() . '.lock', 'c');
    if (!$lock || !flock($lock, LOCK_EX | LOCK_NB)) { $remove($stagingName); respond(['ok' => false, 'code' => 'OPERATION_BUSY']); }
    $rollback = [];
    $undo = static function () use (&$rollback, $move, $remove, $datastore): void {
        foreach (array_reverse($rollback) as $entry) {
            $remove($entry['table']);
            if ($entry['hadPrior']) $move($datastore, $entry['prior'], $entry['table']);
        }
    };
    try {
        $stopped = executeOperationSteps($site, $compose['stop']);
        if (!stepsSucceeded($stopped)) { $remove($stagingName); respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'The rootless Compose project could not be quiesced safely.']); }
        $swapOk = true;
        foreach ($selected as $name) {
            $table = $name . '.lance';
            $prior = '.panelavo-prior-' . $snapshotId . '-' . $table;
            $target = $datastore . '/' . $table;
            if (file_exists($datastore . '/' . $prior) || is_link($datastore . '/' . $prior)) { $swapOk = false; break; }
            $hadPrior = is_dir($target) && !is_link($target);
            if ((file_exists($target) || is_link($target)) && !$hadPrior) { $swapOk = false; break; }
            if ($hadPrior && !$move($datastore, $table, $prior)) { $swapOk = false; break; }
            if (!$move($staging, $table, '../' . $table)) {
                if ($hadPrior) $move($datastore, $prior, $table);
                $swapOk = false; break;
            }
            $rollback[] = ['table' => $table, 'prior' => $prior, 'hadPrior' => $hadPrior];
        }
        if (!$swapOk) {
            $undo();
            executeOperationSteps($site, $compose['start']);
            $remove($stagingName);
            respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'The table swap could not be completed; the original tables were restored.']);
        }
        $started = executeOperationSteps($site, $compose['start']);
        $ready = stepsSucceeded($started) ? lanceReadyCheck($site, $readyPath) : ['code' => 1];
        $dataChecks = $ready['code'] === 0 ? lanceDataChecks($site, $checks) : [];
        $validated = stepsSucceeded($started) && $ready['code'] === 0
            && count(array_filter($dataChecks, static fn(array $check): bool => empty($check['passed']))) === 0;
        if (!$validated) {
            executeOperationSteps($site, $compose['stop']);
            $undo();
            $rollbackStart = executeOperationSteps($site, $compose['start']);
            $rollbackReady = stepsSucceeded($rollbackStart) ? lanceReadyCheck($site, $readyPath) : ['code' => 1];
            $remove($stagingName);
            respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => $rollbackReady['code'] === 0
                ? 'The restored tables failed readiness or data validation, so Panelavo restored the previous tables.'
                : 'The restored tables failed validation and the previous tables were put back, but the website did not recover its readiness gate.']);
        }
        foreach ($rollback as $entry) if ($entry['hadPrior']) $remove($entry['prior']);
        $remove($stagingName);
        return ['snapshotId' => $snapshotId, 'restoredTables' => $selected, 'ready' => true, 'checks' => $dataChecks, 'stop' => $stopped, 'start' => $started];
    } finally {
        flock($lock, LOCK_UN); fclose($lock);
    }
}

function manageSiteDatastore(Site $site, User $user, array $operation): array
{
    if (($operation['driver'] ?? null) !== 'lancedb') invalidBrokerRequest();
    $action = (string) ($operation['action'] ?? '');
    $path = brokerString($operation, 'path', 1, 240, '/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/');
    $paths = lanceDatastoreDirectory($site, $path);
    if ($action === 'inspect') return [
        'driver' => 'lancedb',
        'path' => $paths['relative'],
        'tables' => lanceTableInventory($paths['directory']),
        'snapshots' => listLanceSnapshots($site, $paths['relative']),
    ];
    if ($action === 'create-snapshot') return createLanceSnapshot($site, $user, $paths, $operation);
    if ($action === 'restore-snapshot') return restoreLanceSnapshot($site, $user, $paths, $operation);
    invalidBrokerRequest();
}

function runDatastoreSelfTest(): never
{
    $assert = static function (bool $condition, string $message): void { if (!$condition) throw new RuntimeException($message); };
    $tables = [['name' => 'common_users'], ['name' => 'donors_Dhaka_O_'], ['name' => 'imported_donors']];
    $assert(selectLanceTables($tables, ['*'], ['common_*']) === ['donors_Dhaka_O_', 'imported_donors'], 'exclude rules must remove matching tables');
    $assert(selectLanceTables($tables, ['donors_*', 'imported_*'], ['*_Dhaka_*']) === ['imported_donors'], 'include and exclude rules must compose deterministically');
    echo "LanceDB datastore self-test passed.\n";
    exit(0);
}

function runBackupSelfTest(): never
{
    $assert = static function (bool $condition, string $message): void {
        if (!$condition) throw new RuntimeException($message);
    };
    $temporary = sys_get_temp_dir() . '/panelavo-backup-self-test-' . bin2hex(random_bytes(4));
    if (!mkdir($temporary, 0700)) throw new RuntimeException('Backup self-test staging could not be created.');
    $temporary = (string) realpath($temporary);
    // Runs the site-user helper directly, as the current user.
    $helper = static function (string $base, string $action, array $args = [], string $stdin = ''): array {
        $process = proc_open(
            array_merge([PHP_BINARY, '-n', '-r', BACKUP_SCRIPT, '--', $base, $action], $args),
            [0 => ['pipe', 'r'], 1 => ['pipe', 'w'], 2 => ['pipe', 'w']],
            $pipes,
        );
        if (!is_resource($process)) throw new RuntimeException('The backup helper did not start.');
        fwrite($pipes[0], $stdin);
        fclose($pipes[0]);
        $stdout = (string) stream_get_contents($pipes[1]);
        $stderr = (string) stream_get_contents($pipes[2]);
        fclose($pipes[1]);
        fclose($pipes[2]);
        $code = proc_close($process);
        if ($stderr !== '') throw new RuntimeException('The backup helper wrote to stderr: ' . $stderr);
        return ['code' => $code, 'stdout' => $stdout];
    };
    try {
        mkdir($temporary . '/backups/payload/databases', 0700, true);
        $base = (string) realpath($temporary . '/backups');
        file_put_contents($base . '/payload/files.tar.gz', 'verified-files');
        file_put_contents($base . '/payload/databases/app.sql.gz', 'verified-database');
        $manifest = [
            'formatVersion' => 2,
            'id' => 'payload',
            'root' => 'htdocs/app',
            'note' => 'Scheduled backup 2026-10-18',
            'completed' => true,
            'files' => [
                'archive' => 'files.tar.gz',
                'bytes' => filesize($base . '/payload/files.tar.gz'),
                'sha256' => hash_file('sha256', $base . '/payload/files.tar.gz'),
            ],
            'databases' => [[
                'name' => 'app',
                'file' => 'databases/app.sql.gz',
                'bytes' => filesize($base . '/payload/databases/app.sql.gz'),
                'sha256' => hash_file('sha256', $base . '/payload/databases/app.sql.gz'),
            ]],
        ];
        file_put_contents($base . '/payload/manifest.json', json_encode($manifest));
        $scan = static function () use ($helper, $base): array {
            $result = $helper($base, 'scan');
            $entries = json_decode($result['stdout'], true);
            if ($result['code'] !== 0 || !is_array($entries)) throw new RuntimeException('The backup helper could not scan.');
            return $entries;
        };
        $verify = static function (string $snapshot, array $manifest) use ($helper, $base): array {
            $expected = expectedBackupPayloads($manifest);
            $result = $helper($base, 'verify', array_merge([$snapshot], array_column($expected, 'path')));
            return checkBackupPayloads($expected, (array) json_decode($result['stdout'], true), $base . '/' . $snapshot);
        };
        $snapshots = $scan();
        $assert(count($snapshots) === 1 && $snapshots[0]['name'] === 'payload' && $snapshots[0]['hasManifest'] === true && ($snapshots[0]['manifest']['id'] ?? null) === 'payload', 'the scan must list the snapshot with its manifest');
        $assert(count($verify('payload', $manifest)) === 2, 'valid backup payloads must pass integrity validation');
        $assert(
            reusableScheduledBackup($snapshots, 'Scheduled backup 2026-10-18', 'htdocs/app', ['app'], $verify) === 'payload',
            'a scheduler retry after snapshot creation must reuse the verified slot snapshot',
        );
        file_put_contents($base . '/payload/files.tar.gz', 'corrupt-files');
        $corruptRejected = false;
        try { $verify('payload', $manifest); }
        catch (RuntimeException $error) { $corruptRejected = str_contains($error->getMessage(), 'payload'); }
        $assert($corruptRejected, 'a corrupt payload must be rejected before restore');
        $assert(
            reusableScheduledBackup($snapshots, 'Scheduled backup 2026-10-18', 'htdocs/app', ['app'], $verify) === null,
            'a scheduler retry must not reuse a corrupt slot snapshot',
        );
        file_put_contents($base . '/payload/files.tar.gz', 'verified-files');
        unlink($base . '/payload/databases/app.sql.gz');
        $missingRejected = false;
        try { $verify('payload', $manifest); }
        catch (RuntimeException $error) { $missingRejected = str_contains($error->getMessage(), 'missing'); }
        $assert($missingRejected, 'a missing expected payload must be rejected before restore');

        // The helper's own file work: create, stream in and out, record, move, delete.
        $assert($helper($base, 'mkdir', ['.partial-x', 'databases'])['code'] === 0 && is_dir($base . '/.partial-x/databases'), 'the helper must create a snapshot folder');
        $assert($helper($base, 'mkdir', ['.partial-x'])['code'] === 3, 'the helper must not reuse an existing folder');
        $received = $helper($base, 'receive', ['.partial-x', 'databases/app.sql.gz'], 'dump-bytes');
        $assert($received['code'] === 0 && $received['stdout'] === '10' && file_get_contents($base . '/.partial-x/databases/app.sql.gz') === 'dump-bytes', 'a streamed dump must be written whole');
        $assert($helper($base, 'receive', ['.partial-x', 'databases/app.sql.gz'], 'again')['code'] === 3, 'a dump must never replace an existing file');
        $assert($helper($base, 'receive', ['.partial-x', 'files.tar.gz'], 'x')['code'] === 3, 'only database dumps are streamed in');
        $assert($helper($base, 'send', ['.partial-x', 'databases/app.sql.gz']) === ['code' => 0, 'stdout' => 'dump-bytes'], 'a dump must stream out unchanged');
        $assert($helper($base, 'send', ['.partial-x', '../payload/manifest.json'])['code'] === 2, 'only payload paths may stream out');
        $assert($helper($base, 'write', ['.partial-x', 'manifest.json'], '{"id":"x"}')['code'] === 0 && file_get_contents($base . '/.partial-x/manifest.json') === '{"id":"x"}', 'a record must be written');
        $assert($helper($base, 'write', ['.partial-x', 'other.json'], '{}')['code'] === 2, 'only known records may be written');
        $assert($helper($base, 'rename', ['.partial-x', 'payload'])['code'] === 3, 'activation must not replace a snapshot');
        $assert($helper($base, 'rename', ['.partial-x', 'activated'])['code'] === 0 && is_dir($base . '/activated'), 'a snapshot must activate by rename');
        $assert($helper($base, 'remove', ['activated'])['code'] === 0 && !file_exists($base . '/activated'), 'a snapshot must be removable');
        $assert($helper($base, 'remove', ['../payload'])['code'] === 2, 'removal must stay in the backups folder');
        $assert(backupsToPrune([
            ['name' => '20260101-000000', 'hasManifest' => true],
            ['name' => '20260103-000000', 'hasManifest' => true],
            ['name' => '20260102-000000', 'hasManifest' => true, 'journal' => ['state' => 'recovery-failed']],
            ['name' => '20260104-000000', 'hasManifest' => true],
            ['name' => '.partial-20260105-000000-a1b2c3d4', 'hasManifest' => true],
        ], 1) === ['20260103-000000', '20260101-000000'], 'pruning must keep the newest and any unresolved recovery snapshot');
        if (@symlink($base . '/payload', $base . '/linked')) {
            mkdir($temporary . '/outside', 0700);
            file_put_contents($temporary . '/outside/app.sql.gz', 'outside');
            rename($base . '/payload/databases', $base . '/payload/real-databases');
            symlink($temporary . '/outside', $base . '/payload/databases');
            $assert(!in_array('linked', array_column($scan(), 'name'), true), 'the scan must skip linked folders');
            $assert($helper($base, 'send', ['payload', 'databases/app.sql.gz'])['code'] === 2, 'a dump must not stream out through a linked folder');
            $assert(json_decode($helper($base, 'verify', ['payload', 'databases/app.sql.gz'])['stdout'], true) === ['databases/app.sql.gz' => null], 'a payload behind a link must read as missing');
            $assert($helper($base, 'remove', ['linked'])['code'] === 0 && is_dir($base . '/payload'), 'removing a linked folder must remove only the link');
        }
        if (is_executable('/usr/bin/tar')) {
            mkdir($temporary . '/htdocs/app', 0755, true);
            file_put_contents($temporary . '/htdocs/app/kept.txt', 'before');
            exec('/usr/bin/tar czf ' . escapeshellarg($base . '/payload/files.tar.gz') . ' -C ' . escapeshellarg($temporary . '/htdocs/app') . ' .');
            file_put_contents($temporary . '/htdocs/app/kept.txt', 'changed');
            file_put_contents($temporary . '/htdocs/app/added.txt', 'added');
            $tree = $helper($base, 'restore-tree', [$temporary . '/htdocs/app', $base . '/payload/files.tar.gz', '1']);
            $assert($tree['code'] === 0 && file_get_contents($temporary . '/htdocs/app/kept.txt') === 'before' && !file_exists($temporary . '/htdocs/app/added.txt'), 'recovery must put back the exact prior tree');
            $assert(glob($temporary . '/htdocs/.panelavo-*') === [], 'recovery must leave no staging folders');
            $assert($helper($base, 'restore-tree', [$temporary . '/htdocs/app', '', '0'])['code'] === 0 && !file_exists($temporary . '/htdocs/app'), 'recovery must remove a root the restore created');
        }

        $liveFile = $temporary . '/live-file';
        $dbOne = $temporary . '/db-one';
        $dbTwo = $temporary . '/db-two';
        $journalPath = $temporary . '/restore-journal.json';
        file_put_contents($liveFile, 'before'); file_put_contents($dbOne, 'before-one'); file_put_contents($dbTwo, 'before-two');
        $latestJournal = [];
        $record = static function (string $state, array $completed, ?string $failure, array $errors, array $attempted) use ($journalPath, &$latestJournal): void {
            $latestJournal = ['state' => $state, 'completedStages' => $completed, 'attemptedStages' => $attempted, 'failure' => $failure, 'recoveryErrors' => $errors];
            file_put_contents($journalPath, json_encode($latestJournal, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES));
        };
        $fileOutcome = executeRestoreStages(
            ['files' => static function () use ($liveFile): void { file_put_contents($liveFile, 'partially-extracted'); throw new RuntimeException('injected extraction failure'); }],
            ['files' => static fn() => file_put_contents($liveFile, 'before')],
            $record,
        );
        $assert(!$fileOutcome['ok'] && file_get_contents($liveFile) === 'before', 'a partial extraction failure must restore the prior file state');
        $assert(is_array(json_decode((string) file_get_contents($journalPath), true)) && $latestJournal['state'] === 'recovered', 'the recovery journal must remain readable after file recovery');

        $databaseOutcome = executeRestoreStages(
            [
                'database:one' => static fn() => file_put_contents($dbOne, 'restored-one'),
                'database:two' => static function () use ($dbTwo): void { file_put_contents($dbTwo, 'partial-two'); throw new RuntimeException('injected second import failure'); },
            ],
            [
                'database:one' => static fn() => file_put_contents($dbOne, 'before-one'),
                'database:two' => static fn() => file_put_contents($dbTwo, 'before-two'),
            ],
            $record,
        );
        $assert(!$databaseOutcome['ok'] && file_get_contents($dbOne) === 'before-one' && file_get_contents($dbTwo) === 'before-two', 'a later database failure must recover every selected database');
        $decoded = json_decode((string) file_get_contents($journalPath), true);
        $assert(is_array($decoded) && ($decoded['state'] ?? '') === 'recovered' && ($decoded['completedStages'] ?? []) === ['database:one'], 'the journal must record completed stages and final recovery state');
        $assert(($decoded['attemptedStages'] ?? []) === ['database:one', 'database:two'], 'the journal must record a stage before it can mutate live state');
        mkdir($base . '/.partial-20261018-010203-a1b2c3d4', 0700, true);
        mkdir($base . '/.partial-20261018-010204-b1c2d3e4', 0700, true);
        mkdir($base . '/.partial-invalid', 0700, true);
        touch($base . '/.partial-20261018-010203-a1b2c3d4', time() - 3 * 60 * 60);
        $assert(stalePartialBackups($scan()) === ['.partial-20261018-010203-a1b2c3d4'], 'only an exact stale partial snapshot may be cleaned; recent and unrecognized folders stay');
        mkdir($base . '/recovery-one', 0700, true);
        file_put_contents($base . '/recovery-one/restore-journal.json', json_encode([
            'recoveryBackupId' => 'recovery-one',
            'state' => 'recovery-failed',
        ]));
        $unresolved = unresolvedRestoreJournalIn($scan(), $base);
        $assert(($unresolved['recoveryBackupId'] ?? null) === 'recovery-one' && ($unresolved['state'] ?? null) === 'recovery-failed', 'an unresolved recovery journal must block a later restore');
        echo "Backup integrity and recovery self-test passed.\n";
    } finally {
        deleteTree($temporary);
    }
    exit(0);
}

function runComposePortSelfTest(): never
{
    $config = ['services' => [
        'backend' => [
            'environment' => ['PORT' => '4000'],
            'ports' => [['target' => 4000, 'published' => '4000', 'host_ip' => '127.0.0.1']],
            'healthcheck' => ['test' => ['CMD', 'wget', '--spider', 'http://localhost:4000/api/health']],
        ],
        'frontend' => [
            'environment' => ['PORT' => '3000'],
            'ports' => [['target' => 3000, 'published' => '3000', 'host_ip' => '127.0.0.1']],
            'depends_on' => ['backend' => ['condition' => 'service_healthy']],
            'healthcheck' => ['test' => ['CMD', 'wget', '--spider', 'http://127.0.0.1:3000/login']],
        ],
        'postgres' => [
            'volumes' => [
                ['type' => 'volume', 'source' => 'postgres-data', 'target' => '/var/lib/postgresql/data', 'volume' => []],
                ['type' => 'bind', 'source' => '/srv/app', 'target' => '/app', 'bind' => ['create_host_path' => true]],
            ],
        ],
    ], 'networks' => [
        'default' => ['name' => 'example_default', 'ipam' => null],
        'empty' => ['name' => 'example_empty', 'ipam' => []],
        'private' => ['name' => 'example_private', 'ipam' => ['driver' => 'default']],
    ]];
    $routing = composePortRouting(24001, $config);
    $assert = static function (bool $condition, string $message): void {
        if (!$condition) throw new RuntimeException($message);
    };
    $assert($routing['entryService'] === 'frontend', 'frontend should be selected from the dependency graph');
    $assert($routing['containerPort'] === 3000, 'frontend container port should be 3000');
    $assert($routing['publishedPort'] === 3000, 'the original host port should be reported');
    $assert($routing['canAutoRemap'] === true, 'the mismatch should be safely remappable');
    $runtime = remapResolvedCompose($config, $routing);
    $frontendPort = $runtime['services']['frontend']['ports'][0] ?? [];
    $assert((int) ($frontendPort['published'] ?? 0) === 24001, 'frontend should publish the CloudPanel port');
    $assert(($frontendPort['host_ip'] ?? '') === '127.0.0.1', 'entry port should remain private');
    $assert((int) ($runtime['services']['backend']['ports'][0]['published'] ?? 0) === 4000, 'secondary service port should be preserved');
    $assert(!array_key_exists('ipam', $runtime['networks']['default']), 'synthetic null network IPAM should be removed');
    $assert(!array_key_exists('ipam', $runtime['networks']['empty']), 'synthetic empty network IPAM should be removed');
    $assert(($runtime['networks']['private']['ipam']['driver'] ?? '') === 'default', 'configured network IPAM should be preserved');
    $assert(!str_contains((string) json_encode($runtime), '"ipam":[]'), 'runtime JSON must not encode an empty IPAM list');
    $assert(!array_key_exists('volume', $runtime['services']['postgres']['volumes'][0]), 'synthetic empty volume mount option should be removed');
    $assert(($runtime['services']['postgres']['volumes'][1]['bind']['create_host_path'] ?? null) === true, 'configured mount options should be preserved');
    $assert(!str_contains((string) json_encode($runtime), '"volume":[]'), 'runtime JSON must not encode an empty mount option list');
    $assert(($config['services']['postgres']['volumes'][0]['volume'] ?? null) === [], 'source mount config must not be mutated');
    $assert((int) ($config['services']['frontend']['ports'][0]['published'] ?? 0) === 3000, 'source config must not be mutated');
    $assert(array_key_exists('ipam', $config['networks']['default']), 'source network config must not be mutated');

    $source = "services:\n  frontend:\n    ports:\n      - \"3000:3000\" # public entry\n    environment:\n      PORT: 3000\n";
    $aligned = rewriteComposeEntryPort(rewriteComposePorts($source), 3000, 3000, 24001);
    $assert(is_string($aligned) && str_contains($aligned, '"127.0.0.1:24001:3000" # public entry'), 'one literal entry mapping should align to the CloudPanel port');
    $assert(str_contains((string) $aligned, 'PORT: 3000'), 'the in-container application port must remain unchanged');
    $duplicate = $source . "  worker:\n    ports:\n      - \"3000:3000\"\n";
    $assert(rewriteComposeEntryPort(rewriteComposePorts($duplicate), 3000, 3000, 24001) === null, 'duplicate source mappings must remain ambiguous');

    $ambiguous = composePortRouting(24001, ['services' => [
        'alpha' => ['ports' => [['target' => 8000, 'published' => '8000']]],
        'beta' => ['ports' => [['target' => 9000, 'published' => '9000']]],
    ]]);
    $assert($ambiguous['entryService'] === null, 'ambiguous services must not be guessed');
    $assert(str_contains($ambiguous['portDetail'], 'io.panelavo.entrypoint=true'), 'ambiguity should include the repair instruction');
    echo "Compose port routing self-test passed.\n";
    exit(0);
}

function runFreshSiteScaffoldSelfTest(): never
{
    if (DIRECTORY_SEPARATOR !== '/') {
        echo "Fresh-site scaffold self-test skipped: the site-user helper takes Unix paths.\n";
        exit(0);
    }
    $assert = static function (bool $condition, string $message): void {
        if (!$condition) throw new RuntimeException($message);
    };
    $temporary = sys_get_temp_dir() . '/panelavo-scaffold-self-test-' . bin2hex(random_bytes(4));
    mkdir($temporary, 0700);
    $temporary = (string) realpath($temporary);
    // Runs the site-user helper directly, as the current user.
    $helper = static function (array $args, string $stdin = ''): array {
        $process = proc_open(
            array_merge([PHP_BINARY, '-n', '-r', GIT_FILES_SCRIPT, '--'], $args),
            [0 => ['pipe', 'r'], 1 => ['pipe', 'w'], 2 => ['pipe', 'w']],
            $pipes,
        );
        if (!is_resource($process)) throw new RuntimeException('The Git files helper did not start.');
        fwrite($pipes[0], $stdin);
        fclose($pipes[0]);
        $stdout = (string) stream_get_contents($pipes[1]);
        $stderr = (string) stream_get_contents($pipes[2]);
        fclose($pipes[1]);
        fclose($pipes[2]);
        $code = proc_close($process);
        if ($stderr !== '') throw new RuntimeException('The Git files helper wrote to stderr: ' . $stderr);
        return ['code' => $code, 'stdout' => $stdout];
    };
    $inspect = static fn(string $directory, array $ignored = []): array => (array) json_decode($helper(array_merge(['inspect', $directory], $ignored))['stdout'], true);
    $makeClone = static function (string $root, string $name): void {
        mkdir($root . '/' . $name . '/.git/info', 0700, true);
        file_put_contents($root . '/' . $name . '/.git/info/exclude', "# git\n");
        file_put_contents($root . '/' . $name . '/app.txt', 'cloned');
    };
    try {
        $root = $temporary . '/root';
        mkdir($root . '/.well-known', 0700, true);
        file_put_contents($root . '/index.php', '<?php echo "ready";');
        $initial = $inspect($root)['inventory'] ?? null;
        $assert(is_array($initial) && count($initial) === 1, 'one generated file should be fingerprinted');
        $assert(($initial[0]['name'] ?? '') === 'index.php', 'ACME state must be excluded from the fingerprint');
        $assert(($inspect($root)['wellKnown'] ?? '') === 'directory', 'the ACME folder must be reported');
        file_put_contents($root . '/index.php', '<?php echo "changed";');
        $changed = $inspect($root)['inventory'] ?? null;
        $assert(($initial[0]['sha256'] ?? '') !== ($changed[0]['sha256'] ?? ''), 'an edited placeholder must not match its creation fingerprint');
        mkdir($root . '/custom', 0700);
        $assert(array_key_exists('inventory', $inspect($root)) && $inspect($root)['inventory'] === null, 'directories must never be treated as removable scaffolding');
        $assert($inspect($temporary . '/missing') === ['exists' => false], 'a missing folder must be reported as missing');
        rmdir($root . '/custom');

        // A scaffold is set aside, replaced by the clone and removed.
        $clone = '.panelavo-clone-' . str_repeat('a', 16);
        $makeClone($root, $clone);
        $scaffold = $inspect($root, [$clone])['inventory'] ?? [];
        $promoted = $helper(['promote', $root, $clone, 'scaffold'], (string) json_encode(['files' => $scaffold, 'backups' => '']));
        $assert($promoted['code'] === 0 && json_decode($promoted['stdout'], true) === ['backup' => null], 'a scaffold promotion must succeed');
        $assert(file_get_contents($root . '/app.txt') === 'cloned' && is_dir($root . '/.git') && !file_exists($root . '/index.php') && !file_exists($root . '/' . $clone), 'the clone must replace the scaffold');
        $assert(str_contains((string) file_get_contents($root . '/.git/info/exclude'), "/.well-known/\n"), 'the ACME folder must be excluded from the clone');
        $assert($helper(['exclude', $root])['code'] === 0 && substr_count((string) file_get_contents($root . '/.git/info/exclude'), '/.well-known/') === 1, 'the ACME exclusion must be added once');
        $assert(glob($root . '/.panelavo-*') === [], 'promotion must leave no staging folders');

        // Preserved files are copied into the backups folder first.
        $second = $temporary . '/second';
        $backups = $temporary . '/backups';
        mkdir($second, 0700);
        mkdir($backups, 0700);
        file_put_contents($second . '/manifest.json', "website manifest\n");
        file_put_contents($second . '/deploy.sh', "#!/bin/sh\nexit 0\n");
        chmod($second . '/deploy.sh', 0750);
        $inventory = $inspect($second)['inventory'] ?? null;
        $assert(is_array($inventory) && count($inventory) === 2, 'ordinary top-level files must be eligible for explicit preservation');
        $clone = '.panelavo-clone-' . str_repeat('b', 16);
        $makeClone($second, $clone);
        $promoted = $helper(['promote', $second, $clone, 'preserve'], (string) json_encode(['files' => $inventory, 'backups' => $backups]));
        $backup = (string) (json_decode($promoted['stdout'], true)['backup'] ?? '');
        $assert($promoted['code'] === 0 && str_starts_with($backup, $backups . '/preserved-git/'), 'a preserving promotion must report its backup');
        $assert(file_get_contents($backup . '/files/manifest.json') === "website manifest\n" && is_file($backup . '/manifest.json'), 'the originals must be kept below files/ beside the backup manifest');
        $assert(!file_exists($second . '/manifest.json') && file_get_contents($second . '/app.txt') === 'cloned', 'the preserved files must make way for the clone');
        if (DIRECTORY_SEPARATOR === '/') $assert((fileperms($backup . '/files/deploy.sh') & 0777) === 0750, 'the preserved copy must keep its mode');

        // Conflicts and edits made during the clone change nothing.
        $third = $temporary . '/third';
        mkdir($third, 0700);
        file_put_contents($third . '/app.txt', 'mine');
        $clone = '.panelavo-clone-' . str_repeat('c', 16);
        $makeClone($third, $clone);
        $assert($helper(['promote', $third, $clone, 'none'], '{"files":[],"backups":""}')['code'] === 22, 'a clone that conflicts with existing files must be refused');
        $assert(file_get_contents($third . '/app.txt') === 'mine' && !file_exists($third . '/' . $clone), 'a refused clone must change nothing and be removed');
        $fourth = $temporary . '/fourth';
        mkdir($fourth, 0700);
        file_put_contents($fourth . '/index.html', 'placeholder');
        $expected = $inspect($fourth)['inventory'] ?? [];
        file_put_contents($fourth . '/index.html', 'edited');
        $clone = '.panelavo-clone-' . str_repeat('d', 16);
        $makeClone($fourth, $clone);
        $assert($helper(['promote', $fourth, $clone, 'scaffold'], (string) json_encode(['files' => $expected, 'backups' => '']))['code'] === 23, 'files edited during the clone must cancel the promotion');
        $assert(file_get_contents($fourth . '/index.html') === 'edited' && !file_exists($fourth . '/app.txt'), 'a cancelled promotion must change nothing');
        $assert($helper(['promote', $fourth, '../x', 'none'], '{}')['code'] === 2, 'only a Panelavo clone folder may be promoted');
        if (@symlink($second, $temporary . '/linked')) {
            $assert($helper(['remove', $temporary . '/linked'])['code'] === 0 && is_dir($second . '/.git'), 'removing a link must not follow it');
        }
    } finally {
        deleteTree($temporary);
    }
    echo "Fresh-site scaffold and clone promotion self-test passed.\n";
    exit(0);
}

function gitFixtureCommand(string $user, array $args, string $cwd, string $binary = '/usr/bin/git'): array
{
    $command = [$binary];
    if (function_exists('posix_geteuid') && posix_geteuid() === 0) {
        $command = ['/usr/bin/sudo', '-n', '-u', $user, '--', $binary];
    }
    $process = proc_open(array_merge($command, $args), [0 => ['pipe', 'r'], 1 => ['pipe', 'w'], 2 => ['pipe', 'w']], $pipes, $cwd);
    if (!is_resource($process)) throw new RuntimeException('Git fixture command could not start.');
    fclose($pipes[0]); $stdout = stream_get_contents($pipes[1]); fclose($pipes[1]); $stderr = stream_get_contents($pipes[2]); fclose($pipes[2]);
    return ['code' => proc_close($process), 'stdout' => (string) $stdout, 'stderr' => (string) $stderr];
}

function runGitBrokerSelfTest(string $user): never
{
    if (preg_match('/^[a-z_][a-z0-9_-]{0,31}$/', $user) !== 1) throw new RuntimeException('Pass a valid site user to --self-test-git.');
    $account = function_exists('posix_getpwnam') ? posix_getpwnam($user) : false;
    if (!is_array($account)) throw new RuntimeException('The requested site user does not exist.');
    $assert = static function (bool $condition, string $message): void {
        if (!$condition) throw new RuntimeException($message);
    };
    $temporary = sys_get_temp_dir() . '/panelavo-git-self-test-' . bin2hex(random_bytes(4));
    mkdir($temporary, 0700);
    chown($temporary, $user); chgrp($temporary, $user);
    $run = static function (array $args, ?string $cwd = null, bool $allowFailure = false) use ($user, $temporary): array {
        $result = gitFixtureCommand($user, $args, $cwd ?? $temporary);
        if (!$allowFailure && $result['code'] !== 0) throw new RuntimeException(trim($result['stderr'] ?: $result['stdout']));
        return $result;
    };
    try {
        mkdir($temporary . '/repo', 0700); chown($temporary . '/repo', $user); chgrp($temporary . '/repo', $user);
        $run(['init', '-b', 'main'], $temporary . '/repo');
        $run(['config', 'user.name', 'Panelavo fixture'], $temporary . '/repo');
        $run(['config', 'user.email', $user . '@localhost'], $temporary . '/repo');
        file_put_contents($temporary . '/repo/app.txt', "base\n"); chown($temporary . '/repo/app.txt', $user); chgrp($temporary . '/repo/app.txt', $user);
        $run(['add', 'app.txt'], $temporary . '/repo'); $run(['commit', '-m', 'base'], $temporary . '/repo');
        $run(['checkout', '-b', 'feature'], $temporary . '/repo');
        file_put_contents($temporary . '/repo/app.txt', "feature\n");
        $run(['commit', '-am', "feature\tchange"], $temporary . '/repo');
        $run(['checkout', 'main'], $temporary . '/repo');
        file_put_contents($temporary . '/repo/app.txt', "main\n");
        $run(['commit', '-am', 'main change'], $temporary . '/repo');
        $merge = $run(['merge', '--no-edit', 'feature'], $temporary . '/repo', true);
        $assert($merge['code'] !== 0, 'the fixture must create a real merge conflict');
        $marker = trim($run(['rev-parse', '--path-format=absolute', '--git-path', 'MERGE_HEAD'], $temporary . '/repo')['stdout']);
        $assert(is_file($marker), 'the active merge marker must be discovered through git-path');
        $conflicts = explode("\0", rtrim($run(['diff', '--name-only', '--diff-filter=U', '-z'], $temporary . '/repo')['stdout'], "\0"));
        $assert($conflicts === ['app.txt'], 'the real unmerged path must be reported');
        $run(['merge', '--abort'], $temporary . '/repo');
        $assert(!file_exists($marker), 'merge abort must clear the validated marker');
        $assert(classifyGitOperation(['MERGE_HEAD' => true, 'rebase-merge' => true]) === 'rebase', 'rebase markers must take priority over merge internals');
        $assert(classifyGitOperation([], "pick deadbeef next\n") === 'cherry-pick', 'sequencer pick state must remain visible between cherry-pick steps');
        $assert(classifyGitOperation([], "revert deadbeef next\n") === 'revert', 'sequencer revert state must remain visible between revert steps');
        $exclude = $temporary . '/repo/.git/info/exclude';
        file_put_contents($exclude, "# preserve existing exclusion\n/private.tmp\n");
        $excludeAsUser = static fn(): int => gitFixtureCommand($user, ['-n', '-r', GIT_FILES_SCRIPT, '--', 'exclude', $temporary . '/repo'], $temporary, PHP_BINARY)['code'];
        $assert($excludeAsUser() === 0 && $excludeAsUser() === 0, 'the ACME exclusion must be added as the site user');
        $excludeContent = (string) file_get_contents($exclude);
        $assert(str_contains($excludeContent, '/private.tmp') && substr_count($excludeContent, '/.well-known/') === 1, 'the ACME exclusion must preserve existing rules and remain idempotent');
        mkdir($temporary . '/repo/.well-known/acme-challenge', 0700, true);
        file_put_contents($temporary . '/repo/.well-known/acme-challenge/token', 'challenge');
        mkdir($temporary . '/repo/nested/.well-known', 0700, true);
        file_put_contents($temporary . '/repo/nested/.well-known/visible', 'ordinary application file');
        foreach ([
            $temporary . '/repo/.well-known', $temporary . '/repo/.well-known/acme-challenge', $temporary . '/repo/.well-known/acme-challenge/token',
            $temporary . '/repo/nested', $temporary . '/repo/nested/.well-known', $temporary . '/repo/nested/.well-known/visible',
        ] as $path) { chown($path, $user); chgrp($path, $user); }
        $status = $run(['-c', 'core.excludesFile=/dev/null', 'status', '--porcelain=v1', '--untracked-files=all'], $temporary . '/repo')['stdout'];
        $assert(!str_contains($status, '.well-known/acme-challenge/token'), 'the root ACME challenge must not dirty the clone');
        $nestedIgnore = $run(['-c', 'core.excludesFile=/dev/null', 'check-ignore', '-v', 'nested/.well-known/visible'], $temporary . '/repo', true);
        $assert($nestedIgnore['code'] !== 0 && str_contains($status, 'nested/.well-known/visible'), 'the root-anchored rule must not hide nested application files');
        rename($exclude, $exclude . '.real');
        symlink($exclude . '.real', $exclude);
        $assert($excludeAsUser() === 3, 'a linked private exclusion file must be rejected');
        unlink($exclude); rename($exclude . '.real', $exclude);
        deleteTree($temporary . '/repo/.well-known'); deleteTree($temporary . '/repo/nested');
        $run(['init', '--bare', 'origin.git']);
        $run(['remote', 'add', 'origin', $temporary . '/origin.git'], $temporary . '/repo');
        $run(['push', '--all', 'origin'], $temporary . '/repo');
        $run(['fetch', 'origin'], $temporary . '/repo');
        $remoteRaw = $run(['for-each-ref', '--format=%(refname:short)%00%(symref)', 'refs/remotes'], $temporary . '/repo')['stdout'];
        $remoteBranches = parseGitRemoteBranches($remoteRaw);
        $assert(in_array('origin/main', $remoteBranches, true) && in_array('origin/feature', $remoteBranches, true), 'exact fetched remote refs must be returned');
        $assert(classifyGitBranchSelection('origin/main', ['origin/main'], $remoteBranches) === 'ambiguous', 'a colliding local and remote short ref must be rejected as ambiguous');
        $assert(classifyGitBranchSelection('origin/feature', ['main', 'feature'], $remoteBranches) === 'remote', 'an exact fetched remote ref must remain selectable');
        $raw = $run(['log', '--all', '--topo-order', '-50', '-z', '--date=iso-strict', '--pretty=format:%H%x00%h%x00%P%x00%an%x00%aI%x00%s'], $temporary . '/repo')['stdout'];
        $head = trim($run(['rev-parse', 'HEAD'], $temporary . '/repo')['stdout']);
        $graph = parseGitGraph($raw, [$head => ['main']]);
        $assert(count($graph) === 3 && count($graph[0]['parents']) === 1, 'structured graph parsing must preserve commits and parents');
        $headRows = array_values(array_filter($graph, static fn(array $commit): bool => $commit['hash'] === $head));
        $assert(($headRows[0]['refs'] ?? []) === ['main'], 'structured graph parsing must attach exact refs');
        $assert(count(array_filter($graph, static fn(array $commit): bool => str_contains($commit['subject'], "\t"))) === 1, 'structured graph parsing must preserve delimiter-like subject text');

        echo "Git broker self-test passed as {$user}.\n";
    } finally {
        deleteTree($temporary);
    }
    exit(0);
}

function runSiteLogsSelfTest(): never
{
    $assert = static function (bool $condition, string $message): void {
        if (!$condition) throw new RuntimeException($message);
    };
    $home = sys_get_temp_dir() . '/panelavo-logs-self-test-' . bin2hex(random_bytes(4));
    try {
        mkdir($home . '/logs/nginx', 0700, true);
        mkdir($home . '/.pm2/logs', 0700, true);
        $lines = '';
        for ($line = 1; $line <= 400; $line++) $lines .= sprintf("line %03d \u{e9}\n", $line);
        file_put_contents($home . '/logs/nginx/access.log', $lines);
        file_put_contents($home . '/logs/nginx/access.log-2026-12-01', "old\n");
        file_put_contents($home . '/logs/.gitignore', "*\n");
        file_put_contents($home . '/.pm2/logs/app-out.log', "ready\n");
        $linked = @symlink($home . '/logs/nginx/access.log', $home . '/logs/linked.log');
        $run = static fn(string $mode, array $request = []): array => runSiteLogsScript(null, $home, $mode, $request);
        $read = static function (array $request) use ($run, $assert): array {
            $result = $run('read', $request);
            $assert(is_array($result['data']), 'a valid read must succeed: ' . json_encode($request));
            return $result['data'];
        };

        $names = array_column($run('list')['data']['files'] ?? [], 'name');
        $assert($names === ['nginx/access.log', 'nginx/access.log-2026-12-01', '.pm2/app-out.log'], 'the listing must hold ~/logs files, one folder deep, then PM2 logs, without links or dot-names: ' . json_encode($names));

        $tail = $read(['name' => 'nginx/access.log', 'limit' => 100]);
        $assert($tail['start'] === 4704 && $tail['end'] === 4800 && $tail['truncated'] === true, 'a tail read must start at the next whole line');
        $assert(str_starts_with($tail['content'], 'line 393 ') && str_ends_with($tail['content'], "line 400 \u{e9}\n"), 'a tail read must hold the newest lines');
        $older = $read(['name' => 'nginx/access.log', 'offset' => 4604, 'limit' => 100, 'inode' => $tail['inode']]);
        $assert($older['start'] === 4608 && $older['end'] === 4704 && str_starts_with($older['content'], 'line 385 '), 'an earlier read must start at a line and end where the newer part starts');

        file_put_contents($home . '/logs/nginx/access.log', "line 401 \u{e9}\npartial \xC3", FILE_APPEND);
        $next = $read(['name' => 'nginx/access.log', 'offset' => 4800, 'follow' => true, 'inode' => $tail['inode']]);
        $assert($next['start'] === 4800 && $next['content'] === "line 401 \u{e9}\npartial " && $next['end'] === 4820 && !$next['skipped'], 'a follow read must continue at the offset and stop before a split character');
        file_put_contents($home . '/logs/nginx/access.log', "\xA9 done\n", FILE_APPEND);
        $rest = $read(['name' => 'nginx/access.log', 'offset' => $next['end'], 'follow' => true]);
        $assert($rest['content'] === "\u{e9} done\n", 'the next follow read must complete the split character');

        $behind = $read(['name' => 'nginx/access.log', 'offset' => 0, 'follow' => true, 'limit' => 50]);
        $assert($behind['skipped'] === true && $behind['start'] === 4788 && $behind['end'] === 4828 && str_starts_with($behind['content'], 'line 400 '), 'a follow read far behind must jump to the newest whole lines');
        $assert($read(['name' => 'nginx/access.log', 'offset' => 999999])['reset'] === true, 'an offset past the end must reset to the newest part');
        $assert($read(['name' => 'nginx/access.log', 'offset' => 0, 'inode' => $tail['inode'] + 1])['reset'] === true, 'another inode must reset to the newest part');

        foreach (['../logs/nginx/access.log', '.pm2/../logs/x', 'nginx/../x', 'a/b/c', '.gitignore', '.pm2/x/y', 'missing.log', 'nginx'] as $bad) {
            $assert($run('read', ['name' => $bad])['code'] === 2, 'the read must refuse ' . $bad);
        }
        if ($linked) $assert($run('read', ['name' => 'linked.log'])['code'] === 2, 'a linked log must be refused');

        $assert(($run('clear', ['name' => '.pm2/app-out.log'])['data']['cleared'] ?? false) === true, 'a PM2 log must clear');
        clearstatcache();
        $assert(filesize($home . '/.pm2/logs/app-out.log') === 0, 'clearing must truncate the log');
        $assert($run('remove', ['name' => 'nginx/access.log'])['code'] === 2, 'an unknown mode must be refused');
    } finally {
        deleteTree($home);
    }
    echo "Site logs self-test passed.\n";
    exit(0);
}

function runEnvSelfTest(): never
{
    $assert = static function (bool $condition, string $message): void {
        if (!$condition) throw new RuntimeException($message);
    };
    $parsed = parseEnvContent("# comment\nAPP_NAME=Panelavo\nexport APP_URL=\"https://example.com\"\nAPP_KEY='secret value'\nDB_PORT=3306 # inline comment\nBROKEN LINE\nESCAPED=\"a\\\"b\"\n");
    $assert($parsed['APP_NAME'] === 'Panelavo', 'plain values should parse');
    $assert($parsed['APP_URL'] === 'https://example.com', 'export prefix and double quotes should parse');
    $assert($parsed['APP_KEY'] === 'secret value', 'single-quoted values should parse');
    $assert($parsed['DB_PORT'] === '3306', 'inline comments should be stripped from unquoted values');
    $assert($parsed['ESCAPED'] === 'a"b', 'escaped quotes should unescape');
    $assert(!isset($parsed['BROKEN']), 'malformed lines should be ignored');

    $rendered = renderEnvFile("# keep me\nAPP_NAME=Old\nREMOVED=1\nAPP_NAME=Duplicate\n", [
        'APP_NAME' => 'New',
        'ADDED' => 'has spaces "and" quotes',
    ]);
    $assert(str_contains($rendered, "# keep me\n"), 'comments should survive a rewrite');
    $assert(substr_count($rendered, 'APP_NAME=') === 1, 'duplicate keys should collapse to one line');
    $assert(!str_contains($rendered, 'REMOVED'), 'removed keys should disappear');
    $assert(str_contains($rendered, 'ADDED="has spaces \\"and\\" quotes"'), 'unsafe values should be quoted and escaped');
    $assert(parseEnvContent($rendered)['ADDED'] === 'has spaces "and" quotes', 'rendered files should round-trip');
    $assert(renderEnvFile('', []) === '', 'an empty save should produce an empty file');
    $port = rewriteDotenvPort("# keep\nexport PORT=\"3000\" # app\nAPP_URL=https://example.com\n", 24001);
    $assert(is_array($port) && ($port['from'] ?? null) === 3000, 'one numeric PORT assignment should be detected');
    $assert(str_contains((string) ($port['text'] ?? ''), 'export PORT="24001" # app'), 'only the PORT value should be rewritten');
    $assert(rewriteDotenvPort("PORT=3000\nPORT=4000\n", 24001) === null, 'duplicate PORT assignments must remain ambiguous');
    $temporary = sys_get_temp_dir() . '/panelavo-port-source-self-test-' . bin2hex(random_bytes(4));
    mkdir($temporary, 0700);
    file_put_contents($temporary . '/.env', "PORT=3000\n");
    file_put_contents($temporary . '/.env.production', "PORT=4000\n");
    $hints = directPortSourceHints(projectFiles($temporary, true), 3000, ['scripts' => ['start' => 'node server.js --port 4000']], null);
    $assert(in_array('.env PORT', $hints, true), 'the primary dotenv source should be detected');
    $assert(in_array('.env.production PORT', $hints, true), 'a conflicting dotenv authority should be detected regardless of its value');
    $assert(in_array('package.json script', $hints, true), 'a hard-coded package script port should be detected regardless of its value');
    deleteTree($temporary);
    echo "Environment management self-test passed.\n";
    exit(0);
}

function runRootlessSelfTest(): never
{
    $assert = static function (bool $condition, string $message): void { if (!$condition) throw new RuntimeException($message); };
    $assert(rootlessMappedId(0, 1003, 296608) === 1003, 'container root must map to the site user');
    $assert(rootlessMappedId(1, 1003, 296608) === 296608, 'container UID 1 must map to the subordinate range start');
    $assert(rootlessMappedId(1000, 1003, 296608) === 297607, 'container UID 1000 must map with the rootless n-1 formula');
    $assert(effectiveContainerRuntimeIdentity(['uid' => 1000, 'gid' => 1000], []) === ['uid' => 1000, 'gid' => 1000], 'a non-root PID 1 must remain authoritative');
    $assert(effectiveContainerRuntimeIdentity(['uid' => 0, 'gid' => 0], [['uid' => 0, 'gid' => 0], ['uid' => 1000, 'gid' => 1000]]) === ['uid' => 1000, 'gid' => 1000], 'a unique privilege-dropped child must define the effective runtime identity');
    $assert(effectiveContainerRuntimeIdentity(['uid' => 0, 'gid' => 0], [['uid' => 0, 'gid' => 0]]) === ['uid' => 0, 'gid' => 0], 'an all-root process tree must remain root');
    $assert(effectiveContainerRuntimeIdentity(['uid' => 0, 'gid' => 0], [['uid' => 1000, 'gid' => 1000], ['uid' => 33, 'gid' => 33]]) === null, 'multiple non-root identities must remain ambiguous');
    $rows = decodeComposePsRows("{\"State\":\"running\",\"Health\":\"healthy\"}\n{\"State\":\"running\",\"Health\":\"starting\"}");
    $assert(count($rows) === 2, 'newline-delimited Compose JSON must decode every service');
    $assert(!composeMigrationRowsReady($rows, 2), 'starting health must not pass migration readiness');
    $assert(composeMigrationRowsReady([['State' => 'running', 'Health' => 'healthy'], ['State' => 'running', 'Health' => '']], 2), 'healthy services and services without healthchecks must pass readiness');
    $assert(rootlessStorageDriverReady('overlay2'), 'overlay2 must be accepted as native rootless storage');
    $assert(rootlessStorageDriverReady('overlayfs'), 'Docker 29 overlayfs must be accepted as native rootless storage');
    $assert(rootlessStorageDriverReady('fuse-overlayfs'), 'fuse-overlayfs must be accepted as the fallback storage driver');
    $assert(!rootlessStorageDriverReady('vfs'), 'unsupported storage drivers must remain blocked');
    $projectConfig = ['services' => ['manager' => [], 'worker' => []],
        'volumes' => ['manager-data' => ['name' => 'generated_manager-data']], 'networks' => ['default' => ['name' => 'generated_default']]];
    $emptyInventory = ['status' => 'ok', 'containers' => [], 'volumes' => [], 'networks' => []];
    $newProject = selectComposeProjectIdentity('panelavo-site-example-test', '/srv/site', '/srv/site/compose.yaml', 1009, $projectConfig, $emptyInventory);
    $assert(($newProject['status'] ?? '') === 'new' && ($newProject['name'] ?? '') === 'panelavo-site-example-test', 'an empty site-user daemon must keep the deterministic new-project name');
    $gatewayInventory = $emptyInventory;
    $gatewayInventory['containers'][] = ['project' => 'chatgpt', 'service' => 'manager', 'workingDirectory' => '/srv/site',
        'configFiles' => ['/srv/site/compose.yaml'], 'bindSources' => ['/srv/site/manager-data']];
    $gatewayInventory['volumes'][] = ['project' => 'chatgpt', 'logicalName' => 'manager-data'];
    $gateway = selectComposeProjectIdentity('panelavo-site-example-test', '/srv/site', '/srv/site/compose.yaml', 1009, $projectConfig, $gatewayInventory);
    $assert(($gateway['status'] ?? '') === 'existing' && ($gateway['name'] ?? '') === 'chatgpt', 'a Gateway-style legacy project must retain its exact Compose identity');
    $assert(($gateway['name'] ?? '') . '_manager-data' === 'chatgpt_manager-data', 'the adopted project name must preserve its generated named-volume namespace');
    $assert(composeConfigCommand('compose.yaml', (string) $gateway['name']) === ['docker', 'compose', '-f', 'compose.yaml', '-p', 'chatgpt', 'config', '--format', 'json'],
        'the adopted project must be passed explicitly so Compose name fields and COMPOSE_PROJECT_NAME cannot override it');
    $ephemeralInventory = $emptyInventory;
    $ephemeralInventory['containers'][] = ['project' => 'legacy-project', 'service' => 'renamed-service', 'workingDirectory' => '/run/user/1009/panelavo-compose',
        'configFiles' => ['/run/user/1009/panelavo-compose/' . hash('sha256', 'site.example.test') . '-abcdef123456.json'], 'bindSources' => []];
    $ephemeral = selectComposeProjectIdentity('panelavo-site-example-test', '/srv/site', '/srv/site/compose.yaml', 1009, $projectConfig, $ephemeralInventory);
    $assert(($ephemeral['status'] ?? '') === 'existing' && ($ephemeral['name'] ?? '') === 'legacy-project', 'an exact Panelavo ephemeral runtime config must preserve the existing identity even after service changes');
    $movedInventory = $ephemeralInventory;
    $movedInventory['containers'][0] = ['project' => 'panelavo-site-21000-203-0-113-9-sslip-io',
        'configFiles' => ['/run/user/1009/panelavo-compose/' . hash('sha256', 'site-21000.203.0.113.9.sslip.io') . '-abcdef123456.json']] + $ephemeralInventory['containers'][0];
    $movedInventory['volumes'][] = ['project' => 'panelavo-site-21000-203-0-113-9-sslip-io', 'logicalName' => 'manager-data'];
    $moved = selectComposeProjectIdentity('panelavo-site-21000-198-51-100-7-sslip-io', '/srv/site', '/srv/site/compose.yaml', 1009, $projectConfig, $movedInventory);
    $assert(($moved['status'] ?? '') === 'existing' && ($moved['name'] ?? '') === 'panelavo-site-21000-203-0-113-9-sslip-io', 'a website that moved to another server keeps its project after its generated address changed');
    $movedInventory['containers'] = [];
    $moved = selectComposeProjectIdentity('panelavo-site-21000-198-51-100-7-sslip-io', '/srv/site', '/srv/site/compose.yaml', 1009, $projectConfig, $movedInventory);
    $assert(($moved['status'] ?? '') === 'existing' && ($moved['name'] ?? '') === 'panelavo-site-21000-203-0-113-9-sslip-io', 'the volumes of a stopped project count after a move as well');
    $otherUser = selectComposeProjectIdentity('panelavo-site-example-test', '/srv/site', '/srv/site/compose.yaml', 1010, $projectConfig, $ephemeralInventory);
    $assert(($otherUser['status'] ?? '') === 'new', 'a runtime config of another user proves nothing');
    $foreignInventory = $emptyInventory;
    $foreignInventory['containers'][] = ['project' => 'foreign', 'service' => 'manager', 'workingDirectory' => '/srv/foreign',
        'configFiles' => ['/srv/foreign/compose.yaml'], 'bindSources' => ['/srv/foreign/data']];
    $foreignInventory['volumes'][] = ['project' => 'foreign', 'logicalName' => 'manager-data'];
    $foreignInventory['networks'][] = ['project' => 'foreign', 'logicalName' => 'default'];
    $foreign = selectComposeProjectIdentity('panelavo-site-example-test', '/srv/site', '/srv/site/compose.yaml', 1009, $projectConfig, $foreignInventory);
    $assert(($foreign['status'] ?? '') === 'new', 'a foreign application in the same private daemon must not be adopted by basename or service name');
    $foreignSharedBindInventory = $foreignInventory;
    $foreignSharedBindInventory['containers'][0]['bindSources'] = ['/srv/site/compose.yaml'];
    $foreignSharedBind = selectComposeProjectIdentity('panelavo-site-example-test', '/srv/site', '/srv/site/compose.yaml', 1009, $projectConfig, $foreignSharedBindInventory);
    $assert(($foreignSharedBind['status'] ?? '') === 'new' && ($foreignSharedBind['name'] ?? '') === 'panelavo-site-example-test',
        'a bind inside this root must not override a foreign Compose source and working directory');
    $bindOnlyInventory = $emptyInventory;
    $bindOnlyInventory['containers'][] = ['project' => 'shared-project', 'service' => 'manager', 'workingDirectory' => '',
        'configFiles' => [], 'bindSources' => ['/srv/site/compose.yaml']];
    $bindOnly = selectComposeProjectIdentity('panelavo-site-example-test', '/srv/site', '/srv/site/compose.yaml', 1009, $projectConfig, $bindOnlyInventory);
    $assert(($bindOnly['status'] ?? '') === 'ambiguous' && ($bindOnly['name'] ?? null) === null,
        'bind-only evidence must block a fork without selecting that project');
    $foreignCollisionInventory = $foreignInventory;
    $foreignCollisionInventory['containers'][0]['project'] = 'panelavo-site-example-test';
    $foreignCollisionInventory['volumes'][0]['project'] = 'panelavo-site-example-test';
    $foreignCollisionInventory['networks'][0]['project'] = 'panelavo-site-example-test';
    $foreignCollision = selectComposeProjectIdentity('panelavo-site-example-test', '/srv/site', '/srv/site/compose.yaml', 1009, $projectConfig, $foreignCollisionInventory);
    $assert(($foreignCollision['status'] ?? '') === 'ambiguous', 'the deterministic name must not be reused when a foreign application already owns it');
    $duplicateInventory = $gatewayInventory;
    $duplicateInventory['containers'][] = ['project' => 'other-project', 'service' => 'worker', 'workingDirectory' => '/srv/site',
        'configFiles' => ['/srv/site/compose.yaml'], 'bindSources' => []];
    $duplicate = selectComposeProjectIdentity('panelavo-site-example-test', '/srv/site', '/srv/site/compose.yaml', 1009, $projectConfig, $duplicateInventory);
    $assert(($duplicate['status'] ?? '') === 'ambiguous' && ($duplicate['name'] ?? null) === null, 'multiple site-linked projects must fail closed');
    $sharedInventory = $gatewayInventory;
    $sharedInventory['containers'][] = ['project' => 'chatgpt', 'service' => 'foreign', 'workingDirectory' => '/srv/foreign',
        'configFiles' => ['/srv/foreign/compose.yaml'], 'bindSources' => []];
    $shared = selectComposeProjectIdentity('panelavo-site-example-test', '/srv/site', '/srv/site/compose.yaml', 1009, $projectConfig, $sharedInventory);
    $assert(($shared['status'] ?? '') === 'ambiguous' && ($shared['name'] ?? null) === null, 'a project label shared with a foreign application path must fail closed');
    $remnantInventory = $emptyInventory;
    $remnantInventory['volumes'][] = ['project' => 'chatgpt', 'logicalName' => 'manager-data'];
    $remnantInventory['networks'][] = ['project' => 'chatgpt', 'logicalName' => 'default'];
    $remnant = selectComposeProjectIdentity('panelavo-site-example-test', '/srv/site', '/srv/site/compose.yaml', 1009, $projectConfig, $remnantInventory);
    $assert(($remnant['status'] ?? '') === 'ambiguous' && ($remnant['name'] ?? null) === null, 'matching named-resource remnants must block a silent empty-data fork');
    $generatedRemnantInventory = $remnantInventory;
    $generatedRemnantInventory['volumes'][0]['project'] = 'panelavo-site-example-test';
    $generatedRemnantInventory['networks'][0]['project'] = 'panelavo-site-example-test';
    $generatedRemnant = selectComposeProjectIdentity('panelavo-site-example-test', '/srv/site', '/srv/site/compose.yaml', 1009, $projectConfig, $generatedRemnantInventory);
    $assert(($generatedRemnant['status'] ?? '') === 'existing' && ($generatedRemnant['name'] ?? '') === 'panelavo-site-example-test', 'matching remnants already in the deterministic namespace must be reused safely');
    $invalidInventory = $gatewayInventory; $invalidInventory['containers'][0]['project'] = '../invalid';
    $invalid = selectComposeProjectIdentity('panelavo-site-example-test', '/srv/site', '/srv/site/compose.yaml', 1009, $projectConfig, $invalidInventory);
    $assert(($invalid['status'] ?? '') === 'unavailable' && ($invalid['name'] ?? null) === null, 'invalid site-linked project labels must fail closed');
    foreach (['ChatGPT', ' chatgpt '] as $malformedProject) {
        $malformedInventory = $gatewayInventory; $malformedInventory['containers'][0]['project'] = $malformedProject;
        $malformed = selectComposeProjectIdentity('panelavo-site-example-test', '/srv/site', '/srv/site/compose.yaml', 1009, $projectConfig, $malformedInventory);
        $assert(($malformed['status'] ?? '') === 'unavailable' && ($malformed['name'] ?? null) === null,
            'uppercase or whitespace-padded project labels must not be normalized into an adoptable identity');
        $malformedRemnantInventory = $remnantInventory; $malformedRemnantInventory['volumes'][0]['project'] = $malformedProject;
        $malformedRemnant = selectComposeProjectIdentity('panelavo-site-example-test', '/srv/site', '/srv/site/compose.yaml', 1009, $projectConfig, $malformedRemnantInventory);
        $assert(($malformedRemnant['status'] ?? '') === 'unavailable' && ($malformedRemnant['name'] ?? null) === null,
            'malformed named-resource project labels must fail closed without normalization');
    }
    $unavailable = selectComposeProjectIdentity('panelavo-site-example-test', '/srv/site', '/srv/site/compose.yaml', 1009, $projectConfig,
        ['status' => 'unavailable', 'detail' => 'bounded inventory']);
    $assert(($unavailable['status'] ?? '') === 'unavailable' && ($unavailable['name'] ?? null) === null, 'an unavailable or over-limit daemon inventory must fail closed');
    $identity = ['user' => 'site-25000', 'uid' => 1009, 'gid' => 1010];
    $runtime = '/run/user/1009';
    $socket = $runtime . '/docker.sock';
    $directoryStat = ['mode' => 0040700, 'uid' => 1009, 'gid' => 1010];
    $socketStat = ['mode' => 0140660, 'uid' => 1009, 'gid' => 1010];
    $assert(rootlessSocketStatReady($identity, $directoryStat, $socketStat, $runtime, $socket), 'the exact private site-user socket must pass filesystem checks');
    $assert(!rootlessSocketStatReady(['user' => 'root', 'uid' => 0, 'gid' => 0], $directoryStat, $socketStat, '/run/user/0', '/run/user/0/docker.sock'), 'UID 0 must never qualify as a rootless site socket');
    $assert(!rootlessSocketStatReady($identity, $directoryStat, ['mode' => 0140660, 'uid' => 1011, 'gid' => 1010], $runtime, $socket), 'a foreign-owned socket must be rejected');
    $assert(rootlessSocketStatReady($identity, $directoryStat, ['mode' => 0141660, 'uid' => 1009, 'gid' => 625275], $runtime, $socket), 'a mapped rootless socket group is safe behind the exact site-owned 0700 parent');
    $assert(!rootlessSocketStatReady($identity, ['mode' => 0040750, 'uid' => 1009, 'gid' => 625275], ['mode' => 0141660, 'uid' => 1009, 'gid' => 625275], $runtime, $socket), 'a mapped group must not gain traversal through the runtime directory');
    $assert(!rootlessSocketStatReady($identity, $directoryStat, ['mode' => 0140666, 'uid' => 1009, 'gid' => 1010], $runtime, $socket), 'a world-accessible socket must be rejected');
    $assert(!rootlessSocketStatReady($identity, ['mode' => 0040755, 'uid' => 1009, 'gid' => 1010], $socketStat, $runtime, $socket), 'a non-private runtime directory must be rejected');
    $assert(!rootlessSocketStatReady($identity, $directoryStat, ['mode' => 0100660, 'uid' => 1009, 'gid' => 1010], $runtime, $socket), 'a regular file must not stand in for the Docker socket');
    $assert(!rootlessSocketStatReady($identity, $directoryStat, $socketStat, '/run/user/1009-alias', $socket), 'an aliased runtime path must be rejected');
    $assert(!rootlessSocketStatReady($identity, $directoryStat, $socketStat, $runtime, '/run/user/1009/docker-link'), 'an aliased socket path must be rejected');

    $managerMount = ['type' => 'bind', 'source' => $socket, 'target' => '/var/run/docker.sock'];
    $workerMount = ['type' => 'bind', 'source' => $socket, 'target' => '/var/run/docker.sock'];
    $compose = ['services' => [
        'worker' => ['restart' => 'unless-stopped', 'volumes' => [$workerMount]],
        'manager' => ['restart' => 'unless-stopped', 'volumes' => [$managerMount]],
    ]];
    $mounts = rootlessSocketMounts($compose, $socket);
    $assert(array_column($mounts, 'service') === ['manager', 'worker'], 'socket mounts must have a stable service order');
    $reorderedMounts = rootlessSocketMounts(['services' => array_reverse($compose['services'], true)], $socket);
    $assert($reorderedMounts === $mounts, 'socket mount ordering must not change the authorization request');
    $binding = rootlessSocketBinding($identity, '25000', 'Site.Example.Test', '/srv/site', '/srv/site/compose.yaml', $mounts);
    $digest = rootlessSocketDigest($binding);
    $assert($digest === rootlessSocketDigest(rootlessSocketBinding($identity, '25000', 'site.example.test', '/srv/site', '/srv/site/compose.yaml', $reorderedMounts)), 'equivalent socket requests must have a stable digest');
    foreach ([
        rootlessSocketBinding(['user' => 'site-25000', 'uid' => 1011, 'gid' => 1010], '25000', 'site.example.test', '/srv/site', '/srv/site/compose.yaml', $mounts),
        rootlessSocketBinding($identity, '25001', 'site.example.test', '/srv/site', '/srv/site/compose.yaml', $mounts),
        rootlessSocketBinding($identity, '25000', 'other.example.test', '/srv/site', '/srv/site/compose.yaml', $mounts),
        rootlessSocketBinding($identity, '25000', 'site.example.test', '/srv/other', '/srv/site/compose.yaml', $mounts),
        rootlessSocketBinding($identity, '25000', 'site.example.test', '/srv/site', '/srv/site/other.yaml', $mounts),
        rootlessSocketBinding($identity, '25000', 'site.example.test', '/srv/site', '/srv/site/compose.yaml', [['service' => 'other', 'source' => $socket, 'target' => '/var/run/docker.sock']]),
        rootlessSocketBinding($identity, '25000', 'site.example.test', '/srv/site', '/srv/site/compose.yaml', [['service' => 'manager', 'source' => $socket, 'target' => '/run/docker.sock']]),
    ] as $changedBinding) {
        $assert($digest !== rootlessSocketDigest($changedBinding), 'identity, site, root, file, service, and target changes must invalidate the socket request');
    }

    $approved = ['authorized' => true, 'socket' => $socket, 'services' => ['manager', 'worker']];
    $assert(composeSafetyScan($compose, '/srv/site', $approved)['safe'], 'the exact approved site-owned socket mounts must pass the host-safety scan');
    foreach ([
        ['services' => ['manager' => ['volumes' => [['type' => 'bind', 'source' => '/var/run/docker.sock', 'target' => '/var/run/docker.sock']]]]],
        ['services' => ['manager' => ['volumes' => [['type' => 'bind', 'source' => '/run/user/1011/docker.sock', 'target' => '/var/run/docker.sock']]]]],
        ['services' => ['manager' => ['volumes' => [['type' => 'bind', 'source' => '/run/user/1009/../1009/docker.sock', 'target' => '/var/run/docker.sock']]]]],
        ['services' => ['manager' => ['volumes' => [['type' => 'bind', 'source' => $socket, 'target' => '/run/docker.sock']]]]],
        ['services' => ['manager' => ['volumes' => [$managerMount, ['type' => 'bind', 'source' => '/etc', 'target' => '/host-etc']]]]],
        ['services' => ['manager' => ['privileged' => true, 'volumes' => [$managerMount]]]],
        ['services' => ['manager' => ['build' => ['context' => '/outside'], 'volumes' => [$managerMount]]]],
        ['services' => ['manager' => ['volumes' => [$managerMount]]], 'configs' => ['host' => ['file' => '/etc/hosts']]],
        ['services' => ['manager' => ['volumes' => [$managerMount]]], 'volumes' => ['escape' => ['driver_opts' => ['device' => '/etc']]]],
    ] as $unsafeCompose) {
        $assert(!composeSafetyScan($unsafeCompose, '/srv/site', $approved)['safe'], 'rootful, foreign, aliased, retargeted, or additionally unsafe Compose access must remain blocked');
    }
    $temporary = sys_get_temp_dir() . '/panelavo-rootless-self-test-' . bin2hex(random_bytes(4));
    mkdir($temporary, 0700);
    file_put_contents($temporary . '/data', 'ok');
    $linked = @symlink('/etc/passwd', $temporary . '/outside');
    $paths = iterator_to_array(migrationTreeEntries($temporary));
    $assert(in_array('data', array_map('basename', $paths), true), 'physical descendants must be inventoried');
    if ($linked) $assert(!in_array('outside', array_map('basename', $paths), true), 'symlinks must not be traversed or inventoried');
    if (DIRECTORY_SEPARATOR === '/') {
        $socketPath = $temporary . '/probe.sock';
        $errorCode = 0; $errorMessage = '';
        $server = @stream_socket_server('unix://' . $socketPath, $errorCode, $errorMessage);
        $assert(is_resource($server) && pathIsSocket($socketPath), 'Unix socket paths must be detected through their filesystem type');
        if (is_resource($server)) fclose($server);
        @unlink($socketPath);
    }
    @unlink($temporary . '/outside'); @unlink($temporary . '/data'); @rmdir($temporary);
    echo "Rootless Docker ownership self-test passed.\n";
    exit(0);
}

function runEndpointSelfTest(): never
{
    if (!isSafeEndpointAddress('127.0.0.1:22001', 22001)) throw new RuntimeException('IPv4 loopback rejected.');
    if (!isSafeEndpointAddress('[::1]:22001', 22001)) throw new RuntimeException('IPv6 loopback rejected.');
    foreach (['0.0.0.0:22001', '*:22001', '127.0.0.1:22002'] as $unsafe) {
        if (isSafeEndpointAddress($unsafe, 22001)) throw new RuntimeException('Unsafe endpoint address accepted.');
    }
    $owned = ['owned' => true, 'loopback' => true, 'reachable' => true, 'detail' => 'Healthy owned listener.'];
    if (requestedPortConflict(24000, 34000, [24000, 34000], $owned) !== null) {
        throw new RuntimeException('A healthy site-owned loopback target was rejected.');
    }
    $foreign = ['owned' => false, 'loopback' => true, 'reachable' => true, 'detail' => 'Foreign listener.'];
    if (requestedPortConflict(24000, 34000, [24000, 34000], $foreign) !== 'Foreign listener.') {
        throw new RuntimeException('A foreign reserved listener was accepted.');
    }
    if (requestedPortConflict(24000, 34000, [34000], null) !== null
        || requestedPortConflict(34000, 34000, [34000], null) !== null) {
        throw new RuntimeException('An available or unchanged port was rejected.');
    }
    echo "Project endpoint self-test passed.\n";
    exit(0);
}

function vpnExecutable(array $paths): ?string
{
    foreach ($paths as $path) if (is_executable($path)) return $path;
    return null;
}

function vpnCommand(array $args, int $seconds = 10, ?string $stdin = null): array
{
    foreach ($args as $arg) {
        if (!is_string($arg) || str_contains($arg, "\0") || strlen($arg) > 4096) {
            throw new VpnOperationException('INVALID_REQUEST', 'The VPN command request was invalid.');
        }
    }
    $command = array_merge(['/usr/bin/timeout', '--signal=KILL', (string) $seconds], $args);
    $process = @proc_open($command, [0 => ['pipe', 'r'], 1 => ['pipe', 'w'], 2 => ['pipe', 'w']], $pipes);
    if (!is_resource($process)) return ['code' => -1, 'stdout' => '', 'stderr' => ''];
    if ($stdin !== null) fwrite($pipes[0], $stdin);
    fclose($pipes[0]);
    $stdout = stream_get_contents($pipes[1]); fclose($pipes[1]);
    $stderr = stream_get_contents($pipes[2]); fclose($pipes[2]);
    return ['code' => proc_close($process), 'stdout' => $stdout ?: '', 'stderr' => $stderr ?: ''];
}

function vpnRun(array $args, int $seconds, string $message, ?string $stdin = null): array
{
    $result = vpnCommand($args, $seconds, $stdin);
    if ($result['code'] !== 0) throw new VpnOperationException('VPN_OPERATION_FAILED', $message);
    return $result;
}

function vpnWriteFile(string $path, string $content, int $mode = 0600): void
{
    if (is_link($path)) throw new VpnOperationException('VPN_CONFLICT', 'A Panelavo VPN path is an unsafe symbolic link.');
    $directory = dirname($path);
    $cursor = '';
    foreach (explode('/', trim($directory, '/')) as $part) {
        $cursor .= '/' . $part;
        if (is_link($cursor)) throw new VpnOperationException('VPN_CONFLICT', 'A Panelavo VPN directory is an unsafe symbolic link.');
    }
    if (!is_dir($directory) && !mkdir($directory, 0700, true)) {
        throw new VpnOperationException('VPN_OPERATION_FAILED', 'Could not create the VPN configuration directory.');
    }
    $temporary = $directory . '/.panelavo-vpn-' . bin2hex(random_bytes(6));
    if (file_put_contents($temporary, $content, LOCK_EX) === false) {
        throw new VpnOperationException('VPN_OPERATION_FAILED', 'Could not write the VPN configuration.');
    }
    chmod($temporary, $mode);
    chown($temporary, 0); chgrp($temporary, 0);
    if (!rename($temporary, $path)) {
        @unlink($temporary);
        throw new VpnOperationException('VPN_OPERATION_FAILED', 'Could not activate the VPN configuration.');
    }
}

function vpnLoadState(): ?array
{
    if (!is_file(PANELAVO_VPN_STATE)) return null;
    if (is_link(PANELAVO_VPN_STATE)) throw new VpnOperationException('VPN_CONFLICT', 'The Panelavo VPN state path is unsafe.');
    $state = json_decode((string) file_get_contents(PANELAVO_VPN_STATE), true);
    if (!is_array($state) || ($state['marker'] ?? '') !== PANELAVO_VPN_MARKER || ($state['version'] ?? 0) !== 1) {
        throw new VpnOperationException('VPN_CONFLICT', 'The existing VPN state is not owned by Panelavo.');
    }
    foreach (['endpoint', 'ipv4Cidr', 'ipv6Cidr', 'egressInterface', 'serverPublicKey'] as $key) {
        if (!is_string($state[$key] ?? null) || $state[$key] === '') {
            throw new VpnOperationException('VPN_CONFLICT', 'The Panelavo VPN state is incomplete.');
        }
    }
    if (!is_int($state['listenPort'] ?? null) || $state['listenPort'] < 1024 || $state['listenPort'] > 65535
        || !vpnPrivate24($state['ipv4Cidr']) || preg_match('/^fd[0-9a-f:]+::\/64$/i', $state['ipv6Cidr']) !== 1
        || preg_match('/^[A-Za-z0-9_.:-]{1,15}$/', $state['egressInterface']) !== 1
        || preg_match('#^[A-Za-z0-9+/]{43}=$#', $state['serverPublicKey']) !== 1
        || !is_array($state['dns'] ?? null) || !$state['dns'] || count($state['dns']) > 4
        || !is_array($state['devices'] ?? null)) {
        throw new VpnOperationException('VPN_CONFLICT', 'The Panelavo VPN state is incomplete.');
    }
    foreach ($state['dns'] as $address) {
        if (!is_string($address) || !vpnPublicDnsAddress($address)) {
            throw new VpnOperationException('VPN_CONFLICT', 'The Panelavo VPN state contains an invalid DNS address.');
        }
    }
    if (!array_filter($state['dns'], static fn($address) => filter_var($address, FILTER_VALIDATE_IP, FILTER_FLAG_IPV4) !== false)) {
        throw new VpnOperationException('VPN_CONFLICT', 'The Panelavo VPN state has no IPv4 DNS resolver.');
    }
    $identities = [];
    foreach ($state['devices'] as $device) {
        if (!is_array($device)
            || preg_match('/^[a-f0-9]{16}$/', (string) ($device['id'] ?? '')) !== 1
            || preg_match('/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/', (string) ($device['name'] ?? '')) !== 1
            || preg_match('#^[A-Za-z0-9+/]{43}=$#', (string) ($device['publicKey'] ?? '')) !== 1
            || preg_match('#^[A-Za-z0-9+/]{43}=$#', (string) ($device['presharedKey'] ?? '')) !== 1
            || filter_var($device['ipv4'] ?? '', FILTER_VALIDATE_IP, FILTER_FLAG_IPV4) === false
            || filter_var($device['ipv6'] ?? '', FILTER_VALIDATE_IP, FILTER_FLAG_IPV6) === false
            || !is_string($device['createdAt'] ?? null)
            || isset($identities[$device['id']]) || isset($identities[$device['publicKey']])
            || isset($identities[$device['ipv4']]) || isset($identities[$device['ipv6']])) {
            throw new VpnOperationException('VPN_CONFLICT', 'The Panelavo VPN device state is invalid.');
        }
        $identities[$device['id']] = $identities[$device['publicKey']] = true;
        $identities[$device['ipv4']] = $identities[$device['ipv6']] = true;
    }
    return $state;
}

function vpnSaveState(array $state): void
{
    $state['marker'] = PANELAVO_VPN_MARKER;
    $state['version'] = 1;
    vpnWriteFile(PANELAVO_VPN_STATE, json_encode($state, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR) . "\n");
}

function vpnOwnedTextFile(string $path): bool
{
    return is_file($path) && !is_link($path) && str_contains((string) @file_get_contents($path), PANELAVO_VPN_MARKER);
}

function vpnPrivateRootFile(string $path): bool
{
    $stat = @stat($path);
    return is_file($path) && is_array($stat) && !is_link($path) && (int) $stat['uid'] === 0 && (((int) $stat['mode']) & 0077) === 0;
}

function vpnPrivateRootDirectory(string $path): bool
{
    $stat = @stat($path);
    return is_dir($path) && is_array($stat) && !is_link($path) && (int) $stat['uid'] === 0 && (((int) $stat['mode']) & 0077) === 0;
}

function vpnRootOwnedDirectory(string $path): bool
{
    $stat = @stat($path);
    return is_dir($path) && is_array($stat) && !is_link($path) && (int) $stat['uid'] === 0 && (((int) $stat['mode']) & 0022) === 0;
}

function vpnAssertOwnedInstallation(array $state): void
{
    if (($state['marker'] ?? '') !== PANELAVO_VPN_MARKER
        || !vpnPrivateRootDirectory(PANELAVO_VPN_ROOT)
        || !vpnRootOwnedDirectory(dirname(PANELAVO_VPN_CONFIG))
        || !vpnRootOwnedDirectory(dirname(PANELAVO_VPN_WG_DROPIN))
        || !vpnPrivateRootFile(PANELAVO_VPN_STATE)
        || !vpnPrivateRootFile(PANELAVO_VPN_PRIVATE_KEY)
        || !vpnPrivateRootFile(PANELAVO_VPN_CONFIG)) {
        throw new VpnOperationException('VPN_CONFLICT', 'Panelavo cannot prove ownership of the existing VPN secrets.');
    }
    if (file_exists(PANELAVO_VPN_WG_OVERRIDE) || is_link(PANELAVO_VPN_WG_OVERRIDE)) {
        throw new VpnOperationException('VPN_CONFLICT', 'A systemd override for wg-quick@pnlwg0 is not owned by Panelavo.');
    }
    if (is_dir('/sys/class/net/pnlwg0')) {
        $wg = vpnExecutable(['/usr/bin/wg', '/usr/sbin/wg']);
        $publicKey = $wg ? vpnCommand([$wg, 'show', 'pnlwg0', 'public-key'], 8) : ['code' => -1, 'stdout' => ''];
        if ($publicKey['code'] !== 0 || !hash_equals((string) $state['serverPublicKey'], trim($publicKey['stdout']))) {
            throw new VpnOperationException('VPN_CONFLICT', 'The live pnlwg0 interface does not match Panelavo server identity.');
        }
    }
    foreach ([PANELAVO_VPN_CONFIG, PANELAVO_VPN_SYSCTL, PANELAVO_VPN_FIREWALL_UNIT, PANELAVO_VPN_WG_DROPIN, PANELAVO_VPN_NFT_RULES] as $file) {
        if (!vpnOwnedTextFile($file)) throw new VpnOperationException('VPN_CONFLICT', 'A Panelavo VPN resource is missing its ownership marker.');
    }
    if (vpnNftConflict($state)) throw new VpnOperationException('VPN_CONFLICT', 'A Panelavo nftables name is occupied by an unowned ruleset.');
}

function vpnOs(): array
{
    $value = @parse_ini_file('/etc/os-release') ?: [];
    $id = strtolower((string) ($value['ID'] ?? ''));
    $version = (string) ($value['VERSION_ID'] ?? '');
    return [
        'id' => $id,
        'version' => $version,
        'name' => (string) ($value['PRETTY_NAME'] ?? php_uname('s')),
        'supported' => in_array($id . '-' . $version, [
            'ubuntu-22.04', 'ubuntu-24.04', 'ubuntu-26.04',
            'debian-11', 'debian-12', 'debian-13',
        ], true),
    ];
}

function vpnRouteInfo(int $family): array
{
    $ip = vpnExecutable(['/usr/sbin/ip', '/sbin/ip', '/usr/bin/ip']);
    if (!$ip) return ['interface' => '', 'source' => ''];
    $target = $family === 6 ? '2606:4700:4700::1111' : '1.1.1.1';
    $result = vpnCommand([$ip, '-' . $family, 'route', 'get', $target], 5);
    $line = trim($result['stdout']);
    preg_match('/\bdev\s+([A-Za-z0-9_.:-]{1,15})\b/', $line, $device);
    preg_match('/\bsrc\s+([^\s]+)/', $line, $source);
    return ['interface' => $device[1] ?? '', 'source' => $source[1] ?? ''];
}

function vpnGlobalIpv6(string $address): bool
{
    $lower = strtolower($address);
    return filter_var($address, FILTER_VALIDATE_IP, FILTER_FLAG_IPV6 | FILTER_FLAG_NO_PRIV_RANGE | FILTER_FLAG_NO_RES_RANGE) !== false
        && !str_starts_with($lower, 'fc')
        && !str_starts_with($lower, 'fd')
        && !str_starts_with($lower, 'fe8')
        && !str_starts_with($lower, 'fe9')
        && !str_starts_with($lower, 'fea')
        && !str_starts_with($lower, 'feb')
        && !str_starts_with($lower, 'ff')
        && $lower !== '::1';
}

// The VPN page asks for status every minute. When the default route already
// leaves from a global address, that is the public address: answer without an
// outside lookup. Only a server behind NAT asks a public echo service.
function vpnPublicIpv4(string $fallback): string
{
    if (vpnGlobalIpv4($fallback)) return $fallback;
    $curl = vpnExecutable(['/usr/bin/curl', '/bin/curl']);
    if ($curl) {
        $result = vpnCommand([$curl, '-4', '-fsS', '--max-time', '5', 'https://api.ipify.org'], 7);
        $address = trim($result['stdout']);
        if (vpnGlobalIpv4($address)) return $address;
    }
    return '';
}

function vpnGlobalIpv4(string $address): bool
{
    if (filter_var($address, FILTER_VALIDATE_IP, FILTER_FLAG_IPV4 | FILTER_FLAG_NO_PRIV_RANGE | FILTER_FLAG_NO_RES_RANGE) === false) return false;
    $value = (int) sprintf('%u', ip2long($address));
    foreach (['10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16', '224.0.0.0/4'] as $cidr) {
        $range = vpnIpv4Range($cidr);
        if ($range && $value >= $range[0] && $value <= $range[1]) return false;
    }
    return true;
}

function vpnPublicDnsAddress(string $address): bool
{
    if (filter_var($address, FILTER_VALIDATE_IP, FILTER_FLAG_IPV4) !== false) return vpnGlobalIpv4($address);
    if (filter_var($address, FILTER_VALIDATE_IP, FILTER_FLAG_IPV6) !== false) return vpnGlobalIpv6($address);
    return false;
}

// Only the standard Docker forwarding layout is eligible for automatic integration.
// Custom DOCKER-USER rules remain authoritative and require manual review.
function vpnDockerLayout(string $forward, string $users, array $owned = []): bool
{
    $lines = preg_split('/\R/', trim($forward)) ?: [];
    if (count($lines) !== 3 || !in_array($lines[0], ['-P FORWARD DROP', '-P FORWARD ACCEPT'], true)
        || $lines[1] !== '-A FORWARD -j DOCKER-USER' || $lines[2] !== '-A FORWARD -j DOCKER-FORWARD') return false;
    $userLines = preg_split('/\R/', trim($users)) ?: [];
    if (count($userLines) !== count(array_unique($userLines))) return false;
    foreach ($userLines as $index => $line) {
        if (!in_array($line, array_merge(['-N DOCKER-USER', '-A DOCKER-USER -j RETURN'], $owned), true)) return false;
        if ($line === '-A DOCKER-USER -j RETURN' && $index !== count($userLines) - 1) return false;
    }
    return str_starts_with(trim($users), '-N DOCKER-USER');
}

function vpnDockerRules(array $state, bool $ipv6): array
{
    $interface = (string) $state['egressInterface'];
    $cidr = (string) $state[$ipv6 ? 'ipv6Cidr' : 'ipv4Cidr'];
    if (preg_match('/^[A-Za-z0-9_.:-]{1,15}$/', $interface) !== 1
        || ($ipv6 ? preg_match('/^fd[0-9a-f:]+::\/64$/', $cidr) !== 1 : !vpnPrivate24($cidr))) {
        throw new VpnOperationException('VPN_CONFLICT', 'The VPN forwarding configuration is invalid.');
    }
    if ($ipv6 && empty($state['ipv6Egress'])) return [];
    return [
        ['-s', $cidr, '-i', 'pnlwg0', '-o', $interface, '-m', 'comment', '--comment', PANELAVO_VPN_MARKER, '-j', 'ACCEPT'],
        ['-d', $cidr, '-i', $interface, '-o', 'pnlwg0', '-m', 'conntrack', '--ctstate', 'RELATED,ESTABLISHED', '-m', 'comment', '--comment', PANELAVO_VPN_MARKER, '-j', 'ACCEPT'],
    ];
}

function vpnDockerCompatible(?array $state): bool
{
    if (vpnCommand(['/usr/bin/systemctl', 'is-active', '--quiet', 'docker.service'], 5)['code'] !== 0) return false;
    foreach (['iptables', 'ip6tables'] as $name) {
        $tool = vpnExecutable(['/usr/sbin/' . $name, '/sbin/' . $name]);
        if (!$tool || !str_contains(vpnCommand([$tool, '--version'], 5)['stdout'], 'nf_tables')) return false;
        $forward = vpnCommand([$tool, '-w', '5', '-S', 'FORWARD'], 8);
        $users = vpnCommand([$tool, '-w', '5', '-S', 'DOCKER-USER'], 8);
        $owned = $state ? array_map(static fn($rule) => '-A DOCKER-USER ' . implode(' ', $rule), vpnDockerRules($state, $name === 'ip6tables')) : [];
        // iptables-save may quote comment values even when they contain no spaces.
        $userText = str_replace('"' . PANELAVO_VPN_MARKER . '"', PANELAVO_VPN_MARKER, $users['stdout']);
        if ($forward['code'] !== 0 || $users['code'] !== 0 || !vpnDockerLayout($forward['stdout'], $userText, $owned)) return false;
        foreach (['INPUT', 'OUTPUT'] as $chain) {
            $result = vpnCommand([$tool, '-w', '5', '-S', $chain], 8);
            if ($result['code'] !== 0 || trim($result['stdout']) !== '-P ' . $chain . ' ACCEPT') return false;
        }
    }
    return true;
}

function vpnForeignDropChains(array $ruleset): array
{
    $drops = [];
    foreach ($ruleset['nftables'] ?? [] as $entry) {
        $chain = $entry['chain'] ?? null;
        if (!$chain || !in_array($chain['hook'] ?? '', ['input', 'forward'], true)) continue;
        // Our presence must never hide an unrelated default-drop chain.
        if (($chain['policy'] ?? '') === 'drop') $drops[] = $chain;
    }
    return $drops;
}

function vpnDockerForwarding(array $state, string $action): bool
{
    if (($state['firewallMode'] ?? '') !== 'docker') return true;
    if (!in_array($action, ['start', 'stop', 'check'], true)) throw new VpnOperationException('INVALID_REQUEST', 'Invalid VPN firewall action.');
    if ($action === 'start' && vpnFirewallMode($state)['mode'] !== 'docker') {
        throw new VpnOperationException('VPN_CONFLICT', 'Docker firewall rules changed. Review the firewall before starting VPN.');
    }
    foreach (['iptables', 'ip6tables'] as $name) {
        $tool = vpnExecutable(['/usr/sbin/' . $name, '/sbin/' . $name]);
        if (!$tool) return false;
        foreach (vpnDockerRules($state, $name === 'ip6tables') as $rule) {
            $code = vpnCommand(array_merge([$tool, '-w', '5', '-C', 'DOCKER-USER'], $rule), 8)['code'];
            if (!in_array($code, [0, 1], true)) return false;
            $exists = $code === 0;
            if ($action === 'check' && !$exists) return false;
            if ($action === 'start' && !$exists) vpnRun(array_merge([$tool, '-w', '5', '-I', 'DOCKER-USER', '1'], $rule), 8, 'Could not add the VPN-only Docker forwarding rule.');
            if ($action === 'stop' && $exists) vpnRun(array_merge([$tool, '-w', '5', '-D', 'DOCKER-USER'], $rule), 8, 'Could not remove the VPN-only Docker forwarding rule.');
        }
    }
    return true;
}

function vpnFirewallMode(?array $state = null): array
{
    $ufw = vpnExecutable(['/usr/sbin/ufw', '/usr/bin/ufw']);
    $ufwActive = false;
    if ($ufw) {
        $status = vpnCommand([$ufw, 'status'], 8);
        $ufwActive = preg_match('/^Status:\s+active/im', $status['stdout']) === 1;
    }
    $ufwIpv6 = !$ufwActive || preg_match('/^\s*IPV6\s*=\s*yes\s*$/im', (string) @file_get_contents('/etc/default/ufw')) === 1;
    $nft = vpnExecutable(['/usr/sbin/nft', '/sbin/nft', '/usr/bin/nft']);
    $rules = $nft ? vpnCommand([$nft, '-j', 'list', 'ruleset'], 8) : null;
    $ruleset = $rules && $rules['code'] === 0 ? json_decode($rules['stdout'], true) : null;
    $systemctl = vpnExecutable(['/usr/bin/systemctl', '/bin/systemctl']);
    $unexpectedManager = '';
    if ($systemctl) {
        foreach (['firewalld.service', 'ferm.service', 'shorewall.service'] as $unit) {
            if (vpnCommand([$systemctl, 'is-active', '--quiet', $unit], 5)['code'] === 0) {
                $unexpectedManager = $unit;
                break;
            }
        }
    }
    $drops = is_array($ruleset) ? vpnForeignDropChains($ruleset) : [];
    $docker = !$ufwActive && $unexpectedManager === '' && count($drops) > 0;
    foreach ($drops as $chain) {
        if (!in_array($chain['family'] ?? '', ['ip', 'ip6'], true) || ($chain['table'] ?? '') !== 'filter'
            || ($chain['name'] ?? '') !== 'FORWARD' || ($chain['hook'] ?? '') !== 'forward') $docker = false;
    }
    foreach ($ruleset['nftables'] ?? [] as $entry) {
        $chain = $entry['chain'] ?? [];
        if (($chain['hook'] ?? '') !== 'forward') continue;
        $standard = in_array($chain['family'] ?? '', ['ip', 'ip6'], true)
            && ($chain['table'] ?? '') === 'filter' && ($chain['name'] ?? '') === 'FORWARD';
        $owned = $state && ($chain['family'] ?? '') === 'inet' && ($chain['table'] ?? '') === 'panelavo_wireguard_filter';
        if (!$standard && !$owned) $docker = false;
    }
    $docker = $docker && vpnDockerCompatible($state);
    $inspectionFailed = $nft !== null && !is_array($ruleset['nftables'] ?? null);
    $foreignDrop = !$ufwActive && count($drops) > 0 && !$docker;
    return [
        'mode' => $inspectionFailed || $foreignDrop || $unexpectedManager !== '' ? 'unsupported' : ($ufwActive ? 'ufw' : ($docker ? 'docker' : 'nftables')),
        'ufwActive' => $ufwActive,
        'ipv6Ready' => $ufwIpv6,
        'nftInstalled' => $nft !== null,
        'unsupportedReason' => $inspectionFailed ? 'The firewall rules could not be inspected safely.' : ($unexpectedManager !== '' ? $unexpectedManager . ' is active.' : ($foreignDrop ? 'A custom default-drop firewall needs review; automatic VPN integration is unavailable.' : '')),
    ];
}

function vpnNftTableState(string $family, string $table): array
{
    $nft = vpnExecutable(['/usr/sbin/nft', '/sbin/nft', '/usr/bin/nft']);
    if (!$nft) return ['exists' => false, 'owned' => false];
    $result = vpnCommand([$nft, 'list', 'table', $family, $table], 8);
    return [
        'exists' => $result['code'] === 0,
        'owned' => $result['code'] === 0 && str_contains($result['stdout'], PANELAVO_VPN_MARKER),
    ];
}

function vpnNftConflict(?array $state): bool
{
    foreach ([['inet', 'panelavo_wireguard_filter'], ['ip', 'panelavo_wireguard_nat4'], ['ip6', 'panelavo_wireguard_nat6']] as [$family, $table]) {
        $current = vpnNftTableState($family, $table);
        if ($current['exists'] && (!$state || !$current['owned'])) return true;
    }
    return false;
}

function vpnResourceConflict(?array $state): bool
{
    if (!$state && is_dir('/sys/class/net/pnlwg0')) return true;
    if (!$state) {
        foreach ([PANELAVO_VPN_CONFIG, PANELAVO_VPN_STATE, PANELAVO_VPN_FIREWALL_UNIT, PANELAVO_VPN_WG_DROPIN, PANELAVO_VPN_WG_OVERRIDE, PANELAVO_VPN_SYSCTL, PANELAVO_VPN_NFT_RULES] as $path) {
            if (file_exists($path) || is_link($path)) return true;
        }
        if (file_exists(PANELAVO_VPN_ROOT) || is_link(PANELAVO_VPN_ROOT)) return true;
        $dropinDirectory = dirname(PANELAVO_VPN_WG_DROPIN);
        if (file_exists($dropinDirectory) || is_link($dropinDirectory)) return true;
    }
    return vpnNftConflict($state);
}

function vpnPortInUse(int $port, ?array $state): bool
{
    if ($state && (int) $state['listenPort'] === $port && is_dir('/sys/class/net/pnlwg0')) return false;
    $ss = vpnExecutable(['/usr/bin/ss', '/usr/sbin/ss', '/bin/ss']);
    if (!$ss) return false;
    $output = vpnCommand([$ss, '-H', '-l', '-u', '-n'], 5)['stdout'];
    return preg_match('/:' . preg_quote((string) $port, '/') . '(?:\s|$)/m', $output) === 1;
}

function vpnIpv4Range(string $cidr): ?array
{
    if (preg_match('#^(\d{1,3}(?:\.\d{1,3}){3})/(\d|[12]\d|3[0-2])$#', $cidr, $match) !== 1) return null;
    $ip = ip2long($match[1]);
    if ($ip === false) return null;
    $prefix = (int) $match[2];
    $mask = $prefix === 0 ? 0 : ((0xffffffff << (32 - $prefix)) & 0xffffffff);
    $unsigned = (int) sprintf('%u', $ip);
    $start = $unsigned & $mask;
    $size = 2 ** (32 - $prefix);
    return [$start, $start + $size - 1];
}

function vpnPrivate24(string $cidr): bool
{
    if (preg_match('/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.0\/24$/', $cidr, $match) !== 1) return false;
    $parts = array_map('intval', array_slice($match, 1));
    if (max($parts) > 255) return false;
    return $parts[0] === 10
        || ($parts[0] === 172 && $parts[1] >= 16 && $parts[1] <= 31)
        || ($parts[0] === 192 && $parts[1] === 168);
}

function vpnIpv4RangesOverlap(array $left, array $right): bool
{
    return $left[0] <= $right[1] && $right[0] <= $left[1];
}

function vpnSubnetConflict(string $cidr, ?array $state): bool
{
    $wanted = vpnIpv4Range($cidr);
    $ip = vpnExecutable(['/usr/sbin/ip', '/sbin/ip', '/usr/bin/ip']);
    if (!$wanted || !$ip) return true;
    $routes = vpnCommand([$ip, '-4', 'route', 'show'], 5)['stdout'];
    foreach (preg_split('/\R/', $routes) ?: [] as $line) {
        if (str_contains($line, ' dev pnlwg0 ')) continue;
        if (preg_match('/(?:^|\s)(\d{1,3}(?:\.\d{1,3}){3}(?:\/\d{1,2})?)(?:\s|$)/', trim($line), $match) !== 1) continue;
        $routeCidr = str_contains($match[1], '/') ? $match[1] : $match[1] . '/32';
        $range = vpnIpv4Range($routeCidr);
        if ($range && vpnIpv4RangesOverlap($wanted, $range)) return true;
    }
    return false;
}

function vpnEndpointMatches(string $endpoint, string $publicIpv4): bool
{
    if ($publicIpv4 === '') return false;
    if (filter_var($endpoint, FILTER_VALIDATE_IP, FILTER_FLAG_IPV4) !== false) return $endpoint === $publicIpv4;
    if (preg_match('/^(?=.{1,253}$)(?!-)[a-z0-9-]{1,63}(?<!-)(?:\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/i', $endpoint) !== 1) return false;
    $getent = vpnExecutable(['/usr/bin/getent', '/bin/getent']);
    if (!$getent) return false;
    $result = vpnCommand([$getent, 'ahostsv4', strtolower($endpoint)], 8);
    foreach (preg_split('/\R/', $result['stdout']) ?: [] as $line) {
        if (preg_match('/^(\d{1,3}(?:\.\d{1,3}){3})\s/', trim($line), $match) && $match[1] === $publicIpv4) return true;
    }
    return false;
}

function vpnDiagnostic(string $id, string $label, string $status, string $detail, ?string $resolution = null): array
{
    $value = compact('id', 'label', 'status', 'detail');
    if ($resolution !== null) $value['resolution'] = $resolution;
    return $value;
}

function vpnPreflight(?array $requested = null, ?array $state = null): array
{
    $os = vpnOs();
    $route4 = vpnRouteInfo(4);
    $route6 = vpnRouteInfo(6);
    $publicIpv4 = $state
        ? (string) ($state['publicIpv4'] ?? '')
        : vpnPublicIpv4($route4['source']);
    $publicIpv6 = vpnGlobalIpv6($route6['source']) ? $route6['source'] : '';
    $endpoint = trim((string) ($requested['endpoint'] ?? $state['endpoint'] ?? $publicIpv4));
    $listenPort = (int) ($requested['listenPort'] ?? $state['listenPort'] ?? 51820);
    $ipv4Cidr = trim((string) ($requested['ipv4Cidr'] ?? $state['ipv4Cidr'] ?? '10.66.66.0/24'));
    $dns = $requested['dns'] ?? $state['dns'] ?? ['1.1.1.1', '1.0.0.1'];
    $wg = vpnExecutable(['/usr/bin/wg', '/usr/sbin/wg']);
    $wgQuick = vpnExecutable(['/usr/bin/wg-quick', '/usr/sbin/wg-quick']);
    $modinfo = vpnExecutable(['/usr/sbin/modinfo', '/sbin/modinfo']);
    $moduleReady = is_dir('/sys/module/wireguard') || ($modinfo && vpnCommand([$modinfo, 'wireguard'], 5)['code'] === 0);
    $firewall = vpnFirewallMode($state);
    $diagnostics = [];
    $diagnostics[] = vpnDiagnostic('os', 'Supported operating system', $os['supported'] ? 'pass' : 'blocked', $os['name'], 'Panelavo supports its documented Ubuntu and Debian releases.');
    $diagnostics[] = vpnDiagnostic('kernel', 'WireGuard kernel support', $moduleReady ? 'pass' : 'blocked', $moduleReady ? 'The WireGuard kernel module is available.' : 'The running kernel does not expose the WireGuard module.', 'Install a supported distribution kernel before enabling the VPN.');
    $diagnostics[] = vpnDiagnostic('tools', 'WireGuard tools', $wg && $wgQuick ? 'pass' : 'warning', $wg && $wgQuick ? 'The distribution WireGuard tools are installed.' : 'Panelavo will install wireguard-tools from the operating-system repository.');
    $diagnostics[] = vpnDiagnostic('firewall', 'Firewall compatibility', $firewall['mode'] === 'unsupported' ? 'blocked' : 'pass', match ($firewall['mode']) {
        'ufw' => 'Active UFW will receive only tagged Panelavo rules.',
        'docker' => 'Docker forwarding protection detected. Install VPN will add only VPN-to-internet rules; Docker policy and website rules stay unchanged.',
        'nftables' => 'Panelavo can use an isolated nftables ruleset.',
        default => $firewall['unsupportedReason'],
    }, $firewall['mode'] === 'unsupported' ? 'Keep the current firewall enabled. Custom rules need administrator review; refresh this check after they are reviewed.' : '');
    $resourceConflict = vpnResourceConflict($state);
    $diagnostics[] = vpnDiagnostic('ownership', 'Panelavo VPN resources', $resourceConflict ? 'blocked' : 'pass', $resourceConflict ? 'The pnlwg0 interface, files, or nftables names conflict with resources Panelavo cannot own.' : 'The namespaced pnlwg0 resources are available.', 'Remove or rename the conflicting third-party resource manually; Panelavo will never adopt it.');
    $diagnostics[] = vpnDiagnostic('egress', 'IPv4 internet route', $route4['interface'] && $publicIpv4 ? 'pass' : 'blocked', $route4['interface'] && $publicIpv4 ? 'Egress is available through ' . $route4['interface'] . ' with public address ' . $publicIpv4 . '.' : 'Panelavo could not verify a public IPv4 route.');
    $ipv4Forwarding = trim((string) @file_get_contents('/proc/sys/net/ipv4/ip_forward')) === '1';
    $ipv6Forwarding = trim((string) @file_get_contents('/proc/sys/net/ipv6/conf/all/forwarding')) === '1';
    $diagnostics[] = vpnDiagnostic('forwarding', 'Kernel forwarding state', $ipv4Forwarding ? 'pass' : 'warning', 'IPv4 forwarding is ' . ($ipv4Forwarding ? 'enabled' : 'disabled') . '; IPv6 forwarding is ' . ($ipv6Forwarding ? 'enabled.' : 'disabled.'), 'Panelavo enables only the forwarding required by the installed gateway and records prior runtime values for uninstall.');
    $endpointReady = vpnEndpointMatches($endpoint, $publicIpv4);
    $portBusy = vpnPortInUse($listenPort, $state);
    $diagnostics[] = vpnDiagnostic('endpoint', 'Direct public endpoint', $endpointReady ? 'pass' : 'blocked', $endpointReady ? $endpoint . ' resolves directly to this server.' : 'The endpoint does not resolve directly to this server.', 'Use the server public IPv4 address or an unproxied hostname resolving to it.');
    $diagnostics[] = vpnDiagnostic('port', 'UDP listener', $portBusy ? 'blocked' : 'pass', $portBusy ? 'UDP port ' . $listenPort . ' is already in use.' : 'UDP port ' . $listenPort . ' is available.', 'Choose another UDP port between 1024 and 65535.');
    $subnetValid = vpnPrivate24($ipv4Cidr);
    $subnetConflict = $subnetValid && vpnSubnetConflict($ipv4Cidr, $state);
    $diagnostics[] = vpnDiagnostic('subnet', 'Private tunnel network', !$subnetValid || $subnetConflict ? 'blocked' : 'pass', !$subnetValid ? 'The tunnel must use a private RFC1918 /24.' : ($subnetConflict ? $ipv4Cidr . ' overlaps an existing server route.' : $ipv4Cidr . ' does not overlap a server route.'), 'Choose a different private /24 network.');
    $ipv6Capable = $publicIpv6 !== ''
        && $route6['interface'] === $route4['interface']
        && $firewall['ipv6Ready'];
    $ipv6Egress = $state ? !empty($state['ipv6Egress']) && $ipv6Capable : $ipv6Capable;
    $diagnostics[] = vpnDiagnostic('ipv6', 'IPv6 egress', $ipv6Egress ? 'pass' : 'warning', $ipv6Egress ? 'Verified through ' . $route6['interface'] . ' with NAT66 egress.' : ($publicIpv6 !== '' && !$firewall['ipv6Ready'] ? 'The active firewall does not manage IPv6; generated profiles will fail closed for IPv6.' : 'No verified global IPv6 path is available; generated profiles will fail closed for IPv6.'));
    $blocked = array_filter($diagnostics, static fn($item) => $item['status'] === 'blocked');
    $version = '';
    if ($wg) {
        $versionResult = vpnCommand([$wg, '--version'], 5);
        if (preg_match('/v?([0-9]+\.[0-9]+\.[0-9]+)/', $versionResult['stdout'], $match)) $version = $match[1];
    }
    return [
        'supported' => !$blocked,
        'os' => $os['name'],
        'kernel' => php_uname('r'),
        'wireguardInstalled' => $wg !== null && $wgQuick !== null,
        'wireguardVersion' => $version ?: null,
        'kernelModuleReady' => (bool) $moduleReady,
        'nftablesInstalled' => $firewall['nftInstalled'],
        'firewallMode' => $firewall['mode'],
        'publicIpv4' => $publicIpv4 ?: null,
        'publicIpv6' => $publicIpv6 ?: null,
        'egressInterface' => $route4['interface'] ?: null,
        'ipv6Egress' => $ipv6Egress,
        'defaults' => ['endpoint' => $endpoint, 'listenPort' => $listenPort, 'ipv4Cidr' => $ipv4Cidr, 'dns' => array_values($dns)],
        'diagnostics' => $diagnostics,
    ];
}

function vpnUlaPrefix(string $publicKey): string
{
    $hash = hash('sha256', $publicKey);
    return 'fd' . substr($hash, 0, 2) . ':' . substr($hash, 2, 4) . ':' . substr($hash, 6, 4) . ':1';
}

function vpnIpv4Prefix(string $cidr): string
{
    return implode('.', array_slice(explode('.', explode('/', $cidr)[0]), 0, 3));
}

function vpnServerConfig(array $state): string
{
    $prefix = vpnIpv4Prefix($state['ipv4Cidr']);
    $ula = explode('::', $state['ipv6Cidr'])[0];
    $content = '# ' . PANELAVO_VPN_MARKER . "\n[Interface]\n"
        . 'Address = ' . $prefix . '.1/24, ' . $ula . '::1/64' . "\n"
        . 'ListenPort = ' . $state['listenPort'] . "\n"
        . 'PostUp = wg set %i private-key ' . PANELAVO_VPN_PRIVATE_KEY . "\n"
        . "SaveConfig = false\n";
    foreach ($state['devices'] as $device) {
        $content .= "\n# Device: " . $device['id'] . ' ' . $device['name'] . "\n[Peer]\n"
            . 'PublicKey = ' . $device['publicKey'] . "\n"
            . 'PresharedKey = ' . $device['presharedKey'] . "\n"
            . 'AllowedIPs = ' . $device['ipv4'] . '/32, ' . $device['ipv6'] . "/128\n";
    }
    return $content;
}

function vpnClientConfig(array $state, array $device, string $privateKey): string
{
    $dns = implode(', ', $state['dns']);
    return "[Interface]\nPrivateKey = " . $privateKey . "\nAddress = " . $device['ipv4'] . '/32, ' . $device['ipv6'] . "/128\nDNS = " . $dns
        . "\n\n[Peer]\nPublicKey = " . $state['serverPublicKey'] . "\nPresharedKey = " . $device['presharedKey']
        . "\nEndpoint = " . $state['endpoint'] . ':' . $state['listenPort']
        . "\nAllowedIPs = 0.0.0.0/0, ::/0\nPersistentKeepalive = 25\n";
}

function vpnNftRules(array $state): string
{
    $interface = $state['egressInterface'];
    if (preg_match('/^[A-Za-z0-9_.:-]{1,15}$/', $interface) !== 1) throw new VpnOperationException('VPN_CONFLICT', 'The VPN egress interface is invalid.');
    $ipv6Nat = !empty($state['ipv6Egress']) ? "\ntable ip6 panelavo_wireguard_nat6 {\n  chain panelavo_owner { counter comment \"" . PANELAVO_VPN_MARKER . "\"; }\n  chain postrouting {\n    type nat hook postrouting priority srcnat; policy accept;\n    ip6 saddr " . $state['ipv6Cidr'] . ' oifname "' . $interface . '" masquerade\n  }\n}\n' : '';
    $ipv6FailClosed = empty($state['ipv6Egress']) ? "    iifname \"pnlwg0\" meta nfproto ipv6 drop\n" : '';
    return '# ' . PANELAVO_VPN_MARKER . "\n"
        . "table inet panelavo_wireguard_filter {\n"
        . '  chain panelavo_owner { counter comment "' . PANELAVO_VPN_MARKER . '"; }' . "\n"
        . "  chain input {\n    type filter hook input priority -50; policy accept;\n"
        . '    iifname "' . $interface . '" udp dport ' . $state['listenPort'] . " accept\n"
        . '    udp dport ' . $state['listenPort'] . " drop\n"
        . "    iifname \"pnlwg0\" tcp dport { 80, 443 } accept\n    iifname \"pnlwg0\" drop\n  }\n"
        . "  chain forward {\n    type filter hook forward priority -50; policy accept;\n"
        . "    iifname \"pnlwg0\" oifname \"pnlwg0\" drop\n"
        . "    iifname \"pnlwg0\" ip daddr { 0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.0.0.0/24, 192.0.2.0/24, 192.168.0.0/16, 198.18.0.0/15, 198.51.100.0/24, 203.0.113.0/24, 224.0.0.0/4, 240.0.0.0/4 } drop\n"
        . "    iifname \"pnlwg0\" ip6 daddr { ::/128, ::1/128, 100::/64, 2001:db8::/32, fc00::/7, fe80::/9, ff00::/8 } drop\n"
        . $ipv6FailClosed
        . '    iifname "pnlwg0" oifname "' . $interface . '" accept' . "\n"
        . "    iifname \"pnlwg0\" drop\n    oifname \"pnlwg0\" ct state established,related accept\n    oifname \"pnlwg0\" drop\n  }\n}\n"
        . "table ip panelavo_wireguard_nat4 {\n"
        . '  chain panelavo_owner { counter comment "' . PANELAVO_VPN_MARKER . '"; }' . "\n"
        . "  chain postrouting {\n    type nat hook postrouting priority srcnat; policy accept;\n"
        . '    ip saddr ' . $state['ipv4Cidr'] . ' oifname "' . $interface . '" masquerade' . "\n  }\n}\n"
        . $ipv6Nat;
}

function vpnWriteRuntimeFiles(array $state): void
{
    vpnWriteFile(PANELAVO_VPN_CONFIG, vpnServerConfig($state));
    vpnWriteFile(PANELAVO_VPN_NFT_RULES, vpnNftRules($state));
    $sysctl = '# ' . PANELAVO_VPN_MARKER . "\nnet.ipv4.ip_forward = 1\n";
    if (!empty($state['ipv6Egress'])) $sysctl .= "net.ipv6.conf.all.forwarding = 1\n";
    vpnWriteFile(PANELAVO_VPN_SYSCTL, $sysctl, 0644);
    $nft = vpnExecutable(['/usr/sbin/nft', '/sbin/nft', '/usr/bin/nft']) ?? '/usr/sbin/nft';
    $docker = ($state['firewallMode'] ?? '') === 'docker';
    $unit = '# ' . PANELAVO_VPN_MARKER . "\n[Unit]\nDescription=Panelavo WireGuard firewall\nBefore=wg-quick@pnlwg0.service\nPartOf=wg-quick@pnlwg0.service\n"
        . ($docker ? "After=docker.service\nBindsTo=docker.service\nPartOf=docker.service\n" : '')
        . "\n[Service]\nType=oneshot\nRemainAfterExit=yes\n"
        . 'ExecStart=' . $nft . ' -f ' . PANELAVO_VPN_NFT_RULES . "\n"
        . ($docker ? "ExecStartPost=/usr/bin/php /usr/local/libexec/panelavo/cloudpanel-bridge.php --vpn-docker-firewall start\nExecStopPost=/usr/bin/php /usr/local/libexec/panelavo/cloudpanel-bridge.php --vpn-docker-firewall stop\n" : '')
        . 'ExecStop=-' . $nft . " delete table inet panelavo_wireguard_filter\n"
        . 'ExecStop=-' . $nft . " delete table ip panelavo_wireguard_nat4\n"
        . 'ExecStop=-' . $nft . " delete table ip6 panelavo_wireguard_nat6\n\n[Install]\nWantedBy=multi-user.target\n";
    vpnWriteFile(PANELAVO_VPN_FIREWALL_UNIT, $unit, 0644);
    $dropin = '# ' . PANELAVO_VPN_MARKER . "\n[Unit]\nRequires=panelavo-wireguard-firewall.service\nAfter=network-online.target panelavo-wireguard-firewall.service\n"
        . ($docker ? "After=docker.service\nBindsTo=docker.service\nPartOf=docker.service\n" : '');
    vpnWriteFile(PANELAVO_VPN_WG_DROPIN, $dropin, 0644);
}

function vpnUfwRemove(): bool
{
    $ufw = vpnExecutable(['/usr/sbin/ufw', '/usr/bin/ufw']);
    if (!$ufw) return true;
    for ($attempt = 0; $attempt < 12; $attempt++) {
        $status = vpnCommand([$ufw, 'status', 'numbered'], 8)['stdout'];
        $number = null;
        foreach (preg_split('/\R/', $status) ?: [] as $line) {
            if (str_contains($line, PANELAVO_VPN_MARKER) && preg_match('/^\[\s*(\d+)\]/', trim($line), $match)) {
                $number = $match[1]; break;
            }
        }
        if ($number === null) return true;
        if (vpnCommand([$ufw, '--force', 'delete', $number], 15)['code'] !== 0) return false;
    }
    return !str_contains(vpnCommand([$ufw, 'status', 'numbered'], 8)['stdout'], PANELAVO_VPN_MARKER);
}

function vpnUfwAdd(array $state): void
{
    if (($state['firewallMode'] ?? '') !== 'ufw') return;
    $ufw = vpnExecutable(['/usr/sbin/ufw', '/usr/bin/ufw']);
    if (!$ufw) throw new VpnOperationException('VPN_OPERATION_FAILED', 'UFW disappeared during VPN installation.');
    if (!vpnUfwRemove()) throw new VpnOperationException('VPN_OPERATION_FAILED', 'Could not replace the existing Panelavo UFW rules.');
    $comment = PANELAVO_VPN_MARKER;
    $commands = [
        [$ufw, 'allow', 'in', 'on', $state['egressInterface'], 'to', 'any', 'port', (string) $state['listenPort'], 'proto', 'udp', 'comment', $comment],
        [$ufw, 'route', 'allow', 'in', 'on', 'pnlwg0', 'out', 'on', $state['egressInterface'], 'comment', $comment],
        [$ufw, 'allow', 'in', 'on', 'pnlwg0', 'to', 'any', 'port', '80', 'proto', 'tcp', 'comment', $comment],
        [$ufw, 'allow', 'in', 'on', 'pnlwg0', 'to', 'any', 'port', '443', 'proto', 'tcp', 'comment', $comment],
    ];
    foreach ($commands as $command) vpnRun($command, 20, 'Could not add the isolated UFW rules.');
}

function vpnDeleteNftTables(): bool
{
    $nft = vpnExecutable(['/usr/sbin/nft', '/sbin/nft', '/usr/bin/nft']);
    if (!$nft) return true;
    $clean = true;
    foreach ([['inet', 'panelavo_wireguard_filter'], ['ip', 'panelavo_wireguard_nat4'], ['ip6', 'panelavo_wireguard_nat6']] as [$family, $table]) {
        $current = vpnNftTableState($family, $table);
        if ($current['owned'] && vpnCommand([$nft, 'delete', 'table', $family, $table], 8)['code'] !== 0) $clean = false;
    }
    return $clean;
}

function vpnRestoreForwarding(array $state): bool
{
    $sysctl = vpnExecutable(['/usr/sbin/sysctl', '/sbin/sysctl']);
    if (!$sysctl) return false;
    $restored = true;
    $previous = $state['previousForwarding'] ?? [];
    foreach (['net.ipv4.ip_forward' => 'ipv4', 'net.ipv6.conf.all.forwarding' => 'ipv6'] as $key => $name) {
        if (!isset($previous[$name]) || !in_array((int) $previous[$name], [0, 1], true)) continue;
        $owners = '';
        foreach (['/etc/sysctl.d/*.conf', '/run/sysctl.d/*.conf', '/usr/local/lib/sysctl.d/*.conf', '/usr/lib/sysctl.d/*.conf', '/lib/sysctl.d/*.conf'] as $pattern) {
            foreach (glob($pattern) ?: [] as $file) {
                if ($file === PANELAVO_VPN_SYSCTL) continue;
                $owners .= (string) @file_get_contents($file);
            }
        }
        $owners .= (string) @file_get_contents('/etc/sysctl.conf');
        if (preg_match('/^\s*' . preg_quote($key, '/') . '\s*=/m', $owners) !== 1) {
            if (vpnCommand([$sysctl, '-w', $key . '=' . (int) $previous[$name]], 8)['code'] !== 0) $restored = false;
        }
    }
    return $restored;
}

function vpnCleanup(?array $state, bool $removeState = true, bool $strict = false): void
{
    $systemctl = vpnExecutable(['/usr/bin/systemctl', '/bin/systemctl']);
    if ($systemctl) {
        $wireguard = vpnCommand([$systemctl, 'disable', '--now', 'wg-quick@pnlwg0.service'], 30);
        $firewall = vpnCommand([$systemctl, 'disable', '--now', 'panelavo-wireguard-firewall.service'], 30);
        if ($strict && ($wireguard['code'] !== 0 || $firewall['code'] !== 0)) {
            throw new VpnOperationException('VPN_OPERATION_FAILED', 'Could not stop and disable the Panelavo VPN services.');
        }
    } elseif ($strict) {
        throw new VpnOperationException('VPN_OPERATION_FAILED', 'systemd is unavailable.');
    }
    if ($strict && ($state['firewallMode'] ?? '') === 'ufw' && !vpnExecutable(['/usr/sbin/ufw', '/usr/bin/ufw'])) {
        throw new VpnOperationException('VPN_OPERATION_FAILED', 'UFW is unavailable, so Panelavo cannot verify removal of its tagged rules.');
    }
    if (!vpnUfwRemove() && $strict) throw new VpnOperationException('VPN_OPERATION_FAILED', 'Could not remove all Panelavo UFW rules.');
    if ($state && !vpnDockerForwarding($state, 'stop')) throw new VpnOperationException('VPN_OPERATION_FAILED', 'Could not verify removal of VPN Docker rules.');
    if (!vpnDeleteNftTables() && $strict) throw new VpnOperationException('VPN_OPERATION_FAILED', 'Could not remove all Panelavo nftables rules.');
    if ($state && !vpnRestoreForwarding($state) && $strict) throw new VpnOperationException('VPN_OPERATION_FAILED', 'Could not restore the prior forwarding state.');
    foreach ([PANELAVO_VPN_CONFIG, PANELAVO_VPN_SYSCTL, PANELAVO_VPN_FIREWALL_UNIT, PANELAVO_VPN_WG_DROPIN, PANELAVO_VPN_NFT_RULES] as $file) {
        if (vpnOwnedTextFile($file) && !@unlink($file) && $strict) {
            throw new VpnOperationException('VPN_OPERATION_FAILED', 'Could not remove a Panelavo VPN resource.');
        }
    }
    if ($state && ($state['marker'] ?? '') === PANELAVO_VPN_MARKER) {
        if (is_file(PANELAVO_VPN_PRIVATE_KEY) && !@unlink(PANELAVO_VPN_PRIVATE_KEY) && $strict) {
            throw new VpnOperationException('VPN_OPERATION_FAILED', 'Could not remove the Panelavo VPN private key.');
        }
        if ($removeState && is_file(PANELAVO_VPN_STATE) && !@unlink(PANELAVO_VPN_STATE) && $strict) {
            throw new VpnOperationException('VPN_OPERATION_FAILED', 'Could not remove the Panelavo VPN state.');
        }
    }
    @rmdir(dirname(PANELAVO_VPN_WG_DROPIN));
    @rmdir(PANELAVO_VPN_ROOT);
    if ($systemctl) vpnCommand([$systemctl, 'daemon-reload'], 15);
}

function vpnGenerateKeypair(): array
{
    $wg = vpnExecutable(['/usr/bin/wg', '/usr/sbin/wg']);
    if (!$wg) throw new VpnOperationException('VPN_OPERATION_FAILED', 'WireGuard tools are unavailable.');
    $private = trim(vpnRun([$wg, 'genkey'], 8, 'Could not generate a WireGuard key.')['stdout']);
    $public = trim(vpnRun([$wg, 'pubkey'], 8, 'Could not derive a WireGuard public key.', $private . "\n")['stdout']);
    if (!preg_match('#^[A-Za-z0-9+/]{43}=$#', $private) || !preg_match('#^[A-Za-z0-9+/]{43}=$#', $public)) {
        throw new VpnOperationException('VPN_OPERATION_FAILED', 'WireGuard returned an invalid key.');
    }
    return [$private, $public];
}

function vpnGeneratePresharedKey(): string
{
    $wg = vpnExecutable(['/usr/bin/wg', '/usr/sbin/wg']);
    if (!$wg) throw new VpnOperationException('VPN_OPERATION_FAILED', 'WireGuard tools are unavailable.');
    $key = trim(vpnRun([$wg, 'genpsk'], 8, 'Could not generate a WireGuard preshared key.')['stdout']);
    if (!preg_match('#^[A-Za-z0-9+/]{43}=$#', $key)) throw new VpnOperationException('VPN_OPERATION_FAILED', 'WireGuard returned an invalid preshared key.');
    return $key;
}

function vpnInstall(array $operation): array
{
    if (vpnLoadState()) throw new VpnOperationException('VPN_CONFLICT', 'Panelavo WireGuard is already installed.');
    if (vpnResourceConflict(null)) throw new VpnOperationException('VPN_CONFLICT', 'An existing non-Panelavo VPN resource conflicts with pnlwg0.');
    $endpoint = strtolower(trim((string) ($operation['endpoint'] ?? '')));
    $port = $operation['listenPort'] ?? null;
    $cidr = trim((string) ($operation['ipv4Cidr'] ?? ''));
    $dns = $operation['dns'] ?? null;
    if ((!filter_var($endpoint, FILTER_VALIDATE_IP, FILTER_FLAG_IPV4)
            && preg_match('/^(?=.{1,253}$)(?!-)[a-z0-9-]{1,63}(?<!-)(?:\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/', $endpoint) !== 1)
        || (!is_int($port) && !(is_string($port) && ctype_digit($port)))
        || (int) $port < 1024 || (int) $port > 65535
        || !vpnPrivate24($cidr) || !is_array($dns) || !$dns || count($dns) > 4) {
        throw new VpnOperationException('INVALID_REQUEST', 'The VPN installation settings are invalid.');
    }
    foreach ($dns as $address) if (!is_string($address) || !vpnPublicDnsAddress($address)) {
        throw new VpnOperationException('INVALID_REQUEST', 'The VPN DNS addresses are invalid.');
    }
    if (!array_filter($dns, static fn($address) => filter_var($address, FILTER_VALIDATE_IP, FILTER_FLAG_IPV4) !== false)) {
        throw new VpnOperationException('INVALID_REQUEST', 'At least one public IPv4 DNS resolver is required.');
    }
    $requested = ['endpoint' => $endpoint, 'listenPort' => (int) $port, 'ipv4Cidr' => $cidr, 'dns' => array_values($dns)];
    $preflight = vpnPreflight($requested);
    if (!$preflight['supported']) {
        $blocked = array_values(array_filter($preflight['diagnostics'], static fn($item) => $item['status'] === 'blocked'));
        throw new VpnOperationException('VPN_CONFLICT', (string) ($blocked[0]['detail'] ?? 'The VPN preflight is blocked.'));
    }
    $state = null;
    try {
        if (!$preflight['wireguardInstalled'] || !$preflight['nftablesInstalled']) {
            $apt = vpnExecutable(['/usr/bin/apt-get']);
            if (!$apt) throw new VpnOperationException('VPN_OPERATION_FAILED', 'The operating-system package manager is unavailable.');
            vpnRun([$apt, 'update', '-y'], 300, 'Could not refresh the operating-system package list.');
            vpnRun([$apt, 'install', '-y', 'wireguard-tools', 'nftables'], 300, 'Could not install WireGuard from the operating-system repository.');
        }
        if (vpnResourceConflict(null)) throw new VpnOperationException('VPN_CONFLICT', 'A VPN resource conflict appeared during installation.');
        $modprobe = vpnExecutable(['/usr/sbin/modprobe', '/sbin/modprobe']);
        if ($modprobe) vpnRun([$modprobe, 'wireguard'], 15, 'The WireGuard kernel module could not be loaded.');
        [$privateKey, $publicKey] = vpnGenerateKeypair();
        $previousIpv4 = (int) trim((string) @file_get_contents('/proc/sys/net/ipv4/ip_forward'));
        $previousIpv6 = (int) trim((string) @file_get_contents('/proc/sys/net/ipv6/conf/all/forwarding'));
        $state = [
            'marker' => PANELAVO_VPN_MARKER,
            'version' => 1,
            'installedAt' => gmdate(DATE_ATOM),
            'endpoint' => $endpoint,
            'listenPort' => (int) $port,
            'ipv4Cidr' => $cidr,
            'ipv6Cidr' => vpnUlaPrefix($publicKey) . '::/64',
            'dns' => array_values($dns),
            'egressInterface' => (string) $preflight['egressInterface'],
            'publicIpv4' => (string) $preflight['publicIpv4'],
            'publicIpv6' => (string) ($preflight['publicIpv6'] ?? ''),
            'ipv6Egress' => (bool) $preflight['ipv6Egress'],
            'firewallMode' => (string) $preflight['firewallMode'],
            'serverPublicKey' => $publicKey,
            'previousForwarding' => ['ipv4' => $previousIpv4, 'ipv6' => $previousIpv6],
            'devices' => [],
        ];
        vpnWriteFile(PANELAVO_VPN_PRIVATE_KEY, $privateKey . "\n");
        vpnSaveState($state);
        vpnWriteRuntimeFiles($state);
        vpnAssertOwnedInstallation($state);
        $nft = vpnExecutable(['/usr/sbin/nft', '/sbin/nft', '/usr/bin/nft']);
        $wgQuick = vpnExecutable(['/usr/bin/wg-quick', '/usr/sbin/wg-quick']);
        if (!$nft || !$wgQuick) throw new VpnOperationException('VPN_OPERATION_FAILED', 'The VPN networking tools are unavailable after installation.');
        $firewallCheck = vpnCommand([$nft, '--check', '--file', PANELAVO_VPN_NFT_RULES], 15);
        if ($firewallCheck['code'] !== 0 && !empty($state['ipv6Egress'])) {
            $state['ipv6Egress'] = false;
            vpnSaveState($state);
            vpnWriteRuntimeFiles($state);
            $firewallCheck = vpnCommand([$nft, '--check', '--file', PANELAVO_VPN_NFT_RULES], 15);
        }
        if ($firewallCheck['code'] !== 0) throw new VpnOperationException('VPN_OPERATION_FAILED', 'The generated VPN firewall rules are unsupported on this host.');
        vpnRun([$wgQuick, 'strip', 'pnlwg0'], 15, 'The generated WireGuard configuration is invalid.');
        $sysctl = vpnExecutable(['/usr/sbin/sysctl', '/sbin/sysctl']);
        if (!$sysctl) throw new VpnOperationException('VPN_OPERATION_FAILED', 'The sysctl tool is unavailable.');
        vpnRun([$sysctl, '--load', PANELAVO_VPN_SYSCTL], 15, 'Could not enable VPN forwarding.');
        vpnUfwAdd($state);
        $systemctl = vpnExecutable(['/usr/bin/systemctl', '/bin/systemctl']);
        if (!$systemctl) throw new VpnOperationException('VPN_OPERATION_FAILED', 'systemd is unavailable.');
        vpnRun([$systemctl, 'daemon-reload'], 15, 'Could not load the VPN services.');
        vpnRun([$systemctl, 'enable', '--now', 'wg-quick@pnlwg0.service'], 45, 'Could not start the WireGuard gateway.');
        $wg = vpnExecutable(['/usr/bin/wg', '/usr/sbin/wg']);
        vpnRun([$wg, 'show', 'pnlwg0'], 8, 'The WireGuard interface did not become ready.');
        if (!vpnFirewallRuntimeReady($state)) throw new VpnOperationException('VPN_OPERATION_FAILED', 'VPN firewall verification failed.');
        return ['state' => vpnStatus()];
    } catch (Throwable $error) {
        vpnCleanup($state);
        if ($error instanceof VpnOperationException) throw $error;
        throw new VpnOperationException('VPN_OPERATION_FAILED', 'WireGuard installation failed and Panelavo rolled back its changes.');
    }
}

function vpnFindDevice(array $state, string $id): int
{
    foreach ($state['devices'] as $index => $device) if (($device['id'] ?? '') === $id) return $index;
    throw new VpnOperationException('VPN_DEVICE_NOT_FOUND', 'VPN device not found.');
}

function vpnDeviceName(mixed $value): string
{
    $name = trim((string) $value);
    if (preg_match('/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/', $name) !== 1) throw new VpnOperationException('INVALID_REQUEST', 'The device name is invalid.');
    return $name;
}

function vpnDeviceId(mixed $value): string
{
    $id = (string) $value;
    if (preg_match('/^[a-f0-9]{16}$/', $id) !== 1) throw new VpnOperationException('INVALID_REQUEST', 'The VPN device identifier is invalid.');
    return $id;
}

function vpnPeerRuntime(array $device, ?string $remove = null): void
{
    $wg = vpnExecutable(['/usr/bin/wg', '/usr/sbin/wg']);
    if (!is_dir('/sys/class/net/pnlwg0')) return;
    if (!$wg) throw new VpnOperationException('VPN_OPERATION_FAILED', 'WireGuard tools are unavailable while pnlwg0 is running.');
    $temporary = PANELAVO_VPN_ROOT . '/.psk-' . bin2hex(random_bytes(4));
    vpnWriteFile($temporary, $device['presharedKey'] . "\n");
    try {
        vpnRun([$wg, 'set', 'pnlwg0', 'peer', $device['publicKey'], 'preshared-key', $temporary, 'allowed-ips', $device['ipv4'] . '/32,' . $device['ipv6'] . '/128'], 10, 'Could not update the live WireGuard peer.');
        if ($remove) vpnRun([$wg, 'set', 'pnlwg0', 'peer', $remove, 'remove'], 10, 'Could not remove the previous WireGuard peer.');
    } finally {
        @unlink($temporary);
    }
}

function vpnRemovePeerRuntime(string $publicKey): void
{
    $wg = vpnExecutable(['/usr/bin/wg', '/usr/sbin/wg']);
    if (!is_dir('/sys/class/net/pnlwg0')) return;
    if (!$wg) throw new VpnOperationException('VPN_OPERATION_FAILED', 'WireGuard tools are unavailable while pnlwg0 is running.');
    vpnRun([$wg, 'set', 'pnlwg0', 'peer', $publicKey, 'remove'], 10, 'Could not revoke the live WireGuard peer.');
}

function vpnNextAddress(array $state): int
{
    $used = [];
    foreach ($state['devices'] as $device) {
        $part = (int) substr(strrchr($device['ipv4'], '.'), 1);
        if ($part >= 2 && $part <= 254) $used[$part] = true;
    }
    for ($part = 2; $part <= 254; $part++) if (!isset($used[$part])) return $part;
    throw new VpnOperationException('VPN_CONFLICT', 'The VPN device address pool is full.');
}

function vpnProvision(array $state, string $name, ?int $replaceIndex = null): array
{
    foreach ($state['devices'] as $index => $existing) {
        if ($index !== $replaceIndex && strcasecmp((string) $existing['name'], $name) === 0) throw new VpnOperationException('VPN_CONFLICT', 'A VPN device already uses that name.');
    }
    [$private, $public] = vpnGenerateKeypair();
    $number = $replaceIndex === null ? vpnNextAddress($state) : (int) substr(strrchr($state['devices'][$replaceIndex]['ipv4'], '.'), 1);
    $prefix4 = vpnIpv4Prefix($state['ipv4Cidr']);
    $prefix6 = explode('::', $state['ipv6Cidr'])[0];
    $device = [
        'id' => $replaceIndex === null ? bin2hex(random_bytes(8)) : $state['devices'][$replaceIndex]['id'],
        'name' => $name,
        'publicKey' => $public,
        'presharedKey' => vpnGeneratePresharedKey(),
        'ipv4' => $prefix4 . '.' . $number,
        'ipv6' => $prefix6 . '::' . dechex($number),
        'createdAt' => $replaceIndex === null ? gmdate(DATE_ATOM) : $state['devices'][$replaceIndex]['createdAt'],
    ];
    $oldState = $state;
    $oldPublic = $replaceIndex === null ? null : $state['devices'][$replaceIndex]['publicKey'];
    if ($replaceIndex === null) $state['devices'][] = $device;
    else $state['devices'][$replaceIndex] = $device;
    try {
        vpnSaveState($state); vpnWriteFile(PANELAVO_VPN_CONFIG, vpnServerConfig($state));
        vpnPeerRuntime($device, $oldPublic);
    } catch (Throwable $error) {
        try { vpnRemovePeerRuntime($device['publicKey']); } catch (Throwable) {}
        if ($replaceIndex !== null) {
            try { vpnPeerRuntime($oldState['devices'][$replaceIndex]); } catch (Throwable) {}
        }
        vpnSaveState($oldState); vpnWriteFile(PANELAVO_VPN_CONFIG, vpnServerConfig($oldState));
        if ($error instanceof VpnOperationException) throw $error;
        throw new VpnOperationException('VPN_OPERATION_FAILED', 'Could not provision the VPN device.');
    }
    $publicDevice = vpnPublicDevice($device, []);
    return [
        'state' => vpnStatus(),
        'provisioning' => ['device' => $publicDevice, 'configuration' => vpnClientConfig($state, $device, $private)],
    ];
}

function vpnRuntimePeers(): array
{
    $wg = vpnExecutable(['/usr/bin/wg', '/usr/sbin/wg']);
    if (!$wg || !is_dir('/sys/class/net/pnlwg0')) return [];
    $handshakes = vpnCommand([$wg, 'show', 'pnlwg0', 'latest-handshakes'], 8);
    $transfers = vpnCommand([$wg, 'show', 'pnlwg0', 'transfer'], 8);
    if ($handshakes['code'] !== 0 || $transfers['code'] !== 0) return [];
    $peers = [];
    foreach (preg_split('/\R/', trim($handshakes['stdout'])) ?: [] as $line) {
        $parts = explode("\t", $line);
        if (count($parts) !== 2) continue;
        $peers[$parts[0]] = ['handshake' => (int) $parts[1], 'received' => 0, 'sent' => 0];
    }
    foreach (preg_split('/\R/', trim($transfers['stdout'])) ?: [] as $line) {
        $parts = explode("\t", $line);
        if (count($parts) !== 3 || !isset($peers[$parts[0]])) continue;
        $peers[$parts[0]]['received'] = (int) $parts[1];
        $peers[$parts[0]]['sent'] = (int) $parts[2];
    }
    return $peers;
}

function vpnPublicDevice(array $device, array $runtime): array
{
    $stats = $runtime[$device['publicKey']] ?? ['handshake' => 0, 'received' => 0, 'sent' => 0];
    $handshake = (int) $stats['handshake'];
    return [
        'id' => $device['id'], 'name' => $device['name'], 'publicKey' => $device['publicKey'],
        'ipv4' => $device['ipv4'], 'ipv6' => $device['ipv6'], 'createdAt' => $device['createdAt'],
        'lastHandshakeAt' => $handshake > 0 ? gmdate(DATE_ATOM, $handshake) : null,
        'receivedBytes' => (int) $stats['received'], 'sentBytes' => (int) $stats['sent'],
        'connected' => $handshake > 0 && time() - $handshake < 180,
    ];
}

function vpnServiceState(string $verb): bool
{
    $systemctl = vpnExecutable(['/usr/bin/systemctl', '/bin/systemctl']);
    return $systemctl && vpnCommand([$systemctl, $verb, 'wg-quick@pnlwg0.service'], 8)['code'] === 0;
}

function vpnFirewallRuntimeReady(array $state): bool
{
    if (!vpnDockerForwarding($state, 'check')) return false;
    $tables = [['inet', 'panelavo_wireguard_filter'], ['ip', 'panelavo_wireguard_nat4']];
    if (!empty($state['ipv6Egress'])) $tables[] = ['ip6', 'panelavo_wireguard_nat6'];
    foreach ($tables as [$family, $table]) {
        $current = vpnNftTableState($family, $table);
        if (!$current['exists'] || !$current['owned']) return false;
    }
    if (($state['firewallMode'] ?? '') !== 'ufw') return true;
    $ufw = vpnExecutable(['/usr/sbin/ufw', '/usr/bin/ufw']);
    if (!$ufw) return false;
    $status = vpnCommand([$ufw, 'status', 'numbered'], 8);
    return $status['code'] === 0
        && preg_match('/^Status:\s+active/im', $status['stdout']) === 1
        && substr_count($status['stdout'], PANELAVO_VPN_MARKER) >= 4;
}

function vpnStatus(): array
{
    $state = vpnLoadState();
    $preflight = vpnPreflight(null, $state);
    if (!$state) return [
        'generatedAt' => gmdate(DATE_ATOM), 'installed' => false, 'running' => false, 'enabled' => false,
        'devices' => [], 'diagnostics' => $preflight['diagnostics'], 'preflight' => $preflight,
        'providerFirewallInstruction' => 'After installation, allow the selected UDP port in the hosting-provider firewall without exposing Panelavo port 10443.',
    ];
    vpnAssertOwnedInstallation($state);
    $running = vpnServiceState('is-active');
    $enabled = vpnServiceState('is-enabled');
    $runtime = $running ? vpnRuntimePeers() : [];
    $devices = array_map(static fn($device) => vpnPublicDevice($device, $runtime), $state['devices']);
    $firewallReady = $running && vpnFirewallRuntimeReady($state);
    $diagnostics = [
        vpnDiagnostic('service', 'WireGuard service', $running ? 'pass' : 'warning', $running ? 'pnlwg0 is running.' : 'pnlwg0 is stopped.'),
        vpnDiagnostic('boot', 'Boot persistence', $enabled ? 'pass' : 'warning', $enabled ? 'The gateway starts automatically after reboot.' : 'The gateway is disabled at boot.'),
        vpnDiagnostic('firewall-runtime', 'VPN firewall rules', $firewallReady ? 'pass' : ($running ? 'blocked' : 'warning'), $firewallReady ? 'The dedicated Panelavo rules are loaded and ownership-marked.' : ($running ? 'The gateway is running without its complete owned firewall rules.' : 'The dedicated rules load when the gateway starts.')),
        vpnDiagnostic('forwarding', 'IPv4 forwarding', trim((string) @file_get_contents('/proc/sys/net/ipv4/ip_forward')) === '1' ? 'pass' : 'blocked', 'IPv4 forwarding must remain enabled while the gateway is running.'),
        vpnDiagnostic('reachability', 'External reachability', array_filter($devices, static fn($device) => $device['lastHandshakeAt'] !== null) ? 'pass' : 'warning', array_filter($devices, static fn($device) => $device['lastHandshakeAt'] !== null) ? 'At least one device has completed a handshake.' : 'Awaiting the first real device handshake; verify the provider UDP firewall rule.'),
    ];
    if (!empty($state['ipv6Egress'])) {
        $diagnostics[] = vpnDiagnostic('ipv6-runtime', 'IPv6 forwarding', trim((string) @file_get_contents('/proc/sys/net/ipv6/conf/all/forwarding')) === '1' ? 'pass' : 'blocked', 'IPv6 egress is enabled only while its forwarding path remains healthy.');
    } else {
        $diagnostics[] = vpnDiagnostic('ipv6-runtime', 'IPv6 leak protection', 'pass', 'IPv6 is routed into the tunnel and intentionally has no server egress.');
    }
    return [
        'generatedAt' => gmdate(DATE_ATOM), 'installed' => true, 'running' => $running, 'enabled' => $enabled,
        'configuration' => [
            'interface' => 'pnlwg0', 'endpoint' => $state['endpoint'], 'listenPort' => $state['listenPort'],
            'ipv4Cidr' => $state['ipv4Cidr'], 'ipv6Cidr' => $state['ipv6Cidr'], 'dns' => $state['dns'],
            'egressInterface' => $state['egressInterface'], 'ipv6Egress' => (bool) $state['ipv6Egress'], 'firewallMode' => $state['firewallMode'],
        ],
        'devices' => $devices, 'diagnostics' => $diagnostics, 'preflight' => $preflight,
        'providerFirewallInstruction' => 'Allow inbound UDP ' . $state['listenPort'] . ' to ' . $state['endpoint'] . ' in the hosting-provider firewall. Do not expose TCP 10443.',
    ];
}

function vpnManage(array $operation): array
{
    $lock = @fopen(panelavoRuntimeDir() . '/panelavo-vpn.lock', 'c');
    if (!$lock || !flock($lock, LOCK_EX | LOCK_NB)) throw new VpnOperationException('OPERATION_BUSY', 'Another VPN change is already running.');
    try {
        $action = (string) ($operation['action'] ?? '');
        $allowed = match ($action) {
            'install' => ['action', 'endpoint', 'listenPort', 'ipv4Cidr', 'dns', 'confirmation'],
            'start' => ['action'],
            'stop', 'restart', 'uninstall' => ['action', 'confirmation'],
            'create-device' => ['action', 'name'],
            'rename-device' => ['action', 'deviceId', 'name'],
            'rotate-device', 'revoke-device' => ['action', 'deviceId', 'confirmation'],
            default => throw new VpnOperationException('INVALID_ACTION', 'Unknown VPN operation.'),
        };
        if (array_diff(array_keys($operation), $allowed) || array_diff($allowed, array_keys($operation))) {
            throw new VpnOperationException('INVALID_REQUEST', 'The VPN operation shape is invalid.');
        }
        $expectedConfirmation = match ($action) {
            'install' => 'INSTALL VPN',
            'stop' => 'STOP VPN',
            'restart' => 'RESTART VPN',
            'rotate-device' => 'ROTATE DEVICE',
            'revoke-device' => 'REVOKE DEVICE',
            'uninstall' => 'UNINSTALL VPN',
            default => null,
        };
        if ($expectedConfirmation !== null && !hash_equals($expectedConfirmation, (string) ($operation['confirmation'] ?? ''))) {
            throw new VpnOperationException('INVALID_REQUEST', 'The typed VPN confirmation did not match.');
        }
        if ($action === 'install') return vpnInstall($operation);
        $state = vpnLoadState();
        if (!$state) throw new VpnOperationException('VPN_NOT_INSTALLED', 'Panelavo WireGuard is not installed.');
        vpnAssertOwnedInstallation($state);
        $systemctl = vpnExecutable(['/usr/bin/systemctl', '/bin/systemctl']);
        if (!$systemctl) throw new VpnOperationException('VPN_OPERATION_FAILED', 'systemd is unavailable.');
        if ($action === 'start') {
            if (($state['firewallMode'] ?? '') === 'docker' && vpnFirewallMode($state)['mode'] !== 'docker') throw new VpnOperationException('VPN_CONFLICT', 'Docker firewall rules changed. Review the firewall before starting VPN.');
            $sysctl = vpnExecutable(['/usr/sbin/sysctl', '/sbin/sysctl']);
            if ($sysctl) vpnRun([$sysctl, '--load', PANELAVO_VPN_SYSCTL], 15, 'Could not enable VPN forwarding.');
            vpnUfwAdd($state);
            vpnRun([$systemctl, 'enable', '--now', 'wg-quick@pnlwg0.service'], 45, 'Could not start the WireGuard gateway.');
            return ['state' => vpnStatus()];
        }
        if ($action === 'stop') {
            vpnRun([$systemctl, 'disable', '--now', 'wg-quick@pnlwg0.service'], 45, 'Could not stop the WireGuard gateway.');
            return ['state' => vpnStatus()];
        }
        if ($action === 'restart') {
            if (($state['firewallMode'] ?? '') === 'docker' && vpnFirewallMode($state)['mode'] !== 'docker') throw new VpnOperationException('VPN_CONFLICT', 'Docker firewall rules changed. Review the firewall before restarting VPN.');
            vpnRun([$systemctl, 'restart', 'wg-quick@pnlwg0.service'], 45, 'Could not restart the WireGuard gateway.');
            return ['state' => vpnStatus()];
        }
        if ($action === 'uninstall') {
            vpnCleanup($state, true, true);
            return ['state' => vpnStatus()];
        }
        if ($action === 'create-device') return vpnProvision($state, vpnDeviceName($operation['name'] ?? null));
        $id = vpnDeviceId($operation['deviceId'] ?? null);
        $index = vpnFindDevice($state, $id);
        if ($action === 'rotate-device') return vpnProvision($state, (string) $state['devices'][$index]['name'], $index);
        if ($action === 'rename-device') {
            $name = vpnDeviceName($operation['name'] ?? null);
            foreach ($state['devices'] as $other => $device) if ($other !== $index && strcasecmp((string) $device['name'], $name) === 0) throw new VpnOperationException('VPN_CONFLICT', 'A VPN device already uses that name.');
            $old = $state;
            try {
                $state['devices'][$index]['name'] = $name;
                vpnSaveState($state); vpnWriteFile(PANELAVO_VPN_CONFIG, vpnServerConfig($state));
            } catch (Throwable $error) {
                vpnSaveState($old); vpnWriteFile(PANELAVO_VPN_CONFIG, vpnServerConfig($old));
                if ($error instanceof VpnOperationException) throw $error;
                throw new VpnOperationException('VPN_OPERATION_FAILED', 'Could not rename the VPN device.');
            }
            return ['state' => vpnStatus()];
        }
        if ($action === 'revoke-device') {
            $old = $state;
            $device = $state['devices'][$index];
            array_splice($state['devices'], $index, 1);
            try {
                vpnSaveState($state); vpnWriteFile(PANELAVO_VPN_CONFIG, vpnServerConfig($state)); vpnRemovePeerRuntime($device['publicKey']);
            } catch (Throwable $error) {
                try { vpnPeerRuntime($device); } catch (Throwable) {}
                vpnSaveState($old); vpnWriteFile(PANELAVO_VPN_CONFIG, vpnServerConfig($old));
                if ($error instanceof VpnOperationException) throw $error;
                throw new VpnOperationException('VPN_OPERATION_FAILED', 'Could not revoke the VPN device.');
            }
            return ['state' => vpnStatus()];
        }
        throw new VpnOperationException('INVALID_ACTION', 'Unknown VPN operation.');
    } finally {
        flock($lock, LOCK_UN); fclose($lock);
    }
}

function runVpnSelfTest(): never
{
    if (!vpnPrivate24('10.66.66.0/24') || vpnPrivate24('8.8.8.0/24')) throw new RuntimeException('VPN CIDR validation failed.');
    if (!vpnGlobalIpv4('1.1.1.1') || vpnGlobalIpv4('127.0.0.1') || vpnGlobalIpv6('fd00::1')) throw new RuntimeException('VPN egress validation failed.');
    if (!vpnIpv4RangesOverlap(vpnIpv4Range('10.66.66.0/24'), vpnIpv4Range('10.66.66.128/25'))
        || vpnIpv4RangesOverlap(vpnIpv4Range('10.66.66.0/24'), vpnIpv4Range('10.66.67.0/24'))) {
        throw new RuntimeException('VPN collision validation failed.');
    }
    $state = [
        'listenPort' => 51820, 'ipv4Cidr' => '10.66.66.0/24', 'ipv6Cidr' => 'fd12:3456:789a:1::/64',
        'egressInterface' => 'eth0', 'ipv6Egress' => false, 'devices' => [], 'dns' => ['1.1.1.1'],
        'endpoint' => 'vpn.example.test', 'serverPublicKey' => str_repeat('A', 43) . '=',
    ];
    $server = vpnServerConfig($state);
    $firewall = vpnNftRules($state);
    $state['ipv6Egress'] = true;
    $dualStackFirewall = vpnNftRules($state);
    $client = vpnClientConfig($state, [
        'ipv4' => '10.66.66.2', 'ipv6' => 'fd12:3456:789a:1::2',
        'presharedKey' => str_repeat('B', 43) . '=',
    ], str_repeat('C', 43) . '=');
    if (!str_contains($server, PANELAVO_VPN_MARKER)
        || !str_contains($server, 'PostUp = wg set %i private-key')
        || str_contains($server, 'PreUp = wg set %i private-key')
        || !str_contains($firewall, 'panelavo_wireguard_filter')
        || !str_contains($firewall, PANELAVO_VPN_MARKER)
        || str_contains($firewall, 'panelavo_wireguard_nat6')
        || !str_contains($dualStackFirewall, 'panelavo_wireguard_nat6')
        || !str_contains($firewall, 'iifname "pnlwg0" drop')
        || !str_contains($client, 'AllowedIPs = 0.0.0.0/0, ::/0')) {
        throw new RuntimeException('VPN rendering validation failed.');
    }
    $allocationState = ['devices' => [['ipv4' => '10.66.66.2'], ['ipv4' => '10.66.66.4']]];
    if (vpnNextAddress($allocationState) !== 3) throw new RuntimeException('VPN address allocation failed.');
    try {
        vpnCommand(['/bin/true', "hostile\0argument"]);
        throw new RuntimeException('VPN hostile argument validation failed.');
    } catch (VpnOperationException $error) {
        if ($error->brokerCode !== 'INVALID_REQUEST') throw $error;
    }
    echo "Panelavo VPN self-test passed.\n";
    exit(0);
}

function brokerDirectWrapperDenied(): bool
{
    $callerUid = (int) getenv('PANELAVO_CALLER_UID');
    $account = $callerUid > 0 && function_exists('posix_getpwuid') ? posix_getpwuid($callerUid) : false;
    $username = is_array($account) ? (string) ($account['name'] ?? '') : '';
    if (!preg_match('/^[a-z_][a-z0-9_-]{0,31}$/', $username)) return false;
    $result = resourceCommand([
        '/usr/bin/sudo', '-n', '-u', $username, '--',
        '/usr/bin/sudo', '-n', '-l', '/usr/bin/clpctlWrapper',
    ], 5);
    return $result['code'] !== 0;
}

/**
 * The installed bridge and its folder, checked as the sudo wrapper checks them:
 * root-owned, not writable by group or others, no links. Returns an identity
 * that changes when a new bridge is installed, or null when either is invalid.
 */
function brokerInstallationIdentity(string $bridge): ?string
{
    clearstatcache();
    $folder = @lstat(dirname($bridge));
    $file = @lstat($bridge);
    if (!is_array($folder) || !is_array($file)
        || ($folder['mode'] & 0170000) !== 0040000 || (int) $folder['uid'] !== 0 || (int) $folder['gid'] !== 0
        || !in_array($folder['mode'] & 07777, [0755, 0555], true)
        || ($file['mode'] & 0170000) !== 0100000 || (int) $file['uid'] !== 0 || (int) $file['gid'] !== 0
        || !in_array($file['mode'] & 07777, [0644, 0444], true)) return null;
    return implode(':', [$file['dev'], $file['ino'], $file['size'], $file['mtime'], $file['ctime']]);
}

/**
 * Long-lived broker (panelavo-broker.service). Boots CloudPanel once, then
 * forks one worker per connection, so every request starts from the same
 * freshly booted state and nothing carries over between requests. Only root
 * and the panel user can open its socket: the callers the sudo rule admits.
 * It stops (and systemd starts it again) when the bridge or CloudPanel changes.
 * Returns only in a worker, with the raw request and the booted kernel, for
 * the normal broker path; the parent never returns.
 */
function runBrokerDaemon(): array
{
    if (!function_exists('pcntl_fork') || !function_exists('posix_geteuid') || posix_geteuid() !== 0
        || getenv('PANELAVO_BROKER') !== '1' || __FILE__ !== PANELAVO_BROKER_INSTALLED_PATH) exit(77);
    $identity = brokerInstallationIdentity(PANELAVO_BROKER_INSTALLED_PATH);
    $user = (string) getenv('PANELAVO_PANEL_USER');
    $account = preg_match('/^[a-z_][a-z0-9_-]{0,31}$/', $user) === 1 ? posix_getpwnam($user) : false;
    if ($identity === null || !is_array($account) || (int) $account['uid'] < 1) exit(78);
    // The sudo wrapper passes its caller's identity; here it is the panel user.
    putenv('PANELAVO_CALLER_UID=' . (int) $account['uid']);
    putenv('PANELAVO_CALLER_GID=' . (int) $account['gid']);
    require CLOUDPANEL_ROOT . '/vendor/autoload.php';
    (new Dotenv())->bootEnv(CLOUDPANEL_ROOT . '/.env');
    $kernel = new Kernel($_SERVER['APP_ENV'] ?? 'prod', false);
    $kernel->boot();
    $doctrine = $kernel->getContainer()->get('doctrine');
    try {
        $doctrine->getManager()->getMetadataFactory()->getAllMetadata();
    } catch (Throwable) {
        // Workers then load entity metadata on demand.
    }
    // Workers open their own database connections: never share one across fork().
    foreach ($doctrine->getConnections() as $connection) $connection->close();
    $setfacl = findSiteTool('/root', 'setfacl', true);
    $server = $setfacl === null ? null
        : brokerDaemonListen(PANELAVO_BROKER_SOCKET, [$setfacl, '-m', 'u:' . (int) $account['uid'] . ':rw']);
    if ($server === null) exit(71);
    // Restart after a CloudPanel update too, so workers never mix the loaded
    // code with newly installed files.
    $cloudPanel = static function (): string {
        $stat = @stat(CLOUDPANEL_ROOT . '/vendor/composer/installed.json');
        return is_array($stat) ? implode(':', [$stat['ino'], $stat['size'], $stat['mtime']]) : '-';
    };
    $cloudPanelVersion = $cloudPanel();
    return brokerDaemonServe($server, PANELAVO_BROKER_SOCKET, PANELAVO_BROKER_WORKERS,
        static fn(): bool => brokerInstallationIdentity(PANELAVO_BROKER_INSTALLED_PATH) === $identity
            && $cloudPanel() === $cloudPanelVersion, $kernel);
}

/**
 * Listens on a socket created private to its owner (mode 0600) in a folder
 * that owner holds and nobody else can write, then runs $grant (an ACL
 * command) on it.
 */
function brokerDaemonListen(string $socket, ?array $grant)
{
    $folder = @lstat(dirname($socket));
    if (!is_array($folder) || ($folder['mode'] & 0170000) !== 0040000 || (int) $folder['uid'] !== posix_geteuid()
        || ($folder['mode'] & 0022) !== 0) return null;
    if (file_exists($socket) || is_link($socket)) @unlink($socket);
    $previous = umask(0177);
    $server = @stream_socket_server('unix://' . $socket, $errorCode, $errorMessage);
    umask($previous);
    if ($server === false) return null;
    if ($grant !== null && resourceCommand(array_merge($grant, [$socket]), 5)['code'] !== 0) {
        fclose($server);
        @unlink($socket);
        return null;
    }
    return $server;
}

/**
 * Accepts connections and forks a worker for each, at most $limit at a time.
 * Returns in a worker: [request, kernel]. The parent stops on SIGTERM, SIGINT
 * or SIGHUP, or once $current() reports a new installation, then removes its
 * socket and exits; running workers finish their requests.
 */
function brokerDaemonServe($server, string $socket, int $limit, callable $current, $kernel): array
{
    $stop = false;
    foreach ([SIGTERM, SIGINT, SIGHUP] as $signal) {
        pcntl_signal($signal, static function () use (&$stop): void { $stop = true; });
    }
    $listening = @stat($socket);
    $workers = [];
    while (true) {
        pcntl_signal_dispatch();
        while (($pid = pcntl_waitpid(-1, $status, WNOHANG)) > 0) unset($workers[$pid]);
        if ($stop || !$current()) break;
        if (count($workers) >= $limit) {
            usleep(20000);
            continue;
        }
        $connection = @stream_socket_accept($server, 1.0);
        if ($connection === false) continue;
        $pid = pcntl_fork();
        if ($pid === 0) return brokerDaemonWorker($server, $connection, $kernel);
        fclose($connection);
        if ($pid > 0) $workers[$pid] = true;
    }
    fclose($server);
    $now = @stat($socket);
    if (is_array($listening) && is_array($now) && $now['ino'] === $listening['ino']) @unlink($socket);
    exit(0);
}

/** A forked worker: reads its request and sends everything it prints to the connection. */
function brokerDaemonWorker($server, $connection, $kernel): array
{
    fclose($server);
    foreach ([SIGTERM, SIGINT, SIGHUP] as $signal) pcntl_signal($signal, SIG_DFL);
    // A worker holds a slot until it exits: end one that runs too long.
    pcntl_alarm(PANELAVO_BROKER_WORKER_SECONDS);
    // Workers must not share the parent's random state.
    mt_srand(random_int(0, PHP_INT_MAX));
    stream_set_timeout($connection, PANELAVO_BROKER_READ_SECONDS);
    $request = '';
    while (strlen($request) <= PANELAVO_BROKER_MAX_INPUT_BYTES && !feof($connection)) {
        $chunk = fread($connection, 1048576);
        if (!is_string($chunk) || ($chunk === '' && (stream_get_meta_data($connection)['timed_out'] ?? false))) break;
        $request .= $chunk;
    }
    define('PANELAVO_BROKER_WORKER', true);
    ob_start(static function (string $buffer) use ($connection): string {
        while ($buffer !== '') {
            $written = @fwrite($connection, $buffer);
            if (!is_int($written) || $written < 1) break;
            $buffer = substr($buffer, $written);
        }
        return '';
    }, 65536);
    return [$request, $kernel];
}

/** Runs the long-lived broker loop on a private temporary socket. */
function runBrokerDaemonSelfTest(): never
{
    if (!function_exists('pcntl_fork') || !function_exists('posix_kill')) {
        echo "Long-lived broker self-test skipped: pcntl and posix are not available.\n";
        exit(0);
    }
    pcntl_alarm(60);
    $folder = sys_get_temp_dir() . '/panelavo-broker-test-' . bin2hex(random_bytes(6));
    $socket = $folder . '/broker.sock';
    $flag = $folder . '/installed';
    // A daemon left behind exits within a second once this process is gone.
    $fail = static function (string $step) use ($folder, $socket, $flag): never {
        @unlink($socket);
        @unlink($flag);
        @rmdir($folder);
        fwrite(STDERR, 'Long-lived broker self-test failed: ' . $step . PHP_EOL);
        exit(1);
    };
    if (!@mkdir($folder, 0700)) $fail('temporary folder');
    $start = static function () use ($socket, $flag, $fail): int {
        $server = brokerDaemonListen($socket, null);
        if ($server === null || (fileperms($socket) & 0777) !== 0600) $fail('listen');
        $tester = getmypid();
        $daemon = pcntl_fork();
        if ($daemon === -1) $fail('fork');
        if ($daemon === 0) {
            [$request] = brokerDaemonServe($server, $socket, 2,
                static fn(): bool => !file_exists($flag) && posix_getppid() === $tester, null);
            // A worker: answer as the broker path would.
            $input = json_decode((string) $request, true);
            if (!is_array($input)) respond(['ok' => false, 'code' => 'INVALID_REQUEST'], 2);
            usleep((int) ($input['sleepMs'] ?? 0) * 1000);
            respond(['ok' => true, 'data' => ['echo' => $input['echo'] ?? null, 'pid' => getmypid()]], (int) ($input['status'] ?? 0));
        }
        fclose($server);
        return $daemon;
    };
    $send = static function (string $payload) use ($socket, $fail) {
        $client = @stream_socket_client('unix://' . $socket, $errorCode, $errorMessage, 5);
        if ($client === false) $fail('connect');
        stream_set_timeout($client, 20);
        fwrite($client, $payload);
        stream_socket_shutdown($client, STREAM_SHUT_WR);
        return $client;
    };
    $reply = static function ($client) use ($fail): array {
        $output = (string) stream_get_contents($client);
        fclose($client);
        if (preg_match('/\A(\{.*\})\nPANELAVO_EXIT (\d+)\n\z/s', $output, $match) !== 1) $fail('reply framing');
        return [json_decode($match[1], true), (int) $match[2]];
    };
    $daemon = $start();
    [$value, $status] = $reply($send('{"echo":"hello"}'));
    if ($status !== 0 || ($value['data']['echo'] ?? null) !== 'hello') $fail('plain request');
    [$value, $status] = $reply($send('{"status":2}'));
    if ($status !== 2 || ($value['ok'] ?? null) !== true) $fail('exit status');
    [$value, $status] = $reply($send('not json'));
    if ($status !== 2 || ($value['code'] ?? null) !== 'INVALID_REQUEST') $fail('invalid request');
    $large = str_repeat('panelavo', 40000);
    [$value, $status] = $reply($send((string) json_encode(['echo' => $large])));
    if ($status !== 0 || ($value['data']['echo'] ?? null) !== $large) $fail('large reply');
    // Three slow requests on two workers: the third waits for a free worker.
    $began = microtime(true);
    $clients = [];
    for ($index = 0; $index < 3; $index++) $clients[] = $send('{"sleepMs":300}');
    $pids = [];
    foreach ($clients as $client) {
        [$value, $status] = $reply($client);
        if ($status !== 0) $fail('concurrent request');
        $pids[] = $value['data']['pid'] ?? 0;
    }
    if (count(array_unique($pids)) !== 3 || microtime(true) - $began < 0.55) $fail('worker limit');
    // A new installation stops the daemon, which removes its socket.
    touch($flag);
    pcntl_waitpid($daemon, $exit);
    if (!pcntl_wifexited($exit) || pcntl_wexitstatus($exit) !== 0 || file_exists($socket)) $fail('stop on a new installation');
    unlink($flag);
    $daemon = $start();
    // One answered request shows the daemon is serving, with its handlers set.
    [$value] = $reply($send('{"echo":"ready"}'));
    if (($value['data']['echo'] ?? null) !== 'ready') $fail('restart');
    posix_kill($daemon, SIGTERM);
    pcntl_waitpid($daemon, $exit);
    if (!pcntl_wifexited($exit) || pcntl_wexitstatus($exit) !== 0 || file_exists($socket)) $fail('stop on SIGTERM');
    rmdir($folder);
    echo "Long-lived broker self-test passed.\n";
    exit(0);
}

// Fixed root-only systemd lifecycle hook. Never accepts a command or host path.
if (($argv[1] ?? '') === '--vpn-docker-firewall') {
    if (!function_exists('posix_geteuid') || posix_geteuid() !== 0 || count($argv) !== 3
        || !in_array($argv[2], ['start', 'stop'], true)) exit(77);
    $state = vpnLoadState();
    if (!$state || ($state['firewallMode'] ?? '') !== 'docker') exit(78);
    vpnAssertOwnedInstallation($state);
    exit(vpnDockerForwarding($state, $argv[2]) ? 0 : 1);
}
// Moving a website: the SSH gate, the detached worker, the timer and the
// helpers inside a website's own namespace. Each checks its arguments itself.
if (str_starts_with($argv[1] ?? '', '--site-move-') || ($argv[1] ?? '') === '--self-test-site-move') {
    loadSiteMoves();
    moveMain($argv);
}
if (($argv[1] ?? '') === '--self-test-ports') runComposePortSelfTest();
if (($argv[1] ?? '') === '--self-test-scaffold') runFreshSiteScaffoldSelfTest();
if (($argv[1] ?? '') === '--self-test-git') runGitBrokerSelfTest((string) ($argv[2] ?? ''));
if (($argv[1] ?? '') === '--self-test-env') runEnvSelfTest();
if (($argv[1] ?? '') === '--self-test-logs') runSiteLogsSelfTest();
if (($argv[1] ?? '') === '--self-test-cron') runCronSelfTest();
if (($argv[1] ?? '') === '--self-test-dump-signing') runDumpSigningSelfTest();
if (($argv[1] ?? '') === '--self-test-rootless') runRootlessSelfTest();
if (($argv[1] ?? '') === '--self-test-datastore') runDatastoreSelfTest();
if (($argv[1] ?? '') === '--self-test-backups') runBackupSelfTest();
if (($argv[1] ?? '') === '--self-test-endpoints') runEndpointSelfTest();
if (($argv[1] ?? '') === '--self-test-vpn') runVpnSelfTest();
if (($argv[1] ?? '') === '--self-test-account-ssh') runAccountSshSelfTest();
if (($argv[1] ?? '') === '--self-test-operations') runDurableOperationSelfTest();
if (($argv[1] ?? '') === '--self-test-daemon') runBrokerDaemonSelfTest();
if (($argv[1] ?? '') === '--self-test-php-port') {
    foreach ([[[19001, 19000], 19002], [[20000, 20001], 20002], [[], null], [[65535], null], [['20000'], null]] as [$ports, $expected]) {
        if (nextPhpCreationPort($ports) !== $expected) throw new RuntimeException('PHP port allocation self-test failed.');
    }
    echo "PHP port allocation self-test passed.\n";
    exit(0);
}

// The long-lived broker returns here only in a forked worker, with its request.
[$brokerWorkerRequest, $brokerWorkerKernel] = ($argv[1] ?? '') === '--daemon' ? runBrokerDaemon() : [null, null];

try {
    $encodedInput = $brokerWorkerRequest ?? stream_get_contents(STDIN, PANELAVO_BROKER_MAX_INPUT_BYTES + 1);
    if (!is_string($encodedInput) || strlen($encodedInput) > PANELAVO_BROKER_MAX_INPUT_BYTES) {
        respond(['ok' => false, 'code' => 'INVALID_REQUEST'], 2);
    }
    $input = json_decode($encodedInput, true, 16, JSON_THROW_ON_ERROR);
    if (!is_array($input)
        || ($input['protocolVersion'] ?? null) !== PANELAVO_BROKER_PROTOCOL_VERSION
        || getenv('PANELAVO_BROKER') !== '1') {
        respond(['ok' => false, 'code' => 'BROKER_PROTOCOL_MISMATCH'], 2);
    }
    $effectiveUid = function_exists('posix_geteuid') ? posix_geteuid() : getmyuid();
    if ($effectiveUid !== 0) respond(['ok' => false, 'code' => 'BROKER_INTEGRITY_FAILED'], 2);
    if (($input['action'] ?? '') === 'broker-health') {
        $state = databaseGatewayState();
        respond(['ok' => true, 'data' => [
            'broker' => 'panelavo',
            'protocolVersion' => PANELAVO_BROKER_PROTOCOL_VERSION,
            'privileged' => true,
            'longLived' => defined('PANELAVO_BROKER_WORKER'),
            'directClpctlDenied' => brokerDirectWrapperDenied(),
            'cloudPanelAvailable' => is_readable(CLOUDPANEL_ROOT . '/vendor/autoload.php')
                && is_executable('/usr/bin/clpctl'),
            'databaseGatewayReady' => databaseGatewayReady($state) && databaseGatewayServiceReady(),
            'cloudSshAvailable' => is_dir(dirname(PANELAVO_CLOUD_SSH_KEYS))
                && is_executable(PANELAVO_CLOUD_SSH_GATE)
                && is_file('/etc/ssh/ssh_host_ed25519_key.pub'),
        ]]);
    }
} catch (Throwable) {
    respond(['ok' => false, 'code' => 'INVALID_REQUEST'], 2);
}

if ($brokerWorkerKernel === null) {
    require CLOUDPANEL_ROOT . '/vendor/autoload.php';
    (new Dotenv())->bootEnv(CLOUDPANEL_ROOT . '/.env');
}

try {
    // A long-lived broker worker reuses the kernel booted before fork().
    $kernel = $brokerWorkerKernel ?? new Kernel($_SERVER['APP_ENV'] ?? 'prod', false);
    $kernel->boot();
    $manager = $kernel->getContainer()->get('doctrine')->getManager();
    if (($input['action'] ?? '') === 'backup-staging') {
        respond(['ok' => true, 'data' => ['directory' => backupStagingDirectory()]]);
    }
    if (in_array(($input['action'] ?? ''), ['stage-backup', 'import-backup-bundle'], true)) {
        $domain = brokerDomainValue($input['domain'] ?? null);
        $site = $manager->getRepository(Site::class)->findOneBy(['domainName' => $domain]);
        if (!$site instanceof Site) respond(['ok' => false, 'code' => 'SITE_NOT_FOUND']);
        refuseWhileMoving($domain);
        ensureSiteProjectAccess($site);
        $lock = @fopen(panelavoRuntimeDir() . '/panelavo-operations-' . $site->getUser() . '.lock', 'c');
        if (!$lock || !flock($lock, LOCK_EX | LOCK_NB)) respond(['ok' => false, 'code' => 'OPERATION_BUSY']);
        $id = (string) ($input['id'] ?? '');
        if (($input['action'] ?? '') === 'stage-backup') {
            respond(['ok' => true, 'data' => stageBackupBundle($site, $id)]);
        }
        importBackupBundle($site, $id, (string) ($input['path'] ?? ''));
        respond(['ok' => true, 'data' => ['backupId' => $id]]);
    }
    if (($input['action'] ?? '') === 'scheduled-backup') {
        $domain = brokerDomainValue($input['domain'] ?? null);
        $site = $manager->getRepository(Site::class)->findOneBy(['domainName' => $domain]);
        if (!$site instanceof Site) respond(['ok' => false, 'code' => 'SITE_NOT_FOUND']);
        $retention = $input['retention'] ?? null;
        if (!is_int($retention) || $retention < 1 || $retention > 100) invalidBrokerRequest();
        $slot = (string) ($input['slot'] ?? '');
        if (preg_match('/^\d{4}-\d{2}-\d{2}(?:-w[0-6])?$/', $slot) !== 1) invalidBrokerRequest();
        refuseWhileMoving($domain);
        ensureSiteProjectAccess($site);
        $lock = @fopen(panelavoRuntimeDir() . '/panelavo-operations-' . $site->getUser() . '.lock', 'c');
        if (!$lock || !flock($lock, LOCK_EX | LOCK_NB)) respond(['ok' => false, 'code' => 'OPERATION_BUSY']);
        $note = 'Scheduled backup ' . $slot;
        $existing = reusableScheduledBackup(
            backupSnapshots($site),
            $note,
            'htdocs/' . configuredSiteRootDirectory($site),
            siteDatabaseNames($site),
            static fn(string $snapshot, array $manifest): array => validateBackupPayloads($site, $snapshot, $manifest),
        );
        if ($existing !== null) respond(['ok' => true, 'data' => [
            'backupId' => $existing,
            'reused' => true,
        ]]);
        $section = createBackup($site, [
            'files' => true,
            'retention' => $retention,
            'note' => $note,
        ]);
        respond(['ok' => true, 'data' => [
            'backupId' => $section['createdBackupId'] ?? null,
            'reused' => false,
        ]]);
    }
    if (($input['action'] ?? '') === 'database-gateway-reconcile') {
        respond(['ok' => true, 'data' => reconcileDatabaseGateway($manager)]);
    }
    if (($input['action'] ?? '') === 'database-gateway-ca') {
        $state = databaseGatewayState();
        $certificate = @file_get_contents(PANELAVO_DATABASE_GATEWAY_ROOT . '/proxysql/proxysql-ca.pem');
        if (!is_string($certificate) || !str_contains($certificate, 'BEGIN CERTIFICATE')) {
            respond(['ok' => false, 'code' => 'SITE_NOT_FOUND']);
        }
        respond(['ok' => true, 'data' => [
            'certificate' => $certificate,
            'tlsTrust' => (string) ($state['tlsTrust'] ?? 'panelavo-ca'),
            'suffix' => (string) ($state['suffix'] ?? ''),
        ]]);
    }
    if (($input['action'] ?? '') === 'storage-hygiene') {
        respond(['ok' => true, 'data' => runStorageHygiene($manager)]);
    }
    if (($input['action'] ?? '') === 'host-maintenance') {
        respond(['ok' => true, 'data' => hostMaintenanceStatus(true)]);
    }
    if (($input['action'] ?? '') === 'site-move-background') {
        loadSiteMoves();
        $GLOBALS['panelavoMoveManager'] = $manager;
        try {
            $answer = moveBackgroundAction($input);
        } catch (MoveProblem $error) {
            respond(['ok' => false, 'code' => $error->brokerCode, 'message' => $error->getMessage()]);
        }
        respond(['ok' => true, 'data' => $answer]);
    }
    $user = $manager->getRepository(User::class)->findOneBy([
        'userName' => strtolower(trim((string) ($input['username'] ?? ''))),
    ]);

    if (!$user instanceof User || !$user->getStatus()) {
        respond(['ok' => false, 'code' => 'INVALID_CREDENTIALS']);
    }

    $durableActions = ['manage-section', 'site-release', 'site-recovery', 'site-datastore'];
    if (in_array((string) ($input['action'] ?? ''), $durableActions, true) && array_key_exists('operationId', $input)) {
        $durableSite = requireSiteWriter($manager, $user, brokerDomainValue($input['domain'] ?? null), !empty($input['panelAdmin']));
        startDurableOperation($durableSite, $user, strtolower((string) $input['operationId']), durableOperationDigest($input));
    }

    switch ($input['action'] ?? '') {
        case 'site-move':
            loadSiteMoves();
            $GLOBALS['panelavoMoveManager'] = $manager;
            try {
                $answer = moveAdminAction($manager, $user, $input);
            } catch (MoveProblem $error) {
                respond(['ok' => false, 'code' => $error->brokerCode, 'message' => $error->getMessage()]);
            }
            respond(['ok' => true, 'data' => $answer]);

        case 'operation-status':
            $site = requireSiteWriter($manager, $user, brokerDomainValue($input['domain'] ?? null), !empty($input['panelAdmin']), true);
            if (array_key_exists('expectedSiteId', $input) && !hash_equals((string) $site->getId(), (string) $input['expectedSiteId'])) invalidBrokerRequest();
            respond(['ok' => true, 'data' => durableOperationStatus($site, $user, strtolower((string) ($input['operationId'] ?? '')))]);

        case 'login':
            if (!password_verify((string) ($input['password'] ?? ''), $user->getPassword())) {
                respond(['ok' => false, 'code' => 'INVALID_CREDENTIALS']);
            }
            respond(['ok' => true, 'user' => publicUser($user)]);

        case 'mfa':
            $valid = $user->hasMfaEnabled()
                && (new MfaAuthenticator())->verifyCode(
                    $user->getMfaSecret(),
                    (string) ($input['code'] ?? '')
                );
            respond(['ok' => $valid, 'code' => $valid ? null : 'INVALID_TWO_FACTOR_CODE', 'user' => publicUser($user)]);

        case 'manage-mfa':
            if (!method_exists($user, 'setMfaSecret')) {
                respond(['ok' => false, 'code' => 'INVALID_REQUEST', 'message' => 'This CloudPanel release does not support MFA changes.']);
            }
            $operation = $input['operation'] ?? [];
            $mfaAction = (string) ($operation['action'] ?? '');
            $code = preg_replace('/\s+/', '', (string) ($operation['code'] ?? ''));
            if (preg_match('/^[0-9]{6}$/', $code) !== 1) respond(['ok' => false, 'code' => 'INVALID_TWO_FACTOR_CODE']);
            $authenticator = new MfaAuthenticator();
            if ($mfaAction === 'enable') {
                if ($user->hasMfaEnabled()) respond(['ok' => false, 'code' => 'INVALID_REQUEST', 'message' => 'Two-factor authentication is already enabled.']);
                $secret = strtoupper((string) ($operation['secret'] ?? ''));
                if (preg_match('/^[A-Z2-7]{32}$/', $secret) !== 1 || !$authenticator->verifyCode($secret, $code)) {
                    respond(['ok' => false, 'code' => 'INVALID_TWO_FACTOR_CODE']);
                }
                $user->setMfaSecret($secret);
            } elseif ($mfaAction === 'disable') {
                if (!$user->hasMfaEnabled() || !$authenticator->verifyCode($user->getMfaSecret(), $code)) {
                    respond(['ok' => false, 'code' => 'INVALID_TWO_FACTOR_CODE']);
                }
                $user->setMfaSecret(null);
            } else {
                respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
            }
            $manager->flush();
            respond(['ok' => true, 'user' => publicUser($user)]);

        case 'user':
            respond(['ok' => true, 'user' => publicUser($user)]);

        case 'sites':
            $sites = in_array($user->getRole(), [User::ROLE_ADMIN, User::ROLE_SITE_MANAGER], true)
                ? $manager->getRepository(Site::class)->findBy([], ['domainName' => 'ASC'])
                : $user->getSites()->toArray();
            respond(['ok' => true, 'sites' => array_map('publicSite', $sites)]);

        // One website the user may open, with the same authority as 'sites':
        // authorizing a single-site request no longer loads every website and
        // its settings. A site the user cannot see answers like a missing one.
        case 'site':
            $domain = strtolower(trim((string) ($input['domain'] ?? '')));
            if ($domain === '' || strlen($domain) > 253) respond(['ok' => true, 'site' => null]);
            $found = null;
            if (in_array($user->getRole(), [User::ROLE_ADMIN, User::ROLE_SITE_MANAGER], true)) {
                $found = $manager->getRepository(Site::class)->findOneBy(['domainName' => $domain]);
            } else {
                foreach ($user->getSites() as $assigned) {
                    if (strtolower((string) $assigned->getDomainName()) === $domain) { $found = $assigned; break; }
                }
            }
            respond(['ok' => true, 'site' => $found instanceof Site ? publicSite($found) : null]);

        case 'users':
            if ($user->getRole() !== User::ROLE_ADMIN) respond(['ok' => false, 'code' => 'FORBIDDEN']);
            respond(['ok' => true, 'data' => ['users' => array_map('publicUser', $manager->getRepository(User::class)->findBy([], ['userName' => 'ASC']))]]);

        case 'manage-user':
            if ($user->getRole() !== User::ROLE_ADMIN) respond(['ok' => false, 'code' => 'FORBIDDEN']);
            $operation = $input['operation'] ?? [];
            $target = $manager->getRepository(User::class)->findOneBy(['userName' => strtolower(trim((string) ($operation['username'] ?? '')))]);
            if (!$target instanceof User) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
            $role = str_replace('-', '_', strtoupper((string) ($operation['role'] ?? 'user')));
            $role = 'ROLE_' . preg_replace('/^ROLE_/', '', $role);
            if (!in_array($role, [User::ROLE_ADMIN, User::ROLE_SITE_MANAGER, User::ROLE_USER], true)) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
            $target->setRole($role); $target->setStatus((bool) ($operation['status'] ?? true));
            if ($target->getId() === $user->getId() && !$target->getStatus()) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
            $target->removeSites();
            if ($role === User::ROLE_USER) foreach (($operation['sites'] ?? []) as $domain) { $assigned = $manager->getRepository(Site::class)->findOneBy(['domainName' => (string) $domain]); if ($assigned) $target->addSite($assigned); }
            $manager->flush(); respond(['ok' => true]);

        case 'clpctl-user-add':
            if ($user->getRole() !== User::ROLE_ADMIN) respond(['ok' => false, 'code' => 'FORBIDDEN']);
            $targetUsername = strtolower(brokerString($input, 'targetUsername', 2, 64, '/^[A-Za-z0-9._-]+$/'));
            $email = brokerString($input, 'email', 3, 254);
            if (!filter_var($email, FILTER_VALIDATE_EMAIL)) invalidBrokerRequest();
            $firstName = brokerString($input, 'firstName', 0, 64);
            $lastName = brokerString($input, 'lastName', 0, 64);
            if (preg_match('/[\x00-\x1f\x7f]/', $firstName . $lastName)) invalidBrokerRequest();
            $password = brokerPassword($input['password'] ?? null);
            $role = $input['role'] ?? null;
            if (!is_string($role) || !in_array($role, ['admin', 'site-manager', 'user'], true)) invalidBrokerRequest();
            $timezone = brokerString($input, 'timezone', 1, 64, '/^[A-Za-z0-9_+\/-]+$/');
            $sites = $input['sites'] ?? null;
            if (!is_array($sites) || count($sites) > 100) invalidBrokerRequest();
            $siteDomains = [];
            foreach ($sites as $domain) $siteDomains[] = brokerDomainValue($domain);
            if ($role === 'user' && !$siteDomains) invalidBrokerRequest();
            // Command lines are readable by every local user, so clpctl gets a
            // random throwaway password and the real one is stored afterwards.
            $addResult = runClpctl([
                'user:add',
                '--userName=' . $targetUsername,
                '--email=' . $email,
                '--firstName=' . $firstName,
                '--lastName=' . $lastName,
                '--password=' . strongRandomPassword(),
                '--role=' . $role,
                '--sites=' . implode(',', array_values(array_unique($siteDomains))),
                '--timezone=' . $timezone,
                '--status=1',
            ]);
            if ($addResult['code'] !== 0) finishClpctl($addResult);
            setPanelUserPassword($manager, $targetUsername, $password);
            finishClpctl($addResult);

        case 'clpctl-user-reset-password':
            $targetUsername = strtolower(brokerString($input, 'targetUsername', 2, 64, '/^[A-Za-z0-9._-]+$/'));
            $selfService = ($input['selfService'] ?? false) === true;
            if ($user->getRole() !== User::ROLE_ADMIN
                && !($selfService && strtolower((string) $user->getUserName()) === $targetUsername)) {
                respond(['ok' => false, 'code' => 'FORBIDDEN']);
            }
            setPanelUserPassword($manager, $targetUsername, brokerPassword($input['password'] ?? null));
            respond(['ok' => true]);

        case 'clpctl-user-delete':
            if ($user->getRole() !== User::ROLE_ADMIN) respond(['ok' => false, 'code' => 'FORBIDDEN']);
            $targetUsername = strtolower(brokerString($input, 'targetUsername', 2, 64, '/^[A-Za-z0-9._-]+$/'));
            if (strtolower((string) $user->getUserName()) === $targetUsername) invalidBrokerRequest();
            finishClpctl(runClpctl(['user:delete', '--userName=' . $targetUsername, '--force']));

        case 'clpctl-vhost-templates':
            $templateResult = runClpctl(['vhost-templates:list'], 30);
            if ($templateResult['code'] !== 0) finishClpctl($templateResult);
            $templates = [];
            foreach (preg_split('/\R/', (string) $templateResult['stdout']) ?: [] as $line) {
                if (!preg_match('/^\|/', $line) || preg_match('/Name\s+\|/', $line)) continue;
                $name = trim((string) (explode('|', $line)[1] ?? ''));
                if ($name !== '' && preg_match('/^[A-Za-z0-9 ._-]{1,100}$/', $name)) $templates[] = $name;
            }
            respond(['ok' => true, 'data' => [
                'templates' => array_values(array_unique($templates)),
                'reservedPorts' => hostReservedPorts($manager),
            ]]);

        case 'clpctl-site-create':
            $panelAdmin = ($input['panelAdmin'] ?? false) === true;
            if (!in_array($user->getRole(), [User::ROLE_ADMIN, User::ROLE_SITE_MANAGER], true) && !$panelAdmin) {
                respond(['ok' => false, 'code' => 'FORBIDDEN']);
            }
            $creationLock = fopen(panelavoRuntimeDir() . '/panelavo-site-create.lock', 'c');
            if (!$creationLock || !flock($creationLock, LOCK_EX | LOCK_NB)) {
                respond(['ok' => false, 'code' => 'OPERATION_BUSY']);
            }
            $siteInput = $input['site'] ?? null;
            if (!is_array($siteInput)) invalidBrokerRequest();
            $type = $siteInput['type'] ?? null;
            if (!is_string($type) || !in_array($type, ['php', 'nodejs', 'static', 'python', 'reverse-proxy'], true)) {
                invalidBrokerRequest();
            }
            $allowedKeys = ['type', 'domain', 'siteUser', 'siteUserPassword'];
            $allowedKeys = array_merge($allowedKeys, match ($type) {
                'php' => ['phpVersion', 'vhostTemplate'],
                'nodejs' => ['nodeVersion', 'appPort'],
                'python' => ['pythonVersion', 'appPort'],
                'reverse-proxy' => ['reverseProxyUrl'],
                default => [],
            });
            if (array_diff(array_keys($siteInput), $allowedKeys)) invalidBrokerRequest();
            $domain = brokerDomainValue($siteInput['domain'] ?? null);
            $siteUser = $siteInput['siteUser'] ?? null;
            if (!is_string($siteUser) || preg_match('/^[A-Za-z_][A-Za-z0-9._-]{1,63}$/', $siteUser) !== 1) invalidBrokerRequest();
            $requestedPort = requestedSitePort($siteInput);
            if ($requestedPort !== null && in_array($requestedPort, hostReservedPorts($manager), true)) {
                respond([
                    'ok' => false,
                    'code' => 'INVALID_REQUEST',
                    'message' => 'Application port ' . $requestedPort . ' is already reserved or listening on this server.',
                ]);
            }
            if ($type === 'php') {
                $phpVersion = brokerRuntimeValue($siteInput['phpVersion'] ?? null);
                $poolReader = new \App\Site\PhpFpm\PoolReader('/etc/php/' . $phpVersion . '/fpm/pool.d/');
                $phpPort = nextPhpCreationPort(array_map(static fn($pool) => $pool->getPort(), $poolReader->getPools()));
                if ($phpPort === null || in_array($phpPort, hostReservedPorts($manager), true)) {
                    respond(['ok' => false, 'code' => 'PHP_PORT_CONFLICT']);
                }
            }
            $args = [
                'site:add:' . $type,
                '--domainName=' . $domain,
                '--siteUser=' . $siteUser,
                // A throwaway on the command line; the real password is set
                // with chpasswd on standard input once the user exists.
                '--siteUserPassword=' . strongRandomPassword(),
            ];
            $siteUserPassword = brokerPassword($siteInput['siteUserPassword'] ?? null);
            if ($type === 'php') {
                $template = $siteInput['vhostTemplate'] ?? null;
                if (!is_string($template) || preg_match('/^[A-Za-z0-9 ._-]{1,100}$/', $template) !== 1) invalidBrokerRequest();
                $args[] = '--phpVersion=' . brokerRuntimeValue($siteInput['phpVersion'] ?? null);
                $args[] = '--vhostTemplate=' . $template;
            } elseif ($type === 'nodejs') {
                $args[] = '--nodejsVersion=' . brokerRuntimeValue($siteInput['nodeVersion'] ?? null);
                $args[] = '--appPort=' . brokerPortValue($siteInput['appPort'] ?? null);
            } elseif ($type === 'python') {
                $args[] = '--pythonVersion=' . brokerRuntimeValue($siteInput['pythonVersion'] ?? null);
                $args[] = '--appPort=' . brokerPortValue($siteInput['appPort'] ?? null);
            } elseif ($type === 'reverse-proxy') {
                $url = $siteInput['reverseProxyUrl'] ?? null;
                if (!is_string($url) || strlen($url) > 2048 || preg_match('/[\r\n\x00-\x1f\x7f]/', $url)) invalidBrokerRequest();
                $parts = parse_url($url);
                if (!is_array($parts)
                    || !in_array(strtolower((string) ($parts['scheme'] ?? '')), ['http', 'https'], true)
                    || empty($parts['host'])
                    || isset($parts['user'])
                    || isset($parts['pass'])) {
                    invalidBrokerRequest();
                }
                $args[] = '--reverseProxyUrl=' . $url;
            }
            $createResult = runClpctl($args);
            if ($createResult['code'] !== 0) finishClpctl($createResult);
            $createdSite = $manager->getRepository(Site::class)->findOneBy(['domainName' => $domain]);
            if (!$createdSite instanceof Site) {
                respond(['ok' => false, 'code' => 'CLPCTL_FAILED', 'message' => 'The created website record could not be loaded.']);
            }
            $passwordSet = setUnixPassword((string) $createdSite->getUser(), $siteUserPassword);
            captureFreshSiteScaffold($createdSite);
            respond(['ok' => true, 'site' => publicSite($createdSite)] + ($passwordSet ? [] : [
                'warning' => 'The website was created, but its site user password could not be set. Set a new one from SSH/FTP.',
            ]));

        case 'clpctl-site-delete':
            $domain = brokerDomainValue($input['domain'] ?? null);
            $site = requireSiteWriter($manager, $user, $domain, ($input['panelAdmin'] ?? false) === true, true);
            $moved = siteMoveMark($domain) !== null;
            if ($moved) {
                loadSiteMoves();
                $GLOBALS['panelavoMoveManager'] = $manager;
                try {
                    $moveLock = moveSourceDeleting($site);
                } catch (MoveProblem $error) {
                    respond(['ok' => false, 'code' => $error->brokerCode, 'message' => $error->getMessage()]);
                }
            }
            $gatewayState = databaseGatewayState();
            foreach ($site->getDatabases()->toArray() as $database) {
                $endpoint = $gatewayState['endpoints'][(string) $database->getId()] ?? null;
                if (is_array($endpoint)) revokeDatabaseGatewayEndpoint($manager, $database, $endpoint, $gatewayState);
            }
            cleanupRootlessDockerBeforeSiteDelete($site);
            $deleteResult = runClpctl(['site:delete', '--domainName=' . $domain, '--force']);
            if ($deleteResult['code'] !== 0) finishClpctl($deleteResult);
            $scaffoldPath = freshSiteScaffoldPath($site, false);
            if ($scaffoldPath) @unlink($scaffoldPath);
            $portBackupDirectory = portBackupDirectory($site, false);
            if ($portBackupDirectory && is_dir($portBackupDirectory)) deleteTree($portBackupDirectory);
            if ($moved) moveSourceForget($domain);
            finishClpctl($deleteResult);

        case 'clpctl-db-add':
            $domain = brokerDomainValue($input['domain'] ?? null);
            requireSiteWriter($manager, $user, $domain, ($input['panelAdmin'] ?? false) === true);
            $databaseName = brokerString($input, 'databaseName', 2, 50, '/^[A-Za-z][A-Za-z0-9-]+$/');
            $databaseUsername = brokerString($input, 'databaseUsername', 2, 50, '/^[A-Za-z][A-Za-z0-9-]+$/');
            $databasePassword = brokerPassword($input['password'] ?? null);
            $throwaway = strongRandomPassword();
            $dbResult = runClpctl([
                'db:add',
                '--domainName=' . $domain,
                '--databaseName=' . $databaseName,
                '--databaseUserName=' . $databaseUsername,
                '--databaseUserPassword=' . $throwaway,
            ]);
            if ($dbResult['code'] !== 0) finishClpctl($dbResult);
            // The real password never appears on a command line.
            $manager->clear();
            $createdDatabase = databaseGatewayDatabase(requireSiteWriter($manager, $user, $domain, ($input['panelAdmin'] ?? false) === true), $databaseName);
            $databaseAccount = null;
            foreach ($createdDatabase ? $createdDatabase->getUsers()->toArray() : [] as $candidate) {
                if ((string) $candidate->getUserName() === $databaseUsername) $databaseAccount = $candidate;
            }
            if (!$createdDatabase || !$databaseAccount) {
                respond(['ok' => false, 'code' => 'CLPCTL_FAILED', 'message' => 'The database was created, but its user could not be loaded to set the password. Rotate the password from Databases.']);
            }
            try {
                setDatabaseUserPassword($manager, $createdDatabase, $databaseAccount, $databasePassword, $throwaway);
            } catch (Throwable $error) {
                respond(['ok' => false, 'code' => 'CLPCTL_FAILED', 'message' => 'The database was created, but its password could not be set: ' . $error->getMessage() . ' Rotate the password from Databases.']);
            }
            finishClpctl($dbResult);

        case 'clpctl-db-delete':
            $domain = brokerDomainValue($input['domain'] ?? null);
            $site = requireSiteWriter($manager, $user, $domain, ($input['panelAdmin'] ?? false) === true);
            $databaseName = brokerString($input, 'databaseName', 2, 50, '/^[A-Za-z][A-Za-z0-9-]+$/');
            if (!in_array($databaseName, siteDatabaseNames($site), true)) respond(['ok' => false, 'code' => 'FORBIDDEN']);
            $database = databaseGatewayDatabase($site, $databaseName);
            $gatewayState = databaseGatewayState();
            $endpoint = $database ? ($gatewayState['endpoints'][(string) $database->getId()] ?? null) : null;
            if ($database && is_array($endpoint)) revokeDatabaseGatewayEndpoint($manager, $database, $endpoint, $gatewayState);
            finishClpctl(runClpctl(['db:delete', '--databaseName=' . $databaseName, '--force']));

        case 'database-tools':
            $site = requireSiteWriter($manager, $user, brokerDomainValue($input['domain'] ?? null), ($input['panelAdmin'] ?? false) === true);
            $operation = $input['operation'] ?? null;
            if (!is_array($operation) || count($operation) > 6) invalidBrokerRequest();
            try {
                $toolAction = (string) ($operation['action'] ?? '');
                if ($toolAction === 'rotate-password') respond(['ok' => true, 'data' => rotateDatabaseUserPassword($manager, $site, $operation)]);
                if ($toolAction === 'import') respond(['ok' => true, 'data' => importDatabaseDump($site, $operation)]);
            } catch (RuntimeException $error) {
                respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => $error->getMessage()]);
            }
            invalidBrokerRequest();

        case 'database-gateway':
            $domain = brokerDomainValue($input['domain'] ?? null);
            $site = requireSiteWriter($manager, $user, $domain, ($input['panelAdmin'] ?? false) === true);
            $operation = $input['operation'] ?? null;
            if (!is_array($operation) || count($operation) > 10) invalidBrokerRequest();
            try {
                respond(['ok' => true, 'data' => manageDatabaseGateway($manager, $site, $operation)]);
            } catch (RuntimeException $error) {
                respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => $error->getMessage()]);
            }

        case 'db-signon':
            // One-time phpMyAdmin sign-on: writes the database user's
            // credentials into an expiring, unguessable token file owned by
            // the database-manager site user, where that site's signon.php
            // consumes it exactly once. The credentials never reach the
            // browser — only the random token does. The manager domain comes
            // from the panel's server-side configuration (never the browser)
            // and must resolve to an existing CloudPanel site; everything
            // else (site user, home) is derived from that authoritative
            // record.
            $domain = brokerDomainValue($input['domain'] ?? null);
            $site = requireSiteWriter($manager, $user, $domain, ($input['panelAdmin'] ?? false) === true);
            $databaseName = brokerString($input, 'databaseName', 2, 50, '/^[A-Za-z][A-Za-z0-9-]+$/');
            $managerDomain = brokerDomainValue($input['managerDomain'] ?? null);
            $database = null;
            foreach ($site->getDatabases()->toArray() as $candidate) {
                if ((string) $candidate->getName() === $databaseName) { $database = $candidate; break; }
            }
            if (!$database) respond(['ok' => false, 'code' => 'FORBIDDEN']);
            $gatewayState = databaseGatewayState();
            $remoteUsername = (string) (($gatewayState['endpoints'][(string) $database->getId()]['username'] ?? ''));
            $databaseUser = null;
            foreach ($database->getUsers()->toArray() as $candidate) {
                if ((string) $candidate->getUserName() !== $remoteUsername) { $databaseUser = $candidate; break; }
            }
            if (!$databaseUser) respond(['ok' => false, 'code' => 'INVALID_REQUEST', 'message' => 'This database has no user to sign in with.']);
            $databasePassword = $databaseUser->getDecryptedPassword();
            if (!is_string($databasePassword) || $databasePassword === '') {
                respond(['ok' => false, 'code' => 'INVALID_REQUEST', 'message' => 'The database user credentials could not be read.']);
            }
            $managerSite = $manager->getRepository(Site::class)->findOneBy(['domainName' => $managerDomain]);
            if (!$managerSite instanceof Site) respond(['ok' => false, 'code' => 'INVALID_REQUEST', 'message' => 'The database manager site was not found.']);
            $managerUser = (string) $managerSite->getUser();
            $managerHome = '/home/' . $managerUser;
            if (!preg_match('/^[a-z_][a-z0-9_-]{0,31}$/', $managerUser) || !is_dir($managerHome)) {
                respond(['ok' => false, 'code' => 'INVALID_REQUEST', 'message' => 'The database manager site user is invalid.']);
            }
            $signonDir = $managerHome . '/.pma-signon';
            if (is_link($signonDir)) respond(['ok' => false, 'code' => 'BROKER_INTEGRITY_FAILED'], 1);
            $signonToken = bin2hex(random_bytes(32));
            $tokenPayload = json_encode([
                'user' => (string) $databaseUser->getUserName(),
                'password' => $databasePassword,
                'db' => $databaseName,
                'expires' => time() + 60,
            ]);
            // The manager site's user creates its sign-on folder, clears expired
            // tokens and writes the new one (passed on stdin), so root never
            // touches that home.
            $signonScript = 'umask(077); [$d, $f] = [$argv[1], $argv[1] . "/" . $argv[2] . ".json"];'
                . 'if (is_link($d) || (!is_dir($d) && !@mkdir($d, 0700))) exit(1);'
                . 'foreach (glob($d . "/*.json") ?: [] as $s) { if (is_link($s)) continue;'
                . ' $x = json_decode((string) @file_get_contents($s), true);'
                . ' if (!is_array($x) || (int) ($x["expires"] ?? 0) < time()) @unlink($s); }'
                . '$o = @fopen($f, "x"); if (!$o) exit(1);'
                . '$ok = stream_copy_to_stream(STDIN, $o) !== false; fclose($o);'
                . 'if (!$ok || !@chmod($f, 0600)) { @unlink($f); exit(1); }';
            $managerRealHome = realSiteDirectory($managerSite);
            if (!is_string($tokenPayload) || !$managerRealHome
                || runSiteCommand($managerSite, [PHP_BINARY, '-n', '-r', $signonScript, '--', $signonDir, $signonToken], 30, false, [], $managerRealHome, $tokenPayload)['code'] !== 0) {
                respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'The sign-on token could not be written.']);
            }
            respond(['ok' => true, 'data' => ['token' => $signonToken, 'db' => $databaseName]]);

        case 'clpctl-cert-install':
            $domain = brokerDomainValue($input['domain'] ?? null);
            requireSiteWriter($manager, $user, $domain, ($input['panelAdmin'] ?? false) === true);
            $names = $input['subjectAlternativeNames'] ?? null;
            if (!is_array($names) || count($names) > 20) invalidBrokerRequest();
            $san = [];
            foreach ($names as $name) $san[] = brokerDomainValue($name);
            $args = ['lets-encrypt:install:certificate', '--domainName=' . $domain];
            if ($san) $args[] = '--subjectAlternativeName=' . implode(',', array_values(array_unique($san)));
            finishClpctl(runClpctl($args));

        case 'assign-site':
            // Attach a site to the caller's collection. Used by the panel
            // right after a panel-admin (CloudPanel role "user" with the local
            // overlay) creates a site, so their restricted site list includes
            // everything they created. The Node caller enforces who may ask.
            $site = $manager->getRepository(Site::class)->findOneBy(['domainName' => (string) ($input['domain'] ?? '')]);
            if (!$site instanceof Site) respond(['ok' => false, 'code' => 'SITE_NOT_FOUND']);
            if (!$user->hasSite($site)) { $user->addSite($site); $manager->flush(); }
            respond(['ok' => true]);

        case 'update-profile':
            // Self-service profile update: the caller edits their own record.
            $profile = $input['profile'] ?? [];
            if (array_key_exists('firstName', $profile)) $user->setFirstName(trim(substr((string) $profile['firstName'], 0, 64)));
            if (array_key_exists('lastName', $profile)) $user->setLastName(trim(substr((string) $profile['lastName'], 0, 64)));
            if (array_key_exists('email', $profile)) {
                $email = trim((string) $profile['email']);
                if (!filter_var($email, FILTER_VALIDATE_EMAIL)) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
                $user->setEmail($email);
            }
            if (array_key_exists('timezone', $profile) && method_exists($user, 'setTimezone')) {
                // setTimezone() takes a Timezone entity; resolve by name from
                // CloudPanel's timezone table.
                $timezone = $manager->getRepository(\App\Entity\Timezone::class)
                    ->findOneBy(['name' => (string) $profile['timezone']]);
                if (!$timezone) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
                $user->setTimezone($timezone);
            }
            $manager->flush();
            respond(['ok' => true, 'user' => publicUser($user)]);

        case 'server-resources':
            if (!in_array($user->getRole(), [User::ROLE_ADMIN, User::ROLE_SITE_MANAGER], true)) respond(['ok' => false, 'code' => 'FORBIDDEN']);
            respond(['ok' => true, 'data' => serverResources($manager)]);

        case 'server-storage':
            if (!in_array($user->getRole(), [User::ROLE_ADMIN, User::ROLE_SITE_MANAGER], true)) respond(['ok' => false, 'code' => 'FORBIDDEN']);
            respond(['ok' => true, 'data' => serverStorage($manager, ($input['refresh'] ?? false) === true)]);

        case 'server-storage-reclaim':
            if ($user->getRole() !== User::ROLE_ADMIN) respond(['ok' => false, 'code' => 'FORBIDDEN']);
            respond(['ok' => true, 'data' => reclaimServerBuildCache($manager)]);

        case 'server-info':
            if (!in_array($user->getRole(), [User::ROLE_ADMIN, User::ROLE_SITE_MANAGER], true)) respond(['ok' => false, 'code' => 'FORBIDDEN']);
            respond(['ok' => true, 'data' => serverInfo()]);

        case 'vpn-status':
            if ($user->getRole() !== User::ROLE_ADMIN) respond(['ok' => false, 'code' => 'FORBIDDEN']);
            respond(['ok' => true, 'data' => vpnStatus()]);

        case 'vpn-manage':
            if ($user->getRole() !== User::ROLE_ADMIN) respond(['ok' => false, 'code' => 'FORBIDDEN']);
            $operation = $input['operation'] ?? null;
            if (!is_array($operation) || count($operation) > 6) invalidBrokerRequest();
            respond(['ok' => true, 'data' => vpnManage($operation)]);

        case 'account-ssh':
            if ($user->getRole() !== User::ROLE_ADMIN) respond(['ok' => false, 'code' => 'FORBIDDEN']);
            $operation = $input['operation'] ?? null;
            if (!is_array($operation) || count($operation) > 8) invalidBrokerRequest();
            respond(['ok' => true, 'data' => mutateAccountSshKey($user, $operation)]);

        case 'site':
            $site = authorizedSite(
                $manager,
                $user,
                (string) ($input['domain'] ?? '')
            );
            ensureSiteProjectAccess($site);
            respond(['ok' => true, 'site' => publicSite($site)]);

        case 'site-section':
            $site = authorizedSite($manager, $user, (string) ($input['domain'] ?? ''));
            $sections = requestedSiteSections($input);
            if (array_intersect($sections, SITE_SECTIONS_READING_PROJECT_TREE) !== []) ensureSiteProjectAccess($site);
            if (!array_key_exists('sections', $input)) {
                respond(['ok' => true, 'data' => siteSectionData($site, $user, $sections[0])]);
            }
            // One broker launch serves several sections; any failing section
            // fails the whole request, as parallel single reads did.
            $data = [];
            foreach ($sections as $section) $data[$section] = siteSectionData($site, $user, $section);
            respond(['ok' => true, 'data' => $data]);

        case 'manage-section':
            $site = authorizedSite($manager, $user, (string) ($input['domain'] ?? ''));
            // panelAdmin is set by the trusted Node caller for overlay admins;
            // authorizedSite() above already proved the site is assigned to them.
            if (!in_array($user->getRole(), [User::ROLE_ADMIN, User::ROLE_SITE_MANAGER], true) && empty($input['panelAdmin'])) respond(['ok' => false, 'code' => 'FORBIDDEN']);
            refuseWhileMoving((string) $site->getDomainName());
            ensureSiteProjectAccess($site);
            $section = (string) ($input['section'] ?? '');
            $operation = $input['operation'] ?? [];
            $action = (string) ($operation['action'] ?? '');
            $model = $updater = null;
            if (!in_array($section, ['file-manager', 'logs', 'git', 'actions', 'env', 'terminal', 'backups', 'cloud-ssh'], true) && !($section === 'users' && $action === 'generate-keypair')) {
                [$model, $updater] = siteModel($site);
            }

            if ($section === 'cloud-ssh') {
                respond(['ok' => true, 'data' => mutateCloudSshKey($site, $user, $operation)]);
            } elseif ($section === 'git') {
                $ref = (string) ($operation['branch'] ?? '');
                if ($ref !== '') validateDeploymentBranch($site, $ref);
                if ($action !== 'diff') $gitLock = deploymentSiteLock($site);
                $repositoryExists = is_dir(siteRootPath($site) . '/.git') || is_file(siteRootPath($site) . '/.git');
                $activeGitState = $repositoryExists ? gitOperationState($site) : ['operation' => null, 'conflictedFiles' => []];
                if ($activeGitState['operation'] !== null
                    && !in_array($action, ['fetch', 'diff', 'resolve-conflict', 'continue', 'abort'], true)) {
                    respond([
                        'ok' => false,
                        'code' => 'GIT_CONFLICT',
                        'message' => 'Finish or abort the active ' . $activeGitState['operation'] . ' before making another Git change.',
                    ]);
                }
                if ($action === 'clone') {
                    $url = trim((string) ($operation['url'] ?? '')); if (!preg_match('#^(https://|git@)[^\s]+$#', $url)) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
                    // Clone into Panelavo's configured application root,
                    // creating it first when it has not been materialized yet.
                    // The CloudPanel serving root may be a child such as public/.
                    $rootPath = siteRootPath($site);
                    if (!is_dir($rootPath)) {
                        // Created as the site user: root never makes folders in a site home.
                        $home = realSiteDirectory($site);
                        $made = $home ? runSiteCommand($site, ['/usr/bin/mkdir', '-p', '-m', '0755', '--', $rootPath], 60, false, [], $home) : null;
                        if (!$made || $made['code'] !== 0) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
                    }
                    $root = realpath($rootPath);
                    $state = $root ? siteRootInspection($site, $root) : null;
                    if (!$root || !$state || !$state['exists']
                        || !in_array($state['wellKnown'] ?? 'other', ['missing', 'directory'], true)) {
                        respond(['ok' => false, 'code' => 'DIRECTORY_NOT_EMPTY']);
                    }
                    $contentEntries = array_values(array_diff((array) ($state['entries'] ?? []), ['.well-known']));
                    if (array_key_exists('preserveExisting', $operation) && !is_bool($operation['preserveExisting'])) invalidBrokerRequest();
                    $preserveExisting = ($operation['preserveExisting'] ?? false) === true;
                    $readiness = gitCloneReadinessOf($site, $root, $state);
                    $inventory = is_array($state['inventory'] ?? null) ? $state['inventory'] : null;
                    $scaffold = $readiness['status'] === 'scaffold' ? loadFreshSiteScaffold($site, $root, $inventory) : null;
                    $preservedInventory = $readiness['status'] === 'files' ? $inventory : null;
                    if ($readiness['status'] === 'blocked'
                        || ($readiness['status'] === 'files' && !$preserveExisting)
                        || ($contentEntries && !$scaffold && !$preservedInventory)) {
                        respond([
                            'ok' => false,
                            'code' => 'DIRECTORY_NOT_EMPTY',
                            'message' => $readiness['status'] === 'files'
                                ? 'Review the listed files and choose Preserve existing files before cloning.'
                                : (string) $readiness['detail'],
                        ]);
                    }

                    // Always clone into a temporary child first. The original
                    // scaffold and ACME directory stay untouched until Git has
                    // fetched and checked out the complete repository.
                    $temporary = '.panelavo-clone-' . bin2hex(random_bytes(8));
                    $temporaryPath = $root . '/' . $temporary;
                    $clone = runGit($site, array_values(array_filter([
                        'clone', $ref ? '--branch' : null, $ref ?: null, $url, $temporary,
                    ])), true);
                    if ($clone['code'] !== 0) {
                        runGitFiles($site, 'remove', [$temporaryPath]);
                        respond(['ok' => false, 'code' => 'GIT_FAILED', 'message' => redactDeploymentText(trim($clone['stderr'] ?: $clone['stdout']))]);
                    }

                    // The site user checks the checkout, sets the original files
                    // aside (a scaffold) or copies them into a private backup
                    // (preserved files) and moves the clone into place. Any
                    // failure puts the original files back.
                    $style = $scaffold ? 'scaffold' : ($preservedInventory ? 'preserve' : 'none');
                    $promotion = runGitFiles($site, 'promote', [$root, $temporary, $style], (string) json_encode([
                        'files' => $scaffold ? $scaffold['files'] : ($preservedInventory ?? []),
                        'backups' => $style === 'preserve' ? backupsBase($site) : '',
                    ], JSON_UNESCAPED_SLASHES));
                    if ($promotion['code'] !== 0) respond(gitPromotionFailure($promotion['code']));
                    $promoted = json_decode($promotion['stdout'], true);
                    $preservedBackup = is_array($promoted) && is_string($promoted['backup'] ?? null) ? $promoted['backup'] : null;
                    if ($scaffold) @unlink((string) $scaffold['path']);
                    if ($preservedBackup) {
                        $notice = 'Repository cloned. The previous files remain in the private backups/preserved-git folder.';
                        $retainedBackup = [
                            'created' => true,
                            'path' => $preservedBackup,
                            'detail' => 'The original top-level files are retained under files/ with recovery metadata in manifest.json.',
                        ];
                    }
                } elseif ($action === 'init') runGit($site, ['init']);
                elseif ($action === 'create-branch') {
                    if ($ref === '' || runGit($site, ['rev-parse', '--verify', 'HEAD'], true)['code'] !== 0) invalidBrokerRequest();
                    if (runGit($site, ['show-ref', '--verify', '--quiet', 'refs/heads/' . $ref], true)['code'] === 0
                        || in_array($ref, gitRemoteBranches($site), true)) {
                        respond(['ok' => false, 'code' => 'GIT_CONFLICT', 'message' => 'That branch name already exists locally or as an exact remote branch.']);
                    }
                    runGit($site, ['branch', $ref, 'HEAD']);
                }
                elseif ($action === 'set-remote') {
                    $url = trim((string) ($operation['url'] ?? '')); if (!preg_match('#^(https://|git@)[^\s]+$#', $url)) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
                    runGit($site, ['remote', 'remove', 'origin'], true); runGit($site, ['remote', 'add', 'origin', $url]);
                } elseif ($action === 'fetch') runGit($site, ['fetch', '--prune', 'origin']);
                elseif ($action === 'pull') {
                    $source = updateDeploymentSource($site, $ref, null);
                    if (!empty($operation['deployOperations'])) {
                        $state = operationsState($site, $user);
                        $hookSteps = resolveCustomDeployment($site, $state, $operation['deployOperations']);
                        if (!empty($state['hasCompose'])) $hookSteps[] = resolveOperationStep($site, $state, 'compose-wait', []);
                        $hookSteps[] = deploymentHealthStep($site, $state, '/');
                        $deployment = deploymentRun($site, $hookSteps);
                        if ($deployment['exitCode'] !== 0) $notice = 'Files were updated, but deployment failed. Review the failed step before retrying.';
                    }
                }
                elseif ($action === 'push') {
                    if ($ref) gitKnownBranch($site, $ref, false);
                    runGit($site, $ref ? ['push', '-u', 'origin', 'refs/heads/' . $ref] : ['push']);
                }
                elseif ($action === 'checkout') {
                    if ($ref === '') invalidBrokerRequest();
                    $selected = gitKnownBranch($site, $ref);
                    if (!$selected['remote']) runGit($site, ['checkout', $ref]);
                    else {
                        $parts = explode('/', $ref, 2);
                        $local = $parts[1] ?? '';
                        validateDeploymentBranch($site, $local);
                        if (runGit($site, ['show-ref', '--verify', '--quiet', 'refs/heads/' . $local], true)['code'] === 0) {
                            respond(['ok' => false, 'code' => 'GIT_CONFLICT', 'message' => 'A local branch with that tracking name already exists.']);
                        }
                        runGit($site, ['checkout', '--track', '-b', $local, $ref]);
                    }
                }
                elseif ($action === 'set-upstream') {
                    if ($ref === '' || !in_array($ref, gitRemoteBranches($site), true)) invalidBrokerRequest();
                    $current = trim(runGit($site, ['branch', '--show-current'], true)['stdout']);
                    if ($current === '') respond(['ok' => false, 'code' => 'GIT_CONFLICT', 'message' => 'Check out a local branch before setting its upstream.']);
                    runGit($site, ['branch', '--set-upstream-to=' . $ref, $current]);
                }
                elseif ($action === 'merge') {
                    if ($ref === '') invalidBrokerRequest();
                    if (gitChanges($site)) respond(['ok' => false, 'code' => 'GIT_CONFLICT', 'message' => 'Commit or move local changes before merging.']);
                    $selected = gitKnownBranch($site, $ref);
                    $merge = runGit($site, array_merge(gitIdentityOptions($site), ['merge', '--no-edit', $selected['name']]), true);
                    if ($merge['code'] !== 0) {
                        $mergeState = gitOperationState($site);
                        if ($mergeState['operation'] === 'merge' && $mergeState['conflictedFiles']) {
                            $notice = 'The merge stopped on conflicts. Resolve every listed file, then continue or abort the merge.';
                        } else {
                            respond(['ok' => false, 'code' => 'GIT_FAILED', 'message' => redactDeploymentText(trim($merge['stderr'] ?: $merge['stdout']))]);
                        }
                    }
                }
                elseif ($action === 'resolve-conflict') {
                    $choice = (string) ($operation['choice'] ?? '');
                    if (!in_array($choice, ['ours', 'theirs', 'working'], true)) invalidBrokerRequest();
                    $state = gitOperationState($site);
                    if ($state['operation'] === null || (($choice === 'ours' || $choice === 'theirs') && $state['operation'] !== 'merge')) invalidBrokerRequest();
                    $path = gitConflictPath($site, (string) ($operation['path'] ?? ''));
                    if ($choice !== 'working') runGit($site, ['checkout', '--' . $choice, '--', $path]);
                    runGit($site, ['add', '--', $path]);
                }
                elseif ($action === 'continue') {
                    $state = gitOperationState($site);
                    if ($state['operation'] === null || $state['conflictedFiles']) respond(['ok' => false, 'code' => 'GIT_CONFLICT', 'message' => 'Resolve every conflicted file before continuing.']);
                    $identity = gitIdentityOptions($site);
                    $args = match ($state['operation']) {
                        'merge' => ['commit', '--no-edit'],
                        'rebase' => ['-c', 'core.editor=true', 'rebase', '--continue'],
                        'cherry-pick' => ['cherry-pick', '--continue'],
                        'revert' => ['revert', '--continue'],
                    };
                    runGit($site, array_merge($identity, $args));
                }
                elseif ($action === 'abort') {
                    $state = gitOperationState($site);
                    if ($state['operation'] === null) invalidBrokerRequest();
                    $args = match ($state['operation']) {
                        'merge' => ['merge', '--abort'],
                        'rebase' => ['rebase', '--abort'],
                        'cherry-pick' => ['cherry-pick', '--abort'],
                        'revert' => ['revert', '--abort'],
                    };
                    runGit($site, $args);
                }
                elseif ($action === 'commit') { $message = trim((string) ($operation['message'] ?? '')); if ($message === '' || strlen($message) > 500) respond(['ok' => false, 'code' => 'INVALID_REQUEST']); runGit($site, ['add', '--all']); runGit($site, ['commit', '-m', $message]); }
                elseif ($action === 'diff') {
                    $change = gitChangedPath($site, (string) ($operation['path'] ?? ''));
                    respond(['ok' => true, 'data' => gitSection($site, $change)]);
                } elseif ($action === 'discard') {
                    $change = gitChangedPath($site, (string) ($operation['path'] ?? ''));
                    $path = (string) $change['path'];
                    if ($change['status'] === '??') runGit($site, ['clean', '-fd', '--', $path]);
                    else {
                        $paths = array_values(array_filter([$path, (string) ($change['originalPath'] ?? '')]));
                        $hasHead = runGit($site, ['rev-parse', '--verify', 'HEAD'], true)['code'] === 0;
                        if ($hasHead) runGit($site, array_merge(['restore', '--source=HEAD', '--staged', '--worktree', '--'], $paths));
                        else { runGit($site, array_merge(['rm', '-rf', '--cached', '--'], $paths), true); foreach ($paths as $discardPath) runGit($site, ['clean', '-fd', '--', $discardPath]); }
                    }
                } elseif ($action === 'discard-all') {
                    $hasHead = runGit($site, ['rev-parse', '--verify', 'HEAD'], true)['code'] === 0;
                    if ($hasHead) runGit($site, ['reset', '--hard', 'HEAD']);
                    else runGit($site, ['rm', '-rf', '--cached', '.'], true);
                    runGit($site, ['clean', '-fd']);
                }
                else respond(['ok' => false, 'code' => 'INVALID_ACTION']);
                $gitData = gitSection($site, null, $notice ?? null);
                if (isset($retainedBackup)) $gitData['backup'] = $retainedBackup;
                if (isset($source)) $gitData['source'] = $source;
                if (isset($deployment)) $gitData['deployment'] = $deployment;
                respond(['ok' => true, 'data' => $gitData]);
            } elseif ($section === 'users' && $action === 'generate-keypair') {
                // Created by the site user, so nothing runs as root on a path
                // inside their home.
                $home = realSiteDirectory($site);
                if (!$home) respond(['ok' => false, 'code' => 'SITE_NOT_FOUND']);
                $generated = runSiteCommand($site, [
                    '/bin/sh', '-c',
                    'umask 077 && mkdir -p -- "$1" && { [ -f "$2" ] || /usr/bin/ssh-keygen -q -t ed25519 -N "" -C "$3" -f "$2"; }'
                        . ' && chmod 700 -- "$1" && chmod 600 -- "$2" && { [ ! -e "$2.pub" ] || chmod 644 -- "$2.pub"; }',
                    'sh', $home . '/.ssh', $home . '/.ssh/id_ed25519', $site->getUser() . '@' . $site->getDomainName(),
                ], 60, false, [], $home);
                if ($generated['code'] !== 0) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
                respond(['ok' => true, 'data' => ['keyPair' => siteKeyPair($site)]]);
            } elseif ($section === 'vhost' && $action === 'save') {
                $content = (string) ($operation['content'] ?? '');
                if (strlen($content) > 500000) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
                $site->setVhostTemplate($content);
                $model->setVhostTemplate($content);
                $updater->updateNginxVhostWithRollback();
            } elseif ($section === 'domains' && $action === 'sync') {
                // Alias domains + system-subdomain block mode, driven by the
                // panel's site-meta store (the Node side is the source of truth).
                $domainPattern = '/^(?=.{1,253}$)(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/';
                $aliases = array_values(array_unique(array_map('strtolower', array_map('strval', (array) ($operation['aliases'] ?? [])))));
                // The panel lets people add ten. Each move of a website adds the address it had before.
                if (count($aliases) > 20) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
                foreach ($aliases as $alias) {
                    if (!preg_match($domainPattern, $alias) || $alias === $site->getDomainName()) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
                }
                $block = (string) ($operation['block'] ?? 'none');
                if (!in_array($block, ['none', 'error', 'redirect'], true)) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
                $redirectTo = strtolower((string) ($operation['redirectTo'] ?? ''));
                if ($block === 'redirect' && (!preg_match($domainPattern, $redirectTo) || $redirectTo === $site->getDomainName())) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
                $wwwCanonical = $operation['wwwCanonical'] ?? null;
                if ($wwwCanonical === null) {
                    $wwwRedirects = $operation['wwwRedirects'] ?? [];
                    if (!is_array($wwwRedirects) || count($wwwRedirects) > 5) invalidBrokerRequest();
                    $wwwCanonical = [];
                    foreach ($wwwRedirects as $source) $wwwCanonical[(string) $source] = 'www';
                }
                if (!is_array($wwwCanonical) || count($wwwCanonical) > 5) invalidBrokerRequest();
                foreach ($wwwCanonical as $source => $mode) {
                    if (!is_string($source) || !is_string($mode) || !in_array($mode, ['apex', 'www', 'both'], true) || !preg_match($domainPattern, $source) || str_starts_with($source, 'www.') || !in_array($source, $aliases, true) || !in_array('www.' . $source, $aliases, true)) invalidBrokerRequest();
                }
                $content = applyDomainConfig((string) $site->getVhostTemplate(), $aliases, $block, $site->getDomainName(), $redirectTo, $wwwCanonical);
                $site->setVhostTemplate($content);
                $model->setVhostTemplate($content);
                $updater->updateNginxVhostWithRollback();
            } elseif ($section === 'security' && in_array($action, ['add-ip', 'add-bot'], true)) {
                $entity = $action === 'add-ip' ? new BlockedIp() : new BlockedBot();
                $entity->setSite($site);
                if ($entity instanceof BlockedIp) { $entity->setIp((string) $operation['value']); $site->addBlockedIp($entity); }
                else { $entity->setName((string) $operation['value']); $site->addBlockedBot($entity); }
                $manager->persist($entity);
                $updater->updateNginxVhostWithRollback();
            } elseif ($section === 'security' && in_array($action, ['delete-ip', 'delete-bot'], true)) {
                $class = $action === 'delete-ip' ? BlockedIp::class : BlockedBot::class;
                $field = $action === 'delete-ip' ? 'ip' : 'name';
                $entity = $manager->getRepository($class)->findOneBy(['site' => $site, $field => (string) $operation['value']]);
                if ($entity) $manager->remove($entity);
                $updater->updateNginxVhostWithRollback();
            } elseif ($section === 'security' && $action === 'basic-auth') {
                $entity = $site->getBasicAuth() ?: new BasicAuth();
                $entity->setSite($site);
                $entity->setIsActive((bool) ($operation['active'] ?? false));
                $entity->setUserName((string) ($operation['username'] ?? ''));
                if (!empty($operation['password'])) $entity->setPassword((string) $operation['password']);
                $site->setBasicAuth($entity);
                $model->setBasicAuth($entity);
                $manager->persist($entity);
                if ($entity->getIsActive()) $updater->createBasicAuthFile($entity);
                $updater->updateNginxVhostWithRollback();
            } elseif ($section === 'security' && $action === 'cloudflare') {
                $enabled = (bool) ($operation['enabled'] ?? false);
                $site->setAllowTrafficFromCloudflareOnly($enabled);
                $model->setAllowTrafficFromCloudflareOnly($enabled);
                $updater->updateNginxVhostWithRollback();
            } elseif ($section === 'users' && in_array($action, ['add-ssh', 'add-ftp'], true)) {
                $entity = $action === 'add-ssh' ? new SshUser() : new FtpUser();
                $entity->setSite($site);
                $entity->setUserName((string) $operation['username']);
                $entity->setPassword((string) $operation['password']);
                if ($entity instanceof SshUser) { $entity->setSshKeys((string) ($operation['sshKeys'] ?? '')); $site->addSshUser($entity); $updater->createSshUser($entity); }
                else { $entity->setHomeDirectory((string) ($operation['homeDirectory'] ?? '/home/' . $site->getUser())); $site->addFtpUser($entity); $updater->createFtpUser($entity); }
                $manager->persist($entity);
            } elseif ($section === 'users' && in_array($action, ['delete-ssh', 'delete-ftp'], true)) {
                $class = $action === 'delete-ssh' ? SshUser::class : FtpUser::class;
                $entity = $manager->getRepository($class)->findOneBy(['site' => $site, 'userName' => (string) $operation['username']]);
                if ($entity) { $updater->deleteUser($entity->getUserName()); $manager->remove($entity); }
            } elseif ($section === 'cron-jobs' && in_array($action, ['add', 'edit'], true)) {
                [$fields, $command] = cronJobInput($operation) ?? respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
                $entity = $action === 'add' ? new CronJob() : siteCronJob($manager, $site, $operation['id'] ?? null);
                // Editing a paused job keeps it paused.
                if ($action === 'edit' && cronCommandState((string) $entity->getCommand())[0] && !cronCommandState($command)[0]) $command = '# ' . $command;
                $entity->setMinute($fields[0]); $entity->setHour($fields[1]); $entity->setDay($fields[2]); $entity->setMonth($fields[3]); $entity->setWeekday($fields[4]);
                $entity->setCommand($command);
                if ($action === 'add') { $entity->setSite($site); $site->addCronJob($entity); $manager->persist($entity); }
                $updater->updateUserCrontab();
            } elseif ($section === 'cron-jobs' && in_array($action, ['pause', 'resume'], true)) {
                $entity = siteCronJob($manager, $site, $operation['id'] ?? null);
                [$paused, $command] = cronCommandState((string) $entity->getCommand());
                if ($paused !== ($action === 'pause')) {
                    $entity->setCommand($action === 'pause' ? '# ' . $command : $command);
                    $updater->updateUserCrontab();
                }
            } elseif ($section === 'cron-jobs' && $action === 'run') {
                $entity = siteCronJob($manager, $site, $operation['id'] ?? null);
                respond(['ok' => true, 'data' => runCronJobNow($site, cronCommandState((string) $entity->getCommand())[1])]);
            } elseif ($section === 'cron-jobs' && $action === 'history') {
                respond(['ok' => true, 'data' => ['runs' => cronJobRuns($site)]]);
            } elseif ($section === 'cron-jobs' && $action === 'delete') {
                $entity = $manager->getRepository(CronJob::class)->find((int) $operation['id']);
                if ($entity && $entity->getSite()->getId() === $site->getId()) { $site->removeCronJob($entity); $manager->remove($entity); $updater->updateUserCrontab(); }
            } elseif ($section === 'certificates' && $action === 'set-default') {
                // Mark the chosen certificate as default and deploy it to the
                // fixed nginx path. A config test with rollback guarantees an
                // invalid certificate can never take the vhost down.
                $certId = (int) ($operation['id'] ?? 0);
                $target = null;
                foreach ($site->getCertificates() as $cert) {
                    $isTarget = $cert->getId() === $certId;
                    $cert->setDefaultCertificate($isTarget);
                    if ($isTarget) $target = $cert;
                }
                if (!$target) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
                // CloudPanel renews and rewrites the vhost from site.certificate.
                if (method_exists($site, 'setCertificate')) $site->setCertificate($target);
                $getCert = $getKey = null;
                foreach (['getCertificate', 'getCert', 'getCertificatePem'] as $m) if (method_exists($target, $m)) { $getCert = $m; break; }
                foreach (['getPrivateKey', 'getKey', 'getPrivateKeyPem'] as $m) if (method_exists($target, $m)) { $getKey = $m; break; }
                if (!$getCert || !$getKey) respond(['ok' => false, 'code' => 'INVALID_ACTION']);
                $chain = '';
                foreach (['getCertificateChain', 'getChain', 'getIntermediateCertificate', 'getCaBundle'] as $m) if (method_exists($target, $m)) { $chain = (string) $target->$m(); break; }
                $crt = rtrim((string) $target->$getCert()) . "\n";
                if (trim($chain) !== '') $crt .= rtrim($chain) . "\n";
                $key = rtrim((string) $target->$getKey()) . "\n";
                if (trim($crt) === '' || trim($key) === '') respond(['ok' => false, 'code' => 'INVALID_ACTION']);
                $dir = '/etc/nginx/ssl-certificates';
                $crtPath = $dir . '/' . $site->getDomainName() . '.crt';
                $keyPath = $dir . '/' . $site->getDomainName() . '.key';
                $backupCrt = @file_get_contents($crtPath);
                $backupKey = @file_get_contents($keyPath);
                file_put_contents($crtPath, $crt);
                file_put_contents($keyPath, $key);
                $testOutput = []; $testCode = 0;
                exec('nginx -t 2>&1', $testOutput, $testCode);
                if ($testCode !== 0) {
                    if ($backupCrt !== false) file_put_contents($crtPath, $backupCrt);
                    if ($backupKey !== false) file_put_contents($keyPath, $backupKey);
                    respond(['ok' => false, 'code' => 'CLOUDPANEL_UNAVAILABLE']);
                }
                exec('systemctl reload nginx 2>&1');
            } elseif ($section === 'actions') {
                if (in_array($action, ['deployment', 'validate-deployment'], true)) respond(['ok' => true, 'data' => manageDeployment($site, $user, $operation)]);
                if ($action === 'fix') {
                    $fix = (string) ($operation['fix'] ?? '');
                    $results = [];
                    // The per-user rootless runtime self-init only starts the
                    // requesting site user's own daemon (never apt/usermod), so a
                    // site-write user may run it — the manage-section gate above
                    // already proved site-write access — and it is serialized per
                    // site like the contained port-source repair. Every other fix
                    // changes shared APT/systemd host state and stays Super
                    // Admin-only, serialized host-wide.
                    $socketFix = in_array($fix, ['authorize-rootless-socket', 'revoke-rootless-socket'], true);
                    $selfService = $socketFix || in_array($fix, ['initialize-rootless-runtime', 'align-application-port'], true);
                    if (!$selfService && $user->getRole() !== User::ROLE_ADMIN) respond(['ok' => false, 'code' => 'FORBIDDEN']);
                    $lockPath = $selfService
                        ? panelavoRuntimeDir() . '/panelavo-operations-' . $site->getUser() . '.lock'
                        : panelavoRuntimeDir() . '/panelavo-host-fix.lock';
                    $runner = static function () use ($site, $user, $fix, $socketFix, $operation, &$results): void {
                        if ($socketFix) changeRootlessSocketAccess($site, $user, $fix, (string) ($operation['socketRequest'] ?? ''), $results);
                        else executeFix($site, $fix, $results);
                    };
                    $lock = @fopen($lockPath, 'c');
                    if (!$lock || !flock($lock, LOCK_EX | LOCK_NB)) respond(['ok' => false, 'code' => 'OPERATION_BUSY']);
                    $startedAt = gmdate(DATE_ATOM);
                    $runner();
                    flock($lock, LOCK_UN);
                    fclose($lock);
                    $last = end($results);
                    respond(['ok' => true, 'data' => ['run' => [
                        'command' => $fix,
                        'display' => count($results) . ' repair step(s) executed',
                        'exitCode' => $last['exitCode'],
                        'timedOut' => $last['timedOut'],
                        'output' => implode("\n\n", array_map(
                            static fn(array $item) => '── ' . $item['label'] . ' (' . $item['display'] . ")\n" . ($item['output'] !== '' ? $item['output'] : '(no output)'),
                            $results,
                        )),
                        'startedAt' => $startedAt,
                        'finishedAt' => gmdate(DATE_ATOM),
                        'steps' => $results,
                    ]] + actionsSection($site, $user)]);
                }
                if (!in_array($action, ['run', 'deploy'], true)) respond(['ok' => false, 'code' => 'INVALID_ACTION']);
                $migrationCommands = ['prepare-rootless-migration', 'cutover-rootless-migration', 'recover-rootless-migration'];
                if ($action === 'run' && in_array((string) ($operation['command'] ?? ''), $migrationCommands, true)) {
                    if ($user->getRole() !== User::ROLE_ADMIN) respond(['ok' => false, 'code' => 'FORBIDDEN']);
                    $lock = @fopen(panelavoRuntimeDir() . '/panelavo-operations-' . $site->getUser() . '.lock', 'c');
                    if (!$lock || !flock($lock, LOCK_EX | LOCK_NB)) respond(['ok' => false, 'code' => 'OPERATION_BUSY']);
                    $startedAt = gmdate(DATE_ATOM);
                    try {
                        $command = (string) $operation['command'];
                        $outcome = match ($command) {
                            'prepare-rootless-migration' => prepareRootlessMigration($site, (string) ($operation['name'] ?? '')),
                            'cutover-rootless-migration' => cutoverRootlessMigration($site),
                            'recover-rootless-migration' => recoverRootlessMigration($site),
                        };
                    } finally {
                        flock($lock, LOCK_UN); fclose($lock);
                    }
                    $results = (array) ($outcome['steps'] ?? []);
                    $last = end($results) ?: ['exitCode' => 1, 'timedOut' => false, 'output' => 'No migration step ran.'];
                    $run = [
                        'command' => $command, 'display' => count($results) . ' migration step(s) executed',
                        'exitCode' => (int) $last['exitCode'], 'timedOut' => !empty($last['timedOut']),
                        'output' => implode("\n\n", array_map(static fn(array $item): string => '── ' . $item['label'] . ' (' . $item['display'] . ")\n" . ($item['output'] !== '' ? $item['output'] : '(no output)'), $results)),
                        'startedAt' => $startedAt, 'finishedAt' => gmdate(DATE_ATOM), 'steps' => $results,
                    ];
                    respond(['ok' => true, 'data' => ['run' => $run] + actionsSection($site, $user)]);
                }
                $lock = deploymentSiteLock($site);
                $state = operationsState($site, $user);
                $plan = null;
                if ($action === 'run') {
                    $command = (string) ($operation['command'] ?? '');
                    $steps = [resolveOperationStep($site, $state, $command, $operation)];
                    if (!empty($state['expectedPort']) && in_array($command, ['compose-up', 'compose-deploy', 'compose-restart'], true)) {
                        $steps[] = resolveOperationStep($site, $state, 'compose-wait', []);
                        $steps[] = resolveOperationStep($site, $state, 'compose-port-verify', []);
                    } elseif (!empty($state['expectedPort']) && in_array($command, ['pm2-start', 'pm2-restart', 'pm2-restart-one'], true)) {
                        $steps[] = resolveOperationStep($site, $state, 'runtime-port-verify', []);
                    }
                } else {
                    $plan = (string) ($operation['plan'] ?? '');
                    $steps = resolveDeploymentPlan($site, $state, $plan);
                    if (!array_intersect(['runtime-port-verify', 'compose-port-verify'], array_column($steps, 'command'))) $steps[] = deploymentHealthStep($site, $state, '/');
                }
                // Ordinary Compose now runs through the same unprivileged site
                // user boundary as SSH and Terminal. Only explicit host fixes
                // and rootful-to-rootless migration remain Super Admin-only.
                foreach ($steps as $stepDefinition) {
                    if (!empty($stepDefinition['asRoot']) && $user->getRole() !== User::ROLE_ADMIN) {
                        respond(['ok' => false, 'code' => 'FORBIDDEN']);
                    }
                }
                // One operation per site at a time. The lock is released when
                // this process exits, so a crashed run can never wedge a site.
                $startedAt = gmdate(DATE_ATOM);
                $results = executeOperationSteps($site, $steps);
                flock($lock, LOCK_UN);
                fclose($lock);
                $last = end($results);
                $run = [
                    'command' => $action === 'run' ? $results[0]['command'] : 'deploy',
                    'display' => $action === 'run' ? $results[0]['display'] : count($results) . ' of ' . count($steps) . ' plan step(s) executed',
                    'exitCode' => $last['exitCode'],
                    'timedOut' => $last['timedOut'],
                    'output' => $action === 'run' && count($results) === 1
                        ? $results[0]['output']
                        : implode("\n\n", array_map(
                            static fn(array $item) => '── ' . $item['label'] . ' (' . $item['display'] . ")\n" . ($item['output'] !== '' ? $item['output'] : '(no output)'),
                            $results,
                        )),
                    'startedAt' => $startedAt,
                    'finishedAt' => gmdate(DATE_ATOM),
                ];
                if ($action === 'deploy') $run['plan'] = $plan;
                if ($action === 'deploy' || count($results) > 1) $run['steps'] = $results;
                respond(['ok' => true, 'data' => ['run' => $run] + actionsSection($site, $user)]);
            } elseif ($section === 'env' && in_array($action, ['save', 'upsert'], true)) {
                $file = $action === 'upsert' ? '.env' : (string) ($operation['file'] ?? '.env');
                if (!in_array($file, PANELAVO_ENV_FILES, true)) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
                $entries = validateEnvEntries($operation['entries'] ?? null);
                $root = siteRootPath($site);
                // The site user creates and writes their own files.
                if (!is_dir($root)) {
                    $made = runSiteCommand($site, ['/usr/bin/mkdir', '-p', '-m', '0755', '--', $root], 30, false, [], realSiteDirectory($site, 'htdocs'));
                    if ($made['code'] !== 0) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
                }
                $path = $root . '/' . $file;
                if (is_link($path) || (file_exists($path) && !is_file($path))) respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
                $existing = readFilesAsSiteUser($site, [$path])[0];
                // Never rewrite a file that could not be read whole.
                if ($existing === false) respond(['ok' => false, 'code' => 'INVALID_REQUEST', 'message' => $file . ' is too large or unreadable to update.']);
                $existing = (string) $existing;
                if ($action === 'upsert') $entries = array_replace(parseEnvContent($existing), $entries);
                if (!writeFileAsSiteUser($site, $path, renderEnvFile($existing, $entries), 0640)) {
                    respond(['ok' => false, 'code' => 'INVALID_REQUEST', 'message' => $file . ' could not be written as the site user.']);
                }
                // Only the primary .env mirrors into the site user's login
                // environment; secondary dotenv files stay file-only.
                if ($file === '.env' && ($operation['syncProfile'] ?? true)) writeSiteProfileEnv($site, $entries);
                respond(['ok' => true, 'data' => envSection($site)]);
            } elseif ($section === 'terminal' && $action === 'exec') {
                $result = runTerminalCommand($site, (string) ($operation['command'] ?? ''), isset($operation['cwd']) ? (string) $operation['cwd'] : null);
                respond(['ok' => true, 'data' => $result]);
            } elseif ($section === 'backups') {
                // File archiving and database export/import legitimately run for
                // minutes, so backups take the same per-site lock as Operations
                // to keep two heavy jobs from overlapping on one site. respond()
                // exits, so the advisory lock is released when the bridge process
                // ends — a crashed run can never wedge the site.
                $lock = @fopen(panelavoRuntimeDir() . '/panelavo-operations-' . $site->getUser() . '.lock', 'c');
                if (!$lock || !flock($lock, LOCK_EX | LOCK_NB)) respond(['ok' => false, 'code' => 'OPERATION_BUSY']);
                if ($action === 'create') respond(['ok' => true, 'data' => createBackup($site, $operation)]);
                if ($action === 'delete') {
                    $snapshot = backupSnapshot($site, (string) ($operation['id'] ?? ''));
                    if (restoreJournalUnresolved($snapshot['journal'] ?? null)) {
                        respond(['ok' => false, 'code' => 'ACTION_UNAVAILABLE', 'message' => 'This recovery snapshot has an unresolved restore journal and cannot be deleted.']);
                    }
                    if (!removeBackupFolder($site, $snapshot['name'])) {
                        respond(['ok' => false, 'code' => 'SITE_UPDATE_FAILED', 'message' => 'The backup could not be fully deleted with the site user\'s permissions.']);
                    }
                    respond(['ok' => true, 'data' => backupsSection($site)]);
                }
                if ($action === 'restore') respond(['ok' => true, 'data' => restoreBackup($site, $operation)]);
                if ($action === 'recover') respond(['ok' => true, 'data' => recoverBackupRestore($site, $operation)]);
                respond(['ok' => false, 'code' => 'INVALID_ACTION']);
            } elseif ($section === 'file-manager') {
                $relative = trim((string) ($operation['path'] ?? ''), '/');
                $text = static fn(string $key, string $default = ''): string => is_scalar($operation[$key] ?? null) ? (string) $operation[$key] : $default;
                if ($action === 'list') respond(['ok' => true, 'data' => runFileManager($site, 'list', [$relative])]);
                if ($action === 'read') {
                    $content = runFileManager($site, 'read', [$relative, FILE_MANAGER_READ_LIMIT]);
                    if ($text('encoding') === 'base64') $content = base64_encode($content);
                    respond(['ok' => true, 'data' => ['content' => $content]]);
                }
                if ($action === 'paste') {
                    $mode = $text('mode') === 'cut' ? 'cut' : 'copy';
                    respond(['ok' => true, 'data' => runFileManager($site, 'paste', [$relative, trim($text('source'), '/'), $mode])]);
                }
                $name = $text('name');
                $stdin = null;
                $extra = [];
                if ($action === 'upload') {
                    $encoded = $text('content');
                    if (strlen($encoded) > 89478488) respond(['ok' => false, 'code' => 'UPLOAD_TOO_LARGE']);
                    $stdin = base64_decode($encoded, true);
                    if ($stdin === false || strlen($stdin) > 64 * 1024 * 1024) respond(['ok' => false, 'code' => 'UPLOAD_TOO_LARGE']);
                } elseif ($action === 'save-file') {
                    $stdin = $text('content');
                } elseif ($action === 'rename') {
                    $extra = [$text('newName')];
                } elseif ($action === 'chmod') {
                    $extra = [$text('mode')];
                } elseif ($action === 'compress') {
                    $extra = [$text('archiveName', $name . '.zip')];
                } elseif ($action === 'extract') {
                    $extra = [trim($text('extractTo', $relative))];
                } elseif (!in_array($action, ['new-file', 'new-folder', 'duplicate', 'delete'], true)) {
                    respond(['ok' => false, 'code' => 'INVALID_REQUEST']);
                }
                respond(['ok' => true, 'data' => runFileManager($site, $action, array_merge([$relative, $name], $extra), $stdin)]);
            } elseif ($section === 'logs' && in_array($action, ['read', 'clear'], true)) {
                if (!is_string($operation['name'] ?? null)) invalidBrokerRequest();
                $request = ['name' => trim($operation['name'], '/')];
                if ($action === 'read') {
                    foreach (['offset' => 0, 'limit' => 1, 'inode' => 0] as $key => $minimum) {
                        $value = $operation[$key] ?? null;
                        if ($value === null) continue;
                        if (!is_int($value) || $value < $minimum) invalidBrokerRequest();
                        $request[$key] = $value;
                    }
                    $request['follow'] = ($operation['follow'] ?? false) === true;
                }
                respond(['ok' => true, 'data' => siteLogs($site, $action, $request)]);
            } else respond(['ok' => false, 'code' => 'INVALID_ACTION']);
            $manager->flush();
            respond(['ok' => true]);

        case 'site-release':
            $site = requireSiteWriter(
                $manager,
                $user,
                brokerDomainValue($input['domain'] ?? null),
                !empty($input['panelAdmin']),
            );
            $operation = $input['operation'] ?? null;
            if (!is_array($operation) || count($operation) > 12) invalidBrokerRequest();
            respond(['ok' => true, 'data' => manageArtifactRelease($site, $user, $operation)]);

        case 'site-recovery':
            $site = requireSiteWriter(
                $manager,
                $user,
                brokerDomainValue($input['domain'] ?? null),
                !empty($input['panelAdmin']),
            );
            $operation = $input['operation'] ?? null;
            if (!is_array($operation) || count($operation) !== 1) invalidBrokerRequest();
            respond(['ok' => true, 'data' => manageSiteRecovery($site, $user, $operation)]);

        case 'site-datastore':
            $site = requireSiteWriter(
                $manager,
                $user,
                brokerDomainValue($input['domain'] ?? null),
                !empty($input['panelAdmin']),
            );
            $operation = $input['operation'] ?? null;
            if (!is_array($operation) || count($operation) > 10) invalidBrokerRequest();
            respond(['ok' => true, 'data' => manageSiteDatastore($site, $user, $operation)]);

        case 'site-endpoint':
            $site = requireSiteWriter(
                $manager,
                $user,
                brokerDomainValue($input['domain'] ?? null),
                !empty($input['panelAdmin']),
            );
            $operation = $input['operation'] ?? null;
            if (!is_array($operation) || count($operation) > 3) invalidBrokerRequest();
            respond(['ok' => true, 'data' => manageSiteEndpoint($manager, $site, $operation)]);

        case 'update-site':
            $site = authorizedSite($manager, $user, (string) ($input['domain'] ?? ''));
            if (!in_array($user->getRole(), [User::ROLE_ADMIN, User::ROLE_SITE_MANAGER], true) && empty($input['panelAdmin'])) {
                respond(['ok' => false, 'code' => 'FORBIDDEN']);
            }
            refuseWhileMoving((string) $site->getDomainName());
            [$model, $updater] = siteModel($site);
            $settings = $input['settings'] ?? [];
            if (!is_array($settings)) invalidBrokerRequest();
            $requestedPort = requestedSitePort($settings);
            $currentPort = expectedSitePort($site);
            $reservedPorts = hostReservedPorts($manager);
            $portProbeSite = $site;
            $portProbeOperation = null;
            if ($requestedPort !== null && isset($input['endpointParentDomain'])) {
                $parent = authorizedSite(
                    $manager,
                    $user,
                    brokerDomainValue($input['endpointParentDomain']),
                );
                $portProbeSite = $parent;
                $portProbeOperation = [
                    'action' => 'verify',
                    'port' => $requestedPort,
                    'endpointDomain' => strtolower((string) $site->getDomainName()),
                ];
            } elseif ($requestedPort !== null
                && $requestedPort !== $currentPort
                && in_array($requestedPort, $reservedPorts, true)) {
                $portProbeOperation = ['action' => 'verify', 'port' => $requestedPort];
            }
            $portProbe = $portProbeOperation === null
                ? null
                : (manageSiteEndpoint($manager, $portProbeSite, $portProbeOperation)['probe'] ?? null);
            $portConflict = requestedPortConflict(
                $requestedPort,
                $currentPort,
                $reservedPorts,
                is_array($portProbe) ? $portProbe : null,
            );
            if ($portConflict !== null) {
                respond([
                    'ok' => false,
                    'code' => 'INVALID_REQUEST',
                    'message' => $portConflict,
                ]);
            }
            $verifyPortAfterUpdate = $requestedPort !== null
                && $requestedPort !== $currentPort
                && is_array($portProbe)
                && !empty($portProbe['owned'])
                && !empty($portProbe['loopback'])
                && !empty($portProbe['reachable']);
            $previousNodePort = $site->getNodejsSettings()?->getPort();
            $previousPythonPort = $site->getPythonSettings()?->getPort();
            $previousReverseProxyUrl = $site->getReverseProxyUrl();
            $runtimeChanged = false;
            if (array_key_exists('applicationRootDirectory', $input) && !is_dir(siteRootPath($site))) {
                respond(['ok' => false, 'code' => 'INVALID_REQUEST', 'message' => 'The root directory does not exist.']);
            }
            if (array_key_exists('rootDirectory', $settings)) {
                $root = configuredSiteRootDirectory($site, (string) $settings['rootDirectory']);
                $base = realSiteDirectory($site, 'htdocs');
                if (!$base) respond(['ok' => false, 'code' => 'SITE_NOT_FOUND']);
                validatedSiteRootPath($base, $root, 'serving');
                $site->setRootDirectory($root);
                $model->setRootDirectory($root);
            }
            if (array_key_exists('reverseProxyUrl', $settings) && $model instanceof ReverseProxySiteModel) {
                $site->setReverseProxyUrl((string) $settings['reverseProxyUrl']);
                $model->setReverseProxyUrl((string) $settings['reverseProxyUrl']);
            }
            if (array_key_exists('runtimeVersion', $settings)) {
                $version = (string) $settings['runtimeVersion'];
                if ($model instanceof NodejsSiteModel) {
                    $runtimeChanged = $site->getNodejsSettings()->getNodejsVersion() !== $version;
                    $site->getNodejsSettings()->setNodejsVersion($version);
                }
                if ($model instanceof PythonSiteModel) {
                    $runtimeChanged = $site->getPythonSettings()->getPythonVersion() !== $version;
                    $site->getPythonSettings()->setPythonVersion($version);
                }
                if ($model instanceof PhpSiteModel) {
                    $oldVersion = $site->getPhpSettings()->getPhpVersion();
                    $runtimeChanged = $oldVersion !== $version;
                    if ($runtimeChanged) $updater->changePhpVersion($oldVersion, $version);
                    $site->getPhpSettings()->setPhpVersion($version);
                }
            }
            if (array_key_exists('appPort', $settings)) {
                $port = brokerPortValue($settings['appPort']);
                if ($model instanceof NodejsSiteModel) $site->getNodejsSettings()->setPort($port);
                if ($model instanceof PythonSiteModel) $site->getPythonSettings()->setPort($port);
            }
            if ($model instanceof NodejsSiteModel) {
                if ($runtimeChanged) $updater->installNodejsVersion();
                $updater->nodejsSettings();
            } elseif ($model instanceof PythonSiteModel) {
                if ($runtimeChanged) $updater->writePythonVersionFile();
                $updater->pythonSettings();
            } elseif ($model instanceof PhpSiteModel) {
                $updater->phpSettings();
            } else {
                $updater->updateNginxVhostWithRollback();
            }
            $manager->flush();
            if ($verifyPortAfterUpdate && $portProbeOperation !== null) {
                $postUpdate = manageSiteEndpoint($manager, $portProbeSite, $portProbeOperation);
                $postProbe = $postUpdate['probe'] ?? null;
                $postHealthy = is_array($postProbe)
                    && !empty($postProbe['owned'])
                    && !empty($postProbe['loopback'])
                    && !empty($postProbe['reachable']);
                if (!$postHealthy) {
                    try {
                        $restored = false;
                        if ($model instanceof NodejsSiteModel && is_numeric($previousNodePort)) {
                            $site->getNodejsSettings()->setPort((int) $previousNodePort);
                            $updater->nodejsSettings();
                            $restored = true;
                        } elseif ($model instanceof PythonSiteModel && is_numeric($previousPythonPort)) {
                            $site->getPythonSettings()->setPort((int) $previousPythonPort);
                            $updater->pythonSettings();
                            $restored = true;
                        } elseif ($model instanceof ReverseProxySiteModel && is_string($previousReverseProxyUrl)) {
                            $site->setReverseProxyUrl($previousReverseProxyUrl);
                            $model->setReverseProxyUrl($previousReverseProxyUrl);
                            $updater->updateNginxVhostWithRollback();
                            $restored = true;
                        }
                        if (!$restored) throw new RuntimeException('No previous proxy setting was available.');
                        $manager->flush();
                    } catch (Throwable $rollbackError) {
                        error_log('CloudPanel bridge port rollback: ' . $rollbackError::class . ': ' . $rollbackError->getMessage());
                        respond([
                            'ok' => false,
                            'code' => 'BRIDGE_FAILED',
                            'message' => 'The selected upstream stopped responding, and Panelavo could not restore the previous proxy setting automatically.',
                        ], 1);
                    }
                    respond([
                        'ok' => false,
                        'code' => 'INVALID_REQUEST',
                        'message' => 'The selected upstream stopped responding while CloudPanel was updated. The previous proxy setting was restored.',
                    ]);
                }
            }
            respond(['ok' => true, 'site' => publicSite($site)]);

        default:
            respond(['ok' => false, 'code' => 'INVALID_ACTION'], 2);
    }
} catch (VpnOperationException $error) {
    error_log('Panelavo VPN: ' . $error->brokerCode . ': ' . $error->getMessage());
    respond(['ok' => false, 'code' => $error->brokerCode, 'message' => $error->getMessage()], 1);
} catch (Throwable $error) {
    error_log('CloudPanel bridge: ' . $error::class . ': ' . $error->getMessage());
    respond(['ok' => false, 'code' => 'BRIDGE_FAILED'], 1);
}
