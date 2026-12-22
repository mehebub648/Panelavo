<?php

declare(strict_types=1);

// What the two panels may ask of root about a move. The panel starts, watches
// and ends moves here; it never sees the website's data, passwords or keys.

use App\Entity\User;

/** Requests of the panel's own background check, which has no signed-in user. */
function moveBackgroundAction(array $input): array
{
    return match ($input['operation'] ?? '') {
        'list' => ['incoming' => moveIncomingList(), 'outgoing' => moveOutgoingList()],
        'panel' => moveIncomingPanel((string) ($input['id'] ?? '')),
        'panel-imported' => moveIncomingImported((string) ($input['id'] ?? ''), $input),
        'panel-refresh' => moveOutgoingPanel((string) ($input['id'] ?? ''), is_array($input['panel'] ?? null) ? $input['panel'] : []),
        'panel-settled' => moveOutgoingSettled((string) ($input['id'] ?? '')),
        default => throw new MoveProblem('The request is not valid.', 'INVALID_REQUEST'),
    };
}

/** Requests of a signed-in Super Admin. */
function moveAdminAction(object $manager, User $user, array $input): array
{
    if ($user->getRole() !== User::ROLE_ADMIN) throw new MoveProblem('Only a Super Admin can move websites between servers.', 'FORBIDDEN');
    $id = (string) ($input['id'] ?? '');
    $operation = (string) ($input['operation'] ?? '');
    if ($operation !== 'identity' && !moveIsId($id)) throw new MoveProblem('The move is not valid.', 'INVALID_REQUEST');
    return match ($operation) {
        // The old server
        'identity' => moveSshIdentity() + ['redis' => moveRedisChoices()],
        'grant' => moveGrantAction($manager, $input),
        'source-close' => moveSourceClose($id),
        'source-return' => moveReturnAction($id),
        // The new server
        'prepare' => movePrepare($id),
        'discard' => moveDiscard($id),
        'begin' => moveBegin($id, $input),
        'check' => moveStep($id, ['review'], 'connecting', 'inspect'),
        'copy' => moveCopyAction($id, $input),
        'switch' => moveStep($id, ['ready'], 'switching', 'switch'),
        'return' => moveStep($id, ['moved'], 'returning', 'return'),
        'cancel' => moveCancelAction($id),
        'close' => moveCloseAction($id),
        'log' => ['lines' => moveLogLines($id)],
        default => throw new MoveProblem('The request is not valid.', 'INVALID_REQUEST'),
    };
}

// --- The old server ------------------------------------------------------------------------

/** Databases of the shared Redis with their number of keys, or an empty list. */
function moveRedisChoices(): array
{
    try {
        $choices = [];
        foreach (moveRedisDatabases() as $number => $keys) $choices[] = ['number' => $number, 'keys' => $keys];
        return $choices;
    } catch (Throwable) {
        return [];
    }
}

function moveGrantAction(object $manager, array $input): array
{
    moveSourceGrant($manager, $input);
    return moveOutgoingView((string) $input['id']) ?? [];
}

function moveReturnAction(string $id): array
{
    moveReturn($id, true);
    return moveOutgoingView($id) ?? [];
}

function moveOutgoingView(string $id): ?array
{
    $directory = moveDirectory('out', $id);
    $state = $directory ? moveRead($directory . '/state.json') : null;
    if (!$state) return null;
    if ($state['state'] === 'deleted') $state['state'] = 'closed';
    return [
        'id' => $state['id'], 'state' => $state['state'], 'domain' => $state['members'][0]['domain'], 'domains' => array_column($state['members'], 'domain'),
        'access' => $state['state'] !== 'closed' && ($state['access'] ?? true) !== false, 'settled' => ($state['settled'] ?? false) === true,
        'names' => array_values((array) ($state['names'] ?? [])), 'redis' => array_values((array) ($state['redis'] ?? [])),
        'createdAt' => $state['createdAt'], 'expiresAt' => $state['expiresAt'], 'updatedAt' => $state['updatedAt'] ?? null,
        'frozenAt' => $state['frozenAt'] ?? null, 'movedAt' => $state['movedAt'] ?? null, 'closedAt' => $state['closedAt'] ?? null,
        'newAddress' => $state['newAddress'] ?? null, 'error' => $state['error'] ?? null,
    ];
}

function moveOutgoingList(): array
{
    $moves = [];
    foreach (glob(PANELAVO_MOVE_ROOT . '/out/*', GLOB_ONLYDIR) ?: [] as $folder) if (moveIsId(basename($folder)) && ($view = moveOutgoingView(basename($folder)))) $moves[] = $view;
    return $moves;
}

/** The panel's own records of the website, kept current while the move is open. */
function moveOutgoingPanel(string $id, array $panel): array
{
    [$directory, $state] = moveSourceState($id);
    if (in_array($state['state'], ['closed', 'deleted'], true) || ($state['access'] ?? true) === false) throw new MoveProblem('This move is not open any more.', 'MOVE_CLOSED');
    if (strlen(json_encode($panel, JSON_THROW_ON_ERROR | JSON_INVALID_UTF8_SUBSTITUTE)) > 16777216) throw new MoveProblem('The panel records of the website are too large.', 'INVALID_REQUEST');
    moveWrite($directory . '/panel.json', $panel);
    return ['saved' => true];
}

/** The old panel turned its schedules off after the website had moved. */
function moveOutgoingSettled(string $id): array
{
    [$directory] = moveSourceState($id);
    $lock = moveLock($directory);
    if (!$lock) throw new MoveProblem('This move is busy. Try again in a moment.', 'OPERATION_BUSY');
    [, $state] = moveSourceState($id);
    if ($state['state'] === 'moved') moveSourceSave($directory, ['settled' => true] + $state);
    fclose($lock);
    return ['saved' => true];
}

// --- The new server ------------------------------------------------------------------------

function moveTargetState(string $id): array
{
    $directory = moveDirectory('in', $id);
    $state = $directory ? moveRead($directory . '/state.json') : null;
    if (!$state) throw new MoveProblem('This move no longer exists on this server.', 'MOVE_CLOSED');
    return [$directory, $state];
}

/** Makes the key pair whose public half goes into the move code. */
function movePrepare(string $id): array
{
    $directory = moveDirectory('in', $id, true);
    if (is_file($directory . '/state.json')) throw new MoveProblem('This move exists already.', 'OPERATION_BUSY');
    foreach (['key', 'key.pub'] as $file) @unlink($directory . '/' . $file);
    moveMust(['/usr/bin/ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', 'panelavo-move', '-f', $directory . '/key'], 'The key of the move could not be created.', 30);
    chmod($directory . '/key', 0600);
    $public = implode(' ', array_slice(explode(' ', trim((string) file_get_contents($directory . '/key.pub'))), 0, 2));
    moveWrite($directory . '/state.json', ['id' => $id, 'state' => 'prepared', 'publicKey' => $public, 'createdAt' => time(), 'updatedAt' => time()]);
    moveTimer();
    return ['publicKey' => $public];
}

/** Removes a move that never reached the old server, or one that has ended. */
function moveDiscard(string $id): array
{
    $directory = moveDirectory('in', $id);
    if ($directory === null) return ['removed' => true];
    $lock = moveLock($directory, false);
    $state = moveRead($directory . '/state.json');
    if (!$lock || $state && !moveEmpty($state)) throw new MoveProblem('This move has started. Cancel it instead.', 'MOVE_STATE');
    foreach (scandir($directory) ?: [] as $file) if ($file !== '.' && $file !== '..') @unlink($directory . '/' . $file);
    fclose($lock);
    rmdir($directory);
    moveTimer();
    return ['removed' => true];
}

/** Whether nothing of the website exists on this server because of this move. */
function moveEmpty(array $state): bool
{
    if (in_array($state['state'], ['prepared', 'cancelled', 'closed'], true)) return true;
    return in_array($state['state'], ['connecting', 'review'], true) && empty($state['created']) && empty($state['creating']) && !moveWorkerRuns($state['id']);
}

/** Connects to the old server, whose details came with its signed offer. */
function moveBegin(string $id, array $input): array
{
    $source = is_array($input['source'] ?? null) ? $input['source'] : [];
    $address = $source['address'] ?? null;
    $port = $source['port'] ?? null;
    $key = $source['hostKey'] ?? null;
    if (!movePublicAddress($address)) throw new MoveProblem('The address of the old server is not a public IPv4 address of another server.', 'INVALID_REQUEST');
    if (!is_int($port) || $port < 1 || $port > 65535) throw new MoveProblem('The SSH port of the old server is not valid.', 'INVALID_REQUEST');
    if (!is_string($key) || preg_match('#^ssh-ed25519 [A-Za-z0-9+/]{68}$#D', $key) !== 1) throw new MoveProblem('The SSH host key of the old server is not valid.', 'INVALID_REQUEST');
    if (!movePublicIpv4($input['address'] ?? null) || $input['address'] === $address) throw new MoveProblem('The public address of this server is not known. Check its address settings first.', 'INVALID_REQUEST');
    $domains = [];
    $numbers = [];
    foreach (is_array($input['websites'] ?? null) ? $input['websites'] : [] as $website) {
        [$old, $new, $number] = [$website['oldDomain'] ?? null, $website['domain'] ?? null, $website['number'] ?? null];
        foreach ([$old, $new] as $name) if (!is_string($name) || preg_match(PANELAVO_MOVE_DOMAIN, $name) !== 1) throw new MoveProblem('The address of the website is not valid.', 'INVALID_REQUEST');
        if ($number !== null && (!is_int($number) || $number < 1024 || $number > 65535)) throw new MoveProblem('The number of the website is not valid.', 'INVALID_REQUEST');
        $domains[$old] = $new;
        $numbers[$old] = $number;
    }
    return moveChange($id, ['prepared', 'review'], 'inspect', static function (string $directory, array $state) use ($address, $port, $key, $input, $domains, $numbers): array {
        if (!moveEmpty($state)) throw new MoveProblem('This move has started already.', 'MOVE_STATE');
        moveWrite($directory . '/known_hosts', ($port === 22 ? $address : '[' . $address . ']:' . $port) . ' ' . $key . "\n");
        return ['state' => 'connecting', 'source' => ['address' => $address, 'port' => $port], 'address' => $input['address'], 'domains' => $domains, 'numbers' => $numbers];
    });
}

/** Starts the copy of what the Super Admin just reviewed, and only of that. */
function moveCopyAction(string $id, array $input): array
{
    return moveChange($id, ['review', 'ready'], 'copy', static function (string $directory, array $state) use ($input): array {
        if ($state['state'] === 'review' || empty($state['copied'])) {
            $review = $state['review'] ?? null;
            if (!$review || !hash_equals((string) $review['digest'], (string) ($input['digest'] ?? ''))) throw new MoveProblem('The check changed since you read it. Read it again, then start the copy.', 'MOVE_CHANGED');
            if ($review['blockers']) throw new MoveProblem($review['blockers'][0]['message'], 'MOVE_BLOCKED');
            if (array_filter($review['notices'], static fn(array $notice): bool => !empty($notice['ask'])) && ($input['agreed'] ?? false) !== true) throw new MoveProblem('Confirm the points of the check first.', 'INVALID_REQUEST');
        }
        return ['state' => 'copying', 'retries' => 0];
    });
}

function moveStep(string $id, array $from, string $state, string $mode): array
{
    return moveChange($id, $from, $mode, static function (string $directory, array $current) use ($state): array {
        if (!empty($current['finishing'])) throw new MoveProblem('The move is still finishing. Try again in a moment.', 'OPERATION_BUSY');
        return ['state' => $state];
    });
}

/** Ends a finished move. The old server is not reachable any more afterwards. */
function moveCloseAction(string $id): array
{
    return moveChange($id, ['moved'], 'close', static function (string $directory, array $current): array {
        if (!empty($current['finishing'])) throw new MoveProblem('The move is still finishing. Try again in a moment.', 'OPERATION_BUSY');
        if (is_file($directory . '/panel.json') && empty($current['imported'])) throw new MoveProblem('This panel is still taking over the settings of the website. Try again in a minute.', 'OPERATION_BUSY');
        return ['state' => 'moved'];
    });
}

/** Saves a new state and starts the worker that carries it out. */
function moveChange(string $id, array $from, string $mode, callable $change): array
{
    [$directory] = moveTargetState($id);
    if (moveWorkerRuns($id)) throw new MoveProblem('Another step of this move is still running.', 'OPERATION_BUSY');
    $lock = moveLock($directory, false);
    if (!$lock) throw new MoveProblem('Another step of this move is still running.', 'OPERATION_BUSY');
    [, $state] = moveTargetState($id);
    if (!in_array($state['state'], $from, true)) throw new MoveProblem('This step is not possible now (' . $state['state'] . ').', 'MOVE_STATE');
    $next = $change($directory, $state) + ['error' => null, 'updatedAt' => time()] + $state;
    // A cancel request of an earlier step must not end this one.
    foreach (['cancel', 'tries'] as $file) @unlink($directory . '/' . $file);
    moveWrite($directory . '/state.json', $next);
    moveTimer();
    fclose($lock);
    try {
        moveStartWorker($id, $mode);
    } catch (Throwable $error) {
        moveWrite($directory . '/state.json', $state);
        moveTimer();
        throw $error;
    }
    return moveIncomingView($id) ?? [];
}

function moveCancelAction(string $id): array
{
    [$directory, $state] = moveTargetState($id);
    if (in_array($state['state'], ['cancelled', 'closed'], true)) return moveIncomingView($id) ?? [];
    if (in_array($state['state'], ['moved', 'returning', 'starting'], true)) throw new MoveProblem($state['state'] === 'starting' ? 'The switch is almost done and cannot be cancelled now.' : 'The website already moved. Go back to the old server first.', 'MOVE_STATE');
    if ($state['state'] === 'prepared') {
        moveDiscard($id);
        return [];
    }
    touch($directory . '/cancel');
    // A running worker sees that file within a second and cleans up itself.
    if (!moveWorkerRuns($id)) moveStartWorker($id, 'cancel');
    return moveIncomingView($id) ?? [];
}

/** What the panel shows about a move on the new server. */
function moveIncomingView(string $id): ?array
{
    $directory = moveDirectory('in', $id);
    $state = $directory ? moveRead($directory . '/state.json') : null;
    if (!$state) return null;
    $progress = moveRead($directory . '/progress.json');
    $busy = in_array($state['state'], ['connecting', 'copying', 'switching', 'starting', 'returning', 'cancelling'], true) || !empty($state['finishing'])
        || $state['state'] === 'moved' && moveWorkerRuns($id);
    return [
        'id' => $state['id'], 'state' => $state['state'], 'busy' => $busy, 'finishing' => !empty($state['finishing']), 'cancelling' => is_file($directory . '/cancel'),
        'error' => $state['error'] ?? null, 'createdAt' => $state['createdAt'], 'updatedAt' => $state['updatedAt'] ?? null,
        'progress' => $busy && $progress ? array_intersect_key($progress, array_flip(['label', 'since', 'at', 'done', 'total'])) : null,
        'review' => $state['review'] ?? null, 'summary' => $state['summary'] ?? null,
        'websites' => array_map(static fn(array $plan): array => [
            'oldDomain' => $plan['oldDomain'], 'domain' => $plan['domain'], 'user' => $plan['accounts'][0]['name'], 'oldUser' => $plan['accounts'][0]['old'], 'ports' => $plan['ports'],
            'siteId' => isset($state['created'][$plan['oldDomain']]) ? (string) $state['created'][$plan['oldDomain']]['siteId'] : null,
        ], array_values($state['plan'] ?? [])),
        'copied' => !empty($state['copied']), 'estimate' => $state['estimate'] ?? null, 'readyAt' => $state['readyAt'] ?? null, 'switchedOff' => $state['switchedOff'] ?? null,
        'movedAt' => $state['movedAt'] ?? null, 'returnedAt' => $state['returnedAt'] ?? null, 'leaving' => !empty($state['leaving']), 'offline' => $state['offline'] ?? null, 'closedAt' => $state['closedAt'] ?? null,
        'report' => $state['report'] ?? null, 'imported' => !empty($state['imported']), 'panelReady' => $state['state'] === 'moved' && is_file($directory . '/panel.json'),
        'oldAddress' => $state['source']['address'] ?? null, 'address' => $state['address'] ?? null,
    ];
}

function moveIncomingList(): array
{
    $moves = [];
    foreach (glob(PANELAVO_MOVE_ROOT . '/in/*', GLOB_ONLYDIR) ?: [] as $folder) if (moveIsId(basename($folder)) && ($view = moveIncomingView(basename($folder)))) $moves[] = $view;
    return $moves;
}

/** The old panel's records of the website, for this panel to check and save. */
function moveIncomingPanel(string $id): array
{
    [$directory, $state] = moveTargetState($id);
    if ($state['state'] !== 'moved') throw new MoveProblem('The website has not moved yet.', 'MOVE_STATE');
    return ['panel' => moveRead($directory . '/panel.json') ?? []];
}

function moveIncomingImported(string $id, array $input): array
{
    [$directory] = moveTargetState($id);
    $lock = moveLock($directory);
    if (!$lock) throw new MoveProblem('This move is busy. Try again in a moment.', 'OPERATION_BUSY');
    [, $state] = moveTargetState($id);
    $report = $state['report'] ?? [];
    foreach (['problems', 'again'] as $key) {
        $lines = array_slice(array_values(array_filter(array_map(static fn(mixed $line): string => substr((string) preg_replace('/[\x00-\x1f\x7f]+/', ' ', is_string($line) ? $line : ''), 0, 300), is_array($input[$key] ?? null) ? $input[$key] : []))), 0, 50);
        if ($lines) $report[$key] = array_values(array_unique([...($report[$key] ?? []), ...$lines]));
    }
    moveWrite($directory . '/state.json', ['imported' => true, 'report' => $report ?: null] + $state);
    // It holds secrets, such as the keys of an off-site backup.
    @unlink($directory . '/panel.json');
    fclose($lock);
    return ['saved' => true];
}

/** The last steps of either side, without anything secret (see moveLog()). */
function moveLogLines(string $id): array
{
    foreach (['in', 'out'] as $side) {
        $directory = moveDirectory($side, $id);
        if ($directory === null || !is_file($directory . '/log')) continue;
        $size = (int) filesize($directory . '/log');
        return array_slice(explode("\n", trim((string) file_get_contents($directory . '/log', false, null, max(0, $size - 65536)))), -200);
    }
    return [];
}

// --- The timer of both servers -----------------------------------------------------------------

/** Runs every half minute while a move is open; see panelavo-move-tend.timer. */
function moveTendMain(): never
{
    if (posix_geteuid() !== 0) exit(77);
    $GLOBALS['panelavoThrowResponses'] = true;
    ini_set('memory_limit', '1024M');
    $code = 0;
    foreach (['out' => 'moveTendSource', 'in' => 'moveTendTarget'] as $side => $tend) {
        foreach (glob(PANELAVO_MOVE_ROOT . '/' . $side . '/*/state.json') ?: [] as $file) {
            try {
                $tend($file);
            } catch (Throwable $error) {
                moveLog(dirname($file), 'timer: ' . $error->getMessage() . ($error instanceof MoveProblem ? '' : ' (' . get_class($error) . ' at ' . basename($error->getFile()) . ':' . $error->getLine() . ')'));
                $code = 1;
            }
        }
    }
    foreach (['in', 'out'] as $side) {
        foreach (glob(PANELAVO_MOVE_ROOT . '/' . $side . '/*/state.json') ?: [] as $file) {
            $state = moveRead($file);
            // Codes nobody used, and what is left of moves that ended long ago.
            $age = time() - (int) ($state['updatedAt'] ?? 0);
            if ($side === 'in' && ($state['state'] ?? '') === 'prepared' && $age > 9 * 86400 || in_array($state['state'] ?? '', ['closed', 'cancelled'], true) && $age > 90 * 86400) {
                foreach (glob(dirname($file) . '/*') ?: [] as $old) @unlink($old);
                @rmdir(dirname($file));
            }
        }
    }
    moveTimer();
    exit($code);
}

/** Runs one of the bridge's command-line modes for moves. */
function moveMain(array $arguments): never
{
    // Only requests of the broker find the classes of CloudPanel loaded already.
    $classes = CLOUDPANEL_ROOT . '/vendor/autoload.php';
    if (in_array($arguments[1], ['--site-move-serve', '--site-move-run', '--site-move-tend'], true) && is_file($classes)) require_once $classes;
    match ($arguments[1]) {
        '--site-move-serve' => count($arguments) === 4 ? moveServe((string) $arguments[2], (string) $arguments[3]) : exit(64),
        '--site-move-run' => count($arguments) === 4 ? moveWorkerMain((string) $arguments[2], (string) $arguments[3]) : exit(64),
        '--site-move-tend' => moveTendMain(),
        '--site-move-ns' => moveNamespaceMain($arguments),
        '--site-move-checksums' => moveChecksumsMain(),
        '--self-test-site-move' => moveSelfTest(),
        default => exit(64),
    };
    exit(64);
}
