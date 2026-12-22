<?php

declare(strict_types=1);

// The new server: checks whether a website fits, creates it, copies it while
// the old one keeps running, and switches. One worker process per move does
// all of this in a systemd unit of its own, so neither a restart of the panel
// nor of the broker interrupts a copy.

use App\Entity\BasicAuth;
use App\Entity\BlockedBot;
use App\Entity\BlockedIp;
use App\Entity\Certificate;
use App\Entity\CronJob;
use App\Entity\Database;
use App\Entity\DatabaseServer;
use App\Entity\DatabaseUser;
use App\Entity\FtpUser;
use App\Entity\Site;
use App\Entity\SshUser;
use App\Entity\Timezone;
use App\Entity\User;
use App\Database\Manager as DatabaseManager;
use App\Service\Crypto;

final class MoveTarget
{
    public array $state;
    public array $manifest;
    private bool $cancellable = true;
    private bool $ticking = false;
    private mixed $master = null;
    private ?array $hold = null;
    private string $token = '';
    private float $holdOpened = 0;
    private float $lastBeat = 0;
    private float $lastAnswer = 0;
    private float $lastProgress = 0;
    private array $progress = [];
    /** While files and tables arrive: when to look at the free space next. */
    private ?float $spaceAt = null;
    private string $dataFolder = '/var/lib/mysql';
    /** What the database half of the last copy has to tell; its parent saves it. */
    public array $told = [];

    /** $child: a helper beside the worker, which alone owns the state and the connection. */
    public function __construct(public readonly string $id, public readonly string $directory, private readonly bool $child = false)
    {
        $this->cancellable = !$child;
        $this->state = moveRead($directory . '/state.json') ?? throw new MoveProblem('This move is not known on this server.', 'MOVE_CLOSED');
        $this->manifest = moveRead($directory . '/manifest.json') ?? [];
        $this->progress = moveRead($directory . '/progress.json') ?? [];
    }

    // --- State and progress ---------------------------------------------------------------

    public function save(array $changes): void
    {
        $this->state = $changes + $this->state;
        if ($this->child) return;
        moveWrite($this->directory . '/state.json', ['updatedAt' => time()] + $this->state);
        moveTimer();
    }

    /** What the panel shows. $done and $total are bytes, or null. */
    private function step(string $label, ?int $done = null, ?int $total = null): void
    {
        $changed = ($this->progress['label'] ?? '') !== $label;
        if ($this->child || !$changed && microtime(true) < $this->lastProgress + 1) return;
        $this->lastProgress = microtime(true);
        $this->progress = ['label' => $label, 'since' => $changed ? time() : $this->progress['since'], 'at' => time(), 'done' => $done, 'total' => $total];
        $path = $this->directory . '/progress.json';
        if (@file_put_contents($path . '.tmp', json_encode($this->progress, JSON_THROW_ON_ERROR)) !== false) {
            chmod($path . '.tmp', 0600);
            rename($path . '.tmp', $path);
        }
        if ($changed) moveLog($this->directory, $label);
    }

    /** Runs about once a second during every longer command. */
    public function tick(): void
    {
        if ($this->ticking) return;
        $this->ticking = true;
        try {
            if ($this->cancellable && is_file($this->directory . '/cancel')) throw new MoveCancelled('The move was cancelled.', 'CANCELLED');
            if ($this->token !== '') $this->beat();
            if ($this->spaceAt !== null && microtime(true) > $this->spaceAt) $this->space();
        } finally {
            $this->ticking = false;
        }
    }

    /** The old server may send more than it announced; this one must stay usable. */
    private function space(): void
    {
        $this->spaceAt = microtime(true) + 4;
        foreach (['/home', $this->dataFolder] as $folder) {
            $free = is_dir($folder) ? @disk_free_space($folder) : false;
            if ($free !== false && $free < 1073741824) throw new MoveProblem('Less than 1 GB is free on this server, so the copy stopped. Make room, then try again.');
        }
    }

    private function pause(float $seconds): void
    {
        $until = microtime(true) + $seconds;
        while (microtime(true) < $until) {
            $this->tick();
            usleep(200000);
        }
    }

    // --- The connection to the old server ----------------------------------------------------

    private function ssh(string $command, bool $shared): array
    {
        $source = $this->state['source'];
        return [
            '/usr/bin/ssh', '-F', 'none', '-T', '-i', $this->directory . '/key', '-p', (string) $source['port'],
            '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes', '-o', 'IdentityAgent=none', '-o', 'PreferredAuthentications=publickey', '-o', 'StrictHostKeyChecking=yes',
            '-o', 'UserKnownHostsFile=' . $this->directory . '/known_hosts', '-o', 'GlobalKnownHostsFile=/dev/null', '-o', 'UpdateHostKeys=no', '-o', 'ClearAllForwardings=yes',
            '-o', 'ConnectTimeout=15', '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=4', '-o', 'LogLevel=ERROR', '-o', 'Compression=no',
            '-c', 'aes128-gcm@openssh.com,aes256-gcm@openssh.com,chacha20-poly1305@openssh.com,aes256-ctr',
            '-o', 'ControlMaster=no', '-o', 'ControlPath=' . ($shared ? $this->directory . '/ssh' : 'none'),
            PANELAVO_MOVE_USER . '@' . $source['address'], $command,
        ];
    }

    /** One connection for all the small requests, so each costs one round trip. */
    private function connect(): void
    {
        // Without the shared connection each request opens one of its own.
        if ($this->child || is_resource($this->master) && proc_get_status($this->master)['running']) return;
        @unlink($this->directory . '/ssh');
        $command = $this->ssh('', true);
        $command[array_search('ControlMaster=no', $command, true)] = 'ControlMaster=yes';
        array_pop($command);
        array_splice($command, 1, 0, ['-N']);
        $errors = $this->directory . '/ssh-errors';
        $this->master = proc_open($command, [0 => ['file', '/dev/null', 'r'], 1 => ['file', '/dev/null', 'w'], 2 => ['file', $errors, 'w']], $pipes, '/', PANELAVO_MOVE_ENVIRONMENT);
        for ($wait = 0; $wait < 125; $wait++) {
            if (file_exists($this->directory . '/ssh')) return;
            if (!is_resource($this->master) || !proc_get_status($this->master)['running']) break;
            usleep(200000);
        }
        moveLog($this->directory, 'ssh: ' . trim((string) @file_get_contents($errors, false, null, 0, 1000)));
        $this->disconnect();
        throw new MoveUnreachable('The old server could not be reached over SSH. Check that its firewall allows port ' . $this->state['source']['port'] . ' from this server.', 'MOVE_UNREACHABLE');
    }

    public function disconnect(): void
    {
        foreach ([$this->master, $this->hold['process'] ?? null] as $process) {
            if (!is_resource($process)) continue;
            if (proc_get_status($process)['running']) proc_terminate($process);
            proc_close($process);
        }
        $this->master = $this->hold = null;
        if (!$this->child) @unlink($this->directory . '/ssh');
    }

    /** Asks the old server for something and returns its answer. */
    public function ask(string $line, ?array $input = null, int $timeout = 120, int $attempts = 3): array
    {
        for ($attempt = 1; ; $attempt++) {
            $handle = $this->begin($line, $input);
            try {
                return $this->answer($handle, $timeout);
            } catch (MoveUnreachable $error) {
                if ($attempt >= $attempts) throw $error;
                $this->pause(2 * $attempt);
                $this->connect();
            }
        }
    }

    /** Starts a request whose answer is read later, with answer(). */
    private function begin(string $line, ?array $input = null): array
    {
        return moveOpen($this->ssh($line, true), $input === null ? [] : ['stdin' => json_encode($input, JSON_UNESCAPED_SLASHES | JSON_THROW_ON_ERROR)]) + ['line' => $line];
    }

    private function answer(array $handle, int $timeout): array
    {
        stream_set_blocking($handle['stdout'], false);
        $output = '';
        $deadline = microtime(true) + $timeout;
        try {
            while (!feof($handle['stdout'])) {
                $read = [$handle['stdout']];
                $none = null;
                if (@stream_select($read, $none, $none, 1) > 0) $output .= (string) fread($handle['stdout'], 1048576);
                if (strlen($output) > 134217728) moveRefuse('an answer that is too long');
                if (microtime(true) > $deadline) throw new MoveUnreachable('The old server took too long to answer.', 'MOVE_UNREACHABLE');
                $this->tick();
            }
        } catch (Throwable $error) {
            moveKillTree($handle['process']);
            moveFinish($handle);
            throw $error;
        }
        $result = moveFinish($handle);
        $answer = json_decode(trim($output), true);
        if ($result['code'] === 0 && is_array($answer) && ($answer['ok'] ?? false) === true && is_array($answer['data'] ?? null)) return $answer['data'];
        throw self::refusal($result['stderr']) ?? new MoveUnreachable('The connection to the old server was interrupted.', 'MOVE_UNREACHABLE');
    }

    private static function refusal(string $errors): ?MoveProblem
    {
        foreach (preg_split('/\R/', $errors) ?: [] as $line) {
            $value = str_starts_with($line, 'PANELAVO ') ? json_decode(substr($line, 9), true) : null;
            if (!is_array($value)) continue;
            $message = substr((string) preg_replace('/[\x00-\x1f\x7f]+/', ' ', (string) ($value['message'] ?? '')), 0, 600);
            return new MoveProblem('Old server: ' . $message, preg_match('/^[A-Z_]{1,40}$/D', (string) ($value['code'] ?? '')) === 1 ? $value['code'] : 'MOVE_FAILED');
        }
        return null;
    }

    /** Renews the lease of the stopped website and stops when it was lost. */
    private function beat(): void
    {
        $now = microtime(true);
        $open = $this->hold !== null && proc_get_status($this->hold['process'])['running'];
        if (!$open && $now > $this->holdOpened + 4) {
            if ($this->hold !== null) proc_close($this->hold['process']);
            $this->holdOpened = $now;
            $process = proc_open($this->ssh('hold ' . $this->token, false), [0 => ['pipe', 'r'], 1 => ['pipe', 'w'], 2 => ['file', '/dev/null', 'w']], $pipes, '/', PANELAVO_MOVE_ENVIRONMENT);
            if (is_resource($process)) {
                stream_set_blocking($pipes[0], false);
                stream_set_blocking($pipes[1], false);
                $this->hold = ['process' => $process, 'in' => $pipes[0], 'out' => $pipes[1], 'sent' => []];
                $this->lastBeat = 0;
                $open = true;
            }
        }
        if ($open) {
            if ($now > $this->lastBeat + 5) {
                @fwrite($this->hold['in'], "\n");
                $this->hold['sent'][] = $now;
                $this->lastBeat = $now;
            }
            while (($line = @fgets($this->hold['out'])) !== false) {
                $words = explode(' ', trim($line));
                $sent = array_shift($this->hold['sent']) ?? $now;
                // "moved" is the answer once it has handed the website over.
                if (!in_array($words[0], ['frozen', 'moved'], true) || ($words[1] ?? '') !== $this->token) throw new MoveProblem('The old server started the website again.', 'MOVE_STATE');
                // Counted from when the question left, not from when the answer came.
                $this->lastAnswer = $sent;
                @touch($this->directory . '/lease', (int) $sent);
            }
        }
        if ($now - $this->lastAnswer > PANELAVO_MOVE_FENCE_SECONDS) throw new MoveUnreachable('The connection to the old server was lost during the switch.', 'MOVE_UNREACHABLE');
    }

    // --- Checking whether the website fits ------------------------------------------------------

    public function inspect(): void
    {
        $this->save(['state' => 'connecting', 'error' => null]);
        $this->step('Connecting to the old server');
        $this->connect();
        $hello = $this->ask('hello');
        if (($hello['version'] ?? 0) !== PANELAVO_MOVE_VERSION) throw new MoveProblem('The two servers run different Panelavo versions. Update both, then try again.', 'MOVE_VERSION');
        $this->fetchManifest();
        $this->step('Checking whether the website fits on this server');
        // A copy that exists keeps its names and numbers.
        if ($this->made()) $this->sameShape();
        else $this->save(['shape' => $this->shape()]);
        $plan = $this->made() ? $this->state['plan'] : $this->plan();
        $this->save(['plan' => $plan]);
        $review = $this->review($plan);
        $reach = $this->ask('reach ' . $this->state['address']);
        foreach ([80, 443] as $port) {
            if (($reach['open'][$port] ?? false) !== true) $review['blockers'][] = ['code' => 'reach', 'message' => 'The old server cannot reach port ' . $port . ' of this server (' . $this->state['address'] . '). Allow it in the firewall, so visitors can be forwarded.'];
        }
        $this->save(['state' => 'review', 'plan' => $plan, 'review' => $review + ['digest' => hash('sha256', json_encode([$review, $plan], JSON_THROW_ON_ERROR)), 'at' => time()], 'summary' => $this->summary()]);
    }

    /** Whether anything of the website was created on this server already. */
    private function made(): bool
    {
        return !empty($this->state['created']) || !empty($this->state['creating']);
    }

    private function fetchManifest(): void
    {
        $this->step('Reading the website on the old server');
        $this->manifest = moveCheckManifest($this->ask('manifest', null, 7200, 1));
        moveWrite($this->directory . '/manifest.json', $this->manifest);
    }

    private function summary(): array
    {
        $manifest = $this->manifest;
        return [
            'domain' => $manifest['members'][0]['site']['domain'], 'names' => array_values(array_unique(array_merge(...array_column($manifest['members'], 'names')))),
            'endpoints' => array_map(static fn(array $member): string => $member['site']['domain'], array_slice($manifest['members'], 1)),
            'files' => array_sum(array_column($manifest['spaces'], 'files')), 'bytes' => array_sum(array_column($manifest['spaces'], 'bytes')),
            'databases' => array_map(static fn(array $database): array => ['name' => $database['name'], 'bytes' => $database['bytes'], 'tables' => $database['tables']], $manifest['databases']),
            'containers' => array_sum(array_map(static fn(array $member): int => count($member['runtime']['docker']['containers'] ?? []), $manifest['members'])),
            'cronJobs' => array_sum(array_map(static fn(array $member): int => count($member['site']['cron']), $manifest['members'])),
            'panelUsers' => array_map(static fn(array $user): array => ['userName' => $user['userName'], 'email' => $user['email']], $manifest['panelUsers']), 'redis' => $manifest['redis'],
        ];
    }

    /**
     * Names, numbers and ports of the website here: the same ones when they are
     * free, otherwise others of the same length, so that they can be replaced
     * inside files without moving anything.
     */
    private function plan(): array
    {
        $taken = ['names' => [], 'ids' => [], 'ports' => array_fill_keys(hostReservedPorts(moveManager()), true)];
        $own = [];
        foreach ($this->manifest['members'] as $member) foreach ($member['runtime']['ports'] as $port) $own[$port['port']] = true;
        $plan = [];
        foreach ($this->manifest['members'] as $member) {
            $record = $member['site'];
            $domain = (string) ($this->state['domains'][$record['domain']] ?? $record['domain']);
            // The number the panel reserved, for the name and port when the old ones are taken.
            $number = (string) ($this->state['numbers'][$record['domain']] ?? '');
            $accounts = [];
            foreach ($member['accounts'] as $index => $account) {
                $name = $index === 0 ? $this->freeName($account['name'], $taken['names'], $number) : $account['name'];
                $uid = $this->freeNumber($account['uid'], $taken['ids']);
                $accounts[] = ['old' => $account['name'], 'name' => $name, 'oldUid' => $account['uid'], 'uid' => $uid, 'gid' => $index === 0 ? $this->freeNumber($account['gid'], $taken['ids'], true) : null];
                $taken['names'][$name] = $taken['ids'][$uid] = true;
                if ($index === 0) $taken['ids'][$accounts[0]['gid']] = true;
            }
            $port = moveSitePort($record);
            $ports = [];
            if ($port !== null) {
                $new = $port;
                if (isset($taken['ports'][$port])) {
                    $limit = min(65535, 10 ** strlen((string) $port) - 1);
                    $first = strlen($number) === strlen((string) $port) ? (int) $number : $port + 1;
                    for ($new = $first; $new !== $port && (isset($taken['ports'][$new]) || isset($own[$new])); $new++) if ($new >= $limit) $new = max(1024, 10 ** (strlen((string) $port) - 1)) - 1;
                }
                $taken['ports'][$new] = true;
                if ($new !== $port) $ports[] = [$port, $new];
            }
            $plan[] = ['oldDomain' => $record['domain'], 'domain' => $domain, 'accounts' => $accounts, 'ports' => $ports];
        }
        return $plan;
    }

    private function freeName(string $name, array $taken, string $number): string
    {
        // CloudPanel writes /etc/cron.d/<account>, where packages have files as well.
        $taken += array_fill_keys(moveReservedNames(), true);
        $free = static fn(string $candidate): bool => !isset($taken[$candidate]) && !posix_getpwnam($candidate) && !posix_getgrnam($candidate) && !file_exists('/home/' . $candidate) && !is_link('/home/' . $candidate) && !file_exists('/etc/cron.d/' . $candidate);
        if ($free($name)) return $name;
        if (preg_match('/^(.*?)(\d{3,9})$/', $name, $match) === 1) {
            $size = strlen($match[2]);
            if (strlen($number) === $size && $free($match[1] . $number)) return $match[1] . $number;
            for ($number = (int) $match[2] + 1, $tries = 0; $tries < 5000; $number++, $tries++) {
                $candidate = $match[1] . str_pad((string) $number, $size, '0', STR_PAD_LEFT);
                if (strlen($candidate) === strlen($name) && $free($candidate)) return $candidate;
            }
        }
        for ($tries = 0; $tries < 5000; $tries++) {
            $size = min(4, strlen($name) - 1);
            $candidate = substr($name, 0, -$size) . substr(bin2hex(random_bytes(4)), 0, $size);
            if ($free($candidate)) return $candidate;
        }
        throw new MoveProblem('No free account name was found for ' . $name . '.');
    }

    private function freeNumber(int $number, array $taken, bool $group = false): int
    {
        $free = static fn(int $candidate): bool => !isset($taken[$candidate]) && !posix_getpwuid($candidate) && !posix_getgrgid($candidate);
        // A group may share its number with the user of the same website.
        if ($free($number)) return $number;
        $limit = min(59999, 10 ** strlen((string) $number) - 1);
        for ($candidate = max(1001, 10 ** (strlen((string) $number) - 1)); $candidate <= $limit; $candidate++) if ($free($candidate)) return $candidate;
        throw new MoveProblem('No free account number was found on this server.');
    }

    /** Everything that prevents the move or needs the Super Admin's agreement. */
    private function review(array $plan): array
    {
        $blockers = $this->manifest['blockers'];
        $notices = $this->manifest['notices'];
        $manager = moveManager();
        $old = $this->manifest['host'];
        $here = moveHostFacts(array_keys($old['php']));
        $block = static function (string $code, string $message) use (&$blockers): void {
            $blockers[] = ['code' => $code, 'message' => $message];
        };
        $ask = static function (string $code, string $message, bool $agree = true) use (&$notices): void {
            $notices[] = ['code' => $code, 'ask' => $agree, 'message' => $message];
        };
        $docker = array_filter($this->manifest['members'], static fn(array $member): bool => $member['runtime']['docker'] !== null) !== [];
        if ($old['architecture'] !== $here['architecture']) {
            if ($docker) $block('architecture', 'The old server is ' . $old['architecture'] . ' and this one is ' . $here['architecture'] . '. Containers and their images do not run on the other kind.');
            else $ask('architecture', 'The old server is ' . $old['architecture'] . ' and this one is ' . $here['architecture'] . '. Compiled programs and Node.js or Python packages must be installed again.');
        }
        if ($old['os'] . $old['osVersion'] !== $here['os'] . $here['osVersion']) {
            $ask('system', 'The old server runs ' . $old['osName'] . ', this one ' . $here['osName'] . '.' . (version_compare($here['glibc'], $old['glibc'], '<') ? ' Its system libraries are older, so compiled programs of the website may not start.' : ''), version_compare($here['glibc'], $old['glibc'], '<'));
        }
        if ($old['timezone'] !== '' && $old['timezone'] !== $here['timezone']) $ask('timezone', 'The clock of the old server is set to ' . $old['timezone'] . ', this one to ' . $here['timezone'] . '. Cron jobs start at that hour in the time zone of this server.', array_filter($this->manifest['members'], static fn(array $member): bool => $member['site']['cron'] || $member['cronFiles']) !== []);
        if ($old['maxMapCount'] > $here['maxMapCount'] && $docker) $ask('map-count', 'The old server allows more memory maps (vm.max_map_count=' . $old['maxMapCount'] . '). Elasticsearch and OpenSearch need that setting here as well.');
        $useful = '/^(?:ffmpeg|imagemagick|graphicsmagick|ghostscript|wkhtmltopdf|chromium.*|google-chrome.*|firefox.*|libreoffice.*|tesseract-ocr.*|poppler-utils|jpegoptim|optipng|pngquant|gifsicle|webp|libvips.*|exiftool|libimage-exiftool-perl|xvfb|fonts-.*|redis.*|memcached|supervisor|postgresql.*|mongodb.*|rabbitmq.*|elasticsearch|nodejs|golang.*|ruby.*|openjdk.*|default-jre.*|unrar|p7zip.*|pandoc|texlive.*|mariadb-client.*|sqlite3|msmtp.*|postfix|sendmail.*)$/';
        $missing = array_values(array_filter(array_diff($old['packages'], $here['packages']), static fn(string $name): bool => preg_match($useful, $name) === 1));
        if ($missing) $ask('programs', 'Installed on the old server but not here: ' . implode(', ', array_slice($missing, 0, 40)) . '. Install those the website uses before the switch.');
        $bytes = 0;
        foreach ($this->manifest['spaces'] as $space) $bytes += $space['bytes'];
        $free = (int) disk_free_space('/home');
        $copied = $this->state['copied'] ?? false;
        if (!$copied && $free < $bytes * 1.08 + 2147483648) $block('disk', 'The website needs ' . moveSize($bytes) . ' and a reserve of 2 GB, but only ' . moveSize($free) . ' are free on this server.');
        foreach ($this->manifest['members'] as $index => $member) $this->reviewMember($index, $member, $plan, $here, $block, $ask);
        $this->reviewDatabases($manager, $here, $bytes, $block, $ask);
        foreach (array_keys($this->manifest['redis']) as $number) {
            if (!$here['redis'] && moveRun(['/usr/bin/systemctl', 'is-active', 'redis-server'], 10)['code'] !== 0) {
                $block('redis', 'Redis is not running on this server.');
                break;
            }
            if (!$copied && ($here['redis'][$number] ?? 0) > 0) $block('redis', 'Redis database ' . $number . ' is already used on this server. Close the move on the old server and approve it again without this database.');
        }
        foreach ($this->manifest['panelUsers'] as $user) {
            $same = $manager->getRepository(User::class)->findOneBy(['userName' => $user['userName']]);
            $mail = $manager->getRepository(User::class)->findOneBy(['email' => $user['email']]);
            if ($same && strcasecmp((string) $same->getEmail(), $user['email']) === 0) $ask('panel-user', 'The panel user ' . $user['userName'] . ' exists here with the same email address and gets access to this website.');
            elseif ($same || $mail) $ask('panel-user', 'A different panel user with the name ' . $user['userName'] . ' or the address ' . $user['email'] . ' exists here, so this user is not created. Give access under Users after the move.');
        }
        return ['blockers' => $blockers, 'notices' => $notices];
    }

    private function reviewMember(int $index, array $member, array $plan, array $here, callable $block, callable $ask): void
    {
        $record = $member['site'];
        $mine = $plan[$index];
        $created = $this->state['created'][$record['domain']] ?? null;
        $manager = moveManager();
        if (!$created) {
            if (preg_match(PANELAVO_MOVE_DOMAIN, $mine['domain']) !== 1) $block('domain', 'The address ' . $mine['domain'] . ' is not valid.');
            if ($manager->getRepository(Site::class)->findOneBy(['domainName' => $mine['domain']])) $block('domain', 'The website ' . $mine['domain'] . ' already exists on this server.');
            foreach (array_slice($mine['accounts'], 1) as $account) {
                if (posix_getpwnam($account['old']) || posix_getgrnam($account['old']) || file_exists('/home/' . $account['old'])) $block('account', 'The SSH or FTP account ' . $account['old'] . ' already exists on this server. Rename or delete one of the two.');
                elseif (in_array($account['old'], moveReservedNames(), true)) $block('account', 'The name of the SSH or FTP account ' . $account['old'] . ' has special rights on this server. Rename it on the old server first.');
            }
            foreach ($member['runtime']['services'] as $service) {
                if ($service['problems']) continue;
                if ($this->unitExists($service['name'])) $block('service', 'A service named ' . $service['name'] . ' already exists on this server.');
                foreach ($service['service'] as [$key, $value]) {
                    if ($key === 'RuntimeDirectory' && (file_exists('/run/' . $value) || moveRunFolderTaken($value, []))) $block('service', 'The folder /run/' . $value . ' of the service ' . $service['name'] . ' is already used on this server.');
                }
            }
            foreach (array_keys($member['cronFiles']) as $name) if (file_exists('/etc/cron.d/' . $name)) $block('cron', 'The cron file ' . $name . ' already exists on this server.');
        }
        foreach ($member['runtime']['services'] as $service) {
            if ($service['problems']) continue;
            foreach ($this->localPrograms($service['service']) as [$key, $value]) {
                if ($key !== 'ExecStart' || preg_match('#^[-:]*(/\S+)#', $value, $match) !== 1 || str_starts_with($match[1], '/home/') || is_executable($match[1])) continue;
                $ask('service-program', 'The service ' . $service['name'] . ' starts ' . substr($match[1], 0, 200) . ', which is not on this server. Install it before the switch.');
            }
        }
        $app = moveSitePort($record);
        $busy = [];
        $address = static fn(array $port): string => $port['protocol'] . ':' . $port['port'];
        foreach (moveListeningPorts(static fn(int $uid): bool => true) as $port) $busy[$address($port)] = true;
        foreach ($member['runtime']['ports'] as $port) {
            if (!$created && $port['port'] !== $app && isset($busy[$address($port)])) $block('port', 'Port ' . $port['port'] . ', which ' . $record['domain'] . ' uses, is already used by another program on this server.');
        }
        if ($mine['accounts'][0]['name'] !== $mine['accounts'][0]['old']) $ask('user', 'The account name ' . $mine['accounts'][0]['old'] . ' is taken here, so the website runs as ' . $mine['accounts'][0]['name'] . '. Its folder names are changed in all text files and databases. SSH and SFTP users must sign in with the new name.');
        if ($mine['ports']) $ask('app-port', 'Port ' . $mine['ports'][0][0] . ' is taken here, so ' . $record['domain'] . ' uses port ' . $mine['ports'][0][1] . '. It is changed in the environment files, containers and PM2 settings. If the port is written elsewhere in its code, change it there.');
        if ($record['php']) {
            $version = $record['php']['version'];
            if (!is_dir('/etc/php/' . $version . '/fpm')) $block('php', 'PHP ' . $version . ' is not installed on this server.');
            $lost = array_diff($this->manifest['host']['php'][$version] ?? [], $here['php'][$version] ?? []);
            if ($lost) $ask('php-modules', 'PHP modules of the old server that are missing here: ' . implode(', ', array_slice($lost, 0, 40)) . '.');
        }
        if ($record['varnish'] && !$here['varnish']) $ask('varnish', 'Varnish does not run on this server. ' . $record['domain'] . ' uses it as its cache.');
        if ($member['runtime']['docker']) {
            $ready = is_executable('/usr/bin/docker') && is_executable('/usr/bin/dockerd-rootless-setuptool.sh') && uidmapHelperReady('/usr/bin/newuidmap') && uidmapHelperReady('/usr/bin/newgidmap')
                && (is_executable('/usr/bin/slirp4netns') || is_executable('/usr/bin/pasta')) && is_file('/sys/fs/cgroup/cgroup.controllers');
            if (!$ready) $block('docker', 'Private Docker for websites is not set up on this server. Run the server setup, then check again.');
            elseif ($this->manifest['host']['docker'] !== '' && version_compare($here['docker'], $this->manifest['host']['docker'], '<')) $ask('docker-version', 'Docker is older here (' . $here['docker'] . ') than on the old server (' . $this->manifest['host']['docker'] . '). Update it first, or its containers may not start.');
            if (!$member['containerIds']) $block('docker', 'The container ids of ' . $record['domain'] . ' could not be read on the old server.');
        }
        [$refused, $asked, $names] = $this->vhostFindings($index);
        foreach ($refused as $finding) $block('vhost', $finding . '. That cannot be taken over from another server. Remove it from the vhost first.');
        foreach ($asked as $finding) $ask('vhost', $finding . '.');
        foreach ($this->nameConflicts([...$member['names'], ...$names, $mine['domain']], $plan) as $conflict) $block('domain', $conflict);
        $conflicts = moveSharedConflicts(moveSharedNames(moveNginxParse($record['rendered'])), $this->otherVhosts($plan));
        foreach (['groups' => 'names a group of servers', 'patterns' => 'uses a pattern with the name'] as $kind => $what) foreach ($conflicts[$kind] as $name => $file) {
            $block('vhost', 'The web server configuration of ' . $record['domain'] . ' ' . $what . ' "' . $name . '", which ' . basename($file) . ' on this server uses as well. Give it another name on the old server.');
        }
    }

    /** The rest of this server's web server configuration, by file name. */
    private function otherVhosts(array $plan): array
    {
        $own = array_map(static fn(array $item): string => moveVhostPath($item['domain']), $plan);
        $texts = [];
        foreach (['/etc/nginx/nginx.conf', ...(glob('/etc/nginx/conf.d/*') ?: []), ...(glob(PANELAVO_MOVE_VHOSTS . '/*') ?: [])] as $file) {
            if (is_file($file) && !in_array($file, $own, true)) $texts[$file] = (string) @file_get_contents($file);
        }
        return $texts;
    }

    /** What is added to a variable of this website's vhost that another website uses for something else. */
    private function suffix(string $domain): string
    {
        return substr(hash('sha256', $domain), 0, 8);
    }

    /** Maps and lists count for the whole web server, so one that means something else elsewhere gets a name of its own. */
    private function ownVariables(string $domain, string $text): string
    {
        $taken = moveSharedConflicts(moveSharedNames(moveNginxParse($text)), $this->otherVhosts($this->state['plan']))['variables'];
        return moveRenameVariables($text, array_keys($taken), $this->suffix($domain));
    }

    /**
     * What root's web server would load for a website, in the names of the old
     * server: what is refused, what needs a yes, and all server names.
     */
    private function vhostFindings(int $index): array
    {
        $member = $this->manifest['members'][$index];
        $record = $member['site'];
        $context = $this->context($member, ['domain' => $record['domain'], 'home' => '/home/' . $record['user'], 'php' => $record['php']['port'] ?? 0]);
        $found = [[], [], []];
        // The template is installed; the finished file also shows what its
        // placeholders stand for. One on a line of its own is left out here.
        $texts = ['address' => $record['reverseProxyUrl'] === null ? '' : 'server { location / { proxy_pass ' . $record['reverseProxyUrl'] . '; } }', 'finished' => $record['rendered'], 'template' => (string) preg_replace('/^[ \t]*\{\{[^{}\n]*\}\}[ \t]*$/m', '', $record['template']), 'pagespeed' => (string) $record['pageSpeedSettings']];
        foreach ($texts as $part => $text) {
            $parsed = moveNginxParse($text);
            foreach (moveVhostFindings($part === 'pagespeed' ? [['server', [], $parsed]] : $parsed, $context + ['template' => $part === 'template']) as $kind => $findings) {
                foreach ($findings as $finding) $found[$kind][] = 'The web server configuration of ' . $record['domain'] . ' ' . $finding;
            }
            array_push($found[2], ...array_filter(moveServerNames($parsed), static fn(string $name): bool => !str_contains($name, '{')));
        }
        return array_map(static fn(array $items): array => array_values(array_unique($items)), $found);
    }

    /** Names that another website of this server answers to already: Nginx would silently go on using that one. */
    private function nameConflicts(array $names, array $plan): array
    {
        $names = array_flip($names);
        $own = array_map(static fn(array $item): string => moveVhostPath($item['domain']), $plan);
        $conflicts = [];
        foreach (glob(PANELAVO_MOVE_VHOSTS . '/*') ?: [] as $file) {
            if (in_array($file, $own, true)) continue;
            preg_match_all('/^\s*server_name\s+([^;]+);/m', (string) @file_get_contents($file), $found);
            $taken = array_keys(array_intersect_key($names, array_flip(preg_split('/\s+/', strtolower(implode(' ', $found[1])), -1, PREG_SPLIT_NO_EMPTY))));
            if ($taken) $conflicts[] = implode(', ', array_slice($taken, 0, 5)) . ' is already used by the website ' . basename($file, '.conf') . ' on this server. Remove it there first.';
        }
        return $conflicts;
    }

    /**
     * Fails when the finished configuration of a website holds anything root's
     * Nginx must not load, or anything the Super Admin did not agree to.
     */
    private function refuseVhost(int $index, Site $site, string $text): void
    {
        $domain = (string) $site->getDomainName();
        $parsed = moveNginxParse($text);
        [$refused, $asked] = moveVhostFindings($parsed, $this->context($this->manifest['members'][$index], ['domain' => $domain, 'home' => '/home/' . $site->getUser(), 'php' => (int) $site->getPhpSettings()?->getPoolPort()], true));
        if ($refused) throw new MoveProblem('The web server configuration of ' . $domain . ' ' . $refused[0] . '.', 'MOVE_REFUSED');
        // The review named the files and ports of the old server.
        $prefix = 'The web server configuration of ' . $this->manifest['members'][$index]['site']['domain'] . ' ';
        $ports = $this->portMap($index);
        $agreed = array_map(fn(string $finding): string => moveLoopbackPorts($this->translate(substr($finding, strlen($prefix)), false), $ports), $this->vhostFindings($index)[1]);
        foreach ($asked as $finding) {
            if (!in_array(str_replace('_' . $this->suffix($domain), '', $finding), $agreed, true)) throw new MoveProblem('The web server configuration of ' . $domain . ' on this server ' . $finding . '. The check did not show that.', 'MOVE_CHANGED');
        }
        $conflicts = $this->nameConflicts(moveServerNames($parsed), $this->state['plan']);
        if ($conflicts) throw new MoveProblem($conflicts[0], 'MOVE_CHANGED');
        foreach (moveSharedConflicts(moveSharedNames($parsed), $this->otherVhosts($this->state['plan'])) as $names) {
            foreach ($names as $name => $file) throw new MoveProblem('The web server configuration of ' . $domain . ' defines "' . $name . '", which ' . basename($file) . ' on this server uses as well.', 'MOVE_CHANGED');
        }
    }

    private function unitExists(string $name): bool
    {
        return trim(moveRun(['/usr/bin/systemctl', 'show', '--property=LoadState', '--value', '--', $name], 20)['stdout']) !== 'not-found';
    }

    /** PM2 may be installed in another folder here than on the old server. */
    private function localPrograms(array $settings): array
    {
        $here = array_values(array_filter(['/usr/local/bin/pm2', '/usr/bin/pm2'], 'is_executable'))[0] ?? null;
        return array_map(static fn(array $pair): array => [$pair[0], $here === null || !str_starts_with($pair[0], 'Exec') ? $pair[1] : (string) preg_replace_callback(
            '#^([-@:]*)(/(?!home/)\S*/pm2)(?=\s)#',
            static fn(array $match): string => $match[1] . (is_executable($match[2]) ? $match[2] : $here),
            $pair[1],
        )], $settings);
    }

    /** $here: the text has the names and ports of this server already. */
    private function context(array $member, array $context, bool $here = false): array
    {
        $new = [];
        foreach ($this->state['plan'] ?? [] as $plan) foreach ($plan['ports'] as [$old, $now]) $new[$old] = $now;
        $foreign = $this->foreignPorts();
        $ports = [8080, 6081, $context['php']];
        foreach ($this->manifest['members'] as $other) {
            $tcp = array_filter($other['runtime']['ports'], static fn(array $port): bool => $port['protocol'] === 'tcp');
            foreach ([...array_column($tcp, 'port'), (int) moveSitePort($other['site'])] as $port) {
                if (isset($new[$port])) $ports[] = $here ? $new[$port] : $port;
                // What another website or service of this server listens on is never this one's.
                elseif (!isset($foreign[$port])) $ports[] = $port;
            }
        }
        return ['home' => $context['home'], 'domain' => $context['domain'], 'ports' => $ports];
    }

    /** TCP ports that something else on this server listens on, as keys. */
    private function foreignPorts(): array
    {
        $own = [];
        foreach ($this->state['plan'] ?? [] as $index => $plan) {
            try {
                if (isset($this->state['created'][$plan['oldDomain']])) $own[] = $this->ids($index);
            } catch (MoveProblem) {
                // An account that changed is not this website's.
            }
        }
        $ports = moveListeningPorts(static fn(int $uid): bool => array_filter($own, static fn(array $ids): bool => moveOwnUid($ids, $uid)) === []);
        return array_flip(array_column(array_filter($ports, static fn(array $port): bool => $port['protocol'] === 'tcp'), 'port'));
    }

    private function reviewDatabases(object $manager, array $here, int $bytes, callable $block, callable $ask): void
    {
        if (!$this->manifest['databases']) return;
        $server = moveDatabaseServer($this->databaseServer($manager));
        if (!$server['local']) $block('database-server', 'The database server of this server is on another machine.');
        $exists = $server['pdo']->prepare('SELECT 1 FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?');
        $user = $server['pdo']->prepare('SELECT 1 FROM mysql.user WHERE User = ?');
        $size = 0;
        foreach ($this->manifest['databases'] as $database) {
            $size += $database['bytes'];
            if ($database['mariaDb'] !== $server['mariaDb']) $block('database-kind', 'The old server uses ' . ($database['mariaDb'] ? 'MariaDB' : 'MySQL') . ' and this one ' . ($server['mariaDb'] ? 'MariaDB' : 'MySQL') . '. Their databases cannot be copied exactly.');
            elseif (version_compare(moveVersion($server['version']), moveVersion($database['version']), '<')) $ask('database-version', 'The database server is older here (' . moveVersion($server['version']) . ') than on the old server (' . moveVersion($database['version']) . ').');
            if ($this->state['databasesCreated'] ?? false) continue;
            $exists->execute([$database['name']]);
            if ($exists->fetchColumn()) $block('database', 'A database named ' . $database['name'] . ' already exists on this server.');
        }
        if (!($this->state['databasesCreated'] ?? false)) {
            foreach (array_unique(array_column($this->ownDatabaseAccounts(), 'user')) as $name) {
                $user->execute([$name]);
                if ($user->fetchColumn()) $block('database-user', 'A database user named ' . $name . ' already exists on this server.');
            }
        }
        $folder = $this->dataFolder = (string) $server['pdo']->query('SELECT @@datadir')->fetchColumn();
        $free = (int) disk_free_space(is_dir($folder) ? $folder : '/');
        $shared = is_dir($folder) && stat($folder)['dev'] === stat('/home')['dev'] ? $bytes : 0;
        if (!($this->state['copied'] ?? false) && $free < $size * 1.5 + $shared + 1073741824) $block('database-disk', 'The databases need about ' . moveSize((int) ($size * 1.5)) . ', but only ' . moveSize($free) . ' are free on this server.');
    }

    private function databaseServer(object $manager): object
    {
        foreach ($manager->getRepository(DatabaseServer::class)->findAll() as $server) if ($server->isActive() && $server->isDefault()) return $server;
        throw new MoveProblem('This server has no active database server.');
    }

    /** Accounts of the databases without those of public endpoints, which are made anew. */
    private function ownDatabaseAccounts(): array
    {
        $public = [];
        foreach ($this->manifest['databases'] as $database) foreach ($database['users'] as $user) if ($user['gateway']) $public[] = $user['name'];
        return array_values(array_filter($this->manifest['databaseAccounts'], static fn(array $account): bool => !in_array($account['user'], $public, true)));
    }

    /** [user, host] of these accounts, in a fixed order. */
    private function accountNames(): array
    {
        $names = array_map(static fn(array $account): array => [$account['user'], $account['host']], $this->ownDatabaseAccounts());
        sort($names);
        return $names;
    }

    // --- Old names in texts ------------------------------------------------------------------------

    /** Pairs for site-move-files.py: replaced paths and ports of all websites of the move. */
    private function rules(): array
    {
        $rules = ['paths' => [], 'ports' => []];
        foreach ($this->state['plan'] as $member) {
            foreach ($member['accounts'] as $account) {
                if ($account['old'] !== $account['name']) $rules['paths'][] = ['/home/' . $account['old'], '/home/' . $account['name']];
                if ($account['oldUid'] !== $account['uid']) $rules['paths'][] = ['/run/user/' . $account['oldUid'], '/run/user/' . $account['uid']];
            }
            array_push($rules['ports'], ...$member['ports']);
        }
        return $rules;
    }

    /** The same replacement for one setting: a path, a command or an environment value. */
    private function translate(string $text, bool $ports = true): string
    {
        $rules = $this->rules();
        foreach ($rules['paths'] as [$old, $new]) $text = (string) preg_replace('#' . preg_quote($old, '#') . '(?![A-Za-z0-9._-])#', $new, $text);
        return $ports ? movePorts($text, array_column($rules['ports'], 1, 0)) : $text;
    }

    private function translateAll(mixed $value): mixed
    {
        if (is_string($value)) return $this->translate($value);
        return is_array($value) ? array_map(fn(mixed $item): mixed => $this->translateAll($item), $value) : $value;
    }

    /** What ran on the old server, in this server's names. */
    private function runtime(int $index): array
    {
        $runtime = ($this->state['runtimes'][$index] ?? null) ?? $this->manifest['members'][$index]['runtime'];
        foreach (['services', 'manual'] as $key) $runtime[$key] = $this->translateAll($runtime[$key]);
        if ($runtime['pm2']) {
            $runtime['pm2']['home'] = $this->translate($runtime['pm2']['home'], false);
            // The saved list of PM2 gets this server's names and ports as well.
            foreach ($runtime['pm2']['apps'] as &$app) $app['name'] = $this->translate($app['name']);
            unset($app);
        }
        foreach ($runtime['services'] as $number => $service) {
            $runtime['services'][$number]['name'] = $this->manifestServiceName($index, $number, $service['name']);
            $runtime['services'][$number]['service'] = $this->localPrograms($service['service']);
        }
        return $runtime;
    }

    private function manifestServiceName(int $index, int $number, string $fallback): string
    {
        // A name stays as it is even when it contains the number of a port.
        return (string) (($this->state['runtimes'][$index] ?? $this->manifest['members'][$index]['runtime'])['services'][$number]['name'] ?? $fallback);
    }

    // --- Creating the website here -------------------------------------------------------------------

    private function site(int $index, bool $fresh = false): Site
    {
        $manager = moveManager();
        if ($fresh) $manager->clear();
        $plan = $this->state['plan'][$index];
        $created = $this->state['created'][$plan['oldDomain']] ?? null;
        $site = $created ? $manager->getRepository(Site::class)->findOneBy(['domainName' => $plan['domain']]) : null;
        // A website of the same name that this move did not create is never touched.
        if (!$site instanceof Site || (int) $site->getId() !== $created['siteId'] || $site->getUser() !== $plan['accounts'][0]['name']) throw new MoveProblem('The copy of ' . $plan['domain'] . ' on this server was changed or deleted. Cancel the move and start again.', 'MOVE_CHANGED');
        return $site;
    }

    private function accounts(int $index): array
    {
        $accounts = [];
        foreach ($this->state['plan'][$index]['accounts'] as $number => $account) {
            $record = moveAccount($account['name']);
            if (!$record || $record['uid'] !== $account['uid'] || $number > 0 && !in_array($account['name'], $this->state['accountsMade'] ?? [], true)) throw new MoveProblem('The account ' . $account['name'] . ' is not as this move created it.', 'MOVE_CHANGED');
            $accounts[] = $record;
        }
        return $accounts;
    }

    private function ids(int $index): array
    {
        $accounts = $this->accounts($index);
        return moveIds($accounts, subordinateRange('/etc/subuid', $accounts[0]['name']), subordinateRange('/etc/subgid', $accounts[0]['name']));
    }

    private function create(): void
    {
        $lock = fopen(panelavoRuntimeDir() . '/panelavo-site-create.lock', 'ce');
        for ($wait = 0; !flock($lock, LOCK_EX | LOCK_NB); $wait++) {
            if ($wait > 300) throw new MoveProblem('Another website is being created on this server. Try again in a moment.', 'OPERATION_BUSY');
            $this->pause(1);
        }
        foreach ($this->manifest['members'] as $index => $member) {
            $this->step('Creating ' . $this->state['plan'][$index]['domain'] . ' on this server');
            if (!isset($this->state['created'][$member['site']['domain']])) $this->createSite($index, $member);
            $this->createAccounts($index, $member);
        }
        fclose($lock);
        foreach (array_keys($this->manifest['members']) as $index) $this->settings($index);
        $this->idlePages();
        if ($this->manifest['databases']) $this->createDatabases();
    }

    private function createSite(int $index, array $member): void
    {
        $plan = $this->state['plan'][$index];
        $record = $member['site'];
        $user = $plan['accounts'][0]['name'];
        $manager = moveManager();
        if (($this->state['creating'] ?? null) === ['domain' => $plan['domain'], 'user' => $user]) {
            // The worker ended between the creation and the note about it.
            $site = $manager->getRepository(Site::class)->findOneBy(['domainName' => $plan['domain'], 'user' => $user]);
            if ($site instanceof Site) {
                $this->created($record['domain'], $plan['domain'], $site);
                return;
            }
        }
        if (posix_getpwnam($user) || file_exists('/home/' . $user) || $manager->getRepository(Site::class)->findOneBy(['domainName' => $plan['domain']])) {
            throw new MoveProblem('This server changed since the check. Check again before you copy.', 'MOVE_CHANGED');
        }
        $arguments = match ($record['type']) {
            Site::TYPE_PHP => ['site:add:php', '--phpVersion=' . $record['php']['version'], '--vhostTemplate=Generic'],
            Site::TYPE_NODEJS => ['site:add:nodejs', '--nodejsVersion=' . $record['node']['version'], '--appPort=' . $this->port($index)],
            Site::TYPE_PYTHON => ['site:add:python', '--pythonVersion=' . $record['python']['version'], '--appPort=' . $this->port($index)],
            Site::TYPE_REVERSE_PROXY => ['site:add:reverse-proxy', '--reverseProxyUrl=' . $this->proxyUrl($index)],
            default => ['site:add:static'],
        };
        // Written down first: whatever happens next, a cancelled move finds it.
        $this->save(['creating' => ['domain' => $plan['domain'], 'user' => $user]]);
        $result = runClpctl(array_merge($arguments, ['--domainName=' . $plan['domain'], '--siteUser=' . $user, '--siteUserPassword=' . strongRandomPassword()]), 900);
        $manager->clear();
        $site = $manager->getRepository(Site::class)->findOneBy(['domainName' => $plan['domain'], 'user' => $user]);
        if ($result['code'] !== 0 || !$site instanceof Site) throw new MoveProblem('CloudPanel could not create ' . $plan['domain'] . '.' . moveReason($result));
        $this->created($record['domain'], $plan['domain'], $site);
    }

    private function created(string $old, string $domain, Site $site): void
    {
        $this->save(['creating' => null, 'created' => ($this->state['created'] ?? []) + [$old => ['siteId' => (int) $site->getId(), 'user' => (string) $site->getUser()]]]);
        moveMark($domain, ['id' => $this->id, 'side' => 'in', 'state' => 'copying']);
    }

    private function port(int $index): ?int
    {
        $port = moveSitePort($this->manifest['members'][$index]['site']);
        return $port === null ? null : (array_column($this->state['plan'][$index]['ports'], 1, 0)[$port] ?? $port);
    }

    private function proxyUrl(int $index): ?string
    {
        $url = $this->manifest['members'][$index]['site']['reverseProxyUrl'];
        $old = moveSitePort($this->manifest['members'][$index]['site']);
        $new = $this->port($index);
        return $url === null || $old === $new ? $url : (string) preg_replace('#^(https?://[^/:]+):' . $old . '(?=/|$)#', '${1}:' . $new, $url);
    }

    /** Gives the new accounts the numbers, passwords and container ids they need. */
    private function createAccounts(int $index, array $member): void
    {
        $plan = $this->state['plan'][$index];
        $site = $this->site($index, true);
        $manager = moveManager();
        [, $updater] = siteModel($site);
        foreach ($plan['accounts'] as $number => $account) {
            $record = $member['accounts'][$number];
            $made = in_array($account['name'], $this->state['accountsMade'] ?? [], true);
            if ($number > 0 && !$made && moveAccount($account['name'])) throw new MoveProblem('An account named ' . $account['name'] . ' appeared on this server since the check.', 'MOVE_CHANGED');
            if ($number > 0 && !$made) $this->save(['accountsMade' => [...($this->state['accountsMade'] ?? []), $account['name']]]);
            if ($number > 0 && !moveAccount($account['name'])) {
                $entity = $record['kind'] === 'ssh' ? new SshUser() : new FtpUser();
                $entity->setSite($site);
                $entity->setUserName($account['name']);
                $entity->setPassword(strongRandomPassword());
                if ($entity instanceof SshUser) {
                    $entity->setSshKeys($member['site']['sshKeysOf'][$account['old']] ?? '');
                    $site->addSshUser($entity);
                    $updater->createSshUser($entity);
                } else {
                    $folder = $this->translate($record['home'], false);
                    $entity->setHomeDirectory(str_starts_with($folder . '/', '/home/' . $plan['accounts'][0]['name'] . '/') ? $folder : '/home/' . $plan['accounts'][0]['name']);
                    $site->addFtpUser($entity);
                    $updater->createFtpUser($entity);
                }
                $manager->persist($entity);
                $manager->flush();
            }
            $now = moveAccount($account['name']) ?? throw new MoveProblem('The account ' . $account['name'] . ' could not be created.');
            // These homes were made a moment ago and nobody can sign in to them
            // yet, so root may still change their owner by path.
            if ($number === 0 && $now['gid'] !== $account['gid']) {
                moveMust(['/usr/sbin/groupmod', '--gid', (string) $account['gid'], $account['name']], 'The group of the website could not be changed.');
                moveMust(['/usr/bin/chown', '--no-dereference', '--recursive', '--from=:' . $now['gid'], ':' . $account['gid'], '/home/' . $account['name']], 'The files of the new account could not be changed.');
            }
            if ($now['uid'] !== $account['uid']) moveMust(['/usr/sbin/usermod', '--uid', (string) $account['uid'], $account['name']], 'The number of the account ' . $account['name'] . ' could not be changed.');
            if ($record['gecos'] !== $now['gecos']) moveRun(['/usr/sbin/usermod', '--comment', $record['gecos'], $account['name']], 30);
            moveMust(['/usr/sbin/chpasswd', '--encrypted'], 'The password of ' . $account['name'] . ' could not be copied.', 30, ['stdin' => $account['name'] . ':' . $record['hash'] . "\n"]);
            moveSetAccountExpiry($account['name'], '1970-01-02');
        }
        $user = $plan['accounts'][0]['name'];
        if ($member['containerIds'] && (!subordinateRange('/etc/subuid', $user) || !subordinateRange('/etc/subgid', $user))) {
            if (hasSubordinateEntry('/etc/subuid', $user) || hasSubordinateEntry('/etc/subgid', $user)) throw new MoveProblem('The container ids of ' . $user . ' in /etc/subuid or /etc/subgid are not usable.');
            [$uids, $gids] = [nextSubordinateStart('/etc/subuid'), nextSubordinateStart('/etc/subgid')];
            moveMust(['/usr/sbin/usermod', '--add-subuids', $uids . '-' . ($uids + 65535), '--add-subgids', $gids . '-' . ($gids + 65535), $user], 'The container ids of the website could not be reserved.');
        }
        if ($member['site']['php']) moveRun(['/usr/bin/systemctl', 'reload', 'php' . $member['site']['php']['version'] . '-fpm'], 60);
        $scaffold = freshSiteScaffoldPath($site, false);
        if ($scaffold) @unlink($scaffold);
    }

    /** Copies the settings of CloudPanel. Repeated before the switch, for late changes. */
    private function settings(int $index): void
    {
        $record = $this->manifest['members'][$index]['site'];
        $site = $this->site($index, true);
        $manager = moveManager();
        $site->setRootDirectory($record['root']);
        if ($record['application'] !== null) $site->setApplication($record['application']);
        $site->setVhostTemplate($this->ownVariables((string) $site->getDomainName(), $this->template($index)));
        $site->setAllowTrafficFromCloudflareOnly($record['cloudflareOnly']);
        $site->setPageSpeedEnabled($record['pageSpeed']);
        if ($record['pageSpeedSettings'] !== null) $site->setPageSpeedSettings($this->translate($record['pageSpeedSettings'], false));
        $site->setVarnishCache($record['varnish']);
        if ($record['sshKeys'] !== null) $site->setSshKeys($record['sshKeys']);
        if ($record['reverseProxyUrl'] !== null) $site->setReverseProxyUrl($this->proxyUrl($index));
        if ($record['php'] && ($php = $site->getPhpSettings())) {
            $php->setMemoryLimit($record['php']['memoryLimit']);
            $php->setMaxExecutionTime($record['php']['maxExecutionTime']);
            $php->setMaxInputTime($record['php']['maxInputTime']);
            $php->setMaxInputVars($record['php']['maxInputVars']);
            $php->setPostMaxSize($record['php']['postMaxSize']);
            $php->setUploadMaxFileSize($record['php']['uploadMaxFileSize']);
            $php->setAdditionalConfiguration($this->translate($record['php']['additional'], false));
            $this->pool((string) $site->getDomainName(), $record['php']['version'], $record['php']['pool']);
        }
        foreach ($site->getBlockedIps()->toArray() as $item) $manager->remove($item);
        foreach ($site->getBlockedBots()->toArray() as $item) $manager->remove($item);
        foreach ($record['blockedIps'] as $value) {
            $item = new BlockedIp();
            $item->setSite($site);
            $item->setIp($value);
            $site->addBlockedIp($item);
            $manager->persist($item);
        }
        foreach ($record['blockedBots'] as $value) {
            $item = new BlockedBot();
            $item->setSite($site);
            $item->setName($value);
            $site->addBlockedBot($item);
            $manager->persist($item);
        }
        [$model, $updater] = siteModel($site);
        if ($record['basicAuth']) {
            $access = $site->getBasicAuth() ?: new BasicAuth();
            $access->setSite($site);
            $access->setIsActive($record['basicAuth']['active']);
            $access->setUserName($record['basicAuth']['user']);
            $access->setPassword($record['basicAuth']['password']);
            $access->setWhitelistedIps($record['basicAuth']['whitelist']);
            $site->setBasicAuth($access);
            $model->setBasicAuth($access);
            $manager->persist($access);
            if ($record['basicAuth']['active']) $updater->createBasicAuthFile($access);
        } elseif ($access = $site->getBasicAuth()) {
            $access->setIsActive(false);
        }
        $this->certificates($site, $record['certificates']);
        try {
            // Checked and tested before CloudPanel knows it: from then on any
            // change of a setting would make root's Nginx load it.
            $text = moveRenderVhost($model, (string) $site->getType(), (string) $site->getVhostTemplate());
            $this->refuseVhost($index, $site, $text);
            // Nginx makes only the last folder of a path.
            if (str_contains($text, PANELAVO_MOVE_CACHES . '/') && !is_dir(PANELAVO_MOVE_CACHES)) mkdir(PANELAVO_MOVE_CACHES, 0755, true);
            moveNginxTry(moveVhostPath((string) $site->getDomainName()), $this->heldVhost($text));
        } catch (Throwable $error) {
            $manager->clear();
            throw $error;
        }
        $manager->flush();
    }

    /** Takes over how many PHP processes the website may have. */
    private function pool(string $domain, string $version, array $limits): void
    {
        $path = movePoolPath($domain, $version);
        if (!$limits || !is_file($path) || is_link($path)) return;
        $before = (string) file_get_contents($path);
        $after = (string) preg_replace_callback(PANELAVO_MOVE_POOL, static function (array $match) use (&$limits): string {
            $line = isset($limits[$match[1]]) ? $match[1] . ' = ' . $limits[$match[1]] : $match[0];
            unset($limits[$match[1]]);
            return $line;
        }, $before);
        foreach ($limits as $name => $value) $after = rtrim($after) . "\n" . $name . ' = ' . $value . "\n";
        if ($after === $before) return;
        file_put_contents($path, $after);
        if (moveRun(['/usr/sbin/php-fpm' . $version, '--test'], 60)['code'] === 0) {
            moveRun(['/usr/bin/systemctl', 'reload', 'php' . $version . '-fpm'], 60);
            return;
        }
        file_put_contents($path, $before);
        $this->report('again', ['The limits of the PHP processes of ' . $domain . ' could not be taken over. Set them again in ' . $path . '.']);
    }

    private function certificates(Site $site, array $certificates): void
    {
        $manager = moveManager();
        $known = [];
        foreach ($site->getCertificates()->toArray() as $certificate) $known[hash('sha256', trim((string) $certificate->getCertificate()))] = $certificate;
        foreach ($certificates as $record) {
            $key = hash('sha256', trim($record['certificate']));
            $entity = $known[$key] ?? null;
            if (!$entity) {
                $entity = new Certificate();
                $entity->setSite($site);
                $entity->setUid($record['uid'] !== '' ? $record['uid'] : bin2hex(random_bytes(8)));
                $entity->setType($record['type']);
                $entity->setExpiresAt((new DateTime())->setTimestamp($record['expiresAt']));
                $entity->setCsr($record['csr']);
                $entity->setPrivateKey($record['key']);
                $entity->setCertificate($record['certificate']);
                $entity->setCertificateChain($record['chain']);
                $entity->setDefaultCertificate(false);
                $site->addCertificate($entity);
                $manager->persist($entity);
                $known[$key] = $entity;
            }
            if (!$record['served']) continue;
            foreach ($known as $other) $other->setDefaultCertificate($other === $entity);
            if (method_exists($site, 'setCertificate')) $site->setCertificate($entity);
            $path = PANELAVO_MOVE_CERTIFICATES . '/' . $site->getDomainName();
            file_put_contents($path . '.crt', rtrim($record['certificate']) . "\n" . ($record['chain'] !== null ? rtrim($record['chain']) . "\n" : ''));
            file_put_contents($path . '.key', rtrim($record['key']) . "\n");
            chmod($path . '.key', 0600);
        }
    }

    /** The vhost template with this server's names, and the visitor's address from the old server. */
    private function template(int $index): string
    {
        $plan = $this->state['plan'][$index];
        $record = $this->manifest['members'][$index]['site'];
        $template = moveLoopbackPorts($this->translate(str_replace("\r\n", "\n", $record['template']), false), $this->portMap($index));
        if ($plan['domain'] !== $plan['oldDomain']) $template = moveRenameDomain($template, $plan['oldDomain'], $plan['domain']);
        $lines = [];
        $blocks = -1;
        $source = preg_replace('/^[ \t]*#panel:move:start.*?#panel:move:end[^\n]*\n/ms', '', $template) ?? $template;
        $public = array_map(static fn(string $block): bool => preg_match('/^\s*listen\s+(?:\[::\]:|\*:|0\.0\.0\.0:)?(?:80|443)\b/m', $block) === 1, array_slice(preg_split('/^\s*server\s*\{/m', $source) ?: [], 1));
        // A server that already reads the visitor's address from a header (a CDN) keeps that.
        $named = array_map(static fn(string $block): bool => preg_match('/^\s*real_ip_header\s/m', $block) === 1, array_slice(preg_split('/^\s*server\s*\{/m', $source) ?: [], 1));
        foreach (explode("\n", $source) as $line) {
            $lines[] = $line;
            if (preg_match('/^\s*server\s*\{/', $line) !== 1 || !($public[++$blocks] ?? false) || $named[$blocks] || preg_match('/^\s*server\s*\{\s*(?:#.*)?$/', $line) !== 1) continue;
            array_push($lines, '  #panel:move:start', '  set_real_ip_from ' . $this->state['source']['address'] . '/32;', '  real_ip_header X-Panelavo-Fwd-' . $this->state['header'] . ';', '  #panel:move:end');
        }
        return implode("\n", $lines);
    }

    /** The ports of this server for those of the old one that a vhost addresses. */
    private function portMap(int $index): array
    {
        $map = [];
        foreach ($this->state['plan'] as $member) foreach ($member['ports'] as [$old, $new]) $map[$old] = $new;
        $php = $this->manifest['members'][$index]['site']['php'];
        if ($php && ($here = $this->site($index)->getPhpSettings())) $map[$php['port']] = (int) $here->getPoolPort();
        return $map;
    }

    private function servers(int $index): array
    {
        $plan = $this->state['plan'][$index];
        $servers = $this->manifest['members'][$index]['servers'];
        if ($plan['domain'] !== $plan['oldDomain']) foreach ($servers as &$server) if (in_array($plan['oldDomain'], $server['names'], true)) $server['names'][] = $plan['domain'];
        return $servers;
    }

    /**
     * What visitors see here while the website runs on the old server: a
     * waiting page, or that server's answers once the website had moved, because
     * the DNS of some visitors may point here already.
     */
    private function idlePages(): void
    {
        $files = [];
        // What the old server answers with, which may not be what this one has now.
        $presented = array_map(static function (array $member): string {
            foreach ($member['site']['certificates'] as $item) if ($item['served']) return rtrim($item['certificate']) . "\n" . $item['chain'];
            return '';
        }, $this->manifest['members'] ?? []);
        $trust = null;
        foreach ($this->state['plan'] as $index => $plan) {
            if (!isset($this->state['created'][$plan['oldDomain']])) continue;
            $path = moveVhostPath($plan['domain']);
            if (empty($this->state['returnedAt'])) {
                $files[$path] = moveWaitingVhost($plan['domain'], $this->servers($index));
                continue;
            }
            $member = ['domain' => $plan['domain'], 'servers' => $this->servers($index), 'accounts' => [['name' => $plan['accounts'][0]['name']]], 'root' => $this->manifest['members'][$index]['site']['root']];
            $trust ??= moveForwardTrust($this->id, ['members' => array_map(static fn(array $item): array => ['domain' => $item['domain']], $this->state['plan'])], array_filter($presented));
            $files[$path] = moveForwardVhost($member, $this->state['source']['address'], $this->state['header'], $trust, ($presented[$index] ?? '') !== '' ? ['certificate' => $presented[$index]] : null);
        }
        if ($files) moveNginxFiles($files);
    }

    private function createDatabases(): void
    {
        $manager = moveManager();
        $entity = $this->databaseServer($manager);
        $server = moveDatabaseServer($entity);
        $pdo = $server['pdo'];
        if (empty($this->state['databasesCreated'])) {
            // The last look before these names belong to this move.
            $schema = $pdo->prepare('SELECT 1 FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?');
            $user = $pdo->prepare('SELECT 1 FROM mysql.user WHERE User = ?');
            foreach ([[$schema, array_column($this->manifest['databases'], 'name'), 'database'], [$user, array_unique(array_column($this->ownDatabaseAccounts(), 'user')), 'database user']] as [$statement, $names, $kind]) {
                foreach ($names as $name) {
                    $statement->execute([$name]);
                    if ($statement->fetchColumn()) throw new MoveProblem('A ' . $kind . ' named ' . $name . ' already exists on this server.', 'MOVE_CHANGED');
                    $statement->closeCursor();
                }
            }
            // Only these are ever changed or deleted, whatever a later answer of the old server lists.
            $this->save(['databasesCreated' => true, 'databaseAccounts' => $this->accountNames()]);
        }
        foreach ($this->manifest['databases'] as $record) {
            $site = $this->site($record['member']);
            $database = $manager->getRepository(Database::class)->findOneBy(['name' => $record['name']]);
            if ($database && $database->getSite()->getId() !== $site->getId()) throw new MoveProblem('A database named ' . $record['name'] . ' already exists on this server.', 'MOVE_CHANGED');
            if (!$database) {
                $this->step('Creating the database ' . $record['name']);
                $database = new Database();
                $database->setSite($site);
                $database->setName($record['name']);
                $database->setDatabaseServer($entity);
                $site->addDatabase($database);
                (new DatabaseManager($entity))->createDatabase($database);
                $manager->persist($database);
                $manager->flush();
            }
            $pdo->exec('ALTER DATABASE ' . moveName($record['name']) . ' CHARACTER SET ' . $record['charset'] . ' COLLATE ' . $record['collation']);
            foreach ($record['users'] as $user) {
                if ($user['gateway'] || array_filter($database->getUsers()->toArray(), static fn($known): bool => $known->getUserName() === $user['name'])) continue;
                $account = new DatabaseUser();
                $account->setDatabase($database);
                $account->setUserName($user['name']);
                $account->setPassword(Crypto::encrypt($user['password'] !== '' ? $user['password'] : strongRandomPassword()));
                $account->setPermissions($user['permissions'] === 'ro' ? DatabaseUser::PERMISSIONS_READ_ONLY : DatabaseUser::PERMISSIONS_READ_WRITE);
                $database->addUser($account);
                (new DatabaseManager($entity))->createUser($account);
                $manager->persist($account);
                $manager->flush();
            }
        }
        $this->databaseAccounts($server);
    }

    /** The sign-in data and rights of every account, exactly as on the old server. */
    private function databaseAccounts(array $server): void
    {
        $pdo = $server['pdo'];
        $passwords = [];
        foreach ($this->manifest['databases'] as $database) foreach ($database['users'] as $user) if ($user['password'] !== '') $passwords[$user['name']] = $user['password'];
        foreach ($this->ownDatabaseAccounts() as $account) {
            if (!in_array([$account['user'], $account['host']], $this->state['databaseAccounts'] ?? [], true)) throw new MoveProblem('The database users changed on the old server since the check.', 'MOVE_CHANGED');
            $name = moveMysqlAccount($pdo, $account['user'], $account['host']);
            $pdo->exec('CREATE USER IF NOT EXISTS ' . $name . ' IDENTIFIED BY ' . $pdo->quote(bin2hex(random_bytes(20)) . 'aA1!'));
            try {
                if ($account['secret'] !== '') moveSetDatabaseSecret($pdo, $server['mariaDb'], $account);
            } catch (MoveProblem|PDOException $error) {
                // This server does not offer that sign-in method; the password is the same.
                if (!isset($passwords[$account['user']])) throw $error;
                $pdo->exec('ALTER USER ' . $name . ' IDENTIFIED BY ' . $pdo->quote($passwords[$account['user']]));
            }
            foreach ($account['grants'] as $schema => $privileges) if ($privileges) $pdo->exec('GRANT ' . implode(', ', $privileges) . ' ON ' . moveGrantName((string) $schema) . '.* TO ' . $name);
        }
    }

    // --- Copying -------------------------------------------------------------------------------------

    public function copy(): void
    {
        $this->save(['state' => 'copying', 'error' => null, 'header' => $this->state['header'] ?? bin2hex(random_bytes(16))]);
        $this->step('Connecting to the old server');
        $this->connect();
        $this->ask('hello');
        $fresh = !$this->made();
        $this->fetchManifest();
        $this->sameWebsite();
        if ($fresh) {
            // What the Super Admin agreed to must still be all there is.
            $review = $this->review($this->state['plan']);
            if ($review['blockers']) throw new MoveProblem($review['blockers'][0]['message'], 'MOVE_BLOCKED');
            $agreed = array_column($this->state['review']['notices'] ?? [], 'message');
            // What somebody types in a terminal comes and goes.
            foreach ($review['notices'] as $notice) if ($notice['ask'] && $notice['code'] !== 'terminal-program' && !in_array($notice['message'], $agreed, true)) throw new MoveProblem('Something changed since the check: ' . $notice['message'] . ' Check again before you copy.', 'MOVE_CHANGED');
        }
        $this->create();
        $this->files(false);
        $this->databases(false);
        // The second round copies what changed meanwhile, exactly as the switch
        // will, so its time tells how long the website will be offline.
        $this->fetchManifest();
        $this->sameWebsite();
        $started = microtime(true);
        $this->files(false);
        $files = microtime(true) - $started;
        $started = microtime(true);
        $this->databases(false);
        $databases = microtime(true) - $started;
        $this->spaceAt = null;
        $running = array_sum(array_map(static fn(array $member): int => count(array_filter($member['runtime']['docker']['containers'] ?? [], static fn(array $container): bool => $container['running'])), $this->manifest['members']));
        $this->save(['state' => 'ready', 'copied' => true, 'retries' => 0, 'readyAt' => time(), 'estimate' => (int) round(max($files, $databases) * 1.3 + 20 + 8 * $running)]);
        $this->step('Ready to switch');
    }

    /** What this server's names, numbers and accounts were chosen for. */
    private function shape(): array
    {
        return [
            array_map(static fn(array $member): array => [
                $member['site']['domain'], $member['site']['type'], $member['site']['php']['version'] ?? $member['site']['node']['version'] ?? $member['site']['python']['version'] ?? null, moveSitePort($member['site']),
                array_map(static fn(array $account): array => [$account['name'], $account['uid'], $account['gid']], $member['accounts']),
            ], $this->manifest['members']),
            array_map(static fn(array $database): array => [$database['name'], array_values(array_column(array_filter($database['users'], static fn(array $user): bool => !$user['gateway']), 'name'))], $this->manifest['databases']),
            array_map(static fn(array $space): array => [$space['member'], $space['account'], $space['home']], $this->manifest['spaces']),
            $this->accountNames(),
        ];
    }

    private function sameShape(): void
    {
        if (($this->state['shape'] ?? null) === $this->shape()) return;
        throw new MoveProblem('Accounts, databases, ports or the type of the website changed on the old server since ' . ($this->made() ? 'the copy was made. Cancel this move and start a new one.' : 'the check. Check again before you copy.'), 'MOVE_CHANGED');
    }

    /** Fails when the website changed so much that it must be checked again. */
    private function sameWebsite(): void
    {
        $this->sameShape();
        if ($this->manifest['blockers']) throw new MoveProblem($this->manifest['blockers'][0]['message'], 'MOVE_BLOCKED');
        $agreed = array_column($this->state['review']['notices'] ?? [], 'message');
        foreach (array_keys($this->manifest['members']) as $index) {
            [$refused, $asked] = $this->vhostFindings($index);
            if ($refused) throw new MoveProblem($refused[0] . '. Remove it on the old server first.', 'MOVE_BLOCKED');
            foreach ($asked as $finding) if (!in_array($finding . '.', $agreed, true)) throw new MoveProblem('Changed since the check: ' . $finding . '. Undo that on the old server, or cancel this move and check again.', 'MOVE_CHANGED');
        }
    }

    /** One pass over all files. $final: the old website is stopped. */
    private function files(bool $final): void
    {
        $spaces = $this->manifest['spaces'];
        $total = array_sum(array_column($spaces, 'bytes'));
        // Its clock before this pass: what changes later must be compared again.
        $clock = (float) ($this->ask('sync', null, 900)['time'] ?? 0);
        $since = $this->state['copiedSince'] ?? null;
        // When this first pass breaks off, the next one compares again what changed from now on.
        if ($since === null) $this->save(['copiedSince' => $clock]);
        $this->spaceAt ??= 0.0;
        $done = 0;
        foreach ($spaces as $number => $space) {
            $label = $final ? 'Copying the last changes' : ($since === null ? 'Copying files' : 'Copying changed files');
            $ids = $this->ids($space['member']);
            $home = '/home/' . $this->state['plan'][$space['member']]['accounts'][$space['account']]['name'];
            moveHome(basename($home));
            $config = json_encode($ids + ['cross' => [], 'skip' => []], JSON_THROW_ON_ERROR);
            if ($since !== null) {
                moveMust(movePython(['adopt', $home, $config]), 'The copied files could not be prepared.', 3600);
                moveMust(moveInside($ids, $home, movePython(['stale', sprintf('%.3f', $since - 2)])), 'The copied files could not be prepared.', 3600);
            }
            $this->rsync($number, $ids, $home, $space['exclude'], $final, function (int $bytes) use ($label, $done, $total): void {
                $this->step($label, min($total, $done + $bytes), $total);
            });
            $this->foreign($number, $home, $config);
            $this->rewrite($number, $ids, $home);
            $done += $space['bytes'];
        }
        $this->save(['copiedSince' => $clock]);
    }

    private function rsync(int $number, array $ids, string $home, array $exclude, bool $final, callable $progress): void
    {
        $command = moveInside($ids, $home, [
            '/usr/bin/rsync', '-aHAXS', '--numeric-ids', '--delete', '--partial', '--modify-window=-1', '--no-inc-recursive', '--timeout=600', '--info=progress2', '--out-format=PNL %n',
            // --from0 only counts for lists that come after it.
            '--from0', '--exclude-from=-', '--rsync-path=rsync-' . $number,
            // Without --blocking-io rsync gives the pipe program an output on
            // which cat fails as soon as rsync reads slower than the network.
            '--blocking-io', '-e', PANELAVO_MOVE_LIBEXEC . '/panelavo-move-pipe', 'old:./', './',
        ]);
        // An open file, because rsync reads the whole list before it starts
        // panelavo-move-pipe, which the start below waits for.
        $rules = tmpfile();
        foreach ($exclude as $path) {
            $path = (string) base64_decode($path, true);
            // A backslash is only special in a rule that has a wildcard.
            fwrite($rules, '/' . (strpbrk($path, '*?[') === false ? $path : addcslashes($path, '*?[\\')) . "\0");
        }
        fflush($rules);
        rewind($rules);
        $journal = fopen($this->directory . '/names-' . $number, 'ab');
        if (!$journal) throw new MoveProblem('The list of copied files could not be written.');
        $source = null;
        $errors = tmpfile();
        try {
            $result = moveRun($command, 7 * 86400, [
                'stdin' => $rules,
                'descriptors' => [7 => ['pipe', 'w'], 8 => ['pipe', 'r'], 9 => ['pipe', 'w']],
                'started' => function (array $pipes) use (&$source, $errors, $number): void {
                    // rsync announces through panelavo-move-pipe what to run on
                    // the old server; ssh itself stays outside the namespace.
                    $line = '';
                    for ($deadline = microtime(true) + 60; !str_contains($line, "\n") && !feof($pipes[7]); moveTick()) {
                        if (microtime(true) > $deadline) throw new MoveProblem('The file copy did not start in time.');
                        $ready = [$pipes[7]];
                        $write = $except = null;
                        if (@stream_select($ready, $write, $except, 1)) $line .= (string) fread($pipes[7], 8192);
                    }
                    $line = trim($line);
                    // It ended before it began; its own message says why.
                    if ($line === '') return;
                    if (!str_starts_with($line, 'rsync-' . $number . ' --server --sender ')) throw new MoveProblem('The file copy could not start.');
                    $source = proc_open($this->ssh($line, false), [0 => $pipes[9], 1 => $pipes[8], 2 => $errors], $unused, '/', PANELAVO_MOVE_ENVIRONMENT);
                    foreach ([7, 8, 9] as $descriptor) fclose($pipes[$descriptor]);
                    if (!is_resource($source)) throw new MoveProblem('The file copy could not start.');
                },
                'line' => static function (string $line) use ($journal, $progress): void {
                    if (str_starts_with($line, 'PNL ')) fwrite($journal, moveRsyncName(substr($line, 4)) . "\0");
                    elseif (preg_match('/^\s*([\d,.]+)\s+\d+%/', $line, $match) === 1) $progress((int) str_replace([',', '.'], '', $match[1]));
                },
            ]);
        } finally {
            fflush($journal);
            fsync($journal);
            fclose($journal);
            if (is_resource($source)) {
                for ($wait = 0; $wait < 50 && proc_get_status($source)['running']; $wait++) usleep(100000);
                if (proc_get_status($source)['running']) moveKillTree($source);
                proc_close($source);
            }
        }
        rewind($errors);
        $remote = (string) stream_get_contents($errors, 65536);
        if ($result['code'] === 0) return;
        moveLog($this->directory, 'rsync ' . $number . ' ended with ' . $result['code'] . ': ' . $result['stderr'] . ' ' . $remote);
        // The same would happen after the website was stopped for the switch.
        if ($result['code'] === 23 && preg_match('/^.*\bset_acl: .*$/m', $result['stderr'], $match) === 1) {
            throw new MoveProblem('The access rules (ACL) of a file could not be copied. One of them probably names an account that does not belong to the website. Remove that rule on the old server with setfacl -x, then try again: ' . substr(moveRedact(trim($match[0])), 0, 300), 'MOVE_PARTIAL');
        }
        // While the website runs, files may disappear (24) or be closed to it (23).
        if (!$final && in_array($result['code'], [23, 24], true)) return;
        throw self::refusal($remote) ?? (in_array($result['code'], [10, 12, 30, 35, 255], true)
            ? new MoveUnreachable('The connection to the old server was interrupted while files were copied.', 'MOVE_UNREACHABLE')
            : new MoveProblem('The files could not be copied completely.' . moveReason($result), $result['code'] === 23 ? 'MOVE_PARTIAL' : 'MOVE_FAILED'));
    }

    /** Files that belong to root or another account, which rsync cannot read. */
    private function foreign(int $number, string $home, string $config): void
    {
        $ledger = $this->directory . '/ledger-' . $number;
        if (!is_file($ledger)) moveWrite($ledger, '{}');
        $source = moveOpen($this->ssh('foreign ' . $number, false), ['stdin' => fopen($ledger, 'r')]);
        $result = moveRun(movePython(['receive', $home, $config, $ledger]), 86400, ['stdin' => $source['stdout']]);
        $sent = moveFinish($source);
        if ($sent['code'] !== 0) throw self::refusal($sent['stderr']) ?? new MoveUnreachable('Files of other accounts could not be copied.' . moveReason($sent), 'MOVE_UNREACHABLE');
        if ($result['code'] !== 0) throw new MoveProblem('Files of other accounts could not be saved.' . moveReason($result));
    }

    /** Puts this server's names into the files of the last pass. */
    private function rewrite(int $number, array $ids, string $home): void
    {
        $journal = $this->directory . '/names-' . $number;
        $rules = $this->rules();
        if (!is_file($journal) || (!$rules['paths'] && !$rules['ports'])) {
            @unlink($journal);
            return;
        }
        $output = moveMust(moveInside($ids, $home, movePython(['rewrite', json_encode($rules, JSON_THROW_ON_ERROR)])), 'The folder names in the copied files could not be changed.', 86400, ['stdin' => fopen($journal, 'r'), 'limit' => 67108864]);
        $result = json_decode($output, true);
        if (!is_array($result)) throw new MoveProblem('The folder names in the copied files could not be changed.');
        $known = $this->state['rewritten'][$number] ?? ['later' => [], 'unchanged' => []];
        $rewritten = $this->state['rewritten'] ?? [];
        $rewritten[$number] = ['later' => array_values(array_unique([...$known['later'], ...$result['later']])), 'unchanged' => array_slice(array_values(array_unique([...$known['unchanged'], ...$result['unchanged']])), 0, 50)];
        $this->save(['rewritten' => $rewritten]);
        unlink($journal);
    }

    /** After the last pass: compares both copies and closes the file work. */
    private function finishFiles(array $scans): void
    {
        for ($round = 0; ; $round++) {
            $wrong = null;
            foreach ($this->manifest['spaces'] as $number => $space) {
                $home = '/home/' . $this->state['plan'][$space['member']]['accounts'][$space['account']]['name'];
                $here = moveScan($this->ids($space['member']), $home, ['cross' => [], 'skip' => []]);
                if ($here['files'] !== $scans[$number]['files'] || $here['size'] !== $scans[$number]['size']) $wrong ??= $home . ' has ' . $here['files'] . ' files (' . $here['size'] . ' bytes) here and ' . $scans[$number]['files'] . ' (' . $scans[$number]['size'] . ' bytes) on the old server.';
            }
            if ($wrong === null) break;
            if ($round > 0) throw new MoveProblem('The copy is not complete: ' . $wrong, 'MOVE_PARTIAL');
            // A download that ended late can still add a line to an access log.
            moveLog($this->directory, 'once more: ' . $wrong);
            foreach (array_keys($this->manifest['spaces']) as $number) $scans[$number] = $this->counted($number, $this->ask('scan ' . $number, null, 7200));
            $this->files(true);
        }
        foreach ($this->manifest['spaces'] as $number => $space) {
            $ids = $this->ids($space['member']);
            $home = '/home/' . $this->state['plan'][$space['member']]['accounts'][$space['account']]['name'];
            $rules = $this->rules();
            if ($rules['paths']) {
                $later = array_map(static fn(string $path): string => (string) base64_decode($path, true), $this->state['rewritten'][$number]['later'] ?? []);
                if ($later) {
                    $result = json_decode(moveMust(moveInside($ids, $home, movePython(['rewrite-databases', json_encode($rules, JSON_THROW_ON_ERROR)])), 'The folder names in SQLite databases could not be changed.', 3600, ['stdin' => implode("\0", $later)]), true);
                    if (!empty($result['unchanged'])) $this->report('unchangedFiles', $result['unchanged']);
                }
                $this->report('unchangedFiles', $this->state['rewritten'][$number]['unchanged'] ?? []);
            }
            moveMust(movePython(['seal', $home, json_encode($ids + ['cross' => [], 'skip' => []], JSON_THROW_ON_ERROR)]), 'The copied files could not be secured.', 3600);
        }
    }

    /** The totals of a new look at the old home, and what rsync must leave to foreign(). */
    private function counted(int $number, array $scan): array
    {
        // Folders of other file systems are only in the first list. A file of
        // another account that is gone by now must not protect its copy here.
        $this->manifest['spaces'][$number]['exclude'] = array_values(array_unique([...moveCheckExclude($scan['exclude'] ?? [], []), ...$this->manifest['spaces'][$number]['skip']]));
        return ['files' => moveNumber($scan['files'] ?? null, 0, PHP_INT_MAX, 'file count'), 'size' => moveNumber($scan['size'] ?? null, 0, PHP_INT_MAX, 'file size')];
    }

    public function report(string $key, array $items): void
    {
        if (!$items) return;
        if ($this->child) {
            $this->told[] = [$key, $items];
            return;
        }
        $report = $this->state['report'] ?? [];
        $report[$key] = array_slice(array_values(array_unique([...($report[$key] ?? []), ...$items], SORT_REGULAR)), 0, 100);
        $this->save(['report' => $report]);
    }

    // --- Databases --------------------------------------------------------------------------------------

    /**
     * Brings every database here to the state of the old server. The first time
     * all tables are copied, later only those whose definition or content differs.
     */
    public function databases(bool $final): void
    {
        if (!$this->manifest['databases'] && !$this->manifest['redis']) return;
        if ($this->manifest['databases']) {
            $manager = moveManager();
            $server = moveDatabaseServer($this->databaseServer($manager));
            $pdo = $server['pdo'];
            $this->dataFolder = (string) $pdo->query('SELECT @@datadir')->fetchColumn();
            $this->spaceAt ??= 0.0;
            $login = 'pnl-move-' . substr($this->id, 0, 8);
            $password = bin2hex(random_bytes(24)) . 'aA1!';
            $account = moveMysqlAccount($pdo, $login, '%');
            $pdo->exec('DROP USER IF EXISTS ' . $account);
            $pdo->exec('CREATE USER ' . $account . ' IDENTIFIED BY ' . $pdo->quote($password));
            try {
                foreach ($this->manifest['databases'] as $database) {
                    $pdo->exec('GRANT ALL PRIVILEGES ON ' . moveGrantName($database['name']) . '.* TO ' . $account);
                    $this->database($database, $server, ['user' => $login, 'password' => $password], $final);
                    $pdo->exec('REVOKE ALL PRIVILEGES ON ' . moveGrantName($database['name']) . '.* FROM ' . $account);
                }
            } finally {
                $pdo->exec('DROP USER IF EXISTS ' . $account);
            }
        }
        foreach (array_keys($this->manifest['redis']) as $number) {
            $this->step('Copying Redis database ' . $number);
            if (!in_array($number, $this->state['redisTaken'] ?? [], true)) {
                if ((int) moveRedis([['SELECT', $number], ['DBSIZE']])[1] !== 0) throw new MoveProblem('Redis database ' . $number . ' is already used on this server.', 'MOVE_CHANGED');
                $this->save(['redisTaken' => [...($this->state['redisTaken'] ?? []), $number]]);
            }
            // Everything in it came from this move.
            moveRedis([['SELECT', $number], ['FLUSHDB']]);
            $source = moveOpen($this->ssh('redis ' . $number, false));
            try {
                moveRedisReceive($number, $source['stdout']);
            } finally {
                $sent = moveFinish($source);
            }
            if ($sent['code'] !== 0) throw self::refusal($sent['stderr']) ?? new MoveUnreachable('The Redis database could not be copied.', 'MOVE_UNREACHABLE');
        }
    }

    private function database(array $database, array $server, array $login, bool $final): void
    {
        $name = $database['name'];
        $pdo = $server['pdo'];
        // Per table: its definition there, and the checksums both copies had
        // right after it was copied. They can differ: two servers may write one
        // JSON value differently, and folder names are changed here.
        $saved = $this->directory . '/tables-' . hash('sha256', $name) . '.json';
        $copied = moveRead($saved);
        $compare = $copied !== null || $final;
        $copied ??= [];
        $this->step(($compare ? 'Comparing the database ' : 'Copying the database ') . $name);
        $handle = $this->begin('tables ' . $name . ($compare ? ' checksum' : ''));
        $here = moveTables($pdo, $name, false);
        $mine = $compare ? moveChecksums($server, $name, array_map('strval', array_keys($here))) : [];
        $there = $this->tables($this->answer($handle, 21600));
        $extras = $this->extras($name);
        $this->saveEvents($name, $extras);
        moveDropExtras($pdo, $name);
        $gone = array_diff(array_keys($here), array_keys($there));
        $pdo->exec('SET SESSION foreign_key_checks = 0');
        foreach ($gone as $table) $pdo->exec('DROP TABLE IF EXISTS ' . moveName($name) . '.' . moveName((string) $table));
        $wanted = [];
        foreach ($there as $table => $facts) {
            $same = $compare && isset($here[$table], $mine[$table]) && $facts['checksum'] !== null && ($copied[$table]['create'] ?? '') === $facts['create']
                && [$facts['checksum'], $mine[$table]] === ($copied[$table]['pair'] ?? [$facts['checksum'], $facts['checksum']]);
            if (!$same) $wanted[] = (string) $table;
        }
        // Until their folder names are changed below, these tables count as
        // unknown: an interrupted pass must not leave the old names in them.
        if ($wanted && $compare) moveWrite($saved, array_diff_key($copied, array_flip($wanted)));
        if ($wanted) $this->import($database, $server, $login, $wanted);
        // The first pass is only a head start; the next one compares everything.
        $pairs = $wanted && $compare ? $this->verify($name, $server, $wanted, $there, $final) : [];
        $kept = [];
        foreach ($there as $table => $facts) {
            $changed = in_array((string) $table, $wanted, true);
            $pair = $changed ? $pairs[$table] ?? null : $copied[$table]['pair'] ?? null;
            $kept[$table] = ['create' => $facts['create']] + ($pair ? ['pair' => $pair] : []);
            // A table that was copied again already has the next number of its rows.
            if (!$changed && $facts['next'] > 0 && $facts['next'] !== $here[$table]['next']) $pdo->exec('ALTER TABLE ' . moveName($name) . '.' . moveName((string) $table) . ' AUTO_INCREMENT = ' . $facts['next']);
        }
        if ($wanted && $this->rules()['paths']) $this->rewriteDatabase($server, $name, $wanted, $kept);
        $pdo->exec('SET SESSION foreign_key_checks = 1');
        moveWrite($saved, $kept);
        if ($extras) moveCreateExtras($pdo, $name, $this->definer($pdo, $name), $extras, ['FUNCTION', 'PROCEDURE', 'VIEW', 'TRIGGER']);
    }

    private function tables(array $answer): array
    {
        $tables = [];
        foreach (is_array($answer['tables'] ?? null) ? $answer['tables'] : moveRefuse('tables') as $name => $facts) {
            $name = moveText((string) $name, '/^[^\x00\/\\\\]{1,64}$/uD', 256, 'table name');
            $tables[$name] = [
                'create' => moveText($facts['create'] ?? null, '/^[0-9a-f]{64}$/D', 64, 'table'), 'next' => moveNumber($facts['next'] ?? null, 0, PHP_INT_MAX, 'table'),
                'json' => ($facts['json'] ?? false) === true, 'rows' => isset($facts['rows']) ? moveNumber($facts['rows'], 0, PHP_INT_MAX, 'table') : null, 'checksum' => ($facts['checksum'] ?? null) === null ? null : moveText((string) $facts['checksum'], '/^\d{1,20}$/D', 20, 'table checksum'),
            ];
        }
        return $tables;
    }

    private function extras(string $schema): array
    {
        return moveList($this->ask('extras ' . $schema, null, 600)['extras'] ?? null, 100000, 'database definitions', fn(mixed $extra): array => [
            'kind' => (string) ($extra['kind'] ?? ''), 'name' => moveText($extra['name'] ?? null, '/^[^\x00]{1,64}$/uD', 256, 'database definition'), 'sql' => $this->translate(moveText($extra['sql'] ?? null, PANELAVO_MOVE_LINES, 16777216, 'database definition'), false),
            'mode' => (string) ($extra['mode'] ?? ''), 'charset' => (string) ($extra['charset'] ?? ''), 'collation' => (string) ($extra['collation'] ?? ''),
        ] + (($extra['kind'] ?? '') === 'EVENT' ? ['status' => ($extra['status'] ?? '') === 'ENABLED' ? 'ENABLED' : 'DISABLED', 'zone' => (string) ($extra['zone'] ?? 'SYSTEM')] : []));
    }

    /** The website's own database user, as whom views, triggers and routines run. */
    private function definer(PDO $pdo, string $schema): string
    {
        $best = null;
        foreach ($this->ownDatabaseAccounts() as $account) {
            $rights = count($account['grants'][$schema] ?? []);
            if ($rights > ($best[1] ?? 0)) $best = [$account, $rights];
        }
        if (!$best) throw new MoveProblem('The database ' . $schema . ' has views or routines but no database user they could run as.');
        return moveMysqlAccount($pdo, $best[0]['user'], $best[0]['host']);
    }

    /** Reads tables from the old server into the local one, as the website's own account. */
    private function import(array $database, array $server, array $login, array $tables): void
    {
        $name = $database['name'];
        $label = 'Copying ' . count($tables) . ' tables of the database ' . $name;
        $this->step($label);
        $account = $this->accounts($database['member'])[0];
        foreach (array_chunk($tables, 400) as $chunk) {
            // The list goes in first: the old server reads it before it answers.
            $source = moveOpen($this->ssh('dump ' . $name, false), ['stdin' => json_encode($chunk, JSON_THROW_ON_ERROR)]);
            $result = moveUserRun($account, [
                $server['mariaDb'] && is_executable('/usr/bin/mariadb') ? '/usr/bin/mariadb' : '/usr/bin/mysql', '--no-defaults', '--binary-mode', '--local-infile=0', '--batch', '--protocol=TCP', '--host=' . $server['host'], '--port=' . $server['port'], '--user=' . $login['user'],
                '--default-character-set=utf8mb4', '--max-allowed-packet=1G', $name,
            ], 7 * 86400, ['env' => ['MYSQL_PWD' => $login['password']] + PANELAVO_MOVE_MYSQL, 'stdin' => $source['stdout']]);
            $sent = moveFinish($source);
            if ($sent['code'] !== 0) throw self::refusal($sent['stderr']) ?? new MoveUnreachable('The database ' . $name . ' could not be read completely.' . moveReason($sent), 'MOVE_UNREACHABLE');
            if ($result['code'] !== 0) throw new MoveProblem('The database ' . $name . ' could not be written here.' . moveReason($result));
        }
        $missing = array_diff($tables, array_map('strval', array_keys(moveTables($server['pdo'], $name, false))));
        if ($missing) throw new MoveProblem('Tables of the database ' . $name . ' are missing after the copy: ' . implode(', ', array_slice($missing, 0, 5)) . '.');
    }

    /**
     * Compares tables that were just copied and returns the checksums of both
     * copies. A table that changed on the running website meanwhile is left out,
     * so that the next pass copies it again.
     */
    private function verify(string $name, array $server, array $tables, array $before, bool $final): array
    {
        $mine = moveChecksums($server, $name, $tables);
        $after = $final ? $before : $this->tables($this->ask('tables ' . $name . ' checksum', null, 21600));
        $pairs = [];
        foreach ($tables as $table) {
            $old = $before[$table]['checksum'];
            $new = $mine[$table] ?? null;
            if (!$final && ($old === null || ($after[$table]['checksum'] ?? null) !== $old)) continue;
            $equal = $old !== null && $new !== null && ($old === $new || $before[$table]['json'] && $before[$table]['rows'] === moveRowCount($server['pdo'], $name, $table));
            if (!$equal) throw new MoveProblem('The table ' . $table . ' of the database ' . $name . ' is not the same after the copy.');
            $pairs[$table] = [$old, $new];
        }
        return $pairs;
    }

    /** Puts this server's folder names into the texts of the tables just copied. */
    private function rewriteDatabase(array $server, string $schema, array $tables, array &$kept): void
    {
        $pdo = $server['pdo'];
        $statement = $pdo->prepare("SELECT c.TABLE_NAME AS tbl, c.COLUMN_NAME AS col, c.DATA_TYPE AS type, c.EXTRA AS extra FROM information_schema.COLUMNS c JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME AND t.TABLE_TYPE = 'BASE TABLE' WHERE c.TABLE_SCHEMA = ?");
        $statement->execute([$schema]);
        $texts = [];
        $clocks = [];
        foreach ($statement->fetchAll() as $row) {
            if (stripos((string) $row['extra'], 'generated') !== false && stripos((string) $row['extra'], 'default_generated') === false) continue;
            if (stripos((string) $row['extra'], 'on update') !== false) $clocks[$row['tbl']][] = moveName($row['col']) . ' = ' . moveName($row['col']);
            if (preg_match('/^(?:char|varchar|(?:tiny|medium|long)?text|(?:tiny|medium|long)?blob|varbinary|json)$/i', (string) $row['type']) === 1) $texts[$row['tbl']][] = [$row['col'], strtolower((string) $row['type'])];
        }
        $pairs = [];
        foreach ($this->rules()['paths'] as [$old, $new]) {
            $pairs[] = [$old . '/', $new . '/'];
            $pairs[] = [str_replace('/', '\\/', $old . '/'), str_replace('/', '\\/', $new . '/')];
        }
        $pdo->exec('SET SESSION foreign_key_checks = 0, unique_checks = 0');
        $rewritten = [];
        foreach ($texts as $table => $columns) {
            if (!in_array((string) $table, $tables, true)) continue;
            $changed = 0;
            foreach ($columns as [$column, $type]) {
                $field = moveName($column);
                foreach ($pairs as [$old, $new]) {
                    $from = $pdo->quote($old);
                    $value = 'REPLACE(' . $field . ', ' . $from . ', ' . $pdo->quote($new) . ')';
                    if ($type === 'json') $value = $server['mariaDb'] ? $value : 'CAST(REPLACE(CAST(' . $field . ' AS CHAR), ' . $from . ', ' . $pdo->quote($new) . ') AS JSON)';
                    $test = $type === 'json' ? 'CAST(' . $field . ' AS CHAR)' : $field;
                    try {
                        $changed += (int) $pdo->exec('UPDATE ' . moveName($schema) . '.' . moveName((string) $table) . ' SET ' . implode(', ', [...($clocks[$table] ?? []), $field . ' = ' . $value]) . ' WHERE LOCATE(' . $from . ', ' . $test . ') > 0');
                    } catch (PDOException $error) {
                        $this->report('unchangedTables', [$schema . '.' . $table]);
                        moveLog($this->directory, 'texts of ' . $schema . '.' . $table . ': ' . $error->getMessage());
                    }
                }
                $this->tick();
            }
            if ($changed) $rewritten[] = (string) $table;
        }
        // The next pass compares with the content these tables have from now on.
        foreach (moveChecksums($server, $schema, $rewritten) as $table => $checksum) if (isset($kept[$table]['pair'])) $kept[$table]['pair'][1] = $checksum;
        $pdo->exec('SET SESSION foreign_key_checks = 1, unique_checks = 1');
    }

    // --- The switch ---------------------------------------------------------------------------------------

    public function switchOver(): void
    {
        $this->save(['state' => 'switching', 'error' => null, 'switchedOff' => null, 'report' => null, 'imported' => false]);
        $this->step('Preparing the switch');
        $this->connect();
        $hello = $this->ask('hello');
        if (($hello['state'] ?? '') !== 'granted') throw new MoveProblem('The old server is not ready for the switch (' . moveText($hello['state'] ?? '', '/^[a-z]{1,20}$/D', 20, 'state') . ').', 'MOVE_STATE');
        $this->fetchManifest();
        $this->sameWebsite();
        foreach (array_keys($this->manifest['members']) as $index) $this->settings($index);
        if ($this->manifest['databases']) $this->databaseAccounts(moveDatabaseServer($this->databaseServer(moveManager())));
        // The old server may have another certificate than at the copy.
        moveNginxReload();
        // After a return this server answers with the pages of the old one.
        $expected = fn(mixed $status): bool => empty($this->state['returnedAt']) ? $status === 503 : is_int($status) && $status > 0;
        for ($try = 1; ; $try++) {
            sleep(1);
            $reach = $this->ask('reach ' . $this->state['address']);
            $wrong = array_keys(array_filter(is_array($reach['answers'] ?? null) ? $reach['answers'] : [], static fn(mixed $status): bool => !$expected($status)));
            // Nginx takes a moment to change its certificates.
            if (!$wrong || $try === 3) break;
        }
        if (($reach['open'][80] ?? false) !== true || ($reach['open'][443] ?? false) !== true) throw new MoveProblem('The old server cannot reach ports 80 and 443 of this server. Allow them in the firewall.');
        if ($wrong) throw new MoveProblem('The old server does not see the waiting page of ' . substr((string) $wrong[0], 0, 253) . ' on this server. Check the certificate and the firewall.');
        $baseline = $this->ask('baseline', null, 600)['answers'] ?? [];
        $this->files(false);
        $this->databases(false);
        $this->cancellable = false;
        if (is_file($this->directory . '/cancel')) throw new MoveCancelled('The move was cancelled.', 'CANCELLED');

        // From here on the website is offline until it is forwarded or thawed.
        $this->step('Stopping the website on the old server');
        $this->save(['switchedOff' => time()]);
        $frozen = $this->ask('freeze', null, 1500);
        $this->token = moveText($frozen['token'] ?? null, '/^[0-9a-f]{32}$/D', 32, 'token');
        $this->lastAnswer = microtime(true);
        $this->save(['token' => $this->token]);
        touch($this->directory . '/lease');
        $stopped = array_values(is_array($frozen['members'] ?? null) ? $frozen['members'] : []);
        if (count($stopped) !== count($this->manifest['members'])) moveRefuse('running programs');
        $this->save(['runtimes' => array_map(static fn(mixed $member, array $known): array => moveCheckRuntime($member['runtime'] ?? null, $known['site']['user']), $stopped, $this->manifest['members'])]);
        $this->copyLast();
        $this->spaceAt = null;
        $this->step('Starting the website on this server');
        $this->save(['state' => 'starting']);
        $answers = $this->start($baseline);

        $this->step('Handing over the visitors');
        $this->commit($answers);
        $this->finish();
    }

    /** The last changes, files and databases at the same time. */
    private function copyLast(): void
    {
        $scans = [];
        $counted = [];
        foreach (array_keys($this->manifest['spaces']) as $number) $scans[$number] = $this->begin('scan ' . $number);
        $child = $this->manifest['databases'] || $this->manifest['redis'] ? moveOpen([PHP_BINARY, PANELAVO_MOVE_BRIDGE, '--site-move-run', $this->id, 'databases']) : null;
        try {
            // What other accounts own may have changed since the last look.
            foreach ($scans as $number => $handle) {
                unset($scans[$number]);
                $counted[$number] = $this->counted($number, $this->answer($handle, 7200));
            }
            $this->files(true);
            $this->finishFiles($counted);
            if ($child) {
                $this->step('Copying the last changes of the databases');
                stream_set_blocking($child['stdout'], false);
                $output = '';
                while (!feof($child['stdout'])) {
                    $output .= (string) fread($child['stdout'], 65536);
                    $this->pause(0.2);
                }
                $result = moveFinish($child);
                $child = null;
                $answer = json_decode($output, true);
                if ($result['code'] !== 0 || ($answer['ok'] ?? false) !== true) throw new MoveProblem(is_string($answer['message'] ?? null) ? $answer['message'] : 'The databases could not be copied.', 'MOVE_FAILED');
                foreach ($answer['told'] ?? [] as [$key, $items]) $this->report($key, $items);
            }
        } finally {
            foreach ($scans as $handle) {
                moveKillTree($handle['process']);
                moveFinish($handle);
            }
            if ($child) {
                moveKillTree($child['process']);
                moveFinish($child);
            }
        }
    }

    /** Starts everything here and waits until it answers as it did before. */
    private function start(array $baseline): array
    {
        $units = [];
        foreach (array_keys($this->manifest['members']) as $index) {
            $accounts = $this->accounts($index);
            foreach ($accounts as $account) moveSetAccountExpiry($account['name'], '');
            $runtime = $this->runtime($index);
            foreach ($runtime['services'] as $service) {
                if ($service['problems']) continue;
                $texts = [$service['name'] => moveUnitText($service, $accounts[0], $this->state['units'] ?? [])];
                if ($service['timer']) $texts[preg_replace('/\.service$/', '.timer', $service['name'])] = moveTimerText($service);
                foreach ($texts as $name => $text) {
                    if ($this->unitExists($name) && !in_array($name, $this->state['units'] ?? [], true)) throw new MoveProblem('A service named ' . $name . ' already exists on this server.');
                    $units[$name] = $text;
                }
            }
        }
        if ($units) {
            $this->save(['units' => array_values(array_unique([...($this->state['units'] ?? []), ...array_keys($units)]))]);
            foreach ($units as $name => $text) file_put_contents('/etc/systemd/system/' . $name, $text);
            moveMust(['/usr/bin/systemctl', 'daemon-reload'], 'The services of the website could not be loaded.', 90);
        }
        foreach (array_keys($this->manifest['members']) as $index) moveRuntimeStart($this->accounts($index)[0], $this->runtime($index), false);
        // Visitors whose DNS points here already must not write anything before
        // this server owns the website: a failed check would throw it away.
        foreach (array_keys($this->manifest['members']) as $index) $this->publish($index, true);
        $this->step('Checking the website on this server');
        $deadline = microtime(true) + 100;
        do {
            $answers = [];
            $wrong = null;
            foreach ($this->manifest['members'] as $index => $member) {
                $port = $this->port($index);
                $answers[$index] = moveProbeMember($member['names'], $port, $member['site']['type'], $member['site']['domain']);
                foreach ((array) ($baseline[$index] ?? []) as $name => $status) {
                    $now = $answers[$index][$name] ?? 0;
                    if (!is_int($status) || $status === 0 || $status >= 500) continue;
                    if (intdiv($now, 100) !== intdiv($status, 100)) $wrong ??= [$name, $status, $now];
                }
            }
            if ($wrong === null) return $answers;
            $this->pause(2);
        } while (microtime(true) < $deadline);
        $name = $wrong[0] === 'program' ? 'the program of the website' : str_replace(' ', '://', substr((string) $wrong[0], 0, 260));
        throw new MoveProblem('On this server ' . $name . ($wrong[2] === 0 ? ' does not answer' : ' answers ' . $wrong[2]) . '; on the old server it answered ' . $wrong[1] . '.');
    }

    /** Replaces the waiting page with the website. With $hold only the two servers of the move see it. */
    private function publish(int $index, bool $hold = false): void
    {
        $site = $this->site($index, true);
        [$model, $updater] = siteModel($site);
        $path = moveVhostPath((string) $site->getDomainName());
        try {
            $text = moveRenderVhost($model, (string) $site->getType(), (string) $site->getVhostTemplate());
            $this->refuseVhost($index, $site, $text);
            if ($hold) {
                moveNginxFiles([$path => $this->heldVhost($text)]);
                return;
            }
            $updater->updateNginxVhostWithRollback();
            $rendered = (string) file_get_contents($path);
            if (str_contains($rendered, '<title>Back in a moment</title>') || str_contains($rendered, '#panel:hold')) throw new MoveProblem('Nginx did not accept the configuration of ' . $site->getDomainName() . '.');
            $this->refuseVhost($index, $site, $rendered);
            // Tested again, this time looking for another website with the same name.
            moveNginxFiles([$path => $rendered]);
        } catch (Throwable $error) {
            // The website is already here: a held one still serves the visitors of the old server.
            if ($this->state['state'] === 'moved' && $this->held($index)) throw $error;
            $this->idlePages();
            throw $error;
        }
    }

    /**
     * Asks the old server to forward its visitors here. When the answer gets
     * lost this waits for a clear one, because only the old server knows whose
     * website it is now.
     */
    private function commit(array $answers): void
    {
        $deadline = microtime(true) + 60;
        while (true) {
            try {
                $this->ask('forward', ['token' => $this->token, 'address' => $this->state['address'], 'header' => $this->state['header'], 'answers' => $answers], 180, 1);
                break;
            } catch (MoveUnreachable $error) {
                if (microtime(true) > $deadline) throw $error;
                usleep(1500000);
                try {
                    $this->connect();
                } catch (MoveUnreachable) {
                    // Still away; the loop ends at the deadline.
                }
            }
        }
        $this->token = '';
        $this->moved();
    }

    private function heldVhost(string $text): string
    {
        return moveHeldVhost($text, $this->state['header'], [$this->state['source']['address'], $this->state['address']]);
    }

    private function held(int $index): bool
    {
        return str_contains((string) @file_get_contents(moveVhostPath($this->state['plan'][$index]['domain'])), '#panel:hold');
    }

    /** $restart: the copy was stopped before the old server's answer arrived, so finish() starts it again. */
    private function moved(bool $restart = false): void
    {
        // The old server knows these certificates; it gets every later one.
        $certificates = array_map(static fn(array $item): string => $item[0], moveNewCertificates(['certificates' => []] + $this->state));
        $this->save(['state' => 'moved', 'finishing' => true, 'restart' => $restart, 'boot' => moveBootId(), 'movedAt' => time(), 'returnedAt' => null, 'leaving' => null, 'token' => null, 'spent' => null, 'error' => null, 'certificates' => $certificates]);
    }

    private function restart(): void
    {
        $this->step('Starting the website on this server');
        $problems = [];
        foreach (array_keys($this->manifest['members']) as $index) {
            $accounts = $this->accounts($index);
            foreach ($accounts as $account) moveSetAccountExpiry($account['name'], '');
            try {
                moveRuntimeStart($accounts[0], moveNotRunning(['ids' => $this->ids($index), 'runtime' => $this->runtime($index)]), true, true);
            } catch (MoveProblem $error) {
                $problems[] = $error->getMessage();
            }
            $this->publish($index);
        }
        $this->report('problems', $problems);
        $this->save(['restart' => false, 'boot' => moveBootId()]);
    }

    /** Everything that must run on one server only, once that is this one. */
    public function finish(): void
    {
        $this->cancellable = false;
        // Nothing of the website starts by itself after a reboot until the lines below.
        if (!empty($this->state['restart']) || ($this->state['boot'] ?? '') !== moveBootId()) $this->restart();
        $try = function (string $what, callable $step): void {
            try {
                $step();
            } catch (Throwable $error) {
                moveLog($this->directory, $what . ': ' . $error->getMessage());
                $this->report('problems', [$what . ': ' . ($error instanceof MoveProblem || $error instanceof RuntimeException ? substr(moveRedact($error->getMessage()), 0, 300) : 'failed')]);
            }
        };
        foreach (array_keys($this->manifest['members']) as $index) $try('Start after a reboot', fn() => moveRuntimePersist($this->accounts($index)[0], $this->runtime($index)));
        $closed = null;
        foreach (array_keys($this->manifest['members']) as $index) {
            try {
                if ($this->held($index)) $this->publish($index);
            } catch (Throwable $error) {
                $closed = $error;
            }
        }
        $this->step('Finishing');
        foreach ($this->manifest['members'] as $index => $member) {
            $plan = $this->state['plan'][$index];
            moveMark($plan['domain'], null);
            $try('Cron jobs', fn() => $this->cron($index, $member));
            foreach ($member['accounts'] as $number => $account) {
                if ($account['crontab'] !== null) $try('Personal crontab of ' . $plan['accounts'][$number]['name'], fn() => moveSetCrontab($plan['accounts'][$number]['name'], $this->translate($account['crontab'])));
            }
            if ($member['socketGrant']) $this->report('again', ['Docker access of a container: approve it again under Operations before the next deployment.']);
        }
        if ($this->manifest['databases']) {
            $server = moveDatabaseServer($this->databaseServer(moveManager()));
            foreach ($this->manifest['databases'] as $database) {
                $try('Scheduled events of the database ' . $database['name'], function () use ($server, $database): void {
                    $known = $server['pdo']->prepare('SELECT EVENT_NAME FROM information_schema.EVENTS WHERE EVENT_SCHEMA = ?');
                    $known->execute([$database['name']]);
                    $names = $known->fetchAll(PDO::FETCH_COLUMN);
                    $events = array_values(array_filter(moveRead($this->directory . '/events.json')[$database['name']] ?? [], static fn(array $extra): bool => !in_array($extra['name'], $names, true)));
                    if ($events) moveCreateExtras($server['pdo'], $database['name'], $this->definer($server['pdo'], $database['name']), $events, ['EVENT']);
                });
                if ($database['gateway']) $try('Public address of the database ' . $database['name'], fn() => $this->gateway($database));
            }
        }
        $try('Panel users', fn() => $this->panelUsers());
        $try('Panel settings', function (): void {
            $this->connect();
            moveWrite($this->directory . '/panel.json', $this->ask('panel', null, 60));
        });
        @unlink($this->directory . '/cancel');
        // Visitors who arrive directly still wait, so the timer repeats all of this.
        if ($closed) throw $closed;
        $offline = isset($this->state['switchedOff']) ? max(0, (int) $this->state['movedAt'] - (int) $this->state['switchedOff']) : null;
        $this->save(['finishing' => false, 'offline' => $offline, 'runtimes' => null, 'error' => null]);
        foreach (glob($this->directory . '/{tables,names,ledger}-*', GLOB_BRACE) ?: [] as $file) @unlink($file);
        $this->step('Moved');
    }

    private function cron(int $index, array $member): void
    {
        $site = $this->site($index, true);
        $manager = moveManager();
        if ($member['site']['cron'] || count($site->getCronJobs())) {
            foreach ($site->getCronJobs()->toArray() as $entity) {
                $site->getCronJobs()->removeElement($entity);
                $manager->remove($entity);
            }
            foreach ($member['site']['cron'] as $job) {
                $entity = new CronJob();
                $entity->setSite($site);
                $entity->setMinute($job['minute']);
                $entity->setHour($job['hour']);
                $entity->setDay($job['day']);
                $entity->setMonth($job['month']);
                $entity->setWeekday($job['weekday']);
                $entity->setCommand($this->translate($job['command']));
                $site->addCronJob($entity);
                $manager->persist($entity);
            }
            $manager->flush();
        }
        [, $updater] = siteModel($site);
        if (count($site->getCronJobs())) $updater->updateUserCrontab();
        foreach ($member['cronFiles'] as $name => $lines) {
            $text = "# Written by Panelavo when this website moved here.\n";
            $path = '/etc/cron.d/' . $name;
            // Only files this move wrote are ever replaced or deleted.
            if (!in_array((string) $name, $this->state['cronFiles'] ?? [], true)) {
                if (is_link($path) || file_exists($path)) throw new MoveProblem('The cron file ' . $name . ' already exists on this server.');
                $this->save(['cronFiles' => [...($this->state['cronFiles'] ?? []), (string) $name]]);
            }
            foreach ($lines as $line) $text .= $line[0] === 'set' ? $this->translate($line[1], false) . "\n" : $line[1] . ' ' . $site->getUser() . ' ' . $this->translate($line[2]) . "\n";
            movePutCronFile((string) $name, $text);
        }
    }

    private function gateway(array $database): void
    {
        $gateway = $database['gateway'];
        $state = databaseGatewayState();
        foreach ((array) ($state['endpoints'] ?? []) as $endpoint) if (($endpoint['databaseName'] ?? '') === $database['name']) return;
        $created = manageDatabaseGateway(moveManager(), $this->site($database['member'], true), [
            'action' => 'exposure-create', 'name' => $database['name'], 'label' => $gateway['label'], 'confirmation' => databaseGatewayHostname($state, $gateway['label']),
            'permissions' => $gateway['permissions'], 'accessMode' => $gateway['accessMode'], 'allowlist' => $gateway['allowlist'],
        ]);
        $this->report('again', ['The database ' . $database['name'] . ' has a new public address: ' . $created['endpoint']['hostname'] . ':' . $created['endpoint']['port'] . '. Copy its new user name and password from Databases.']);
    }

    /** Users who see this website only. Those the check named as different are left out. */
    private function panelUsers(): void
    {
        $manager = moveManager();
        $manager->clear();
        foreach ($this->manifest['panelUsers'] as $record) {
            $user = $manager->getRepository(User::class)->findOneBy(['userName' => $record['userName']]);
            if ($user && strcasecmp((string) $user->getEmail(), $record['email']) !== 0) continue;
            if (!$user && $manager->getRepository(User::class)->findOneBy(['email' => $record['email']])) continue;
            // An administrator sees every website already.
            if ($user && $user->getRole() !== User::ROLE_USER) continue;
            if (!$user) {
                $user = new User();
                $user->setUserName($record['userName']);
                $user->setFirstName($record['firstName']);
                $user->setLastName($record['lastName']);
                $user->setEmail($record['email']);
                $user->setPassword($record['password']);
                $user->setRole(User::ROLE_USER);
                $user->setStatus($record['status']);
                $user->setMfa($record['mfa'] && $record['mfaSecret'] !== '');
                $user->setMfaSecret($record['mfaSecret']);
                $user->setTimezone($manager->getRepository(Timezone::class)->findOneBy(['name' => $record['timezone']]) ?? $manager->getRepository(Timezone::class)->findOneBy(['name' => 'UTC']));
                $manager->persist($user);
            }
            foreach ($record['members'] as $index) {
                $site = $this->site($index);
                if (!$user->hasSite($site)) $user->addSite($site);
            }
        }
        $manager->flush();
    }

    // --- When something goes wrong ----------------------------------------------------------------------

    /**
     * Brings both servers back to one clear owner after a failed or interrupted
     * switch. Returns false when the old server cannot be asked; the copy here
     * is stopped then, and the timer tries again.
     */
    public function recover(string $reason): bool
    {
        $this->cancellable = false;
        $this->token = '';
        $this->spaceAt = null;
        if ($this->state['state'] === 'moved') {
            // It is this server's website, whatever failed after that.
            $this->finish();
            return true;
        }
        // Under another name: the timer takes a token without a fresh lease for a switch that hangs.
        if (!empty($this->state['token'])) $this->save(['token' => null, 'spent' => $this->state['token']]);
        try {
            $this->connect();
            $hello = $this->ask('hello', null, 60, 2);
        } catch (MoveUnreachable) {
            $this->stopCopy();
            $this->save(['error' => $reason . ' The old server does not answer right now. It starts the website by itself within a few minutes; this server keeps asking.']);
            return false;
        }
        if (($hello['state'] ?? '') === 'moved') {
            // The old server had already handed the website over.
            $this->moved(true);
            $this->finish();
            return true;
        }
        $this->step('Starting the website on the old server again');
        $this->stopCopy();
        // The programs ran here and may have changed files since the last copy.
        if ($this->state['state'] === 'starting') $this->compareAll();
        if (($hello['state'] ?? '') !== 'granted') {
            try {
                $hello = $this->ask('thaw ' . ($this->state['spent'] ?? ''), null, 1500, 2);
            } catch (MoveUnreachable) {
                $this->save(['error' => $reason . ' The old server is starting the website again.']);
                return false;
            }
        }
        $this->save(['state' => 'ready', 'token' => null, 'spent' => null, 'runtimes' => null, 'error' => $reason . (($hello['state'] ?? '') === 'granted' ? ' The website runs on the old server as before.' : ' The old server is starting the website again.') . $this->late($hello)]);
        $this->step('Ready to switch');
        return true;
    }

    /** What the old server could not start again, as a sentence. */
    private function late(array $hello): string
    {
        return isset($hello['error']) && is_string($hello['error']) ? ' Old server: ' . substr((string) preg_replace('/[\x00-\x1f\x7f]+/', ' ', $hello['error']), 0, 300) : '';
    }

    /** Makes the next copy compare every file instead of the recent ones. */
    private function compareAll(): void
    {
        foreach (glob($this->directory . '/ledger-*') ?: [] as $file) unlink($file);
        $this->save(['copiedSince' => 2.0]);
    }

    /**
     * Stops the copy on this server so that it stays stopped. $gentle asks its
     * programs first, and goes on without them when that fails. $strict: a
     * program that cannot be ended is an error.
     */
    private function stopCopy(bool $gentle = false, bool $strict = false): void
    {
        $failed = null;
        foreach ($this->state['cronFiles'] ?? [] as $name) @unlink('/etc/cron.d/' . $name);
        foreach ($this->state['plan'] ?? [] as $index => $plan) {
            if (!isset($this->state['created'][$plan['oldDomain']])) continue;
            try {
                $accounts = $this->accounts($index);
                $ids = $this->ids($index);
                @unlink('/etc/cron.d/' . $accounts[0]['name']);
                foreach ($accounts as $account) {
                    moveSetCrontab($account['name'], null);
                    moveSetAccountExpiry($account['name'], '1970-01-02');
                }
                try {
                    if ($gentle) moveRuntimeStop($accounts[0], $ids, moveRuntimeSnapshot($accounts[0], $ids));
                } catch (Throwable $error) {
                    moveLog($this->directory, 'stop, first try: ' . $error->getMessage());
                }
                foreach ($this->state['units'] ?? [] as $unit) moveRun(['/usr/bin/systemctl', 'disable', '--now', '--', $unit], 120);
                moveRun(['/usr/bin/loginctl', 'disable-linger', $accounts[0]['name']], 30);
                moveRun(['/usr/bin/systemctl', 'stop', 'user@' . $accounts[0]['uid'] . '.service'], 150);
                moveKillProcesses($ids);
            } catch (Throwable $error) {
                moveLog($this->directory, 'stop: ' . $error->getMessage());
                $failed ??= $error;
            }
        }
        if ($strict && $failed) throw $failed;
        try {
            $this->idlePages();
        } catch (Throwable $error) {
            moveLog($this->directory, 'waiting page: ' . $error->getMessage());
        }
    }

    /** Back to the old server after the website had moved. Changes made here stay here. */
    public function goBack(): void
    {
        $this->cancellable = false;
        $this->save(['state' => 'returning', 'error' => null]);
        $this->step('Asking the old server');
        $this->connect();
        $hello = $this->ask('hello');
        $tries = empty($this->state['leaving']) ? 0 : (int) ($this->state['leaveTries'] ?? 0);
        if (($hello['returnable'] ?? true) !== true) {
            if ($tries === 0) throw new MoveProblem('The old copy was deleted on the old server, so the website cannot go back.', 'MOVE_STATE');
            $this->stay();
            return;
        }
        if (!in_array($hello['state'] ?? '', ['moved', 'returning', 'thawing', 'granted'], true)) throw new MoveProblem('The old server cannot start the website now.', 'MOVE_STATE');
        if ($tries === 0) $this->remember();
        // Until here nothing changed: a failure leaves the website on this
        // server. From here on the timer finishes what was begun.
        $this->save(['leaving' => true, 'leaveTries' => $tries + 1, 'returnedAt' => null, 'restart' => false]);
        $this->step('Stopping the website on this server');
        // A program that cannot be ended must not keep the website offline for good.
        $this->stopCopy(true, $hello['state'] === 'moved' && $tries < 3);
        if ($hello['state'] === 'moved') {
            $this->step('Starting the website on the old server again');
            try {
                $hello = $this->ask('return', null, 1500, 2);
            } catch (MoveProblem $error) {
                if ($error->brokerCode !== 'MOVE_STATE' || ($this->ask('hello')['returnable'] ?? true) === true) throw $error;
                $this->stay();
                return;
            }
        }
        foreach ($this->state['plan'] as $plan) moveMark($plan['domain'], ['id' => $this->id, 'side' => 'in', 'state' => 'copying']);
        $this->save(['returnedAt' => time()]);
        // Visitors whose DNS already points here are sent back as well.
        $this->idlePages();
        // The files here are newer than the last copy.
        $this->compareAll();
        $late = $this->late($hello);
        $this->save(['state' => 'ready', 'runtimes' => null, 'finishing' => false, 'movedAt' => null, 'leaving' => null, 'leaveTries' => 0, 'error' => $late === '' ? null : 'The website is on the old server again.' . $late]);
        @unlink($this->directory . '/here.json');
        $this->step('Ready to switch');
    }

    /** Notes what runs here, for stay(). */
    private function remember(): void
    {
        $here = ['members' => [], 'cronFiles' => []];
        foreach (array_keys($this->state['plan']) as $index) {
            $accounts = $this->accounts($index);
            $member = ['runtime' => null, 'crontabs' => []];
            try {
                $member['runtime'] = moveRuntimeSnapshot($accounts[0], $this->ids($index));
            } catch (Throwable $error) {
                moveLog($this->directory, 'what runs here: ' . $error->getMessage());
            }
            foreach ($accounts as $account) $member['crontabs'][$account['name']] = moveCrontab($account['name']);
            $here['members'][$index] = $member;
        }
        foreach ($this->state['cronFiles'] ?? [] as $name) $here['cronFiles'][$name] = (string) @file_get_contents('/etc/cron.d/' . $name);
        moveWrite($this->directory . '/here.json', $here);
    }

    /** The old copy is gone after all, so the website goes on here as it was before "Go back". */
    private function stay(): void
    {
        $this->step('Starting the website on this server again');
        $here = moveRead($this->directory . '/here.json') ?? [];
        $problems = [];
        $try = function (callable $step) use (&$problems): void {
            try {
                $step();
            } catch (Throwable $error) {
                moveLog($this->directory, 'stay: ' . $error->getMessage());
                $problems[] = $error instanceof MoveProblem ? $error->getMessage() : 'A part of the website could not start again (' . get_class($error) . ').';
            }
        };
        foreach (array_keys($this->state['plan']) as $index) {
            $accounts = $this->accounts($index);
            $member = $here['members'][$index] ?? ['runtime' => null, 'crontabs' => []];
            foreach ($accounts as $account) moveSetAccountExpiry($account['name'], '');
            $runtime = $member['runtime'] ?? $this->runtime($index);
            foreach ($runtime['services'] as &$service) $service['here'] = true;
            unset($service);
            $try(fn() => moveRuntimeStart($accounts[0], moveNotRunning(['ids' => $this->ids($index), 'runtime' => $runtime]), true, true));
            $try(function () use ($index): void {
                $site = $this->site($index, true);
                if (count($site->getCronJobs())) siteModel($site)[1]->updateUserCrontab();
            });
            foreach ($member['crontabs'] as $name => $crontab) if ($crontab !== null) $try(static fn() => moveSetCrontab((string) $name, $crontab));
            $this->publish($index);
        }
        foreach ($here['cronFiles'] ?? [] as $name => $content) if ($content !== '') $try(static fn() => movePutCronFile((string) $name, $content));
        $this->report('problems', $problems);
        $this->save(['state' => 'moved', 'finishing' => false, 'leaving' => null, 'leaveTries' => 0, 'boot' => moveBootId(), 'error' => 'The old copy was deleted on the old server, so the website stays on this one.']);
        @unlink($this->directory . '/here.json');
        $this->step('Moved');
    }

    /** Ends a move that has not switched and removes everything it made here. */
    public function cancel(): void
    {
        $this->cancellable = false;
        $this->spaceAt = null;
        if (in_array($this->state['state'], ['moved', 'returning'], true)) throw new MoveProblem('The website already moved. Go back to the old server first.', 'MOVE_STATE');
        $this->save(['state' => 'cancelling', 'error' => null]);
        $this->step('Removing the copy from this server');
        $closed = false;
        try {
            $this->connect();
            $hello = $this->ask('hello', null, 60, 2);
            if (($hello['state'] ?? '') === 'moved') {
                $this->moved(true);
                throw new MoveProblem('The website already moved. Go back to the old server first.', 'MOVE_STATE');
            }
            $this->ask('close', null, 60, 1);
            $closed = true;
        } catch (MoveProblem $error) {
            if ($error->brokerCode === 'MOVE_STATE') throw $error;
            $closed = $error->brokerCode === 'MOVE_CLOSED';
            moveLog($this->directory, 'close: ' . $error->getMessage());
        }
        $this->stopCopy();
        $this->remove();
        $this->save(['state' => 'cancelled', 'cancelledAt' => time(), 'error' => $closed ? null : 'The old server could not be told. Close the move there under Move website.', 'token' => null, 'runtimes' => null]);
        $this->forget();
        $this->step('Cancelled');
    }

    private function remove(): void
    {
        $manager = moveManager();
        foreach ($this->state['units'] ?? [] as $unit) @unlink('/etc/systemd/system/' . $unit);
        if ($this->state['units'] ?? []) moveRun(['/usr/bin/systemctl', 'daemon-reload'], 90);
        // A creation that stopped half way has no website record yet.
        $half = $this->state['creating'] ?? null;
        if ($half) {
            $site = $manager->getRepository(Site::class)->findOneBy(['domainName' => $half['domain'], 'user' => $half['user']]);
            if ($site) runClpctl(['site:delete', '--domainName=' . $half['domain'], '--force'], 300);
            elseif (moveAccount($half['user'])) $this->report('problems', ['The account ' . $half['user'] . ' was created, but the website was not. Delete that account by hand.']);
        }
        foreach (array_reverse($this->state['plan'] ?? [], true) as $index => $plan) {
            if (!isset($this->state['created'][$plan['oldDomain']])) continue;
            moveMark($plan['domain'], null);
            try {
                $site = $this->site($index, true);
            } catch (MoveProblem) {
                continue;
            }
            preg_match_all('#_cache_path\s+(' . PANELAVO_MOVE_CACHES . '/[0-9a-f]{16})\s#', (string) $site->getVhostTemplate(), $caches);
            cleanupRootlessDockerBeforeSiteDelete($site);
            $result = runClpctl(['site:delete', '--domainName=' . $plan['domain'], '--force'], 600);
            if ($result['code'] !== 0) throw new MoveProblem('The copy of ' . $plan['domain'] . ' could not be deleted.' . moveReason($result));
            foreach ($caches[1] as $cache) moveRun(['/usr/bin/rm', '-rf', '--one-file-system', '--', $cache], 300);
            $created = $this->state['created'];
            unset($created[$plan['oldDomain']]);
            $this->save(['created' => $created]);
        }
        if (!empty($this->state['databasesCreated'])) {
            // CloudPanel deletes the users it knows; hosts it does not know stay.
            $pdo = moveDatabaseServer($this->databaseServer($manager))['pdo'];
            foreach ($this->state['databaseAccounts'] ?? [] as [$user, $host]) $pdo->exec('DROP USER IF EXISTS ' . moveMysqlAccount($pdo, $user, $host));
        }
        foreach ($this->state['redisTaken'] ?? [] as $number) moveRedis([['SELECT', $number], ['FLUSHDB']]);
        $manager->clear();
        $this->save(['redisTaken' => [], 'created' => [], 'creating' => null, 'units' => [], 'databasesCreated' => false, 'databaseAccounts' => [], 'cronFiles' => [], 'accountsMade' => []]);
    }

    /** The database account of the copy, in case the worker ended before it was dropped. */
    private function dropLogin(): void
    {
        if (empty($this->manifest['databases'])) return;
        try {
            $pdo = moveDatabaseServer($this->databaseServer(moveManager()))['pdo'];
            $pdo->exec('DROP USER IF EXISTS ' . moveMysqlAccount($pdo, 'pnl-move-' . substr($this->id, 0, 8), '%'));
        } catch (Throwable $error) {
            moveLog($this->directory, 'database account: ' . $error->getMessage());
        }
    }

    /** Deletes keys and everything else a finished move does not need. */
    public function forget(): void
    {
        $this->disconnect();
        $this->dropLogin();
        foreach (['key', 'key.pub', 'known_hosts', 'manifest.json', 'panel.json', 'events.json', 'cancel', 'lease', 'ssh-errors', 'tries', 'renewed'] as $file) @unlink($this->directory . '/' . $file);
        foreach (glob($this->directory . '/{tables,names,ledger}-*', GLOB_BRACE) ?: [] as $file) @unlink($file);
    }

    /** Ends the access to the old server after a successful move. */
    public function close(): void
    {
        $this->cancellable = false;
        if ($this->state['state'] !== 'moved' || !empty($this->state['finishing'])) throw new MoveProblem('The move has not finished yet.', 'MOVE_STATE');
        try {
            $this->connect();
            $this->ask('close', null, 60, 2);
        } catch (MoveUnreachable) {
            $this->report('again', ['The old server did not answer. Its access for this move ends there under Move website.']);
        }
        $this->save(['state' => 'closed', 'closedAt' => time()]);
        $this->forget();
    }

    /** Gives the old server a certificate this one renewed, while it still forwards. */
    public function renewed(): void
    {
        $changed = moveNewCertificates($this->state);
        if (!$changed) return;
        if (isset($this->state['certificates'])) {
            $this->connect();
            // A deleted copy forwards nobody.
            if (($this->ask('hello')['state'] ?? '') !== 'deleted') foreach ($changed as $domain => [, $certificate, $key, $name]) $this->ask('certificate', ['domain' => $domain, 'name' => $name, 'certificate' => $certificate, 'key' => $key]);
        }
        $this->save(['certificates' => array_map(static fn(array $item): string => $item[0], $changed) + ($this->state['certificates'] ?? [])]);
    }

    public function saveEvents(string $schema, array $extras): void
    {
        $events = moveRead($this->directory . '/events.json') ?? [];
        $events[$schema] = array_values(array_filter($extras, static fn(array $extra): bool => $extra['kind'] === 'EVENT'));
        moveWrite($this->directory . '/events.json', $events);
    }
}

/** Certificates of the website here that the old server did not get yet, as [digest, certificate, key, name here]. */
function moveNewCertificates(array $state): array
{
    $new = [];
    foreach ($state['plan'] ?? [] as $plan) {
        $path = PANELAVO_MOVE_CERTIFICATES . '/' . $plan['domain'];
        $certificate = (string) @file_get_contents($path . '.crt');
        $digest = hash('sha256', $certificate);
        if ($certificate !== '' && ($state['certificates'][$plan['oldDomain']] ?? null) !== $digest) $new[$plan['oldDomain']] = [$digest, $certificate, (string) @file_get_contents($path . '.key'), $plan['domain']];
    }
    return $new;
}

function moveSize(int $bytes): string
{
    foreach (['bytes', 'KB', 'MB', 'GB', 'TB'] as $unit) {
        if ($bytes < 1024 || $unit === 'TB') return ($unit === 'bytes' ? (string) $bytes : number_format($bytes, $bytes < 10 ? 1 : 0)) . ' ' . $unit;
        $bytes = (int) ceil($bytes / 1024);
    }
    return '';
}

function moveVersion(string $version): string
{
    return preg_match('/\d+\.\d+/', $version, $match) === 1 ? $match[0] : '0';
}

/** A name as rsync prints it: other bytes appear as \#ooo. */
function moveRsyncName(string $name): string
{
    return (string) preg_replace_callback('/\\\\#([0-3][0-7]{2})/', static fn(array $match): string => chr((int) octdec($match[1])), $name);
}

/** Account names that carry rights of their own: whoever gets one could act as root. */
function moveReservedNames(): array
{
    static $names = null;
    if ($names !== null) return $names;
    $names = ['admin', 'sudo', 'wheel', 'docker', 'adm', 'lxd', 'lxc', 'incus', 'incus-admin', 'libvirt', 'kvm', 'disk', 'shadow', 'root', 'staff', 'netdev', 'plugdev', 'operator', 'ssl-cert', 'polkitd',
        'mysql', 'postgres', 'redis', 'memcache', 'mongodb', 'rabbitmq', 'elasticsearch', 'nginx', 'www-data', 'clp', 'panelavo', PANELAVO_MOVE_USER];
    // Every word of the sudo rules: a rule can outlive its account.
    foreach (['/etc/sudoers', ...(glob('/etc/sudoers.d/*') ?: [])] as $file) {
        preg_match_all('/[A-Za-z_][A-Za-z0-9._-]*/', (string) preg_replace('/^\s*#(?!\d).*$/m', '', (string) @file_get_contents($file)), $words);
        array_push($names, ...$words[0]);
    }
    return $names = array_values(array_unique($names));
}

// --- The worker process ---------------------------------------------------------------------------------

/** One run of the worker; systemd-run starts it as root. */
function moveWorkerMain(string $id, string $mode): never
{
    $GLOBALS['panelavoThrowResponses'] = true;
    ini_set('memory_limit', '1024M');
    set_time_limit(0);
    if (posix_geteuid() !== 0) exit(77);
    $directory = moveDirectory('in', $id);
    if ($directory === null) exit(66);
    if ($mode === 'databases') {
        // The database half of the last copy, beside the one for files.
        try {
            $child = new MoveTarget($id, $directory, true);
            $child->databases(true);
            echo json_encode(['ok' => true, 'told' => $child->told], JSON_INVALID_UTF8_SUBSTITUTE);
            exit(0);
        } catch (Throwable $error) {
            moveLog($directory, 'databases: ' . $error->getMessage());
            echo json_encode(['ok' => false, 'message' => $error instanceof MoveProblem ? $error->getMessage() : 'The databases could not be copied (' . get_class($error) . ').'], JSON_INVALID_UTF8_SUBSTITUTE);
            exit(1);
        }
    }
    $lock = moveLock($directory);
    if (!$lock) exit(75);
    $move = new MoveTarget($id, $directory);
    $GLOBALS['panelavoMoveTick'] = [$move, 'tick'];
    $before = $move->state['state'];
    try {
        match ($mode) {
            'inspect' => $move->inspect(),
            'copy' => $move->copy(),
            'switch' => $move->switchOver(),
            'return' => $move->goBack(),
            'resume' => $before === 'moved' ? $move->finish() : $move->recover('The switch was interrupted.'),
            'cancel' => $move->cancel(),
            'close' => $move->close(),
            'renewed' => $move->renewed(),
        };
        @unlink($directory . '/tries');
        $code = 0;
    } catch (Throwable $error) {
        $known = $error instanceof MoveProblem;
        moveLog($directory, $mode . ': ' . $error->getMessage() . ($known ? '' : ' (' . get_class($error) . ' at ' . basename($error->getFile()) . ':' . $error->getLine() . ')'));
        $message = $known ? $error->getMessage() : 'An unexpected problem stopped this step (' . get_class($error) . '). The log on the server has the details.';
        $code = 1;
        try {
            moveWorkerFailed($move, $mode, $error, $message);
        } catch (Throwable $second) {
            moveLog($directory, 'after a failure: ' . $second->getMessage());
        }
    } finally {
        $move->disconnect();
    }
    exit($code);
}

function moveWorkerFailed(MoveTarget $move, string $mode, Throwable $error, string $message): void
{
    if ($move->state['state'] === 'moved') {
        // The website lives here now; the timer repeats what was left to do.
        $move->save(['error' => $message]);
        return;
    }
    if ($error instanceof MoveCancelled) {
        $GLOBALS['panelavoMoveTick'] = null;
        $move->cancel();
        return;
    }
    if ($mode === 'switch' && !empty($move->state['switchedOff'])) {
        $move->recover($message);
        return;
    }
    $after = match ($mode) {
        'inspect' => 'review',
        'copy' => 'review',
        'switch' => 'ready',
        // Before anything was stopped here the website simply stays.
        'return' => empty($move->state['leaving']) ? 'moved' : 'returning',
        default => $move->state['state'],
    };
    // A copy that lost its connection goes on by itself, from the timer.
    $again = $mode === 'copy' && $error instanceof MoveUnreachable && ($move->state['retries'] ?? 0) < 20;
    $move->save($again ? ['state' => 'copying', 'error' => $message . ' Trying again.', 'retries' => ($move->state['retries'] ?? 0) + 1] : ['state' => $after, 'error' => $message, 'retries' => 0]);
}

function moveStartWorker(string $id, string $mode): void
{
    if (!moveIsId($id)) throw new MoveProblem('The move is not valid.', 'INVALID_REQUEST');
    $unit = 'panelavo-move-' . $id;
    moveRun(['/usr/bin/systemctl', 'reset-failed', $unit . '.service'], 15);
    $result = moveRun([
        '/usr/bin/systemd-run', '--quiet', '--collect', '--unit=' . $unit, '--description=Panelavo website move', '--property=KillMode=mixed', '--property=TimeoutStopSec=30',
        '--property=OOMPolicy=continue', '--property=Nice=5', '--setenv=PATH=' . PANELAVO_MOVE_ENVIRONMENT['PATH'], '--setenv=HOME=/root', '--setenv=LANG=C.UTF-8', '--', PHP_BINARY, PANELAVO_MOVE_BRIDGE, '--site-move-run', $id, $mode,
    ], 30);
    if ($result['code'] !== 0) throw new MoveProblem('Another step of this move is still running.', 'OPERATION_BUSY');
}

function moveWorkerRuns(string $id): bool
{
    return moveRun(['/usr/bin/systemctl', 'is-active', '--quiet', 'panelavo-move-' . $id . '.service'], 10)['code'] === 0;
}

/** The timer on the new server: continues what a crash or reboot interrupted. */
function moveTendTarget(string $file): void
{
    $directory = dirname($file);
    $state = moveRead($file);
    if (!$state) return;
    if (moveWorkerRuns($state['id'])) {
        // A worker that hangs during the switch no longer renews the lease. The
        // old server starts the website soon, so the copy here must stop first.
        // The worker holds the lock of the move, so this looks without it.
        clearstatcache(true, $directory . '/lease');
        if (empty($state['token']) || !in_array($state['state'], ['switching', 'starting'], true) || time() - (int) @filemtime($directory . '/lease') < PANELAVO_MOVE_FENCE_SECONDS + 15) return;
        moveLog($directory, 'the worker hangs');
        moveRun(['/usr/bin/systemctl', 'stop', 'panelavo-move-' . $state['id'] . '.service'], 60);
        @unlink($directory . '/tries');
    }
    $lock = moveLock($directory, false);
    if (!$lock) return;
    $state = moveRead($file);
    fclose($lock);
    if (!$state) return;
    $new = $state['state'] === 'moved' ? implode(' ', array_column(moveNewCertificates($state), 0)) : '';
    $mode = match (true) {
        in_array($state['state'], ['connecting', 'review', 'copying', 'ready'], true) && is_file($directory . '/cancel') => 'cancel',
        $state['state'] === 'connecting' => 'inspect',
        $state['state'] === 'copying' => 'copy',
        in_array($state['state'], ['switching', 'starting'], true), $state['state'] === 'moved' && !empty($state['finishing']) => 'resume',
        $state['state'] === 'returning' => 'return',
        $state['state'] === 'cancelling' => 'cancel',
        // At once, because the old server checks the certificate when it forwards.
        $new !== '' && ((string) @file_get_contents($directory . '/renewed') !== $new || time() - (int) @filemtime($directory . '/renewed') > 3600) => 'renewed',
        default => null,
    };
    if ($mode === null) return;
    if ($mode === 'renewed') {
        file_put_contents($directory . '/renewed', $new);
    } else {
        // Slower and slower, so that a lasting problem does not fill the log.
        $tries = (int) @file_get_contents($directory . '/tries');
        if (time() - (int) @filemtime($directory . '/tries') < min(900, 30 * 2 ** min(5, $tries))) return;
        file_put_contents($directory . '/tries', (string) ($tries + 1));
    }
    moveStartWorker($state['id'], $mode);
}
