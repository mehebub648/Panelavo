<?php

declare(strict_types=1);

// Moving one website between two Panelavo servers: parts both sides use.
//
// The new server ("target") pulls everything over one restricted SSH account
// of the old server ("source"). Neither side believes the other: the source
// serves one granted website through a fixed list of requests, and the target
// checks every value of the manifest before root uses it. See ARCHITECTURE.md,
// "Moving a website".

use App\Entity\Site;

const PANELAVO_MOVE_ROOT = '/var/lib/panelavo/moves';
const PANELAVO_MOVE_LIBEXEC = '/usr/local/libexec/panelavo';
const PANELAVO_MOVE_USER = 'panelavo-move';
const PANELAVO_MOVE_KEYS = '/etc/ssh/panelavo-move-keys/authorized_keys';
const PANELAVO_MOVE_TIMER_LINK = '/etc/systemd/system/timers.target.wants/panelavo-move-tend.timer';
const PANELAVO_MOVE_VERSION = 1;
const PANELAVO_MOVE_VERB = 'panelavo-move-v1';
// The old server puts the website back by itself when the new one was silent
// this long, or when the switch as a whole took longer than the hard limit.
const PANELAVO_MOVE_LEASE_SECONDS = 180;
const PANELAVO_MOVE_FREEZE_LIMIT_SECONDS = 2700;
// The new copy stops itself well before the old lease can end.
const PANELAVO_MOVE_FENCE_SECONDS = 75;
const PANELAVO_MOVE_SUBORDINATE_COUNT = 65536;
// Accounts of the operating system whose files keep their owner in a move.
const PANELAVO_MOVE_SYSTEM_OWNERS = ['www-data'];

/** A failure whose message may be shown to the Super Admin. */
class MoveProblem extends RuntimeException
{
    public function __construct(string $message, public readonly string $brokerCode = 'MOVE_FAILED')
    {
        parent::__construct($message);
    }
}

/** The other server did not answer; what it did is unknown. */
final class MoveUnreachable extends MoveProblem
{
}

/** The Super Admin cancelled the move. */
final class MoveCancelled extends MoveProblem
{
}

// --- State files -----------------------------------------------------------------

function moveIsId(mixed $value): bool
{
    return is_string($value) && preg_match('/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/', $value) === 1;
}

/** The private folder of a move: 'in' on the new server, 'out' on the old. */
function moveDirectory(string $side, string $id, bool $create = false): ?string
{
    if (!in_array($side, ['in', 'out'], true) || !moveIsId($id)) throw new MoveProblem('The move is not valid.', 'INVALID_REQUEST');
    $path = dirname(PANELAVO_MOVE_ROOT);
    foreach ([PANELAVO_MOVE_ROOT, PANELAVO_MOVE_ROOT . '/' . $side, PANELAVO_MOVE_ROOT . '/' . $side . '/' . $id] as $folder) {
        if (is_link($folder)) throw new MoveProblem('The move folder is not a real folder.', 'BROKER_INTEGRITY_FAILED');
        if (!is_dir($folder)) {
            if (!$create) return null;
            if (!is_dir($path)) mkdir($path, 0755, true);
            if (!@mkdir($folder, 0700) && !is_dir($folder)) throw new MoveProblem('The move folder could not be created.');
        }
        $stat = lstat($folder);
        if (!is_array($stat) || $stat['uid'] !== 0 || ($stat['mode'] & 0077) !== 0) {
            throw new MoveProblem('The move folder is not private to root.', 'BROKER_INTEGRITY_FAILED');
        }
        $path = $folder;
    }
    return $path;
}

function moveRead(string $path): ?array
{
    if (is_link($path) || !is_file($path)) return null;
    $value = json_decode((string) file_get_contents($path), true);
    return is_array($value) ? $value : null;
}

/** Replaces a private file and waits until it is on the disk. */
function moveWrite(string $path, array|string $value): void
{
    $content = is_array($value) ? json_encode($value, JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE | JSON_THROW_ON_ERROR) : $value;
    $temporary = $path . '.tmp-' . bin2hex(random_bytes(6));
    $handle = fopen($temporary, 'x');
    if ($handle === false) throw new MoveProblem('The state of the move could not be saved.');
    chmod($temporary, 0600);
    $saved = fwrite($handle, $content) === strlen($content) && fflush($handle) && fsync($handle);
    fclose($handle);
    if (!$saved || !rename($temporary, $path)) {
        @unlink($temporary);
        throw new MoveProblem('The state of the move could not be saved. The disk may be full.');
    }
    $folder = @fopen(dirname($path), 'r');
    if ($folder) {
        @fsync($folder);
        fclose($folder);
    }
}

/** An exclusive lock on one side of a move, held until the handle closes. */
function moveLock(string $directory, bool $wait = true)
{
    // 'e': a program started meanwhile must not keep the lock.
    $handle = fopen($directory . '/lock', 'ce');
    if ($handle === false) throw new MoveProblem('The move could not be locked.');
    $deadline = microtime(true) + 60;
    while (!flock($handle, LOCK_EX | LOCK_NB)) {
        if (!$wait || microtime(true) > $deadline) {
            fclose($handle);
            return null;
        }
        usleep(100000);
    }
    return $handle;
}

function moveLog(string $directory, string $line): void
{
    $line = gmdate('Y-m-d H:i:s') . ' ' . preg_replace('/[\x00-\x08\x0b-\x1f\x7f]/', ' ', moveRedact($line)) . "\n";
    $handle = @fopen($directory . '/log', 'a');
    if (!$handle) return;
    @chmod($directory . '/log', 0600);
    fwrite($handle, $line);
    fclose($handle);
}

function moveRedact(string $text): string
{
    $text = preg_replace('#(://[^:/\s@]*:)[^@\s]+@#', '$1[hidden]@', $text) ?? '';
    return preg_replace('/\b((?:password|passwd|secret|token|api[_-]?key)\w*\s*[=:]\s*)\S+/i', '$1[hidden]', $text) ?? '';
}

/** Turns the periodic root check on while any move needs it, and off again. */
function moveTimer(): void
{
    $busy = false;
    $any = false;
    foreach (['in', 'out'] as $side) {
        foreach (glob(PANELAVO_MOVE_ROOT . '/' . $side . '/*/state.json') ?: [] as $file) {
            $state = (string) (moveRead($file)['state'] ?? '');
            $any = $any || !in_array($state, ['', 'prepared', 'closed', 'cancelled'], true);
            $busy = $busy || in_array($state, ['connecting', 'copying', 'switching', 'starting', 'returning', 'cancelling', 'freezing', 'frozen', 'thawing'], true);
        }
    }
    $marker = PANELAVO_MOVE_ROOT . '/.busy';
    if ($busy) @touch($marker);
    else @unlink($marker);
    // This runs at every saved state; systemd is only asked when it changes.
    clearstatcache(true, PANELAVO_MOVE_TIMER_LINK);
    if (is_link(PANELAVO_MOVE_TIMER_LINK) !== $any) moveRun(['/usr/bin/systemctl', $any ? 'enable' : 'disable', '--now', 'panelavo-move-tend.timer'], 30);
}

// --- Running commands ------------------------------------------------------------

/**
 * Called about once a second while a command runs. The worker on the new
 * server renews its lease and notices a cancelled move here.
 */
function moveTick(): void
{
    $tick = $GLOBALS['panelavoMoveTick'] ?? null;
    if (is_callable($tick)) $tick();
}

/** Database clients read ~/.mylogin.cnf whatever they are told, and its password counts more than ours. */
const PANELAVO_MOVE_MYSQL = ['MYSQL_TEST_LOGIN_FILE' => '/dev/null'];
const PANELAVO_MOVE_ENVIRONMENT = ['PATH' => '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin', 'HOME' => '/root', 'LANG' => 'C.UTF-8'];

/**
 * Runs a command and returns code, stdout, stderr and timedOut. Options:
 * stdin (string or open stream), stdout (descriptor), env, cwd, limit, line (called
 * for each line of standard output instead of collecting it), descriptors
 * (further numbered descriptors), tick (called every second) and started (called with the open pipes before
 * a string is sent as input, so a command that waits for input first needs an
 * open stream there). Secrets go in env or stdin, never in the command: every
 * local user can read command lines.
 */
function moveRun(array $command, int $timeout = 120, array $options = []): array
{
    $stdin = $options['stdin'] ?? null;
    $limit = $options['limit'] ?? 4194304;
    $line = $options['line'] ?? null;
    $specification = [
        0 => is_resource($stdin) ? $stdin : (is_string($stdin) && $stdin !== '' ? ['pipe', 'r'] : ['file', '/dev/null', 'r']),
        1 => $options['stdout'] ?? ['pipe', 'w'],
        2 => ['pipe', 'w'],
    ] + ($options['descriptors'] ?? []);
    $process = proc_open($command, $specification, $pipes, $options['cwd'] ?? '/', ($options['env'] ?? []) + PANELAVO_MOVE_ENVIRONMENT);
    if (!is_resource($process)) throw new MoveProblem('A command could not be started: ' . basename((string) $command[0]));
    $input = is_string($stdin) ? $stdin : '';
    $written = 0;
    foreach ($pipes as $number => $pipe) if (in_array($number, [0, 1, 2], true)) stream_set_blocking($pipe, false);
    $stdout = $stderr = $partial = '';
    $deadline = microtime(true) + $timeout;
    $nextTick = microtime(true) + 1;
    $timedOut = false;
    $status = null;
    $take = static function (int $number, string $chunk) use (&$stdout, &$stderr, &$partial, $limit, $line): void {
        if ($number === 2) {
            $stderr = substr($stderr . $chunk, -65536);
        } elseif ($line !== null) {
            $partial .= $chunk;
            $parts = preg_split('/[\r\n]/', $partial);
            $partial = (string) array_pop($parts);
            foreach ($parts as $part) if ($part !== '') $line($part);
        } elseif (strlen($stdout) < $limit) {
            $stdout .= substr($chunk, 0, $limit - strlen($stdout));
        }
    };
    try {
        if (isset($options['started'])) $options['started']($pipes);
        while (true) {
            $read = array_filter([1 => $pipes[1] ?? null, 2 => $pipes[2]], static fn($pipe): bool => is_resource($pipe) && !feof($pipe));
            $write = isset($pipes[0]) && is_resource($pipes[0]) ? [$pipes[0]] : [];
            $except = null;
            if ($read || $write) {
                $ready = $read;
                @stream_select($ready, $write, $except, 0, 250000);
                foreach ($read as $number => $pipe) {
                    $chunk = (string) @fread($pipe, 65536);
                    if ($chunk !== '') $take($number, $chunk);
                }
                if ($write) {
                    $sent = @fwrite($pipes[0], substr($input, $written, 65536));
                    if ($sent === false || ($written += $sent) >= strlen($input)) {
                        fclose($pipes[0]);
                        unset($pipes[0]);
                    }
                }
            } else {
                usleep(20000);
            }
            $status = $status !== null && !$status['running'] ? $status : proc_get_status($process);
            if (!$status['running'] && !$read) break;
            // A child left behind may hold the pipes open; do not wait for it.
            if (!$status['running'] && !isset($ended)) $ended = microtime(true);
            if (isset($ended) && microtime(true) > $ended + 5) break;
            if (microtime(true) >= $deadline) {
                $timedOut = true;
                break;
            }
            if (microtime(true) >= $nextTick) {
                $nextTick = microtime(true) + 1;
                moveTick();
                if (isset($options['tick'])) $options['tick']();
            }
        }
    } finally {
        if (proc_get_status($process)['running']) moveKillTree($process);
        foreach ($pipes as $pipe) if (is_resource($pipe)) fclose($pipe);
        $closed = proc_close($process);
    }
    if ($line !== null && $partial !== '') $line($partial);
    $code = $timedOut ? 124 : ($closed >= 0 ? $closed : (int) ($status['exitcode'] ?? 1));
    return ['code' => $code, 'timedOut' => $timedOut, 'stdout' => $stdout, 'stderr' => trim($stderr)];
}

/** Starts a command whose output another one reads. See moveFinish(). */
function moveOpen(array $command, array $options = []): array
{
    $errors = tmpfile();
    $stdin = $options['stdin'] ?? null;
    $process = proc_open(
        $command,
        [0 => is_resource($stdin) ? $stdin : (is_string($stdin) ? ['pipe', 'r'] : ['file', '/dev/null', 'r']), 1 => ['pipe', 'w'], 2 => $errors],
        $pipes,
        $options['cwd'] ?? '/',
        ($options['env'] ?? []) + PANELAVO_MOVE_ENVIRONMENT,
    );
    if (!is_resource($process)) throw new MoveProblem('A command could not be started: ' . basename((string) $command[0]));
    if (isset($pipes[0])) {
        // Only for commands that read all their input before they print.
        fwrite($pipes[0], $stdin);
        fclose($pipes[0]);
    }
    return ['process' => $process, 'stdout' => $pipes[1], 'errors' => $errors];
}

/** Ends a command from moveOpen() and returns its code and errors. */
function moveFinish(array $source): array
{
    if (is_resource($source['stdout'])) fclose($source['stdout']);
    $deadline = microtime(true) + 20;
    // Before PHP 8.3 only the first look after the end has the exit code.
    while (($status = proc_get_status($source['process']))['running'] && microtime(true) < $deadline) usleep(50000);
    if ($status['running']) moveKillTree($source['process']);
    $closed = proc_close($source['process']);
    rewind($source['errors']);
    return ['code' => $closed >= 0 ? $closed : (int) $status['exitcode'], 'stderr' => trim((string) stream_get_contents($source['errors'], 65536))];
}

function moveKillTree($process): void
{
    $root = (int) proc_get_status($process)['pid'];
    $children = [];
    foreach (glob('/proc/[0-9]*/stat') ?: [] as $file) {
        $stat = (string) @file_get_contents($file);
        $rest = explode(' ', substr($stat, (int) strrpos($stat, ')') + 2));
        $children[(int) ($rest[1] ?? 0)][] = (int) $stat;
    }
    $all = [$root];
    for ($index = 0; $index < count($all); $index++) array_push($all, ...($children[$all[$index]] ?? []));
    foreach (array_reverse($all) as $pid) if ($pid > 1) @posix_kill($pid, SIGKILL);
}

/** Runs a command and fails with $message and its last error line. */
function moveMust(array $command, string $message, int $timeout = 120, array $options = []): string
{
    $result = moveRun($command, $timeout, $options);
    if ($result['code'] !== 0) throw new MoveProblem($message . moveReason($result));
    return $result['stdout'];
}

function moveReason(array $result): string
{
    if (!empty($result['timedOut'])) return ' It took too long.';
    $lines = array_values(array_filter(array_map('trim', preg_split('/\R/', (string) (($result['stderr'] ?? '') ?: ($result['stdout'] ?? ''))) ?: [])));
    // Nginx names the reason first and ends with "test failed".
    $lines = preg_grep('/\[emerg\]/', $lines) ?: $lines;
    $detail = $lines ? substr(moveRedact((string) preg_replace('/[^\x20-\x7e]/', ' ', end($lines))), 0, 300) : '';
    return $detail === '' ? ' (exit code ' . $result['code'] . ')' : ' ' . $detail;
}

function movePython(array $arguments): array
{
    return array_merge(['/usr/bin/python3', '-I', PANELAVO_MOVE_LIBEXEC . '/site-move-files.py'], $arguments);
}

// --- The accounts of a website ------------------------------------------------------

/** An account as this server's /etc/passwd has it, or null. */
function moveAccount(string $name): ?array
{
    $record = posix_getpwnam($name);
    if (!is_array($record)) return null;
    return ['name' => $record['name'], 'uid' => (int) $record['uid'], 'gid' => (int) $record['gid'], 'gecos' => $record['gecos'], 'home' => $record['dir'], 'shell' => $record['shell']];
}

function moveShadowHash(string $name): string
{
    foreach (file('/etc/shadow', FILE_IGNORE_NEW_LINES) ?: [] as $line) {
        $parts = explode(':', $line);
        if ($parts[0] === $name) return (string) ($parts[1] ?? '');
    }
    return '';
}

/**
 * The ids a website owns, as [inside, host, count] for a user namespace: the
 * site user is 0 inside, its container ids follow, then its further SSH and
 * FTP accounts, then the few system accounts whose files keep their owner.
 * $accounts are records of moveAccount(), the site user first; both servers
 * list them in the same order, so an inside id means the same account on both.
 */
function moveIds(array $accounts, ?array $subUid, ?array $subGid): array
{
    $uids = [[0, $accounts[0]['uid'], 1]];
    $gids = [[0, $accounts[0]['gid'], 1]];
    if ($subUid) $uids[] = [1, $subUid['start'], PANELAVO_MOVE_SUBORDINATE_COUNT];
    if ($subGid) $gids[] = [1, $subGid['start'], PANELAVO_MOVE_SUBORDINATE_COUNT];
    $usedUids = [$accounts[0]['uid'] => true];
    $usedGids = [$accounts[0]['gid'] => true];
    foreach (array_slice($accounts, 1) as $index => $account) {
        $inside = PANELAVO_MOVE_SUBORDINATE_COUNT + 1 + $index;
        if (!isset($usedUids[$account['uid']]) && $account['uid'] >= 1000) $uids[] = [$inside, $account['uid'], 1];
        if (!isset($usedGids[$account['gid']]) && $account['gid'] >= 1000) $gids[] = [$inside, $account['gid'], 1];
        $usedUids[$account['uid']] = $usedGids[$account['gid']] = true;
    }
    foreach (PANELAVO_MOVE_SYSTEM_OWNERS as $index => $name) {
        $account = moveAccount($name);
        if (!$account || $account['uid'] < 1 || $account['gid'] < 1) continue;
        $uids[] = [PANELAVO_MOVE_SUBORDINATE_COUNT + 1000 + $index, $account['uid'], 1];
        $gids[] = [PANELAVO_MOVE_SUBORDINATE_COUNT + 1000 + $index, $account['gid'], 1];
    }
    return ['uids' => $uids, 'gids' => $gids];
}

/** Host uids whose processes belong to the website (never a system account). */
function moveOwnUid(array $ids, int $uid): bool
{
    foreach ($ids['uids'] as [$inside, $start, $count]) {
        if ($inside < PANELAVO_MOVE_SUBORDINATE_COUNT + 1000 && $uid >= $start && $uid < $start + $count) return true;
    }
    return false;
}

function moveHome(string $user): string
{
    if (preg_match('/^[A-Za-z_][A-Za-z0-9._-]{1,63}$/', $user) !== 1) throw new MoveProblem('The website user name is not valid.');
    $home = '/home/' . $user;
    if (is_link($home) || !is_dir($home) || realpath($home) !== $home) throw new MoveProblem('The home folder of ' . $user . ' is not a real folder.');
    return $home;
}

/**
 * A command that runs $command in $home with root rights over the website's own
 * ids only: root makes a user namespace whose ids are exactly those of the
 * website, so files of anyone else stay out of reach whatever the command or
 * the website's links do. See moveNamespaceMain().
 */
function moveInside(array $ids, string $home, array $command): array
{
    return array_merge(
        [PHP_BINARY, PANELAVO_MOVE_BRIDGE, '--site-move-ns', json_encode(['home' => $home] + $ids, JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR), '--'],
        $command,
    );
}

/** Enters the namespace described by $specification and becomes $command. */
function moveEnterNamespace(array $specification, array $command): never
{
    $fail = static function (string $message): never {
        fwrite(STDERR, $message . "\n");
        exit(70);
    };
    $home = (string) ($specification['home'] ?? '');
    if (posix_geteuid() !== 0 || preg_match('#^/home/[A-Za-z_][A-Za-z0-9._-]{1,63}$#', $home) !== 1 || !$command || !str_starts_with((string) $command[0], '/')) $fail('The namespace request is not valid.');
    if (is_link($home) || !chdir($home) || getcwd() !== $home) $fail('The website home is not a real folder.');
    $maps = [];
    foreach (['uids', 'gids'] as $kind) {
        $maps[$kind] = '';
        foreach ((array) ($specification[$kind] ?? []) as $range) {
            [$inside, $host, $count] = array_map('intval', $range);
            if ($inside < 0 || $host < 1 || $count < 1) $fail('The id ranges are not valid.');
            $maps[$kind] .= $inside . ' ' . $host . ' ' . $count . "\n";
        }
        if ($maps[$kind] === '') $fail('The id ranges are missing.');
    }
    $sockets = stream_socket_pair(STREAM_PF_UNIX, STREAM_SOCK_STREAM, 0);
    $self = getmypid();
    // The child stays outside and writes the maps, so this process keeps its
    // pid and descriptors and nothing else holds them open afterwards.
    $child = pcntl_fork();
    if ($child < 0) $fail('A helper process could not be started.');
    if ($child === 0) {
        fclose($sockets[0]);
        $go = fread($sockets[1], 1);
        $written = $go === '1'
            && file_put_contents('/proc/' . $self . '/uid_map', $maps['uids']) !== false
            && file_put_contents('/proc/' . $self . '/gid_map', $maps['gids']) !== false;
        exit($written ? 0 : 1);
    }
    fclose($sockets[1]);
    $separate = pcntl_unshare(CLONE_NEWUSER);
    fwrite($sockets[0], $separate ? '1' : '0');
    fclose($sockets[0]);
    pcntl_waitpid($child, $status);
    if (!$separate || !pcntl_wifexited($status) || pcntl_wexitstatus($status) !== 0) $fail('The website id namespace could not be created.');
    if (!posix_initgroups('panelavo-no-such-user', 0) || !posix_setgid(0) || !posix_setuid(0) || posix_geteuid() !== 0) $fail('The website id namespace could not be entered.');
    pcntl_exec((string) $command[0], array_slice($command, 1), ['PATH' => '/usr/bin:/bin', 'HOME' => '/nonexistent', 'LANG' => 'C.UTF-8']);
    $fail('The command could not be started.');
}

function moveNamespaceMain(array $arguments): never
{
    if (count($arguments) < 5 || $arguments[3] !== '--') exit(64);
    $specification = json_decode((string) $arguments[2], true);
    if (!is_array($specification)) exit(64);
    moveEnterNamespace($specification, array_values(array_slice($arguments, 4)));
}

/**
 * Other disks mounted below a home. A disk (block device) is copied like a
 * folder; anything else (network folder, pseudo file system) is left out.
 */
function moveMounts(string $home): array
{
    $cross = [];
    $skip = [];
    foreach (file('/proc/self/mountinfo', FILE_IGNORE_NEW_LINES) ?: [] as $line) {
        [$left, $right] = array_pad(explode(' - ', $line, 2), 2, '');
        $point = stripcslashes((string) (explode(' ', $left)[4] ?? ''));
        if (!str_starts_with($point, $home . '/')) continue;
        $relative = substr($point, strlen($home) + 1);
        [$type, $source] = array_pad(explode(' ', $right), 2, '');
        if (str_starts_with($source, '/dev/') && in_array($type, ['ext4', 'ext3', 'ext2', 'xfs', 'btrfs', 'f2fs'], true)) $cross[] = $relative;
        // Container file systems of a running daemon are its own business.
        elseif (!str_starts_with($relative, '.local/share/docker/')) $skip[] = $relative;
        else $skip[] = $relative;
    }
    return ['cross' => array_values(array_unique($cross)), 'skip' => array_values(array_unique($skip))];
}

function moveScan(array $ids, string $home, array $mounts): array
{
    $output = moveMust(movePython(['scan', $home, json_encode($ids + $mounts, JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR)]), 'The files of the website could not be listed.', 3600, ['limit' => 67108864]);
    $scan = json_decode($output, true);
    if (!is_array($scan)) throw new MoveProblem('The files of the website could not be listed.');
    return $scan;
}

// --- Nginx --------------------------------------------------------------------------

const PANELAVO_MOVE_VHOSTS = '/etc/nginx/sites-enabled';
const PANELAVO_MOVE_CERTIFICATES = '/etc/nginx/ssl-certificates';
const PANELAVO_MOVE_NGINX = '/etc/nginx/panelavo-moves';

function moveVhostPath(string $domain): string
{
    if (preg_match('/^(?=.{1,253}$)[a-z0-9-]+(\.[a-z0-9-]+)+$/', $domain) !== 1) throw new MoveProblem('The website address is not valid.');
    return PANELAVO_MOVE_VHOSTS . '/' . $domain . '.conf';
}

/** Limits of a PHP pool that people tune by hand; CloudPanel has no setting for them. */
const PANELAVO_MOVE_POOL_NAMES = ['pm', 'pm.max_children', 'pm.start_servers', 'pm.min_spare_servers', 'pm.max_spare_servers', 'pm.max_requests', 'pm.process_idle_timeout', 'request_terminate_timeout'];
const PANELAVO_MOVE_POOL = '/^[ \t]*(pm|pm\.max_children|pm\.start_servers|pm\.min_spare_servers|pm\.max_spare_servers|pm\.max_requests|pm\.process_idle_timeout|request_terminate_timeout)[ \t]*=[ \t]*([a-z0-9]{1,12})[ \t]*$/m';

function movePoolPath(string $domain, string $version): string
{
    if (preg_match('/^\d\.\d$/D', $version) !== 1) throw new MoveProblem('The PHP version is not valid.');
    return '/etc/php/' . $version . '/fpm/pool.d/' . basename(moveVhostPath($domain));
}

/** @return array<string, string> */
function movePoolLimits(string $domain, string $version): array
{
    $path = movePoolPath($domain, $version);
    preg_match_all(PANELAVO_MOVE_POOL, is_file($path) ? (string) file_get_contents($path) : '', $matches);
    return array_combine($matches[1], $matches[2]);
}

/**
 * Splits an nginx configuration into [name, arguments, children or null], with
 * the rules of Nginx itself (ngx_conf_read_token): only blank, tab and line end
 * separate words, a word ends at a blank, ";" or "{", and "#" and quotes only
 * mean something at the start of a word. Whatever Nginx could read in another
 * way is refused, because these checks decide what root loads. {{name}} is a
 * placeholder of a CloudPanel template.
 */
function moveNginxParse(string $text): array
{
    $broken = new MoveProblem('The web server configuration of the website could not be read.');
    if (preg_match('/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/', $text) === 1) throw $broken;
    $done = [[]];
    $open = [];
    $words = [];
    $size = strlen($text);
    $blank = " \t\r\n";
    for ($at = 0; ($at += strspn($text, $blank, $at)) < $size;) {
        $char = $text[$at];
        if ($char === '#') {
            $at += strcspn($text, "\n", $at);
        } elseif ($char === ';') {
            if ($words) $done[count($open)][] = [$words[0], array_slice($words, 1), null];
            $words = [];
            $at++;
        } elseif ($char === '}') {
            if ($words || !$open) throw $broken;
            $children = array_pop($done);
            $head = array_pop($open);
            $done[count($open)][] = [$head[0], array_slice($head, 1), $children];
            $at++;
        } elseif (preg_match('/\G\{\{[a-z0-9_]+\}\}(?=[\s;}#]|$)/D', $text, $match, 0, $at) === 1 && !$words) {
            // A placeholder of its own stands for whole directives.
            $done[count($open)][] = [$match[0], [], null];
            $at += strlen($match[0]);
        } elseif ($char === '{' && preg_match('/\G\{\{[a-z0-9_]+\}\}/', $text, $match, 0, $at) !== 1) {
            if (!$words) throw $broken;
            $open[] = $words;
            $done[] = [];
            $words = [];
            $at++;
        } elseif ($char === '"' || $char === "'") {
            if (preg_match($char === '"' ? '/\G"((?:[^"\\\\]++|\\\\.)*+)"(?=[ \t\r\n;{)]|$)/sD' : "/\\G'((?:[^'\\\\]++|\\\\.)*+)'(?=[ \\t\\r\\n;{)]|$)/sD", $text, $match, 0, $at) !== 1) throw $broken;
            $words[] = moveNginxWord($match[1]);
            $at += strlen($match[0]);
        } else {
            $start = $at;
            while (($at += strcspn($text, " \t\r\n;{\\$", $at)) < $size) {
                if ($text[$at] === '\\') {
                    $at += 2;
                } elseif ($text[$at] === '$') {
                    // After "$" Nginx takes "{" as part of the word, whatever follows.
                    if (preg_match('/\G\$(?!\{)|\G\$\{[A-Za-z0-9_]+\}/', $text, $match, 0, $at) !== 1) throw $broken;
                    $at += strlen($match[0]);
                } elseif (preg_match('/\G\{\{[a-z0-9_]+\}\}/', $text, $match, 0, $at) === 1) {
                    $at += strlen($match[0]);
                } else {
                    break;
                }
            }
            if ($at >= $size) throw $broken;
            $words[] = moveNginxWord(substr($text, $start, $at - $start));
        }
    }
    if ($open || $words) throw $broken;
    return $done[0];
}

/** Every word of a parsed configuration. */
function moveNginxWords(array $parsed): array
{
    $words = [];
    foreach ($parsed as [$name, $arguments, $children]) array_push($words, $name, ...$arguments, ...moveNginxWords($children ?? []));
    return $words;
}

function moveNginxWord(string $word): string
{
    return strtr($word, ['\\"' => '"', "\\'" => "'", '\\\\' => '\\', '\\t' => "\t", '\\r' => "\r", '\\n' => "\n"]);
}

/**
 * What a vhost defines for every website of the server, in lower case as Nginx
 * compares it: variables of its maps and lists, groups of servers, and names
 * in its patterns, which take a variable of that name away from the others.
 */
function moveSharedNames(array $parsed): array
{
    $shared = ['variables' => [], 'groups' => [], 'patterns' => []];
    preg_match_all('/\(\?(?:P?<|\')([A-Za-z_]\w*)[>\']/', implode("\n", moveNginxWords($parsed)), $patterns);
    foreach ($patterns[1] as $name) $shared['patterns'][strtolower($name)] = true;
    foreach ($parsed as $item) {
        [$name, $arguments, $children] = $item;
        if ($children === null) continue;
        if (in_array($name, ['map', 'geo', 'split_clients'], true)) $shared['variables'][strtolower(ltrim((string) end($arguments), '$'))] = json_encode($item, JSON_INVALID_UTF8_SUBSTITUTE);
        elseif ($name === 'upstream') $shared['groups'][strtolower((string) ($arguments[0] ?? ''))] = true;
    }
    return $shared;
}

/**
 * Names of $shared that mean something else in another file: Nginx silently
 * lets the last definition win, for all websites. $others: texts by file name.
 */
function moveSharedConflicts(array $shared, array $others): array
{
    $found = ['variables' => [], 'groups' => [], 'patterns' => []];
    if (!array_filter($shared)) return $found;
    foreach ($others as $file => $text) {
        preg_match_all('/\$\{?([A-Za-z0-9_]+)/', $text, $used);
        preg_match_all('#_pass\s+["\']?(?:[a-z]+://)?([^\s;/:"\'$?]+)#i', $text, $passed);
        $used = array_flip(array_map('strtolower', $used[1]));
        $passed = array_flip(array_map('strtolower', $passed[1]));
        try {
            $there = moveSharedNames(moveNginxParse($text));
        } catch (MoveProblem) {
            $there = ['variables' => [], 'groups' => [], 'patterns' => []];
        }
        foreach (array_keys(array_intersect_key($shared['patterns'], $there['variables'])) as $name) $found['patterns'][$name] = (string) $file;
        foreach ($shared['variables'] as $name => $definition) if (isset($used[$name]) && ($there['variables'][$name] ?? null) !== $definition) $found['variables'][$name] = (string) $file;
        foreach (array_keys($shared['groups']) as $name) if (isset($passed[$name]) || isset($there['groups'][$name])) $found['groups'][$name] = (string) $file;
    }
    return $found;
}

/** Gives variables of a vhost names of their own. */
function moveRenameVariables(string $text, array $names, string $suffix): string
{
    if (!$names) return $text;
    return (string) preg_replace('/(\$\{?(?:' . implode('|', array_map(static fn(string|int $name): string => preg_quote((string) $name, '/'), $names)) . '))(?![A-Za-z0-9_])/i', '${1}_' . $suffix, $text);
}

/** Public servers of a rendered vhost: listen lines, names and TLS state. */
function movePublicServers(array $parsed): array
{
    $servers = [];
    foreach ($parsed as [$name, , $children]) {
        if ($name !== 'server' || $children === null) continue;
        $listen = [];
        $names = [];
        $tls = false;
        foreach ($children as [$directive, $arguments]) {
            if ($directive === 'listen' && moveListens($arguments) && !str_ends_with($arguments[0], '8080')) {
                $listen[] = implode(' ', array_diff($arguments, ['default_server']));
                $tls = $tls || in_array('ssl', $arguments, true) || in_array('quic', $arguments, true);
            }
            if ($directive === 'server_name') array_push($names, ...array_map('strtolower', $arguments));
        }
        if ($listen) $servers[] = ['listen' => $listen, 'names' => array_values(array_unique($names)), 'tls' => $tls];
    }
    return $servers;
}

/**
 * Whether a listen line takes only what every website takes. An address of its
 * own, "ssl" on the port for plain HTTP or a proxy protocol would change how
 * the other websites of the server answer.
 */
function moveListens(array $arguments): bool
{
    if (preg_match('/^(?:\[::\]:|\*:|0\.0\.0\.0:)?(80|443|8080)$/D', (string) ($arguments[0] ?? ''), $match) !== 1) return false;
    return !array_diff(array_slice($arguments, 1), $match[1] === '443' ? ['ssl', 'http2', 'quic', 'reuseport', 'default_server'] : ['http2', 'reuseport', 'default_server']);
}

/** Every name in the web server configuration, also of its inner servers. */
function moveServerNames(array $parsed): array
{
    $names = [];
    foreach ($parsed as [$name, , $children]) {
        if ($name !== 'server' || $children === null) continue;
        foreach ($children as [$directive, $arguments]) if ($directive === 'server_name') foreach ($arguments as $argument) $names[strtolower(rtrim($argument, '.'))] = true;
    }
    return array_map('strval', array_keys($names));
}

/** Every name the website answers to, exact names first. */
function movePublicNames(array $servers): array
{
    $names = [];
    foreach ($servers as $server) foreach ($server['names'] as $name) {
        if (preg_match('/^(?:\*\.)?(?=.{1,253}$)[a-z0-9-]+(\.[a-z0-9-]+)+$/', $name) === 1) $names[$name] = true;
    }
    return array_keys($names);
}

function moveNginxReload(): void
{
    $test = moveRun(['/usr/sbin/nginx', '-t'], 60);
    if ($test['code'] !== 0) throw new MoveProblem('Nginx refused the configuration.' . moveReason($test));
    moveMust(['/usr/bin/systemctl', 'reload', 'nginx'], 'Nginx could not reload.', 60);
}

/**
 * Replaces files of the nginx configuration together: all of them pass
 * `nginx -t` and are loaded, or all of them are put back. null removes a file.
 */
function moveNginxFiles(array $files, bool $reload = true): void
{
    $previous = [];
    foreach ($files as $path => $content) {
        if (is_link($path)) throw new MoveProblem('A web server configuration file is a link: ' . basename($path));
        $previous[$path] = is_file($path) ? (string) file_get_contents($path) : null;
    }
    $put = static function (array $contents): void {
        foreach ($contents as $path => $content) {
            if ($content === null) {
                @unlink($path);
                continue;
            }
            $temporary = $path . '.panelavo-tmp';
            if (file_put_contents($temporary, $content) !== strlen($content)) throw new MoveProblem('A web server configuration file could not be written.');
            chmod($temporary, 0644);
            rename($temporary, $path);
        }
    };
    try {
        $put($files);
        $test = moveRun(['/usr/sbin/nginx', '-t'], 60);
        if ($test['code'] !== 0) throw new MoveProblem('Nginx refused the configuration.' . moveReason($test));
        foreach (preg_split('/\R/', $test['stderr']) ?: [] as $warning) {
            if (preg_match('/conflicting server name "([^"]+)"/', $warning, $match) === 1 && moveNameElsewhere($files, $match[1])) {
                throw new MoveProblem('Another website on this server already answers to ' . $match[1] . '.');
            }
        }
    } catch (Throwable $error) {
        $put($previous);
        throw $error;
    }
    if ($reload) moveMust(['/usr/bin/systemctl', 'reload', 'nginx'], 'Nginx could not reload.', 60);
}

/** Whether one of $files and another file name the same server. Nginx warns about a name that one file has twice as well. */
function moveNameElsewhere(array $files, string $name): bool
{
    $found = [];
    $pattern = '/\bserver_name\s(?:[^;]*[\s"\'])?' . preg_quote($name, '/') . '\.?["\']?[\s;]/i';
    foreach (['/etc/nginx/nginx.conf', ...(glob('/etc/nginx/conf.d/*') ?: []), ...(glob(PANELAVO_MOVE_VHOSTS . '/*') ?: [])] as $path) {
        if (is_file($path) && preg_match($pattern, (string) @file_get_contents($path)) === 1) $found[isset($files[$path]) ? 'here' : 'there'] = true;
    }
    return count($found) === 2;
}

/** Tests $text in place of the file $path, without Nginx loading it. */
function moveNginxTry(string $path, string $text): void
{
    $include = '#^(\s*include\s+)' . preg_quote(PANELAVO_MOVE_VHOSTS, '#') . '/\*(\.conf)?\s*;#m';
    $main = (string) @file_get_contents('/etc/nginx/nginx.conf');
    if (preg_match($include, $main) !== 1) return;
    if (!is_dir(PANELAVO_MOVE_NGINX)) mkdir(PANELAVO_MOVE_NGINX, 0700);
    $folder = PANELAVO_MOVE_NGINX . '/try-' . bin2hex(random_bytes(6));
    // Beside nginx.conf, because short include paths start at its folder.
    $copy = '/etc/nginx/panelavo-' . basename($folder) . '.conf';
    if (!mkdir($folder, 0700)) throw new MoveProblem('The web server configuration could not be tested.');
    try {
        foreach (glob(PANELAVO_MOVE_VHOSTS . '/*') ?: [] as $file) if ($file !== $path) symlink($file, $folder . '/' . basename($file));
        file_put_contents($folder . '/' . basename($path), $text);
        file_put_contents($copy, (string) preg_replace($include, '${1}' . $folder . '/*${2};', $main));
        $test = moveRun(['/usr/sbin/nginx', '-t', '-c', $copy], 60);
        if ($test['code'] !== 0) throw new MoveProblem('Nginx on this server does not accept the configuration of ' . basename($path, '.conf') . '.' . moveReason($test));
    } finally {
        foreach (glob($folder . '/*') ?: [] as $file) unlink($file);
        @rmdir($folder);
        @unlink($copy);
    }
}

/** The file CloudPanel would write from a vhost template, as text. $model comes from siteModel(). */
function moveRenderVhost(object $model, string $type, string $template): string
{
    $kind = [Site::TYPE_PHP => 'Php', Site::TYPE_NODEJS => 'Nodejs', Site::TYPE_STATIC => 'Static', Site::TYPE_PYTHON => 'Python', Site::TYPE_REVERSE_PROXY => 'ReverseProxy'][$type] ?? '';
    $class = 'App\\Site\\Nginx\\Vhost\\' . $kind . 'Template';
    if (!class_exists($class)) throw new MoveProblem('This CloudPanel version prepares its web server configuration in an unknown way.');
    $vhost = new $class($model);
    $vhost->setContent($template);
    $vhost->build();
    $vhost->removeEmptyPlaceholders();
    return (string) $vhost->getContent();
}

/**
 * A vhost template that gives the file $live, which somebody changed beside
 * the vhost editor, or null when that is not certain. Placeholders stay where
 * nobody touched their lines. $render turns any piece of a template into text.
 */
function moveMergedTemplate(string $template, string $live, callable $render): ?string
{
    if (str_contains($live, '{{')) return null;
    $plain = static fn(string $line): string => trim((string) preg_replace('/\s+/', ' ', $line));
    $lines = static fn(string $text): array => preg_split('/\R/', $text) ?: [];
    $pieces = $lines($template);
    $made = [];
    $owned = [];
    foreach ($pieces as $number => $piece) {
        foreach ($lines(str_contains($piece, '{{') ? $render($piece) : $piece) as $line) if ($plain($line) !== '') {
            $owned[$number][] = count($made);
            $made[] = $plain($line);
        }
    }
    $wanted = array_values(array_filter($lines($live), static fn(string $line): bool => $plain($line) !== ''));
    $there = array_map($plain, $wanted);
    // The longest common run of lines, as in diff.
    [$left, $right] = [count($made), count($there)];
    if ($left * $right > 4000000) return null;
    $length = [$left => array_fill(0, $right + 1, 0)];
    for ($a = $left - 1; $a >= 0; $a--) {
        $length[$a] = array_fill(0, $right + 1, 0);
        for ($b = $right - 1; $b >= 0; $b--) $length[$a][$b] = $made[$a] === $there[$b] ? $length[$a + 1][$b + 1] + 1 : max($length[$a + 1][$b], $length[$a][$b + 1]);
    }
    $at = [];
    for ($a = $b = 0; $a < $left && $b < $right;) {
        if ($made[$a] === $there[$b]) $at[$a++] = $b++;
        elseif ($length[$a + 1][$b] >= $length[$a][$b + 1]) $a++;
        else $b++;
    }
    $result = [];
    $next = 0;
    $copy = static function (int $until) use (&$result, &$next, $wanted): void {
        while ($next < $until) $result[] = $wanted[$next++];
    };
    foreach ($pieces as $number => $piece) {
        $own = $owned[$number] ?? [];
        $found = array_values(array_intersect_key($at, array_flip($own)));
        if (!$own) {
            $result[] = $piece;
        } elseif (count($found) === count($own) && end($found) - $found[0] === count($own) - 1) {
            $copy($found[0]);
            $result[] = $piece;
            $next = end($found) + 1;
        } else {
            foreach ($found as $position) $copy($position + 1);
        }
    }
    $copy($right);
    // A placeholder without a value now leaves no trace in the result, so it
    // must at least stand in a block as deep as before.
    $places = static function (array $pieces): array {
        $depth = 0;
        $places = [];
        foreach ($pieces as $piece) {
            if (preg_match('/^\s*(\{\{[^{}]*\}\})\s*$/', $piece, $match) === 1) $places[] = $match[1] . $depth;
            $code = (string) preg_replace('/\{\{[^{}]*\}\}|^\s*#.*$|"[^"]*"|\'[^\']*\'/', '', $piece);
            $depth += substr_count($code, '{') - substr_count($code, '}');
        }
        return $places;
    };
    if (array_diff($places($result), $places($pieces))) return null;
    $merged = implode("\n", $result);
    return moveNginxParse($render($merged)) === moveNginxParse($live) ? $merged : null;
}

/** Every directive with the blocks around it, for comparing two files. */
function moveNginxLines(array $parsed, string $around = ''): array
{
    $lines = [];
    foreach ($parsed as [$name, $arguments, $children]) {
        $line = implode(' ', [$name, ...$arguments]);
        if ($children === null) $lines[] = $around === '' ? $line . ';' : $around . ' { ' . $line . '; }';
        else array_push($lines, ...moveNginxLines($children, $name === 'server' ? $around : trim($around . ' ' . $line)));
    }
    return $lines;
}

/** Vhost text whose servers answer 503 to everyone but these addresses. */
function moveHeldVhost(string $text, string $header, array $addresses): string
{
    // The address of the connection itself: a forwarded visitor comes from the
    // old server, whose requests also carry the secret header of the move.
    $name = 'panelavo_hold_' . substr(hash('sha256', $header . $text), 0, 12);
    $held = (string) preg_replace('/(?<![^\s;{}])(server\s*)\{/', '${1}{ if ($' . $name . ') { return 503; }', $text);
    foreach (moveNginxParse($held) as [$directive, , $children]) {
        if ($directive === 'server' && array_slice($children[0] ?? [], 0, 2) !== ['if', ['($' . $name . ')']]) throw new MoveProblem('The web server configuration of the website is written in a way that cannot be closed for visitors during the switch. Start each server with "server {".');
    }
    $before = 'geo $realip_remote_addr $' . $name . "_far { #panel:hold\n  default 1;\n";
    foreach (array_unique(['127.0.0.0/8', '::1', ...$addresses]) as $address) $before .= '  ' . $address . " 0;\n";
    return $before . "}\n" . 'map "$' . $name . '_far$http_x_panelavo_fwd_' . $header . '" $' . $name . " {\n  default 0;\n  1 1;\n}\n" . $held;
}

/** The page visitors see while the last changes are copied. */
function moveWaitingVhost(string $domain, array $servers): string
{
    $page = '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="refresh" content="10">'
        . '<title>Back in a moment</title><body style="font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:20vh auto;padding:0 1rem">'
        . '<h1 style="font-size:1.4rem">Back in a moment</h1><p>This website is being updated. The page reloads by itself.</p></body></html>';
    return moveVhostServers($domain, $servers, static fn(): string => "  default_type text/html;\n  add_header Retry-After 15 always;\n  add_header Cache-Control no-store always;\n  location / {\n    return 503 '" . $page . "';\n  }\n");
}

function moveVhostServers(string $domain, array $servers, callable $body): string
{
    $text = '';
    foreach ($servers as $server) {
        $names = array_values(array_filter($server['names'], static fn(string $name): bool => preg_match('/^(?:\*\.)?[a-z0-9.-]+$/', $name) === 1));
        if (!$names) $names = [$domain];
        $text .= "server {\n";
        foreach ($server['listen'] as $listen) {
            if (preg_match('/^[\[\]:.*0-9]+(?: (?:ssl|http2|quic|reuseport))*$/', $listen) !== 1) throw new MoveProblem('The web server configuration has a listen line that cannot be reused.');
            // Two files may not both ask for reuseport on one address.
            $text .= '  listen ' . str_replace(' reuseport', '', $listen) . ";\n";
        }
        if ($server['tls']) {
            $text .= '  ssl_certificate_key ' . PANELAVO_MOVE_CERTIFICATES . '/' . $domain . ".key;\n";
            $text .= '  ssl_certificate ' . PANELAVO_MOVE_CERTIFICATES . '/' . $domain . ".crt;\n";
        }
        $text .= '  server_name ' . implode(' ', $names) . ";\n  access_log off;\n" . $body($server) . "}\n";
    }
    return $text;
}

/** DNS names a PEM certificate covers; the common name when it lists none. */
function moveCertificateNames(string $pem): array
{
    $parsed = @openssl_x509_parse($pem);
    if (!is_array($parsed)) return [];
    preg_match_all('/DNS:([^,\s]+)/', (string) ($parsed['extensions']['subjectAltName'] ?? ''), $matches);
    $names = $matches[1] ?: array_filter([(string) ($parsed['subject']['CN'] ?? '')]);
    return array_values(array_unique(array_map('strtolower', $names)));
}

function moveCertificateExpired(string $pem): bool
{
    return (int) ((@openssl_x509_parse($pem) ?: [])['validTo_time_t'] ?? 0) < time();
}

function moveCertificateCovers(array $covered, string $name): bool
{
    return in_array($name, $covered, true) || in_array('*.' . substr($name, (int) strpos($name, '.') + 1), $covered, true);
}

/** Asks this or another server for a page and returns its status code, or 0. */
function moveHttpStatus(string $url, string $name, string $address, array $extra = []): int
{
    $port = str_starts_with($url, 'https:') ? 443 : (int) (parse_url($url, PHP_URL_PORT) ?: 80);
    $result = moveRun(array_merge(
        ['/usr/bin/curl', '--silent', '--insecure', '--noproxy', '*', '--output', '/dev/null', '--write-out', '%{http_code}', '--max-time', '25', '--connect-timeout', '8',
            '--resolve', $name . ':' . $port . ':' . $address],
        $extra,
        ['--', $url],
    ), 35);
    return $result['code'] === 0 ? (int) $result['stdout'] : 0;
}

// --- Addresses ----------------------------------------------------------------------

function moveOwnAddresses(): array
{
    $addresses = [];
    foreach (net_get_interfaces() ?: [] as $interface) {
        foreach ($interface['unicast'] ?? [] as $unicast) if (is_string($unicast['address'] ?? null)) $addresses[] = $unicast['address'];
    }
    return $addresses;
}

/** A value that is new after every start of this server. */
function moveBootId(): string
{
    return trim((string) @file_get_contents('/proc/sys/kernel/random/boot_id'));
}

function movePublicIpv4(mixed $value): bool
{
    if (!is_string($value) || filter_var($value, FILTER_VALIDATE_IP, FILTER_FLAG_IPV4 | FILTER_FLAG_NO_PRIV_RANGE | FILTER_FLAG_NO_RES_RANGE) === false) return false;
    $number = ip2long($value);
    foreach ([['100.64.0.0', 10], ['192.0.0.0', 24], ['198.18.0.0', 15], ['224.0.0.0', 4]] as [$network, $bits]) {
        if (($number >> (32 - $bits)) === (ip2long($network) >> (32 - $bits))) return false;
    }
    return true;
}

/** A public IPv4 address that is not this server's own. */
function movePublicAddress(mixed $value): bool
{
    return movePublicIpv4($value) && !in_array($value, moveOwnAddresses(), true);
}

/** The SSH port, the public address and the host key of this server. */
function moveSshIdentity(): array
{
    $settings = moveRun(['/usr/sbin/sshd', '-T', '-C', 'user=' . PANELAVO_MOVE_USER . ',host=localhost,addr=127.0.0.1'], 15)['stdout'];
    $port = preg_match('/^port (\d+)$/m', $settings, $match) === 1 ? (int) $match[1] : 22;
    if (!str_contains($settings, 'authorizedkeysfile ' . PANELAVO_MOVE_KEYS)) {
        throw new MoveProblem('This server is not prepared for moving websites. Run the server setup of this version once, then try again.', 'MOVE_NOT_INSTALLED');
    }
    return ['port' => $port, 'hostKey' => accountSshHostKey()['hostKey']];
}

// --- Marks that keep others out ------------------------------------------------------

/** Where the mark of a website that must not change lies. */
function moveMarkPath(string $domain): string
{
    return PANELAVO_MOVE_ROOT . '/marks/' . hash('sha256', strtolower($domain)) . '.json';
}

function moveMark(string $domain, ?array $mark): void
{
    $folder = PANELAVO_MOVE_ROOT . '/marks';
    if ($mark === null) {
        @unlink(moveMarkPath($domain));
        return;
    }
    if (!is_dir($folder)) mkdir($folder, 0700, true);
    moveWrite(moveMarkPath($domain), $mark + ['domain' => strtolower($domain)]);
}
