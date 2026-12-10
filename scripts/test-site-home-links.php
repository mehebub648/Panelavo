<?php
declare(strict_types=1);

// Exercise the real site-home path helpers against links a site user could
// plant in their own home. Needs Linux: it creates symlinks and a FIFO.
$source = file_get_contents(__DIR__ . '/cloudpanel-bridge.php');
$start = strpos($source, '// --- Paths inside site homes');
$end = strpos($source, 'function fileManagerBase(', $start);
if ($start === false || $end === false) throw new RuntimeException('Site-home helpers not found in the bridge.');
eval(substr($source, $start, $end - $start));

function check(bool $condition, string $message): void
{
    if (!$condition) throw new RuntimeException($message);
}

$scratch = sys_get_temp_dir() . '/panelavo-home-links-' . bin2hex(random_bytes(6));
mkdir($scratch, 0700);
$scratch = realpath($scratch);
$home = $scratch . '/home';
$outside = $scratch . '/outside';

try {
    foreach ([$home, $outside, "$home/htdocs/app", "$home/logs/nginx", "$home/backups", "$outside/cron.d"] as $folder) {
        if (!is_dir($folder)) mkdir($folder, 0700, true);
    }
    file_put_contents("$outside/secret", "root only\n");
    file_put_contents("$home/logs/app.log", "app line\n");
    file_put_contents("$home/logs/nginx/access.log", "GET /\n");
    symlink("$outside/secret", "$home/logs/link.log");
    symlink($outside, "$home/logs/escape");
    symlink($outside, "$home/backups/datastores");
    $fifo = function_exists('posix_mkfifo') && posix_mkfifo("$home/logs/pipe.log", 0600);

    // Folders below the home count only when no part of the path is a link.
    check(realDirectoryBelow($home) === $home, 'The home itself is real');
    check(realDirectoryBelow($home, 'htdocs') === "$home/htdocs", 'A real htdocs is accepted');
    check(realDirectoryBelow($home, 'missing') === null, 'A missing folder is refused');
    check(realDirectoryBelow($home, 'backups/datastores') === null, 'A linked datastore folder is refused');
    rename("$home/htdocs", "$home/htdocs-real");
    symlink($outside, "$home/htdocs");
    check(realDirectoryBelow($home, 'htdocs') === null, 'An htdocs swapped for a link is refused');
    unlink("$home/htdocs");
    rename("$home/htdocs-real", "$home/htdocs");

    // Log files open only as regular files reached without links.
    $logs = realDirectoryBelow($home, 'logs');
    check($logs === "$home/logs", 'A real logs folder is accepted');
    foreach (['app.log', 'nginx/access.log'] as $name) {
        $handle = openRegularFileBelow($logs, $name, 'rn');
        check(is_resource($handle), "Regular log $name opens");
        fclose($handle);
    }
    $refused = ['link.log', 'escape/secret', '../outside/secret', 'nginx', 'nginx/../app.log', 'a/b/c', '', '/app.log', "app.log\0"];
    if ($fifo) $refused[] = 'pipe.log';
    foreach ($refused as $name) {
        $handle = openRegularFileBelow($logs, $name, 'r+n');
        check($handle === null, 'Refused log name: ' . json_encode($name));
    }
    check(file_get_contents("$outside/secret") === "root only\n", 'Nothing outside the home was changed');

    // Clearing truncates the opened log and nothing else.
    $handle = openRegularFileBelow($logs, 'app.log', 'r+n');
    ftruncate($handle, 0);
    fclose($handle);
    clearstatcache();
    check(filesize("$home/logs/app.log") === 0, 'Clearing truncates the log');

    // The listing shows regular files only, never through links.
    check(logFileNames($logs) === ['app.log', 'nginx/access.log'], 'Log listing: ' . json_encode(logFileNames($logs)));

    // A pinned command runs only in the folder it was meant for.
    $run = static function (array $command, string $cwd): array {
        $process = proc_open($command, [1 => ['pipe', 'w'], 2 => ['pipe', 'w']], $pipes, $cwd);
        $output = trim((string) stream_get_contents($pipes[1]));
        fclose($pipes[1]);
        fclose($pipes[2]);
        return [proc_close($process), $output];
    };
    [$code, $output] = $run(pinnedToDirectory("$home/htdocs", ['/bin/pwd', '-P']), "$home/htdocs");
    check($code === 0 && $output === "$home/htdocs", 'A pinned command runs in its real folder');
    rename("$home/htdocs", "$home/htdocs-real");
    symlink($outside, "$home/htdocs");
    [$code] = $run(pinnedToDirectory("$home/htdocs", ['/bin/pwd', '-P']), "$home/htdocs");
    check($code === 97, 'A pinned command refuses a folder reached through a swapped link');
} finally {
    exec('rm -rf ' . escapeshellarg($scratch));
}

echo "Site home link tests passed.\n";
