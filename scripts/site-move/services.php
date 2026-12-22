<?php

declare(strict_types=1);

// What a website runs: containers, PM2, services, cron and programs started by
// hand. The old server reads it before the switch, stops all of it, and starts
// it again when the move is undone; the new server starts the same list.

/**
 * Closes every descriptor above standard error before the website's account
 * takes over: a daemon it leaves behind must not keep root's locks or its
 * database connection open.
 */
const PANELAVO_MOVE_CLOSE = 'for d in /proc/$$/fd/*; do n=${d##*/}; if [ "$n" -gt 2 ] 2>/dev/null; then eval "exec $n>&-"; fi; done; exec "$@"';

/**
 * Runs a command as a website account, without PAM (the account may be expired).
 * With the option 'stays' it gets a systemd scope of its own: what it leaves
 * running must not end together with the service or SSH session that began it,
 * nor keep the priority and the private file mode of the program that did.
 */
function moveUserRun(array $account, array $command, int $timeout = 120, array $options = []): array
{
    $home = '/home/' . $account['name'];
    $runtime = '/run/user/' . $account['uid'];
    $environment = ($options['env'] ?? []) + [
        'PATH' => implode(':', sitePathDirs($home)),
        'HOME' => $home,
        'USER' => $account['name'],
        'LOGNAME' => $account['name'],
        'SHELL' => '/bin/bash',
        'XDG_RUNTIME_DIR' => $runtime,
        'DBUS_SESSION_BUS_ADDRESS' => 'unix:path=' . $runtime . '/bus',
        'DOCKER_HOST' => 'unix://' . $runtime . '/docker.sock',
    ];
    $scope = !empty($options['stays']) ? ['/usr/bin/systemd-run', '--quiet', '--collect', '--scope', '--nice=0', '--unit=panelavo-site-' . $account['uid'] . '-' . bin2hex(random_bytes(4)), '--'] : [];
    return moveRun(
        array_merge($scope, ['/bin/bash', '-c', ($scope ? 'umask 022; ' : '') . PANELAVO_MOVE_CLOSE, 'bash', '/usr/bin/setpriv', '--reuid=' . $account['uid'], '--regid=' . $account['gid'], '--init-groups', '--'], $command),
        $timeout,
        ['env' => $environment, 'cwd' => '/'] + $options,
    );
}

// --- Processes ------------------------------------------------------------------------

/**
 * Every process: pid => ppid, uid, name, argv, cgroup, tty, start. Without the
 * helpers that read the website for the new server: they wear its number, and
 * stopping them would end the copy.
 */
function moveProcesses(): array
{
    $mover = function_exists('posix_getpwnam') ? posix_getpwnam(PANELAVO_MOVE_USER)['uid'] ?? null : null;
    $boot = microtime(true) - (float) @file_get_contents('/proc/uptime');
    $processes = [];
    foreach (glob('/proc/[0-9]*') ?: [] as $folder) {
        $status = (string) @file_get_contents($folder . '/status');
        if (preg_match('/^PPid:\s*(\d+)$/m', $status, $parent) !== 1 || preg_match('/^Uid:\s*(\d+)/m', $status, $uid) !== 1) continue;
        if (preg_match('/^State:\s*[ZX]/m', $status) === 1) continue;
        $stat = (string) @file_get_contents($folder . '/stat');
        $fields = explode(' ', substr($stat, (int) strrpos($stat, ')') + 2));
        $command = rtrim((string) @file_get_contents($folder . '/cmdline'), "\0");
        preg_match('/^Name:\s*(.*)$/m', $status, $name);
        $processes[(int) basename($folder)] = [
            'ppid' => (int) $parent[1],
            'uid' => (int) $uid[1],
            'name' => (string) ($name[1] ?? ''),
            'argv' => $command === '' ? [] : explode("\0", $command),
            'cgroup' => trim((string) preg_replace('/^.*:/', '', trim((string) @file_get_contents($folder . '/cgroup')))),
            'tty' => (int) ($fields[4] ?? 0) !== 0,
            // Counted in hundredths of a second since the server started.
            'start' => $boot + (int) ($fields[19] ?? 0) / 100,
        ];
    }
    return $mover === null ? $processes : moveWithoutHelpers($processes, $mover);
}

/** Leaves out what an SSH session of the account $mover started. */
function moveWithoutHelpers(array $processes, int $mover): array
{
    return array_filter($processes, static function (array $process) use ($processes, $mover): bool {
        for ($depth = 0; $depth < 64; $depth++) {
            if ($process['uid'] === $mover) return false;
            if (!isset($processes[$process['ppid']])) return true;
            $process = $processes[$process['ppid']];
        }
        return true;
    });
}

/** When the request of the panel that runs this process began, null for any other process. */
function movePanelRequest(int $pid, array $processes): ?float
{
    for ($depth = 0; $depth < 64 && isset($processes[$pid]); $depth++, $pid = $processes[$pid]['ppid']) {
        ['uid' => $uid, 'argv' => $argv, 'start' => $start] = $processes[$pid];
        if ($uid !== 0 || !str_starts_with(basename($argv[0] ?? ''), 'php')) continue;
        if (basename($argv[1] ?? '') === 'cloudpanel-bridge.php') return str_starts_with($argv[2] ?? '', '--site-move-') ? null : $start;
    }
    return null;
}

/**
 * What runs of a website, with the start of the panel's request behind it as
 * 'request'. From the moment $marked that a website is marked as being moved,
 * the panel refuses every change, so requests that began later only read for a
 * page and are left out. PHP-FPM keeps idle workers that get no requests while
 * Nginx answers 503.
 */
function moveWebsitePrograms(array $ids, float $marked = INF, bool $php = false): array
{
    $processes = moveProcesses();
    $programs = [];
    foreach ($processes as $pid => $process) {
        if (!moveOwnUid($ids, $process['uid']) || !$php && str_starts_with($process['name'], 'php-fpm')) continue;
        $request = movePanelRequest($pid, $processes);
        // The start is only known to a hundredth of a second.
        if ($request === null || $request <= $marked + 0.05) $programs[$pid] = ['request' => $request] + $process;
    }
    return $programs;
}

/** The service of the server that keeps this program running, '' for none. */
function moveKeptBy(int $pid, array $processes): string
{
    if (preg_match('#^/system\.slice/(?:system-[^/]+\.slice/)?([^/]+\.service)(?:/|$)#', $processes[$pid]['cgroup'], $match) !== 1) return '';
    $main = (int) moveRun(['/usr/bin/systemctl', 'show', '--property=MainPID', '--value', '--', $match[1]], 20)['stdout'];
    for ($depth = 0; $main > 1 && $depth < 64 && isset($processes[$pid]); $depth++, $pid = $processes[$pid]['ppid']) if ($pid === $main) return $match[1];
    return '';
}

/**
 * Sorts the processes of a website by what started them, so that nothing is
 * stopped that could not be started again: docker, manager (the user's systemd),
 * units (its services), pm2, php, cron, supervisor, services (root units with
 * its User=), session (SSH or FTP) and manual. $own tells whether a uid is the
 * website's, $units names the root units that run as it.
 */
function moveSortProcesses(array $processes, callable $own, array $units): array
{
    $sorted = ['docker' => [], 'manager' => [], 'units' => [], 'pm2' => [], 'php' => [], 'cron' => [], 'supervisor' => [], 'services' => [], 'session' => [], 'manual' => []];
    foreach ($processes as $pid => $process) {
        if (!$own($process['uid'])) continue;
        $chain = [];
        for ($current = $pid; $current > 1 && isset($processes[$current]) && count($chain) < 64; $current = $processes[$current]['ppid']) $chain[] = $processes[$current];
        $has = static function (callable $test) use ($chain): bool {
            foreach ($chain as $ancestor) if ($test($ancestor)) return true;
            return false;
        };
        $cgroup = $process['cgroup'];
        if ($has(static fn(array $item): bool => str_starts_with($item['argv'][0] ?? '', 'PM2 v') && str_contains($item['argv'][0], 'God Daemon'))) {
            $sorted['pm2'][] = $pid;
        } elseif (preg_match('#/user@\d+\.service/(.*)$#', $cgroup, $match) === 1) {
            if (preg_match('#(?:^|/)docker\.service(?:/|$)#', $match[1]) === 1 || str_contains($match[1], 'docker-') || str_contains($match[1], 'user.slice/user-')) $sorted['docker'][] = $pid;
            elseif (preg_match('#(?:^|/)(?:init\.scope|dbus[^/]*\.service)#', $match[1]) === 1) $sorted['manager'][] = $pid;
            elseif (preg_match('#([^/]+\.service)#', $match[1], $unit) === 1) $sorted['units'][$pid] = $unit[1];
            else $sorted['manual'][] = $pid;
        } elseif (str_starts_with($process['name'], 'php-fpm') || preg_match('#/php[\d.]+-fpm\.service#', $cgroup) === 1) {
            $sorted['php'][] = $pid;
        } elseif ($has(static fn(array $item): bool => $item['uid'] === 0 && str_contains(implode(' ', array_slice($item['argv'], 0, 2)), 'supervisord'))) {
            $sorted['supervisor'][] = $pid;
        } elseif (preg_match('#^/system\.slice/(?:system-[^/]+\.slice/)?([^/]+\.service)#', $cgroup, $match) === 1 && in_array($match[1], $units, true)) {
            $sorted['services'][] = $pid;
        } elseif ($has(static fn(array $item): bool => $item['uid'] === 0 && in_array(strtolower($item['name']), ['cron', 'crond'], true))) {
            $sorted['cron'][] = $pid;
        } elseif ($has(static fn(array $item): bool => in_array($item['name'], ['sshd', 'sshd-session', 'proftpd', 'sftp-server', 'vsftpd'], true))) {
            $sorted['session'][] = $pid;
        } else {
            $sorted['manual'][] = $pid;
        }
    }
    return $sorted;
}

/** The topmost processes of $pids that a program of the website did not start. */
function moveTopProcesses(array $pids, array $processes): array
{
    $top = [];
    foreach ($pids as $pid) if (!in_array($processes[$pid]['ppid'], $pids, true)) $top[] = $pid;
    return $top;
}

/** Listening TCP and UDP ports of these uids: port => ['public' => bool, 'protocol' => name]. */
function moveListeningPorts(callable $own): array
{
    $ports = [];
    foreach (['tcp' => '0A', 'tcp6' => '0A', 'udp' => '07', 'udp6' => '07'] as $table => $state) {
        foreach (array_slice(file('/proc/net/' . $table, FILE_IGNORE_NEW_LINES) ?: [], 1) as $line) {
            $columns = preg_split('/\s+/', trim($line)) ?: [];
            if (count($columns) < 8 || $columns[3] !== $state || !$own((int) $columns[7])) continue;
            [$address, $port] = explode(':', $columns[1]);
            $local = in_array($address, ['0100007F', '00000000000000000000000001000000', '0000000000000000FFFF00000100007F'], true) || str_ends_with($address, '7F');
            $number = (int) hexdec($port);
            $protocol = substr($table, 0, 3);
            // A UDP client also has an unconnected socket on a random port.
            if ($protocol === 'udp' && $number >= 32768) continue;
            $key = $protocol . ':' . $number;
            $ports[$key] = ['port' => $number, 'protocol' => $protocol, 'public' => ($ports[$key]['public'] ?? false) || !$local];
        }
    }
    ksort($ports, SORT_NATURAL);
    return array_values($ports);
}

/** What is needed to start a program again that nothing else would start. */
function moveManualCommand(int $pid, array $process, string $home): array
{
    $environment = [];
    foreach (explode("\0", (string) @file_get_contents('/proc/' . $pid . '/environ')) as $line) {
        [$key, $value] = array_pad(explode('=', $line, 2), 2, '');
        if (preg_match('/^[A-Za-z_][A-Za-z0-9_]*$/', $key) === 1) $environment[$key] = $value;
    }
    $output = (string) @readlink('/proc/' . $pid . '/fd/1');
    $program = strtolower($process['name']);
    $executable = (string) preg_replace('/ \(deleted\)$/', '', (string) @readlink('/proc/' . $pid . '/exe'));
    // With nohup or a redirection a program outlives the terminal it began in.
    $detached = preg_match('#^/(?!dev/(?!null$))#', $output) === 1;
    $interactive = ($process['tty'] && !$detached) || str_starts_with($program, 'tmux') || str_starts_with($program, 'screen')
        || (in_array($program, ['bash', 'sh', 'dash', 'zsh', 'su', 'sudo'], true) && count($process['argv']) < 2);
    $retitled = !$interactive && moveRetitled($process['argv'], $executable);
    return [
        'argv' => $process['argv'],
        'executable' => $executable,
        'directory' => (string) @readlink('/proc/' . $pid . '/cwd') ?: $home,
        'environment' => $environment,
        'output' => str_starts_with($output, $home . '/') ? $output : '',
        'restartable' => $process['argv'] !== [] && !$interactive && !$retitled,
        'retitled' => $retitled,
    ];
}

/** Whether a program replaced its command line by a title ("npm start"), so that nobody can see how it was started. */
function moveRetitled(array $argv, string $executable): bool
{
    $words = array_values(array_filter($argv, static fn(string $word): bool => $word !== ''));
    return count($words) === 1 && (str_contains($words[0], ' ') || preg_match('#(?:^|/)(?:node|nodejs|bun|deno|java|(?:python|ruby|perl|php)[\d.]*)$#', $executable) === 1);
}

/** What people started from SSH sessions that are still open, without the sessions themselves. */
function moveSessionPrograms(array $pids, array $processes): array
{
    $frame = static fn(array $process): bool => preg_match('/^(?:sshd.*|sftp-server|internal-sftp|proftpd|vsftpd|scp|rsync|git.*|ssh-agent|gpg-agent)$/', $process['name']) === 1
        || in_array($process['name'], ['bash', 'sh', 'dash', 'zsh', 'fish'], true) && !array_filter(array_slice($process['argv'], 1), static fn(string $word): bool => $word === '-c' || $word === '' || $word[0] !== '-');
    $top = [];
    foreach ($pids as $pid) {
        $parent = $processes[$pid]['ppid'];
        if (!$frame($processes[$pid]) && (!in_array($parent, $pids, true) || $frame($processes[$parent]))) $top[] = $pid;
    }
    return $top;
}

/** The @reboot commands of an account in its own crontab and in /etc/cron.d. */
function moveRebootCommands(string $user): array
{
    preg_match_all('/^[ \t]*@reboot[ \t]+(.+)$/m', (string) moveCrontab($user), $own);
    $commands = $own[1];
    foreach (moveCronFiles($user) as $content) {
        preg_match_all('/^[ \t]*@reboot[ \t]+\S+[ \t]+(.+)$/m', $content, $more);
        array_push($commands, ...$more[1]);
    }
    return array_map('trim', $commands);
}

/** Whether a program that cron started is the one of an @reboot line: no later run brings it back. */
function moveFromReboot(array $argv, array $commands): bool
{
    $plain = static fn(string $text): string => trim((string) preg_replace('/[\s"\'\\\\]+/', ' ', $text));
    $text = count($argv) === 3 && $argv[1] === '-c' ? $argv[2] : implode(' ', $argv);
    foreach ($commands as $command) if ($plain($text) !== '' && str_contains(' ' . $plain($command) . ' ', ' ' . $plain($text) . ' ')) return true;
    return false;
}

/** A short, secret-free description of a command line. */
function moveCommandLabel(array $argv): string
{
    return substr(moveRedact((string) preg_replace('/[^\x20-\x7e]/', ' ', implode(' ', $argv))), 0, 160);
}

/** Starts a recorded program as the website account in a session of its own. */
function moveLaunch(array $account, array $command): void
{
    $value = ['environment' => (object) $command['environment']] + array_intersect_key($command, array_flip(['argv', 'executable', 'directory', 'output']));
    $result = moveUserRun($account, movePython(['launch']), 30, ['stays' => true, 'stdin' => json_encode($value, JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE | JSON_THROW_ON_ERROR)]);
    if ($result['code'] !== 0) throw new MoveProblem('A program of the website could not start: ' . moveCommandLabel($command['argv']) . '.');
}

// --- Services of root's systemd and of supervisor ----------------------------------------

const PANELAVO_MOVE_UNIT_KEYS = ['Description', 'After', 'Documentation', 'StartLimitIntervalSec', 'StartLimitInterval', 'StartLimitBurst'];
/** Left out without a word: they start or hold up other units of the server. */
const PANELAVO_MOVE_UNIT_IGNORED = ['Before', 'Wants', 'Requires', 'BindsTo', 'PartOf'];
const PANELAVO_MOVE_SERVICE_KEYS = [
    'Type', 'ExecStart', 'ExecStartPre', 'ExecStartPost', 'ExecReload', 'ExecStop', 'ExecStopPost', 'WorkingDirectory', 'Environment', 'EnvironmentFile',
    'Restart', 'RestartSec', 'TimeoutStartSec', 'TimeoutStopSec', 'TimeoutSec', 'KillMode', 'KillSignal', 'SuccessExitStatus', 'RemainAfterExit', 'LimitNOFILE', 'SyslogIdentifier',
    'UMask', 'NoNewPrivileges', 'PrivateTmp', 'ProtectSystem', 'StandardOutput', 'StandardError', 'MemoryMax', 'MemoryHigh', 'CPUQuota', 'TasksMax', 'Nice',
    'PIDFile', 'RuntimeDirectory', 'RuntimeDirectoryMode', 'MemorySwapMax', 'LimitNPROC', 'LimitCORE', 'LimitMEMLOCK', 'LimitSTACK', 'RestartPreventExitStatus', 'RestartForceExitStatus', 'StartLimitInterval', 'StartLimitBurst',
    'SendSIGKILL', 'TimeoutAbortSec', 'WatchdogSec', 'NotifyAccess',
    // These only take rights away from the service.
    'ProtectHome', 'ReadWritePaths', 'PrivateDevices', 'ProtectKernelTunables', 'ProtectKernelModules', 'ProtectControlGroups', 'RestrictSUIDSGID', 'RestrictRealtime', 'LockPersonality',
    'MemoryDenyWriteExecute', 'CapabilityBoundingSet', 'RestrictAddressFamilies', 'RestrictNamespaces', 'SystemCallFilter', 'SystemCallArchitectures', 'ProtectClock', 'ProtectHostname',
    'ProtectKernelLogs', 'PrivateUsers', 'RemoveIPC',
];
const PANELAVO_MOVE_TIMER_KEYS = ['OnCalendar', 'OnBootSec', 'OnStartupSec', 'OnUnitActiveSec', 'OnUnitInactiveSec', 'OnActiveSec', 'AccuracySec', 'RandomizedDelaySec', 'Persistent'];

/** Lines of a unit file as [section, key, value], continuation lines joined. */
function moveUnitLines(string $text): array
{
    $lines = [];
    $section = '';
    $text = (string) preg_replace('/\\\\\R/', ' ', $text);
    foreach (preg_split('/\R/', $text) ?: [] as $line) {
        $line = trim($line);
        if ($line === '' || $line[0] === '#' || $line[0] === ';') continue;
        if (preg_match('/^\[([A-Za-z-]+)\]$/', $line, $match) === 1) $section = $match[1];
        elseif (preg_match('/^([A-Za-z]+)\s*=\s*(.*)$/', $line, $match) === 1) $lines[] = [$section, $match[1], $match[2]];
    }
    return $lines;
}

/**
 * The parts of a unit that a move carries over, or the reasons it cannot. The
 * new server writes a unit of its own from this list, so no other setting of
 * the old file can reach its root.
 */
function moveUnitRecord(string $name, string $text, string $user, string $home, bool $timer = false): array
{
    $record = ['name' => $name, 'unit' => [], 'service' => [], 'timer' => [], 'problems' => []];
    foreach (moveUnitLines($text) as [$section, $key, $value]) {
        if ($section === 'Install' || ($section === 'Service' && in_array($key, ['User', 'Group'], true)) || ($section === 'Unit' && in_array($key, PANELAVO_MOVE_UNIT_IGNORED, true))) continue;
        if ($section === 'Unit' && in_array($key, PANELAVO_MOVE_UNIT_KEYS, true)) {
            $record['unit'][] = [$key, $value];
        } elseif ($timer && $section === 'Timer' && in_array($key, PANELAVO_MOVE_TIMER_KEYS, true)) {
            $record['timer'][] = [$key, $value];
        } elseif (!$timer && $section === 'Service' && in_array($key, PANELAVO_MOVE_SERVICE_KEYS, true)) {
            if ($value === '') {
                // An empty value clears earlier ones (used by drop-in files).
                $record['service'] = array_values(array_filter($record['service'], static fn(array $item): bool => $item[0] !== $key));
                continue;
            }
            $record['service'][] = [$key, $value];
        } else {
            $record['problems'][] = $key;
        }
    }
    foreach ($record['service'] as [$key, $value]) {
        $problem = moveServiceValueProblem($key, $value, $home, $name);
        if ($problem !== null) $record['problems'][] = $problem;
    }
    $record['problems'] = array_values(array_unique($record['problems']));
    return $record;
}

/**
 * Whether systemd starts only plain programs as the service's account with this
 * Exec value. It strips blanks and quotes before it reads the prefixes "+" and
 * "!" (root rights), and reads them again after a separate ";", so the value
 * must begin with a bare name and hold no such ";".
 */
function movePlainCommand(string $value): bool
{
    if (preg_match('#^[-:@]{0,3}[A-Za-z0-9._/][A-Za-z0-9._/@+-]*(?= |$)#D', $value) !== 1) return false;
    if (preg_match('/(?:^|\s);(?:\s|$)/', $value) !== 1) return true;
    // One inside quotes is part of an argument. An escaped quote could hide one.
    return !str_contains($value, '\\') && preg_match('/(?:^|\s);(?:\s|$)|["\']/', (string) preg_replace('/"[^"]*"|\'[^\']*\'/', 'x', $value)) !== 1;
}

/** Folders of /run that mean something to the whole server. */
const PANELAVO_MOVE_RUN_NAMES = '/^(?:nologin|utmp|user|lock|log|shm|sudo|sshd?|systemd.*|udev|dbus|mount|blkid|initctl|initramfs|cloud-init|console-setup|resolvconf|network.*|motd.*|reboot-required|php.*|mysqld?|mariadb|proxysql|postgresql|nginx|docker.*|containerd|runc|crun|redis.*|memcached|varnish.*|supervisor.*|fail2ban|cron.*|rsyslogd?|chrony|panelavo.*|clp.*)$/i';

/** Whether another service or package of this server uses this folder of /run. $own: units of the website itself. */
function moveRunFolderTaken(string $folder, array $own): bool
{
    foreach (glob('{/etc,/run,/usr/lib,/lib,/usr/local/lib}/systemd/system/{*.service,*.service.d/*.conf}', GLOB_BRACE) ?: [] as $file) {
        if (in_array(basename($file), $own, true) || in_array(basename(dirname($file), '.d'), $own, true)) continue;
        preg_match_all('/^\s*RuntimeDirectory\s*=(.*)$/m', (string) @file_get_contents($file), $found);
        if (in_array($folder, preg_split('#[\s:/"\']+#', implode(' ', $found[1])) ?: [], true)) return true;
    }
    return preg_match('#\s(?:/var)?/run/' . preg_quote($folder, '#') . '(?:[/\s]|$)#', moveRun(['/usr/bin/systemd-tmpfiles', '--cat-config', '--no-pager'], 30)['stdout']) === 1;
}

/** Why root's systemd must not get this value, or null. */
function moveServiceValueProblem(string $key, string $value, string $home, string $name): ?string
{
    // A backslash at the end would swallow the next line of the file.
    if (strlen($value) > 4000 || preg_match('/[\x00-\x1f\x7f]/', $value) === 1 || str_ends_with(rtrim($value), '\\')) return $key;
    if (str_starts_with($key, 'Exec') && !movePlainCommand($value)) return $key . ' that is not a plain program';
    if (in_array($key, ['StandardOutput', 'StandardError'], true) && !in_array($value, ['journal', 'null', 'inherit', 'syslog', 'journal+console'], true)
        && preg_match('#^(?:append|file|truncate):' . preg_quote($home, '#') . '/[^\s]+$#', $value) !== 1) return $key;
    if ($key === 'EnvironmentFile' && preg_match('#^-?' . preg_quote($home, '#') . '/[^\s]+$#', $value) !== 1) return $key . ' outside the website';
    if ($key === 'PIDFile' && (preg_match('#^' . preg_quote($home, '#') . '/[^\s]+$#', $value) !== 1 || str_contains($value, '/../'))) return $key . ' outside the website';
    // systemd gives this folder of /run to the service, so it must be its own.
    if ($key === 'RuntimeDirectory') {
        $own = implode('|', array_map(static fn(string $part): string => preg_quote($part, '#'), [(string) preg_replace('/(?:@.*)?\.service$/', '', $name), basename($home)]));
        if (preg_match('#^(?:' . $own . ')(?:-[A-Za-z0-9_-]{1,40})?$#D', $value) !== 1 || preg_match('/^[A-Za-z0-9][A-Za-z0-9_-]*$/D', $value) !== 1 || preg_match(PANELAVO_MOVE_RUN_NAMES, $value) === 1) return $key;
    }
    if ($key === 'RuntimeDirectoryMode' && preg_match('/^0?[0-7]{3}$/D', $value) !== 1) return $key;
    if ($key === 'WorkingDirectory' && preg_match('#^-?(?:~|' . preg_quote($home, '#') . '(?:/[^\s]*)?|/(?:tmp|var/tmp)?)$#', $value) !== 1) return $key . ' outside the website';
    return null;
}

/** Root units, timers and supervisor programs that run as the website's account. */
function moveServices(array $account): array
{
    $services = [];
    $home = '/home/' . $account['name'];
    foreach (glob('/etc/systemd/system/*.service') ?: [] as $file) {
        $name = basename($file);
        if (!is_file($file) || preg_match('/^[A-Za-z0-9_.:-]+(?:@[A-Za-z0-9_.:-]*)?\.service$/', $name) !== 1) continue;
        if (preg_match('/^\s*User\s*=\s*(?:' . preg_quote($account['name'], '/') . '|' . $account['uid'] . ')\s*$/m', (string) file_get_contents($file)) !== 1) continue;
        // Another name (Alias=) of a unit that is in the list itself.
        $real = basename((string) realpath($file));
        if (is_link($file) && $real !== $name && file_exists('/etc/systemd/system/' . $real)) continue;
        $names = [$name];
        if (str_contains($name, '@.')) {
            // A template: its running or enabled instances.
            $listed = moveRun(['/usr/bin/systemctl', 'list-units', '--all', '--plain', '--no-legend', '--type=service', str_replace('@.', '@*.', $name)], 20)['stdout'];
            preg_match_all('/^\s*(\S+@\S+\.service)/m', $listed, $matches);
            $names = $matches[1];
        }
        foreach ($names as $instance) {
            $text = moveRun(['/usr/bin/systemctl', 'cat', '--no-pager', '--', $instance], 20)['stdout'];
            $argument = preg_match('/@(.+)\.service$/', $instance, $match) === 1 ? $match[1] : '';
            $record = moveUnitRecord($instance, str_replace(['%i', '%I', '%n'], [$argument, $argument, $instance], $text), $account['name'], $home);
            $record += ['source' => 'systemd'] + moveUnitState($instance);
            $timer = preg_replace('/\.service$/', '.timer', $instance);
            if (is_file('/etc/systemd/system/' . $timer)) {
                $timerRecord = moveUnitRecord($timer, moveRun(['/usr/bin/systemctl', 'cat', '--no-pager', '--', $timer], 20)['stdout'], $account['name'], $home, true);
                $record['timer'] = $timerRecord['timer'];
                $record['problems'] = array_values(array_unique([...$record['problems'], ...$timerRecord['problems']]));
                $record['timerState'] = moveUnitState($timer);
            }
            foreach ([$name, $timer] as $unit) if (is_link('/etc/systemd/system/' . $unit)) $record['links'][$unit] = (string) readlink('/etc/systemd/system/' . $unit);
            $services[] = $record;
        }
    }
    foreach (array_merge(glob('/etc/supervisor/conf.d/*.conf') ?: [], glob('/etc/supervisor/supervisord.conf') ?: []) as $file) {
        foreach (moveSupervisorPrograms((string) file_get_contents($file), $account['name'], $home) as $record) {
            $running = moveRun(['/usr/bin/supervisorctl', 'status', $record['program'] . ':*'], 20)['stdout'];
            if (!str_contains($running, 'RUNNING')) $running .= moveRun(['/usr/bin/supervisorctl', 'status', $record['program']], 20)['stdout'];
            $services[] = $record + ['source' => 'supervisor', 'file' => $file, 'active' => str_contains($running, 'RUNNING')];
        }
    }
    return $services;
}

function moveUnitState(string $unit): array
{
    $values = [];
    foreach (preg_split('/\R/', moveRun(['/usr/bin/systemctl', 'show', '--property=ActiveState,UnitFileState', '--', $unit], 20)['stdout']) ?: [] as $line) {
        [$key, $value] = array_pad(explode('=', $line, 2), 2, '');
        $values[$key] = $value;
    }
    return ['active' => in_array($values['ActiveState'] ?? '', ['active', 'activating', 'reloading'], true), 'enabled' => ($values['UnitFileState'] ?? '') === 'enabled'];
}

/** Supervisor programs of $user as service records (one unit per process). */
function moveSupervisorPrograms(string $configuration, string $user, string $home): array
{
    $sections = [];
    $current = null;
    foreach (preg_split('/\R/', $configuration) ?: [] as $line) {
        $line = rtrim((string) preg_replace('/(?:^|\s);.*$/', '', $line));
        if (preg_match('/^\[program:([^\]]+)\]$/', trim($line), $match) === 1) $current = $match[1];
        elseif (preg_match('/^\[/', $line) === 1) $current = null;
        elseif ($current !== null && preg_match('/^([a-z_]+)\s*=\s*(.*)$/', trim($line), $match) === 1) $sections[$current][$match[1]] = $match[2];
    }
    $records = [];
    foreach ($sections as $program => $settings) {
        if (($settings['user'] ?? '') !== $user) continue;
        $count = max(1, min(64, (int) ($settings['numprocs'] ?? 1)));
        $restart = ['true' => 'always', 'false' => 'no'][strtolower($settings['autorestart'] ?? 'unexpected')] ?? 'on-failure';
        for ($number = 0; $number < $count; $number++) {
            $expand = static fn(string $value): string => preg_replace_callback(
                '/%\((program_name|process_num|group_name|here)\)(0?\d*)([sd])/',
                static fn(array $match): string => $match[1] === 'process_num' ? sprintf('%' . $match[2] . 'd', $number) : ($match[1] === 'here' ? '/etc/supervisor' : $program),
                $value,
            ) ?? $value;
            $command = $expand((string) ($settings['command'] ?? ''));
            // systemd reads variables in a command, supervisor does not.
            $service = [['Type', 'simple'], ['ExecStart', str_replace('$', '$$', $command)], ['Restart', $restart], ['RestartSec', '1']];
            if (($settings['directory'] ?? '') !== '') $service[] = ['WorkingDirectory', $expand($settings['directory'])];
            preg_match_all('/([A-Za-z_][A-Za-z0-9_]*)=("(?:[^"\\\\]|\\\\.)*"|\'[^\']*\'|[^,]*)/', $expand((string) ($settings['environment'] ?? '')), $matches, PREG_SET_ORDER);
            foreach ($matches as $match) $service[] = ['Environment', '"' . $match[1] . '=' . addcslashes(trim($match[2], '"\''), '"\\') . '"'];
            if (isset($settings['stopwaitsecs'])) $service[] = ['TimeoutStopSec', (string) (int) $settings['stopwaitsecs']];
            if (preg_match('/^[A-Z0-9]+$/', (string) ($settings['stopsignal'] ?? '')) === 1) $service[] = ['KillSignal', 'SIG' . preg_replace('/^SIG/', '', $settings['stopsignal'])];
            foreach (['stdout_logfile' => 'StandardOutput', 'stderr_logfile' => 'StandardError'] as $key => $target) {
                $log = $expand((string) ($settings[$key] ?? ''));
                if (str_starts_with($log, $home . '/')) $service[] = [$target, 'append:' . $log];
            }
            $record = ['name' => preg_replace('/[^A-Za-z0-9_.-]/', '-', $program) . ($count > 1 ? '-' . $number : '') . '.service', 'program' => $program, 'unit' => [['Description', $program]], 'service' => $service, 'timer' => [], 'problems' => [], 'enabled' => strtolower($settings['autostart'] ?? 'true') !== 'false'];
            if ($command === '' || str_contains($command . implode('', array_column($service, 1)), '%(')) $record['problems'][] = 'command';
            foreach ($service as [$key, $value]) if (($problem = moveServiceValueProblem($key, $value, $home, $record['name'])) !== null) $record['problems'][] = $problem;
            $records[] = $record;
        }
    }
    return $records;
}

/**
 * A new unit file for a service record. User and group are always the
 * website's. Environment and log files of the website are opened by the
 * website's own account (site-move-files.py run-service), never by root.
 * $own: the units of the website on this server.
 */
function moveUnitText(array $record, array $account, array $own = []): string
{
    $home = '/home/' . $account['name'];
    $lines = ['# Written by Panelavo when this website moved here.', '[Unit]'];
    foreach ($record['unit'] as [$key, $value]) {
        if (!in_array($key, PANELAVO_MOVE_UNIT_KEYS, true) || strlen($value) > 1000 || preg_match('/[\x00-\x1f\x7f]|\\\\\s*$/D', $value) === 1) throw new MoveProblem('A service of the website has a setting that cannot be copied: ' . $key);
        $lines[] = $key . '=' . $value;
    }
    $lines[] = '';
    $lines[] = '[Service]';
    $lines[] = 'User=' . $account['name'];
    $lines[] = 'Group=' . $account['gid'];
    $files = [];
    $outputs = [];
    foreach ($record['service'] as [$key, $value]) {
        if (!in_array($key, PANELAVO_MOVE_SERVICE_KEYS, true) || moveServiceValueProblem($key, $value, $home, $record['name']) !== null) throw new MoveProblem('A service of the website has a setting that cannot be copied: ' . $key);
        if ($key === 'RuntimeDirectory' && (file_exists('/run/' . $value) && @fileowner('/run/' . $value) !== $account['uid'] || moveRunFolderTaken($value, [$record['name'], ...$own]))) throw new MoveProblem('The folder /run/' . $value . ' of the service ' . $record['name'] . ' is already used on this server.');
        if ($key === 'EnvironmentFile') $files[] = $value;
        elseif (in_array($key, ['StandardOutput', 'StandardError'], true) && preg_match('/^(?:append|file|truncate):(.*)$/', $value, $match) === 1) $outputs[$key] = $match[1];
    }
    $wrap = '';
    if ($files || $outputs) {
        $wrap = '/usr/bin/python3 -I ' . PANELAVO_MOVE_LIBEXEC . '/site-move-files.py run-service';
        foreach ($files as $file) $wrap .= ' --env ' . $file;
        if (isset($outputs['StandardOutput'])) $wrap .= ' --stdout ' . $outputs['StandardOutput'];
        if (isset($outputs['StandardError'])) $wrap .= ' --stderr ' . $outputs['StandardError'];
    }
    foreach ($record['service'] as [$key, $value]) {
        if ($key === 'EnvironmentFile' || isset($outputs[$key])) continue;
        if ($wrap !== '' && str_starts_with($key, 'Exec') && preg_match('/^([-:]*)(@?)(.*)$/s', $value, $match) === 1) {
            if ($match[2] !== '') throw new MoveProblem('A service of the website starts its program in a way that cannot be copied.');
            $command = ltrim($match[3]);
            // systemd does not know the variables of the files, so run-service fills them in.
            $expand = $files && !str_contains($match[1], ':') && str_contains($command, '$');
            $value = $match[1] . $wrap . ($expand ? ' --expand yes -- ' . str_replace('$', '$$', $command) : ' -- ' . $command);
        }
        $lines[] = $key . '=' . $value;
    }
    return implode("\n", [...$lines, '', '[Install]', 'WantedBy=multi-user.target', '']);
}

function moveTimerText(array $record): string
{
    $lines = ['# Written by Panelavo when this website moved here.', '[Unit]', 'Description=' . $record['name'], '', '[Timer]'];
    foreach ($record['timer'] as [$key, $value]) {
        if (!in_array($key, PANELAVO_MOVE_TIMER_KEYS, true) || strlen($value) > 500 || preg_match('/[\x00-\x1f\x7f]|\\\\\s*$/D', $value) === 1) throw new MoveProblem('A timer of the website has a setting that cannot be copied: ' . $key);
        $lines[] = $key . '=' . $value;
    }
    return implode("\n", [...$lines, '', '[Install]', 'WantedBy=timers.target', '']);
}

// --- Everything together ------------------------------------------------------------------

/** What of a website runs right now, in the form moveRuntimeStart() takes. */
function moveRuntimeSnapshot(array $account, array $ids): array
{
    $home = '/home/' . $account['name'];
    $services = moveServices($account);
    $processes = moveProcesses();
    $own = static fn(int $uid): bool => moveOwnUid($ids, $uid);
    $units = array_column(array_filter($services, static fn(array $service): bool => $service['source'] === 'systemd'), 'name');
    $sorted = moveSortProcesses($processes, $own, $units);
    $snapshot = [
        'linger' => is_file('/var/lib/systemd/linger/' . $account['name']),
        'docker' => null,
        'userUnits' => [],
        'pm2' => null,
        'services' => $services,
        'manual' => [],
        'ports' => moveListeningPorts($own),
    ];
    if ($sorted['docker'] || pathIsSocket('/run/user/' . $account['uid'] . '/docker.sock')) $snapshot['docker'] = ['containers' => moveContainers($account)] + moveDockerVersion($account);
    elseif (is_dir($home . '/.local/share/docker/containers') && !is_link($home . '/.local')) $snapshot['docker'] = ['stopped' => true, 'containers' => []];
    foreach (array_unique($sorted['units']) as $unit) $snapshot['userUnits'][] = $unit;
    if ($sorted['manager']) {
        $listed = moveUserRun($account, ['systemctl', '--user', 'list-units', '--plain', '--no-legend', '--state=active', '--type=timer,service'], 20)['stdout'];
        preg_match_all('/^\s*(\S+\.(?:timer|service))/m', $listed, $matches);
        foreach ($matches[1] as $unit) if (preg_match('/^(?:docker|dbus.*|systemd-.*|launchpadlib.*)\.(?:service|timer)$/', $unit) !== 1) $snapshot['userUnits'][] = $unit;
        $snapshot['userUnits'] = array_values(array_unique($snapshot['userUnits']));
    }
    if ($sorted['pm2']) {
        $daemon = null;
        foreach ($sorted['pm2'] as $pid) if (str_starts_with($processes[$pid]['argv'][0] ?? '', 'PM2 v')) $daemon = $pid;
        preg_match('/(?:^|\0)PM2_HOME=([^\0]*)/', (string) @file_get_contents('/proc/' . $daemon . '/environ'), $match);
        $folder = (string) ($match[1] ?? '');
        $snapshot['pm2'] = ['home' => $folder !== '' && str_starts_with($folder, $home . '/') ? $folder : '', 'apps' => []];
        $snapshot['pm2']['apps'] = movePm2Apps($account, $snapshot['pm2']);
    }
    // Editors connected over SSH leave their own server running, and a browser
    // its crash reporter. A call of PM2 (the panel asks for its list) ends by itself.
    $useful = static fn(int $pid): bool => preg_match('#/\.[a-z-]+-server/|^\S*crashpad_handler(?: |$)|^(?:\S*node(?:js)? )?\S*/pm2(?: |$)#', implode(' ', $processes[$pid]['argv'])) !== 1;
    // Commands that the panel runs for a page or a terminal end by themselves too.
    $manual = array_filter(moveTopProcesses($sorted['manual'], $processes), static fn(int $pid): bool => movePanelRequest($pid, $processes) === null);
    foreach (array_filter($manual, $useful) as $pid) $snapshot['manual'][] = ['keptBy' => moveKeptBy($pid, $processes)] + moveManualCommand($pid, $processes[$pid], $home);
    foreach (array_filter(moveSessionPrograms($sorted['session'], $processes), $useful) as $pid) $snapshot['manual'][] = moveManualCommand($pid, $processes[$pid], $home);
    $reboot = $sorted['cron'] ? moveRebootCommands($account['name']) : [];
    foreach (moveTopProcesses($sorted['cron'], $processes) as $pid) if (moveFromReboot($processes[$pid]['argv'], $reboot)) $snapshot['manual'][] = ['reboot' => true] + moveManualCommand($pid, $processes[$pid], $home);
    return $snapshot;
}

function moveDockerVersion(array $account): array
{
    $info = json_decode(moveUserRun($account, ['docker', 'info', '--format', '{"version":{{json .ServerVersion}},"driver":{{json .Driver}},"root":{{json .DockerRootDir}}}'], 30)['stdout'], true);
    return is_array($info) ? $info : ['version' => '', 'driver' => '', 'root' => ''];
}

/** All containers in the order they were started. */
function moveContainers(array $account): array
{
    $ids = array_values(array_filter(preg_split('/\R/', moveUserMust($account, ['docker', 'ps', '--all', '--quiet', '--no-trunc'], 'The containers could not be listed.', 60)) ?: []));
    if (!$ids) return [];
    $rows = json_decode(moveUserMust($account, array_merge(['docker', 'inspect', '--type', 'container'], $ids), 'The containers could not be read.', 120, ['limit' => 67108864]), true);
    $containers = [];
    foreach (is_array($rows) ? $rows : [] as $row) {
        $containers[] = [
            'id' => (string) $row['Id'],
            'name' => ltrim((string) $row['Name'], '/'),
            'running' => ($row['State']['Running'] ?? false) === true && ($row['State']['Paused'] ?? false) !== true,
            'health' => (string) ($row['State']['Health']['Status'] ?? ''),
            // It keeps failing here already, so nobody waits for it later.
            'restarting' => ($row['State']['Restarting'] ?? false) === true,
            'startedAt' => (string) ($row['State']['StartedAt'] ?? ''),
            'temporary' => ($row['HostConfig']['AutoRemove'] ?? false) === true,
        ];
    }
    usort($containers, static fn(array $a, array $b): int => strcmp($a['startedAt'], $b['startedAt']));
    return $containers;
}

function moveUserMust(array $account, array $command, string $message, int $timeout = 120, array $options = []): string
{
    $result = moveUserRun($account, $command, $timeout, $options);
    if ($result['code'] !== 0) throw new MoveProblem($message . moveReason($result));
    return $result['stdout'];
}

function movePm2Environment(array $pm2): array
{
    return ($pm2['home'] ?? '') !== '' ? ['PM2_HOME' => $pm2['home']] : [];
}

/** PM2's programs as name => status. */
function movePm2Apps(array $account, array $pm2): array
{
    $output = moveUserRun($account, ['pm2', 'jlist'], 60, ['env' => movePm2Environment($pm2), 'limit' => 67108864])['stdout'];
    $start = strpos($output, '[{');
    $rows = json_decode($start === false ? '[]' : substr($output, $start), true);
    $apps = [];
    foreach (is_array($rows) ? $rows : [] as $row) {
        $apps[] = ['name' => (string) ($row['name'] ?? ''), 'online' => in_array($row['pm2_env']['status'] ?? '', ['online', 'launching'], true)];
    }
    return $apps;
}

/** Whether a service only brings PM2's saved programs back (made by `pm2 startup`). */
function moveStartsPm2(array $service): bool
{
    foreach ($service['service'] as [$key, $value]) if ($key === 'ExecStart' && preg_match('#(?:^|/)pm2\s+resurrect\b#', $value) === 1) return true;
    return false;
}

/** Stops everything of $snapshot so that it stays stopped after a reboot. For $marked see moveWebsitePrograms(). */
function moveRuntimeStop(array $account, array $ids, array $snapshot, float $marked = INF): void
{
    // The list as it runs now, which the other server starts from. It is saved
    // before any service stops: the one of PM2 ends its programs.
    if ($snapshot['pm2']) moveUserMust($account, ['pm2', 'save', '--force'], 'The list of PM2 programs could not be saved.', 90, ['env' => movePm2Environment($snapshot['pm2'])]);
    foreach ($snapshot['services'] as $service) {
        if ($service['source'] === 'systemd') {
            $units = array_merge(!empty($service['timer']) ? [preg_replace('/\.service$/', '.timer', $service['name'])] : [], [$service['name']]);
            moveRun(array_merge(['/usr/bin/systemctl', 'disable', '--now', '--'], $units), 180);
        } else {
            moveRun(['/usr/bin/supervisorctl', 'stop', $service['program'] . ':*', $service['program']], 120);
        }
    }
    if ($snapshot['pm2'] && moveSortProcesses(moveProcesses(), static fn(int $uid): bool => $uid === $account['uid'], [])['pm2']) {
        moveUserRun($account, ['pm2', 'kill'], 120, ['env' => movePm2Environment($snapshot['pm2'])]);
    }
    if ($snapshot['docker'] && pathIsSocket('/run/user/' . $account['uid'] . '/docker.sock')) {
        $running = array_column(array_filter($snapshot['docker']['containers'], static fn(array $container): bool => $container['running']), 'id');
        if ($running) moveContainersStop($account, $ids, $running);
        moveUserRun($account, ['systemctl', '--user', 'stop', 'docker.service', 'docker.socket'], 120);
    }
    moveRun(['/usr/bin/loginctl', 'disable-linger', $account['name']], 30);
    moveRun(['/usr/bin/systemctl', 'stop', 'user@' . $account['uid'] . '.service'], 150);
    moveKillProcesses($ids, $marked);
}

/** The number of a container's stop signal, 0 for one that is not known. */
function moveSignal(string $name): int
{
    if ($name === '') return 15;
    if (ctype_digit($name)) return (int) $name;
    if (preg_match('/^SIGRTMIN\+(\d{1,2})$/D', $name, $match) === 1) return 34 + (int) $match[1];
    $name = str_starts_with($name, 'SIG') ? $name : 'SIG' . $name;
    return ['SIGHUP' => 1, 'SIGINT' => 2, 'SIGQUIT' => 3, 'SIGKILL' => 9, 'SIGUSR1' => 10, 'SIGUSR2' => 12, 'SIGTERM' => 15, 'SIGWINCH' => 28][$name] ?? 0;
}

/**
 * Whether the main program of a container reacts to a signal, from its
 * /proc/<pid>/status and /proc/<pid>/syscall. Linux drops one that the first
 * process of a container neither handles nor waits for.
 */
function moveHeedsSignal(string $status, int $signal, string $call): bool
{
    if ($signal < 1 || $signal > 64 || preg_match('/^NSpid:.*\t1$/m', $status) !== 1) return true;
    foreach (['SigBlk', 'SigCgt'] as $mask) {
        if (preg_match('/^' . $mask . ':\s*([0-9a-f]{16})$/m', $status, $match) !== 1) return true;
        if ((hexdec($match[1][15 - intdiv($signal - 1, 4)]) >> (($signal - 1) % 4)) & 1) return true;
    }
    // While a program such as tini sleeps in sigtimedwait() (128, on ARM 137,
    // 32 bit 177 and 421), Linux shows the signals it waits for as not blocked.
    // One that is not asleep, or cannot be looked at, gets the benefit of the doubt.
    return preg_match('/^-?\d+ /', $call) !== 1 || preg_match('/^(?:128|137|177|421) /', $call) === 1;
}

function moveReacts(int $pid, int $signal): bool
{
    return moveHeedsSignal((string) @file_get_contents('/proc/' . $pid . '/status'), $signal, (string) @file_get_contents('/proc/' . $pid . '/syscall'));
}

/**
 * How many seconds a container may take to stop. $before and $now: whether its
 * main program reacted to the signal before the request, and still does.
 */
function moveStopPatience(bool $before, bool $now, string $asked): int
{
    if ($now) return 90;
    // It never will: Docker would end it the same way, only later.
    if (!$before) return 3;
    // It took the signal once and may be finishing its work, or it is a Node.js
    // program without a handler, which looks the same: as long as Docker waits.
    return (int) $asked < 0 ? 90 : min(90, max(10, (int) $asked));
}

/** Stops containers without waiting for a program that ignores the request. */
function moveContainersStop(array $account, array $ids, array $containers): void
{
    $rows = moveUserMust($account, array_merge(['docker', 'inspect', '--type', 'container', '--format', '{{.State.Pid}} {{json .Config.StopTimeout}} {{.Config.StopSignal}}'], $containers), 'The containers could not be read.', 60);
    $main = [];
    foreach (preg_split('/\R/', trim($rows)) ?: [] as $row) {
        [$pid, $asked, $signal] = array_pad(explode(' ', trim($row), 3), 3, '');
        if ((int) $pid > 1) $main[(int) $pid] = [moveSignal($signal), $asked, moveReacts((int) $pid, moveSignal($signal))];
    }
    $began = microtime(true);
    $watch = static function () use (&$main, $ids, $began): void {
        $seconds = microtime(true) - $began;
        if ($seconds < 3) return;
        foreach ($main as $pid => [$signal, $asked, $reacted]) {
            if ($seconds < moveStopPatience($reacted, moveReacts($pid, $signal), $asked)) continue;
            // The number comes from the website's own Docker, so it must be a process of the website.
            if (preg_match('/^Uid:\s*(\d+)/m', (string) @file_get_contents('/proc/' . $pid . '/status'), $uid) === 1 && moveOwnUid($ids, (int) $uid[1])) posix_kill($pid, SIGKILL);
            unset($main[$pid]);
        }
    };
    moveUserMust($account, array_merge(['docker', 'stop', '--time', '90'], $containers), 'The containers could not be stopped.', 400, ['tick' => $watch]);
}

/** Ends every process of the website and fails when any comes back. For $marked see moveWebsitePrograms(). */
function moveKillProcesses(array $ids, float $marked = INF): void
{
    for ($round = 0; $round < 40; $round++) {
        $programs = moveWebsitePrograms($ids, $marked, true);
        if (!array_filter($programs, static fn(array $process): bool => $round < 2 || !str_starts_with($process['name'], 'php-fpm'))) break;
        foreach (array_keys($programs) as $pid) @posix_kill($pid, $round < 12 ? SIGTERM : SIGKILL);
        usleep(250000);
    }
    // Most programs that start themselves again do it at once. For the others
    // the old server looks again until it hands the website over.
    $deadline = microtime(true) + 20;
    for ($quiet = 0; $quiet < 3; $quiet++) {
        usleep(400000);
        foreach (moveWebsitePrograms($ids, $marked) as $pid => $process) {
            // A request of the panel that began earlier goes on with its next command.
            if ($process['request'] === null || microtime(true) > $deadline) throw moveStartedAgain($process);
            @posix_kill($pid, SIGKILL);
            $quiet = -1;
        }
    }
}

function moveStartedAgain(array $process): MoveProblem
{
    return new MoveProblem('A program of the website started again by itself: ' . moveCommandLabel($process['argv'] ?: [$process['name']]) . '.');
}

/**
 * Starts everything of $snapshot and waits until it runs as it did before.
 * $persist makes it survive a reboot; the new server asks for that only once
 * the old one has handed the website over. With $all one part that fails does
 * not keep the others from starting; the failures are reported at the end.
 */
function moveRuntimeStart(array $account, array $snapshot, bool $persist, bool $all = false): void
{
    $problems = [];
    $try = static function (callable $step) use (&$problems, $all): void {
        try {
            $step();
        } catch (MoveProblem $error) {
            if (!$all) throw $error;
            $problems[] = $error->getMessage();
        }
    };
    $needsManager = $snapshot['linger'] || $snapshot['userUnits'] || ($snapshot['docker'] && empty($snapshot['docker']['stopped']));
    if ($needsManager) $try(static function () use ($account, $snapshot, $persist): void {
        if ($persist && $snapshot['linger']) moveRun(['/usr/bin/loginctl', 'enable-linger', $account['name']], 60);
        moveMust(['/usr/bin/systemctl', 'start', 'user@' . $account['uid'] . '.service'], 'The background services of the website could not start.', 90);
        moveWaitFor(static fn(): bool => pathIsSocket('/run/user/' . $account['uid'] . '/bus'), 30, 'The background services of the website did not start.');
    });
    if ($snapshot['docker'] && empty($snapshot['docker']['stopped'])) $try(static function () use ($account, $snapshot, $all): void {
        moveUserMust($account, ['systemctl', '--user', 'start', 'docker.service'], 'Docker of the website could not start.', 180);
        moveWaitFor(static fn(): bool => moveUserRun($account, ['docker', 'version', '--format', '{{.Server.Version}}'], 20)['code'] === 0, 90, 'Docker of the website did not become ready.');
        moveContainersStart($account, $snapshot['docker']['containers'], $all ? 30 : 150);
    });
    foreach ($snapshot['userUnits'] as $unit) $try(static function () use ($account, $unit): void {
        if (moveUserRun($account, ['systemctl', '--user', 'start', $unit], 90)['code'] !== 0) throw new MoveProblem('A background service of the website could not start: ' . $unit);
    });
    $start = static function (array $service) use ($persist): void {
        if (!empty($service['problems']) && empty($service['here'])) return;
        if ($service['source'] === 'systemd') {
            $timer = preg_replace('/\.service$/', '.timer', $service['name']);
            // Only on the old server: stopping a unit that is a link to a file elsewhere removed the link.
            $gone = array_filter($service['links'] ?? [], static fn(string $unit): bool => !is_link('/etc/systemd/system/' . $unit) && !file_exists('/etc/systemd/system/' . $unit), ARRAY_FILTER_USE_KEY);
            foreach ($gone as $unit => $file) symlink($file, '/etc/systemd/system/' . $unit);
            if ($gone) moveRun(['/usr/bin/systemctl', 'daemon-reload'], 60);
            if ($persist && !empty($service['enabled'])) moveRun(['/usr/bin/systemctl', 'enable', '--', $service['name']], 60);
            if ($persist && !empty($service['timerState']['enabled'])) moveRun(['/usr/bin/systemctl', 'enable', '--', $timer], 60);
            if (!empty($service['active'])) moveMust(['/usr/bin/systemctl', 'start', '--', $service['name']], 'A service of the website could not start: ' . $service['name'] . '.', 180);
            if ($persist && !empty($service['timerState']['active'])) moveRun(['/usr/bin/systemctl', 'start', '--', $timer], 60);
        } elseif (!empty($service['active'])) {
            moveRun(['/usr/bin/supervisorctl', 'start', $service['program'] . ':*', $service['program']], 120);
        }
    };
    // systemd must start the PM2 daemon itself to know it as its service.
    foreach ($snapshot['services'] as $service) if (moveStartsPm2($service)) $try(static fn() => $start($service));
    if ($snapshot['pm2']) $try(static fn() => movePm2Start($account, $snapshot['pm2']));
    foreach ($snapshot['services'] as $service) if (!moveStartsPm2($service)) $try(static fn() => $start($service));
    foreach ($snapshot['manual'] as $command) if (!empty($command['restartable'])) $try(static fn() => moveLaunch($account, $command));
    if ($problems) throw new MoveProblem(implode(' ', array_slice(array_unique($problems), 0, 5)));
}

/** Survive a reboot from now on: the other half of moveRuntimeStart(). */
function moveRuntimePersist(array $account, array $snapshot): void
{
    if ($snapshot['linger']) moveRun(['/usr/bin/loginctl', 'enable-linger', $account['name']], 60);
    foreach ($snapshot['services'] as $service) {
        if ($service['source'] !== 'systemd' || !empty($service['problems'])) continue;
        $timer = preg_replace('/\.service$/', '.timer', $service['name']);
        if (!empty($service['enabled'])) moveRun(['/usr/bin/systemctl', 'enable', '--', $service['name']], 60);
        if (!empty($service['timerState']['enabled'])) moveRun(['/usr/bin/systemctl', 'enable', '--', $timer], 60);
        if (!empty($service['timerState']['active'])) moveRun(['/usr/bin/systemctl', 'start', '--', $timer], 60);
    }
}

function moveWaitFor(callable $ready, int $seconds, string $message): void
{
    $deadline = microtime(true) + $seconds;
    while (!$ready()) {
        if (microtime(true) > $deadline) throw new MoveProblem($message);
        moveTick();
        usleep(500000);
    }
}

/** Starts containers one after the other, each once the one before is healthy or $patience seconds have passed. */
function moveContainersStart(array $account, array $containers, int $patience = 150): void
{
    $wanted = array_values(array_filter($containers, static fn(array $container): bool => $container['running']));
    $state = static function (string $id) use ($account): array {
        $output = trim(moveUserRun($account, ['docker', 'inspect', '--format', '{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{end}}', $id], 30)['stdout']);
        return array_pad(explode(' ', $output, 2), 2, '');
    };
    $good = static fn(array $now, array $container): bool => !empty($container['restarting']) || $now[0] === 'running' && ($container['health'] !== 'healthy' || $now[1] === 'healthy');
    foreach ([1, 2, 3] as $attempt) {
        $failed = [];
        foreach ($wanted as $container) {
            if ($state($container['id'])[0] !== 'running') {
                $start = moveUserRun($account, ['docker', 'start', $container['id']], 180);
                if ($start['code'] !== 0) {
                    if (empty($container['restarting'])) $failed[$container['name']] = moveReason($start);
                    continue;
                }
            }
            $deadline = microtime(true) + $patience;
            while (!$good($now = $state($container['id']), $container)) {
                if ($now[0] !== 'running' && $now[0] !== 'restarting' || microtime(true) > $deadline) {
                    $failed[$container['name']] = ' It is ' . trim(implode(', ', array_filter($now))) . '.';
                    break;
                }
                moveTick();
                usleep(700000);
            }
        }
        // A container that ends right after its start is noticed here.
        if (!$failed) {
            sleep(2);
            foreach ($wanted as $container) if (!$good($now = $state($container['id']), $container)) $failed[$container['name']] = ' It is ' . trim(implode(', ', array_filter($now))) . '.';
        }
        if (!$failed) return;
    }
    throw new MoveProblem('The container ' . array_key_first($failed) . ' did not start.' . reset($failed));
}

function movePm2Start(array $account, array $pm2): void
{
    moveUserMust($account, ['pm2', 'resurrect'], 'The PM2 programs could not start.', 180, ['stays' => true, 'env' => movePm2Environment($pm2)]);
    $count = static fn(array $apps): array => array_count_values(array_column(array_filter($apps, static fn(array $app): bool => $app['online']), 'name'));
    $expected = $count($pm2['apps']);
    for ($round = 0; ; $round++) {
        sleep(2);
        $online = $count(movePm2Apps($account, $pm2));
        $missing = array_filter($expected, static fn(int $wanted, string|int $name): bool => ($online[$name] ?? 0) < $wanted, ARRAY_FILTER_USE_BOTH);
        if (!$missing) break;
        if ($round >= 5) throw new MoveProblem('The PM2 program ' . array_key_first($missing) . ' did not start.');
        moveTick();
    }
    // The list may also hold programs that were stopped on purpose.
    $stopped = array_diff(array_column(array_filter($pm2['apps'], static fn(array $app): bool => !$app['online']), 'name'), array_keys($expected));
    foreach (array_unique($stopped) as $name) if (isset($online[$name])) moveUserRun($account, ['pm2', 'stop', '--', (string) $name], 60, ['env' => movePm2Environment($pm2)]);
}

// --- Cron -----------------------------------------------------------------------------------

/** Files of /etc/cron.d whose jobs all run as $user: name => content. */
function moveCronFiles(string $user): array
{
    $files = [];
    foreach (glob('/etc/cron.d/*') ?: [] as $file) {
        if (is_link($file) || !is_file($file) || str_ends_with($file, '.panelavo-tmp')) continue;
        $content = (string) file_get_contents($file);
        $users = [];
        foreach (preg_split('/\R/', $content) ?: [] as $line) {
            $line = trim($line);
            if ($line === '' || $line[0] === '#' || preg_match('/^[A-Za-z_][A-Za-z0-9_]*\s*=/', $line) === 1) continue;
            $users[] = preg_match('/^@\w+\s+(\S+)\s/', $line, $match) === 1 || preg_match('/^(?:\S+\s+){5}(\S+)\s/', $line, $match) === 1 ? $match[1] : '';
        }
        if ($users && array_unique($users) === [$user]) $files[basename($file)] = $content;
    }
    return $files;
}

function moveCrontab(string $user): ?string
{
    $path = '/var/spool/cron/crontabs/' . $user;
    return is_file($path) && !is_link($path) ? (string) file_get_contents($path) : null;
}

/** Installs or removes a personal crontab through crontab(1), which checks it. */
function moveSetCrontab(string $user, ?string $content): void
{
    if ($content === null) {
        moveRun(['/usr/bin/crontab', '-u', $user, '-r'], 20);
        return;
    }
    // crontab(1) writes its own header again.
    $content = (string) preg_replace('/\A(?:# (?:DO NOT EDIT THIS FILE|\(.* installed on |\(Cron version ).*\R){1,3}/', '', $content);
    if (moveRun(['/usr/bin/crontab', '-u', $user, '-'], 20, ['stdin' => rtrim($content, "\n") . "\n"])['code'] !== 0) {
        throw new MoveProblem('The personal crontab of ' . $user . ' could not be installed.');
    }
}

// --- Account expiry ---------------------------------------------------------------------------

function moveAccountExpiry(string $user): string
{
    foreach (file('/etc/shadow', FILE_IGNORE_NEW_LINES) ?: [] as $line) {
        $parts = explode(':', $line);
        if ($parts[0] === $user) return ctype_digit((string) ($parts[7] ?? '')) ? gmdate('Y-m-d', 86400 * (int) $parts[7]) : '';
    }
    return '';
}

function moveSetAccountExpiry(string $user, string $date): void
{
    moveMust(['/usr/sbin/usermod', '--expiredate', $date, $user], 'The account ' . $user . ' could not be changed.', 30);
}
