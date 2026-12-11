<?php
declare(strict_types=1);

// Exercise the File Manager helper the bridge runs as the site user, against
// links a site user could plant in their own home. Needs Linux: it creates
// symlinks and runs /usr/bin/tar.
$source = file_get_contents(__DIR__ . '/cloudpanel-bridge.php');
if (preg_match("/const FILE_MANAGER_SCRIPT = <<<'PHP'\n(.*?)\nPHP;/s", $source, $match) !== 1) {
    throw new RuntimeException('FILE_MANAGER_SCRIPT not found in the bridge.');
}
$script = $match[1];

function check(bool $condition, string $message): void
{
    if (!$condition) throw new RuntimeException($message);
}

/** Runs the helper like the bridge does and returns [exit code, stdout]. */
function helper(string $script, array $args, string $stdin = ''): array
{
    $process = proc_open(
        array_merge([PHP_BINARY, '-n', '-r', $script, '--'], $args),
        [0 => ['pipe', 'r'], 1 => ['pipe', 'w'], 2 => ['pipe', 'w']],
        $pipes,
    );
    if (!is_resource($process)) throw new RuntimeException('The helper did not start.');
    fwrite($pipes[0], $stdin);
    fclose($pipes[0]);
    $stdout = (string) stream_get_contents($pipes[1]);
    $stderr = (string) stream_get_contents($pipes[2]);
    fclose($pipes[1]);
    fclose($pipes[2]);
    $code = proc_close($process);
    if ($stderr !== '') throw new RuntimeException('The helper wrote to stderr: ' . $stderr);
    return [$code, $stdout];
}

function names(array $listing): array
{
    return array_map(static fn(array $item): string => $item['name'], $listing['items']);
}

$scratch = sys_get_temp_dir() . '/panelavo-file-manager-' . bin2hex(random_bytes(6));
mkdir($scratch, 0700);
$scratch = realpath($scratch);
$home = $scratch . '/home';
$outside = $scratch . '/outside';
$app = "$home/htdocs/app";

try {
    foreach ([$app . '/sub', $app . '/tree', $outside] as $folder) mkdir($folder, 0755, true);
    file_put_contents("$app/index.php", 'hello');
    file_put_contents("$app/tree/file.txt", 'tree file');
    file_put_contents("$outside/secret", "root only\n");
    symlink($outside, "$app/escape");
    symlink("$outside/secret", "$app/secret-link");
    symlink("$outside/created", "$app/dangling");
    symlink("$outside/secret", "$app/tree/link");
    $run = static fn(string ...$args): array => helper($script, array_merge([$home], $args));
    $listing = static function (string $stdout): array {
        $decoded = json_decode($stdout, true);
        check(is_array($decoded) && is_array($decoded['items'] ?? null), 'The helper did not print a listing.');
        return $decoded;
    };

    // Listing: folders first, links shown but never a way out of the home.
    [$code, $stdout] = $run('list', 'htdocs/app');
    check($code === 0, 'Listing a folder failed.');
    $list = $listing($stdout);
    check($list['path'] === $home && $list['relativePath'] === 'htdocs/app', 'The listing names the wrong folder.');
    check(names($list) === ['escape', 'sub', 'tree', 'dangling', 'index.php', 'secret-link'], 'Unexpected listing: ' . implode(',', names($list)));
    check($run('list', 'htdocs/app/escape')[0] === 2, 'A linked folder outside the home was listed.');
    check($run('list', 'htdocs/../..')[0] === 2, 'A parent path was accepted.');
    check($run('list', '', '', '', 'unused')[0] === 0, 'The home itself could not be listed.');
    check(helper($script, [$app, 'list', ''])[0] === 0 && helper($script, ["$home/htdocs/../htdocs", 'list', ''])[0] === 2, 'A home that is not a real path was accepted.');

    // Reads stay inside the home and below the size limit.
    check($run('read', 'htdocs/app/index.php', '100') === [0, 'hello'], 'Reading a file failed.');
    check($run('read', 'htdocs/app/secret-link', '100')[0] === 2, 'A linked file outside the home was read.');
    check($run('read', 'htdocs/app/index.php', '2')[0] === 7, 'A file over the limit was read.');
    check($run('read', 'htdocs/app/sub', '100')[0] === 2, 'A folder was read as a file.');

    // Creating never goes through a link, dangling or not.
    check($run('new-file', 'htdocs/app', 'dangling')[0] === 2 && !file_exists("$outside/created"), 'A new file followed a dangling link.');
    check($run('new-folder', 'htdocs/app', 'dangling')[0] === 2 && !file_exists("$outside/created"), 'A new folder followed a dangling link.');
    check($run('new-file', 'htdocs/app', 'new.txt')[0] === 0 && is_file("$app/new.txt"), 'A new file was not created.');
    check($run('new-file', 'htdocs/app', 'new.txt')[0] === 2, 'An existing file was created again.');
    check($run('new-file', 'htdocs/app', '../x')[0] === 2 && $run('new-file', 'htdocs/app', '..')[0] === 2, 'A path was accepted as a name.');
    check($run('new-folder', 'htdocs/app', 'made')[0] === 0 && is_dir("$app/made"), 'A new folder was not created.');

    // Uploads and saves write the content they are given.
    check($run('upload', 'htdocs/app', 'up.bin', '')[0] === 0, 'An empty upload failed.');
    [$code] = helper($script, [$home, 'upload', 'htdocs/app', 'up.bin'], "\x00binary\xff");
    check($code === 0 && file_get_contents("$app/up.bin") === "\x00binary\xff", 'An upload did not write its content.');
    check(helper($script, [$home, 'upload', 'htdocs/app', 'sub'], 'x')[0] === 2, 'An upload replaced a folder.');
    check(helper($script, [$home, 'save-file', 'htdocs/app', 'missing.txt'], 'x')[0] === 2, 'Saving created a missing file.');
    [$code] = helper($script, [$home, 'save-file', 'htdocs/app', 'new.txt'], 'saved');
    check($code === 0 && file_get_contents("$app/new.txt") === 'saved', 'Saving did not write the file.');

    // Rename, duplicate and permissions.
    check($run('rename', 'htdocs/app', 'new.txt', 'renamed.txt')[0] === 0 && is_file("$app/renamed.txt"), 'Renaming failed.');
    check($run('rename', 'htdocs/app', 'renamed.txt', 'index.php')[0] === 2, 'Renaming replaced another file.');
    check($run('duplicate', 'htdocs/app', 'index.php')[0] === 0 && file_get_contents("$app/index-copy.php") === 'hello', 'Duplicating failed.');
    check($run('duplicate', 'htdocs/app', 'sub')[0] === 2, 'A folder was duplicated.');
    check($run('chmod', 'htdocs/app', 'index.php', '0600')[0] === 0, 'Changing permissions failed.');
    clearstatcache();
    check((fileperms("$app/index.php") & 0777) === 0600, 'Permissions were not changed.');
    check($run('chmod', 'htdocs/app', 'index.php', '999')[0] === 2, 'An invalid mode was accepted.');

    // Copying a folder copies the links inside it as links.
    [$code, $stdout] = $run('paste', 'htdocs/app/sub', 'htdocs/app/tree', 'copy');
    check($code === 0 && names($listing($stdout)) === ['tree'], 'Pasting a copy failed.');
    check(is_link("$app/sub/tree/link") && readlink("$app/sub/tree/link") === "$outside/secret", 'A link was not copied as a link.');
    check(file_get_contents("$app/sub/tree/file.txt") === 'tree file', 'A file was not copied.');
    check($run('paste', 'htdocs/app/tree', 'htdocs/app/tree', 'copy')[0] === 2, 'A folder was pasted into itself.');
    check($run('paste', 'htdocs/app/sub', 'htdocs/app/tree', 'copy')[0] === 2, 'A paste replaced an existing item.');
    check($run('paste', 'htdocs/app/sub', 'htdocs/app/renamed.txt', 'cut')[0] === 0 && is_file("$app/sub/renamed.txt") && !file_exists("$app/renamed.txt"), 'Cutting failed.');
    check($run('paste', 'htdocs/app/sub', 'htdocs/app/escape/secret', 'copy')[0] === 2, 'A paste read through a linked folder.');

    // Archives: tar.gz round trip, then archives that would escape.
    check($run('compress', 'htdocs/app', 'index.php', 'pack.tar.gz')[0] === 0 && is_file("$app/pack.tar.gz"), 'Compressing failed.');
    check($run('compress', 'htdocs/app', 'index.php', 'pack.exe')[0] === 2, 'An unknown archive type was accepted.');
    [$code, $stdout] = $run('extract', 'htdocs/app', 'pack.tar.gz', 'htdocs/app/out/deeper');
    check($code === 0 && file_get_contents("$app/out/deeper/index.php") === 'hello', 'Extracting failed.');
    check($run('extract', 'htdocs/app', 'pack.tar.gz', 'htdocs/app/escape/x')[0] === 2 && !file_exists("$outside/x"), 'Extracting went through a linked folder.');
    check($run('compress', 'htdocs/app', 'tree', 'links.tar.gz')[0] === 0, 'Compressing a folder with a link failed.');
    check($run('extract', 'htdocs/app', 'links.tar.gz', 'htdocs/app/unsafe')[0] === 6, 'An archive with a link was extracted.');

    // Deleting removes links, never what they point at.
    check($run('delete', 'htdocs/app', 'escape')[0] === 0 && !is_link("$app/escape") && is_file("$outside/secret"), 'Deleting a link was wrong.');
    check($run('delete', 'htdocs/app', 'tree')[0] === 0 && !file_exists("$app/tree") && is_file("$outside/secret"), 'Deleting a folder with a link was wrong.');
    check($run('delete', 'htdocs/app', 'gone')[0] === 2, 'Deleting a missing item was accepted.');
    check($run('unknown', 'htdocs/app', 'index.php')[0] === 2, 'An unknown action was accepted.');

    echo "File Manager helper tests passed.\n";
} finally {
    exec('rm -rf ' . escapeshellarg($scratch));
}
