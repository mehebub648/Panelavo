<?php

declare(strict_types=1);

// MySQL and MariaDB work of a move, used by both servers.

/** Privileges on one schema: the column of mysql.db and its name in GRANT. */
const PANELAVO_MOVE_PRIVILEGES = [
    'Select_priv' => 'SELECT', 'Insert_priv' => 'INSERT', 'Update_priv' => 'UPDATE', 'Delete_priv' => 'DELETE', 'Create_priv' => 'CREATE', 'Drop_priv' => 'DROP',
    'References_priv' => 'REFERENCES', 'Index_priv' => 'INDEX', 'Alter_priv' => 'ALTER', 'Create_tmp_table_priv' => 'CREATE TEMPORARY TABLES', 'Lock_tables_priv' => 'LOCK TABLES',
    'Create_view_priv' => 'CREATE VIEW', 'Show_view_priv' => 'SHOW VIEW', 'Create_routine_priv' => 'CREATE ROUTINE', 'Alter_routine_priv' => 'ALTER ROUTINE',
    'Execute_priv' => 'EXECUTE', 'Event_priv' => 'EVENT', 'Trigger_priv' => 'TRIGGER',
];

/** The administrator's connection to a CloudPanel database server. */
function moveDatabaseServer(object $server): array
{
    $access = ['host' => (string) $server->getHost(), 'port' => (int) ($server->getPort() ?: 3306), 'user' => (string) $server->getUserName(), 'password' => (string) $server->getDecryptedPassword()];
    $pdo = moveDatabaseConnect($access);
    $version = (string) $pdo->query('SELECT VERSION()')->fetchColumn();
    $mariaDb = stripos($version, 'mariadb') !== false;
    return $access + ['pdo' => $pdo, 'version' => $version, 'mariaDb' => $mariaDb, 'local' => in_array($access['host'], ['127.0.0.1', 'localhost', '::1'], true)];
}

function moveDatabaseConnect(array $access, string $schema = ''): PDO
{
    return new PDO(
        'mysql:host=' . $access['host'] . ';port=' . $access['port'] . ';charset=utf8mb4' . ($schema !== '' ? ';dbname=' . $schema : ''),
        $access['user'],
        $access['password'],
        [
            PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
            PDO::ATTR_TIMEOUT => 10,
            PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
            // One call can never run a second statement hidden in a value.
            PDO::MYSQL_ATTR_MULTI_STATEMENTS => false,
            PDO::MYSQL_ATTR_INIT_COMMAND => "SET SESSION sql_mode='NO_AUTO_VALUE_ON_ZERO', time_zone='+00:00', wait_timeout=31536000",
        ],
    );
}

function moveName(string $name): string
{
    return '`' . str_replace('`', '``', $name) . '`';
}

/** A schema name inside GRANT, where _ and % would match other schemas. */
function moveGrantName(string $schema): string
{
    return moveName(strtr($schema, ['\\' => '\\\\', '_' => '\\_', '%' => '\\%']));
}

function moveMysqlAccount(PDO $pdo, string $user, string $host): string
{
    return $pdo->quote($user) . '@' . $pdo->quote($host);
}

/**
 * Accounts with rights on a schema and no rights beyond this website's
 * schemas, with their sign-in data. Administrators are never listed.
 */
function moveDatabaseAccounts(PDO $pdo, array $schemas, bool $mariaDb): array
{
    $accounts = [];
    $elsewhere = [];
    $columns = implode(', ', array_keys(PANELAVO_MOVE_PRIVILEGES));
    foreach ($pdo->query('SELECT User, Host, Db, ' . $columns . ' FROM mysql.db')->fetchAll() as $row) {
        $schema = stripslashes((string) $row['Db']);
        $key = $row['User'] . "\0" . $row['Host'];
        if (!in_array($schema, $schemas, true)) {
            $elsewhere[$key] = true;
            continue;
        }
        $accounts[$key]['grants'][$schema] = array_values(array_intersect_key(PANELAVO_MOVE_PRIVILEGES, array_filter($row, static fn($value): bool => $value === 'Y')));
    }
    $result = [];
    foreach ($accounts as $key => $account) {
        [$user, $host] = explode("\0", $key);
        if ($user === '' || isset($elsewhere[$key]) || preg_match('/^(?:root|mysql(?:\..*)?|mariadb\..*|debian-sys-maint|proxysql.*)$/i', $user) === 1) continue;
        $statement = $pdo->prepare($mariaDb
            ? 'SELECT plugin, authentication_string AS secret, Super_priv, Create_user_priv, Select_priv FROM mysql.user WHERE User = ? AND Host = ?'
            : 'SELECT plugin, HEX(authentication_string) AS secret, Super_priv, Create_user_priv, Select_priv FROM mysql.user WHERE User = ? AND Host = ?');
        $statement->execute([$user, $host]);
        $row = $statement->fetch();
        if (!$row || in_array('Y', [$row['Super_priv'], $row['Create_user_priv'], $row['Select_priv']], true)) continue;
        $result[] = ['user' => $user, 'host' => $host, 'plugin' => (string) $row['plugin'], 'secret' => (string) $row['secret'], 'grants' => $account['grants']];
    }
    return $result;
}

/** Sets an account's sign-in data to what the old server had. */
function moveSetDatabaseSecret(PDO $pdo, bool $mariaDb, array $account): void
{
    $name = moveMysqlAccount($pdo, $account['user'], $account['host']);
    if ($mariaDb) {
        if ($account['plugin'] !== 'mysql_native_password' && $account['plugin'] !== '' || preg_match('/^\*[0-9A-F]{40}$/i', $account['secret']) !== 1) throw new MoveProblem('The database user ' . $account['user'] . ' signs in with a method that cannot be copied.');
        $pdo->exec('ALTER USER ' . $name . ' IDENTIFIED BY PASSWORD ' . $pdo->quote($account['secret']));
        return;
    }
    if (!in_array($account['plugin'], ['mysql_native_password', 'caching_sha2_password', 'sha256_password'], true) || preg_match('/^(?:[0-9A-F]{2}){20,200}$/i', $account['secret']) !== 1) {
        throw new MoveProblem('The database user ' . $account['user'] . ' signs in with a method that cannot be copied.');
    }
    $pdo->exec('ALTER USER ' . $name . ' IDENTIFIED WITH ' . $pdo->quote($account['plugin']) . ' AS 0x' . $account['secret']);
}

/**
 * The base tables of a schema: definition hash, next number, whether it holds
 * JSON or FLOAT columns, and with $checksum the checksum of its rows. Returns
 * null as checksum when the server could not compute one.
 */
function moveTables(PDO $pdo, string $schema, bool $checksum): array
{
    $statement = $pdo->prepare("SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE' ORDER BY TABLE_NAME");
    $statement->execute([$schema]);
    $names = $statement->fetchAll(PDO::FETCH_COLUMN);
    $statement = $pdo->prepare("SELECT TABLE_NAME AS name, SUM(DATA_TYPE = 'json') AS json, SUM(DATA_TYPE = 'float') AS floats FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? GROUP BY TABLE_NAME");
    $statement->execute([$schema]);
    $kinds = [];
    foreach ($statement->fetchAll() as $row) $kinds[$row['name']] = $row;
    $tables = [];
    foreach ($names as $name) {
        $create = (string) array_values($pdo->query('SHOW CREATE TABLE ' . moveName($schema) . '.' . moveName($name))->fetch())[1];
        $next = preg_match('/\sAUTO_INCREMENT=(\d+)/', $create, $match) === 1 ? (int) $match[1] : 0;
        $tables[$name] = [
            'create' => hash('sha256', (string) preg_replace('/\sAUTO_INCREMENT=\d+/', '', $create)),
            'next' => $next,
            'json' => (int) ($kinds[$name]['json'] ?? 0) > 0,
            'float' => (int) ($kinds[$name]['floats'] ?? 0) > 0,
        ];
        if ($checksum) $tables[$name]['checksum'] = moveChecksum($pdo, $schema, $name);
        moveTick();
    }
    return $tables;
}

function moveChecksum(PDO $pdo, string $schema, string $table): ?string
{
    $row = $pdo->query('CHECKSUM TABLE ' . moveName($schema) . '.' . moveName($table) . ' EXTENDED')->fetch();
    $value = is_array($row) ? ($row['Checksum'] ?? null) : null;
    return $value === null ? null : (string) $value;
}

function moveRowCount(PDO $pdo, string $schema, string $table): int
{
    return (int) $pdo->query('SELECT COUNT(*) FROM ' . moveName($schema) . '.' . moveName($table))->fetchColumn();
}

/**
 * Checksums of many tables over a few connections at once, in helper
 * processes: one large table then does not hold up all the small ones.
 */
function moveChecksums(array $access, string $schema, array $tables, int $workers = 4): array
{
    if (!$tables) return [];
    $access = array_intersect_key($access, array_flip(['host', 'port', 'user', 'password']));
    $children = [];
    foreach (range(0, min($workers, count($tables)) - 1) as $worker) {
        $mine = array_values(array_filter($tables, static fn(int $index): bool => $index % $workers === $worker, ARRAY_FILTER_USE_KEY));
        $children[] = moveOpen(
            [PHP_BINARY, PANELAVO_MOVE_BRIDGE, '--site-move-checksums'],
            ['stdin' => json_encode(['access' => $access, 'schema' => $schema, 'tables' => $mine], JSON_THROW_ON_ERROR)],
        );
    }
    $checksums = [];
    foreach ($children as $child) {
        stream_set_blocking($child['stdout'], false);
        $output = '';
        $deadline = microtime(true) + 3600;
        while (!feof($child['stdout']) && microtime(true) < $deadline) {
            $read = [$child['stdout']];
            $none = null;
            if (@stream_select($read, $none, $none, 1) > 0) $output .= (string) fread($child['stdout'], 65536);
            moveTick();
        }
        $result = moveFinish($child);
        $values = json_decode($output, true);
        if ($result['code'] !== 0 || !is_array($values)) throw new MoveProblem('The database tables could not be compared.');
        $checksums += $values;
    }
    return $checksums;
}

function moveChecksumsMain(): never
{
    $input = json_decode((string) stream_get_contents(STDIN), true);
    if (!is_array($input) || posix_geteuid() !== 0) exit(64);
    $pdo = moveDatabaseConnect($input['access']);
    $values = [];
    foreach ($input['tables'] as $table) $values[$table] = moveChecksum($pdo, $input['schema'], $table);
    echo json_encode((object) $values, JSON_THROW_ON_ERROR);
    exit(0);
}

/** Writes tables of a schema as SQL to standard output. */
function moveDump(array $server, string $schema, array $tables): void
{
    $known = moveTables($server['pdo'], $schema, false);
    $plain = [];
    $float = [];
    foreach ($tables as $table) {
        if (!is_string($table) || !isset($known[$table])) throw new MoveProblem('A table disappeared while the database was copied.', 'MOVE_CHANGED');
        if ($known[$table]['float']) $float[] = $table;
        else $plain[] = $table;
    }
    if ($plain) {
        // --no-defaults only works as the first option.
        $program = $server['mariaDb'] && is_executable('/usr/bin/mariadb-dump') ? '/usr/bin/mariadb-dump' : '/usr/bin/mysqldump';
        $options = array_merge([$program, '--no-defaults'], $server['mariaDb'] ? [] : ['--set-gtid-purged=OFF', '--column-statistics=0']);
        foreach (array_chunk($plain, 500) as $chunk) {
            $result = moveRun(array_merge($options, [
                '--host=' . $server['host'], '--port=' . $server['port'], '--user=' . $server['user'], '--protocol=TCP',
                '--single-transaction', '--quick', '--hex-blob', '--no-tablespaces', '--skip-triggers', '--skip-comments', '--skip-lock-tables', '--skip-add-locks',
                '--skip-dump-date', '--add-drop-table', '--create-options', '--extended-insert', '--default-character-set=utf8mb4', '--max-allowed-packet=1G', '--', $schema,
            ], $chunk), 21600, ['env' => ['MYSQL_PWD' => $server['password']] + PANELAVO_MOVE_MYSQL, 'stdout' => STDOUT]);
            if ($result['code'] !== 0) throw new MoveProblem('The database ' . $schema . ' could not be read.' . moveReason($result));
        }
    }
    foreach ($float as $table) moveDumpFloatTable($server, $schema, $table);
}

/**
 * mysqldump prints FLOAT values rounded to six digits. A table with such a
 * column is written here instead, with every value as an exact number.
 */
function moveDumpFloatTable(array $server, string $schema, string $table): void
{
    $pdo = moveDatabaseConnect($server, $schema);
    $create = (string) array_values($pdo->query('SHOW CREATE TABLE ' . moveName($table))->fetch())[1];
    $statement = $pdo->prepare('SELECT COLUMN_NAME AS name, DATA_TYPE AS type FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COALESCE(GENERATION_EXPRESSION, \'\') = \'\' ORDER BY ORDINAL_POSITION');
    $statement->execute([$schema, $table]);
    $select = [];
    $names = [];
    $kinds = [];
    foreach ($statement->fetchAll() as $index => $column) {
        $name = moveName($column['name']);
        $names[] = $name;
        $type = strtolower((string) $column['type']);
        $kinds[$index] = match (true) {
            $type === 'float' => 'number',
            in_array($type, ['tinyint', 'smallint', 'mediumint', 'int', 'bigint', 'decimal', 'double', 'year'], true) => 'number',
            $type === 'bit', str_contains($type, 'blob'), str_contains($type, 'binary'),
            in_array($type, ['geometry', 'point', 'linestring', 'polygon', 'multipoint', 'multilinestring', 'multipolygon', 'geometrycollection', 'geomcollection', 'vector'], true) => 'hex',
            default => 'text',
        };
        $select[] = $type === 'float' ? $name . ' + 0E0' : ($type === 'bit' ? 'HEX(' . $name . ' + 0)' : ($kinds[$index] === 'hex' ? 'HEX(' . $name . ')' : $name));
    }
    fwrite(STDOUT, "SET NAMES utf8mb4;\nSET SESSION time_zone='+00:00', foreign_key_checks=0, unique_checks=0, sql_mode='NO_AUTO_VALUE_ON_ZERO';\n"
        . 'DROP TABLE IF EXISTS ' . moveName($table) . ";\n" . $create . ";\n");
    $pdo->setAttribute(PDO::MYSQL_ATTR_USE_BUFFERED_QUERY, false);
    $pdo->setAttribute(PDO::ATTR_STRINGIFY_FETCHES, true);
    $rows = $pdo->query('SELECT ' . implode(', ', $select) . ' FROM ' . moveName($table), PDO::FETCH_NUM);
    $start = 'INSERT INTO ' . moveName($table) . ' (' . implode(', ', $names) . ') VALUES ';
    $buffer = '';
    foreach ($rows as $row) {
        $values = [];
        foreach ($row as $index => $value) {
            $values[] = match (true) {
                $value === null => 'NULL',
                $kinds[$index] === 'number' => (string) $value,
                $kinds[$index] === 'hex' => $value === '' ? "''" : '0x' . (strlen((string) $value) % 2 ? '0' : '') . $value,
                default => $pdo->quote((string) $value),
            };
        }
        $buffer .= ($buffer === '' ? $start : ',') . '(' . implode(',', $values) . ')';
        if (strlen($buffer) > 1000000) {
            if (fwrite(STDOUT, $buffer . ";\n") === false) throw new MoveProblem('The new server closed the connection.');
            $buffer = '';
        }
    }
    if ($buffer !== '') fwrite(STDOUT, $buffer . ";\n");
}

/** Views, triggers, routines and events with everything their creation needs. */
function moveExtras(PDO $pdo, string $schema): array
{
    $read = static function (string $kind, string $list, string $column) use ($pdo, $schema): array {
        $statement = $pdo->prepare($list);
        $statement->execute([$schema]);
        $items = [];
        foreach ($statement->fetchAll(PDO::FETCH_COLUMN) as $name) {
            $row = $pdo->query('SHOW CREATE ' . $kind . ' ' . moveName($schema) . '.' . moveName($name))->fetch();
            $sql = (string) ($row[$column] ?? '');
            if ($sql === '') throw new MoveProblem('The definition of ' . $name . ' in the database ' . $schema . ' could not be read.');
            $items[] = [
                'kind' => $kind, 'name' => $name, 'sql' => $sql,
                'mode' => (string) ($row['sql_mode'] ?? ''), 'charset' => (string) ($row['character_set_client'] ?? 'utf8mb4'), 'collation' => (string) ($row['collation_connection'] ?? 'utf8mb4_general_ci'),
            ];
        }
        return $items;
    };
    $extras = [
        ...$read('FUNCTION', "SELECT ROUTINE_NAME FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ? AND ROUTINE_TYPE = 'FUNCTION' ORDER BY ROUTINE_NAME", 'Create Function'),
        ...$read('PROCEDURE', "SELECT ROUTINE_NAME FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ? AND ROUTINE_TYPE = 'PROCEDURE' ORDER BY ROUTINE_NAME", 'Create Procedure'),
        ...$read('VIEW', 'SELECT TABLE_NAME FROM information_schema.VIEWS WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME', 'Create View'),
        ...$read('TRIGGER', 'SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? ORDER BY EVENT_OBJECT_TABLE, ACTION_TIMING, EVENT_MANIPULATION, ACTION_ORDER', 'SQL Original Statement'),
        ...$read('EVENT', 'SELECT EVENT_NAME FROM information_schema.EVENTS WHERE EVENT_SCHEMA = ? ORDER BY EVENT_NAME', 'Create Event'),
    ];
    $states = $pdo->prepare('SELECT EVENT_NAME, STATUS, TIME_ZONE FROM information_schema.EVENTS WHERE EVENT_SCHEMA = ?');
    $states->execute([$schema]);
    $events = [];
    foreach ($states->fetchAll() as $row) $events[$row['EVENT_NAME']] = $row;
    foreach ($extras as &$extra) if ($extra['kind'] === 'EVENT') $extra += ['status' => $events[$extra['name']]['STATUS'] ?? 'DISABLED', 'zone' => $events[$extra['name']]['TIME_ZONE'] ?? 'SYSTEM'];
    return $extras;
}

/**
 * The CREATE statement of an extra with $definer as its owner. It must begin
 * with exactly the kind and the unqualified name announced, because it may
 * have to run with the administrator's connection.
 */
function moveExtraStatement(array $extra, string $definer): string
{
    $kind = (string) ($extra['kind'] ?? '');
    $name = '`(?:[^`]|``)+`';
    $account = '(?:`(?:[^`]|``)*`|\'[^\']*\'|[^\s@`\']+)@(?:`(?:[^`]|``)*`|\'[^\']*\'|[^\s`\']+)';
    $algorithm = $kind === 'VIEW' ? '(?:ALGORITHM\s*=\s*(?<algorithm>UNDEFINED|MERGE|TEMPTABLE)\s+)?' : '';
    $security = $kind === 'VIEW' ? '(?:SQL\s+SECURITY\s+(?<security>DEFINER|INVOKER)\s+)?' : '';
    $replace = '';
    $named = '(?:' . $name . '\.)?(?<name>' . $name . ')';
    if ($kind === 'TRIGGER') {
        // MariaDB keeps the statement of a trigger as it was typed.
        $typed = '(?:' . $name . '|[0-9A-Za-z$_\x80-\xff]+)';
        $replace = '(?:OR\s+REPLACE\s+)?';
        $named = '(?:IF\s+NOT\s+EXISTS\s+)?(?:' . $typed . '\s*\.\s*)?(?<name>' . $typed . ')';
    }
    if (!in_array($kind, ['FUNCTION', 'PROCEDURE', 'VIEW', 'TRIGGER', 'EVENT'], true)
        || preg_match('/^CREATE\s+' . $replace . $algorithm . '(?:DEFINER\s*=\s*' . $account . '\s+)?' . $security . $kind . '\s+' . $named . '(?<rest>[\s(].*)$/is', (string) $extra['sql'], $match) !== 1) {
        throw new MoveProblem('A definition of the database could not be copied: ' . substr((string) ($extra['name'] ?? ''), 0, 64));
    }
    $quoted = moveName((string) $extra['name']);
    if ($match['name'] !== $quoted && ($match['name'][0] === '`' || $match['name'] !== (string) $extra['name'])) throw new MoveProblem('A definition of the database does not match its name: ' . substr((string) $extra['name'], 0, 64));
    return 'CREATE ' . (($match['algorithm'] ?? '') !== '' ? 'ALGORITHM=' . strtoupper($match['algorithm']) . ' ' : '') . 'DEFINER=' . $definer . ' '
        . (($match['security'] ?? '') !== '' ? 'SQL SECURITY ' . strtoupper($match['security']) . ' ' : '') . $kind . ' ' . $quoted . $match['rest'];
}

/** Creates views, triggers and routines; views may need several rounds. */
function moveCreateExtras(PDO $pdo, string $schema, string $definer, array $extras, array $kinds): void
{
    $pdo->exec('USE ' . moveName($schema));
    $left = array_values(array_filter($extras, static fn(array $extra): bool => in_array($extra['kind'], $kinds, true)));
    $last = null;
    while ($left) {
        $failed = [];
        foreach ($left as $extra) {
            foreach (['mode' => '/^[A-Z0-9_,]*$/', 'charset' => '/^[A-Za-z0-9_]+$/', 'collation' => '/^[A-Za-z0-9_]+$/', 'zone' => '/^[A-Za-z0-9_\/+:-]*$/'] as $key => $pattern) {
                if (preg_match($pattern, (string) ($extra[$key] ?? '')) !== 1 && isset($extra[$key])) throw new MoveProblem('A definition of the database has an unexpected setting.');
            }
            // MySQL 8 no longer knows this mode, which older definitions name.
            $extra['mode'] = implode(',', array_diff(explode(',', (string) $extra['mode']), ['NO_AUTO_CREATE_USER']));
            $statement = moveExtraStatement($extra, $definer);
            try {
                $pdo->exec('SET NAMES ' . $extra['charset'] . ' COLLATE ' . $extra['collation']);
                $pdo->exec('SET SESSION sql_mode = ' . $pdo->quote($extra['mode']) . ', time_zone = ' . $pdo->quote((string) ($extra['zone'] ?? 'SYSTEM')));
                $pdo->exec($statement);
                if ($extra['kind'] === 'EVENT') {
                    $pdo->exec('ALTER DEFINER=' . $definer . ' EVENT ' . moveName($extra['name']) . ($extra['status'] === 'ENABLED' ? ' ENABLE' : ' DISABLE'));
                }
            } catch (PDOException $error) {
                $failed[] = $extra;
                $last = $extra['name'] . ': ' . $error->getMessage();
            }
        }
        if (count($failed) === count($left)) throw new MoveProblem('A definition of the database ' . $schema . ' could not be created. ' . substr(moveRedact((string) $last), 0, 300));
        $left = $failed;
    }
    $pdo->exec('SET NAMES utf8mb4');
}

/** Removes views, triggers, routines and events before they are copied again. */
function moveDropExtras(PDO $pdo, string $schema): void
{
    foreach (['EVENT' => 'SELECT EVENT_NAME FROM information_schema.EVENTS WHERE EVENT_SCHEMA = ?', 'TRIGGER' => 'SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ?',
        'VIEW' => 'SELECT TABLE_NAME FROM information_schema.VIEWS WHERE TABLE_SCHEMA = ?', 'FUNCTION' => "SELECT ROUTINE_NAME FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ? AND ROUTINE_TYPE = 'FUNCTION'",
        'PROCEDURE' => "SELECT ROUTINE_NAME FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ? AND ROUTINE_TYPE = 'PROCEDURE'"] as $kind => $list) {
        $statement = $pdo->prepare($list);
        $statement->execute([$schema]);
        foreach ($statement->fetchAll(PDO::FETCH_COLUMN) as $name) $pdo->exec('DROP ' . $kind . ' ' . moveName($schema) . '.' . moveName($name));
    }
}

/** Does $step for every item, also after one failed, and throws the first failure at the end. */
function moveEach(array $items, callable $step): void
{
    $first = null;
    foreach ($items as $item) {
        try {
            $step($item);
        } catch (Throwable $error) {
            $first ??= $error;
        }
    }
    if ($first) throw $first;
}

/** Stops the events of a schema without changing who they run as. One that is gone needs nothing. */
function moveSwitchEvents(PDO $pdo, string $schema, array $extras, bool $enable): void
{
    moveEach(array_filter($extras, static fn(array $extra): bool => $extra['kind'] === 'EVENT' && $extra['status'] === 'ENABLED'), static function (array $extra) use ($pdo, $schema, $enable): void {
        if (preg_match('/^CREATE\s+DEFINER\s*=\s*((?:`(?:[^`]|``)*`)@(?:`(?:[^`]|``)*`))\s+EVENT/i', $extra['sql'], $match) !== 1) throw new MoveProblem('The scheduled event ' . $extra['name'] . ' could not be read.');
        try {
            $pdo->exec('ALTER DEFINER=' . $match[1] . ' EVENT ' . moveName($schema) . '.' . moveName($extra['name']) . ($enable ? ' ENABLE' : ' DISABLE'));
        } catch (PDOException $error) {
            // 1539: no such event, 1049: no such database.
            if (!in_array((int) ($error->errorInfo[1] ?? 0), [1539, 1049], true)) throw $error;
        }
    });
}

/** Refuses or allows sign-ins of accounts, and ends their open connections. */
function moveLockAccounts(PDO $pdo, array $accounts, bool $lock): void
{
    moveEach($accounts, static fn(array $account): int|false => $pdo->exec('ALTER USER IF EXISTS ' . moveMysqlAccount($pdo, $account['user'], $account['host']) . ' ACCOUNT ' . ($lock ? 'LOCK' : 'UNLOCK')));
    if (!$lock) return;
    $users = array_unique(array_column($accounts, 'user'));
    foreach ($pdo->query('SHOW FULL PROCESSLIST')->fetchAll() as $row) {
        if (!in_array($row['User'], $users, true)) continue;
        try {
            $pdo->exec('KILL ' . (int) $row['Id']);
        } catch (PDOException) {
            // It ended by itself.
        }
    }
}

// --- Redis -------------------------------------------------------------------------------

/** A minimal Redis client for the server's own instance on 127.0.0.1. */
function moveRedis(array $commands, mixed $connection = null): array
{
    $own = $connection === null;
    $connection ??= @stream_socket_client('tcp://127.0.0.1:6379', $code, $message, 3);
    if (!$connection) throw new MoveProblem('Redis of this server does not answer.');
    stream_set_timeout($connection, 30);
    $request = '';
    foreach ($commands as $command) {
        $request .= '*' . count($command) . "\r\n";
        foreach ($command as $part) $request .= '$' . strlen((string) $part) . "\r\n" . $part . "\r\n";
    }
    fwrite($connection, $request);
    $read = static function () use (&$read, $connection): mixed {
        $line = fgets($connection);
        if ($line === false) throw new MoveProblem('Redis of this server closed the connection.');
        $value = rtrim(substr($line, 1), "\r\n");
        return match ($line[0]) {
            '+' => $value,
            ':' => (int) $value,
            '-' => throw new MoveProblem('Redis refused a command: ' . substr($value, 0, 120)),
            '$' => (int) $value < 0 ? null : (static function () use ($connection, $value): string {
                $data = '';
                while (strlen($data) < (int) $value + 2) {
                    $chunk = fread($connection, min(1048576, (int) $value + 2 - strlen($data)));
                    if ($chunk === false || $chunk === '') throw new MoveProblem('Redis of this server closed the connection.');
                    $data .= $chunk;
                }
                return substr($data, 0, -2);
            })(),
            '*' => array_map(static fn() => $read(), (int) $value > 0 ? range(1, (int) $value) : []),
            default => throw new MoveProblem('Redis sent an unexpected answer.'),
        };
    };
    $answers = array_map(static fn() => $read(), $commands);
    if ($own) fclose($connection);
    return $answers;
}

/** Keys per Redis database, or an empty list when Redis cannot be read. */
function moveRedisDatabases(): array
{
    try {
        preg_match_all('/^db(\d+):keys=(\d+)/m', (string) moveRedis([['INFO', 'keyspace']])[0], $matches, PREG_SET_ORDER);
        return array_column(array_map(static fn(array $match): array => [(int) $match[1], (int) $match[2]], $matches), 1, 0);
    } catch (MoveProblem) {
        return [];
    }
}

/** Writes a Redis database to standard output: key, time to live, value. */
function moveRedisSend(int $database): void
{
    $connection = @stream_socket_client('tcp://127.0.0.1:6379', $code, $message, 3);
    if (!$connection) throw new MoveProblem('Redis of this server does not answer.');
    moveRedis([['SELECT', $database]], $connection);
    $cursor = '0';
    $seen = [];
    do {
        [$answer] = moveRedis([['SCAN', $cursor, 'COUNT', 500]], $connection);
        [$cursor, $keys] = $answer;
        foreach ($keys as $key) {
            if (isset($seen[$key])) continue;
            $seen[$key] = true;
            [$ttl, $value] = moveRedis([['PTTL', $key], ['DUMP', $key]], $connection);
            if ($value === null) continue;
            fwrite(STDOUT, pack('JJJ', strlen($key), max(0, $ttl), strlen($value)) . $key . $value);
        }
    } while ((string) $cursor !== '0');
    fwrite(STDOUT, pack('JJJ', 0, 0, 0));
}

/** Recreates a Redis database from moveRedisSend(). Returns the keys. */
function moveRedisReceive(int $database, $stream): int
{
    $connection = @stream_socket_client('tcp://127.0.0.1:6379', $code, $message, 3);
    if (!$connection) throw new MoveProblem('Redis of this server does not answer.');
    moveRedis([['SELECT', $database]], $connection);
    $take = static function (int $length) use ($stream): string {
        $data = '';
        while (strlen($data) < $length) {
            $chunk = fread($stream, min(1048576, $length - strlen($data)));
            if ($chunk === false || $chunk === '' && feof($stream)) throw new MoveProblem('The Redis copy ended early.');
            $data .= $chunk;
        }
        return $data;
    };
    $count = 0;
    while (true) {
        [, $keyLength, $ttl, $valueLength] = unpack('J3', $take(24));
        if ($keyLength === 0 && $valueLength === 0) return $count;
        if ($keyLength > 536870912 || $valueLength > 536870912) throw new MoveProblem('The Redis copy is not valid.');
        $key = $take($keyLength);
        moveRedis([['RESTORE', $key, $ttl, $take($valueLength), 'REPLACE']], $connection);
        $count++;
        if ($count % 200 === 0) moveTick();
    }
}
