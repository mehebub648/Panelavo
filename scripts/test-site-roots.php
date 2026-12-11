<?php
declare(strict_types=1);

// Exercise the real containment functions without CloudPanel or privileged work.
$source = file_get_contents(__DIR__ . '/cloudpanel-bridge.php');
$start = strpos($source, 'function validatedSiteRootPath(');
$end = strpos($source, 'function applyDomainConfig(', $start);
eval(substr($source, $start, $end - $start));

final class RootValidationFailure extends RuntimeException {
    public function __construct(public readonly array $result) { parent::__construct($result['code']); }
}
function respond(array $result): never { throw new RootValidationFailure($result); }
function check(bool $condition, string $message): void { if (!$condition) throw new RuntimeException($message); }

$temporary = sys_get_temp_dir() . '/panelavo-site-roots-' . bin2hex(random_bytes(8));
mkdir($temporary, 0700);
$temporary = realpath($temporary);
$base = $temporary . '/htdocs';
mkdir($base . '/releases/v1/public', 0700, true);
mkdir($temporary . '/private/public', 0700, true);
mkdir($temporary . '/htdocs-other', 0700);
try {
    check(symlink($base . '/releases/v1', $base . '/current'), 'Create contained release symlink');
    check(symlink($temporary . '/private', $base . '/outside'), 'Create out-of-boundary symlink');
    check(symlink($temporary . '/missing', $base . '/dangling'), 'Create dangling symlink');
    check(validatedSiteRootPath($base, 'current', 'application') === $base . '/releases/v1', 'Application root resolves inside htdocs');
    check(validatedSiteRootPath($base, 'current/public', 'serving') === $base . '/releases/v1/public', 'Serving root resolves inside htdocs');
    check(pathIsContained($base . '/current/new/file', $base), 'New descendants of a contained symlink are allowed');
    check(!pathIsContained($temporary . '/htdocs-other', $base), 'A sibling with a matching prefix is outside');
    foreach (['application', 'serving'] as $kind) {
        foreach (['outside/public' => $temporary . '/private/public', 'outside/new/file' => $temporary . '/private/new/file', 'dangling' => null] as $relative => $resolved) {
            try {
                validatedSiteRootPath($base, $relative, $kind);
                throw new LogicException('An unsafe root was accepted');
            } catch (RootValidationFailure $error) {
                check($error->result === [
                    'ok' => false,
                    'code' => 'SITE_PATH_INVALID',
                    'data' => ['kind' => $kind, 'requested' => $base . '/' . $relative, 'resolved' => $resolved, 'boundary' => $base],
                ], 'Rejection includes the exact root, resolved target and boundary');
            }
        }
    }
} finally {
    foreach (['current', 'outside', 'dangling'] as $link) if (is_link($base . '/' . $link)) unlink($base . '/' . $link);
    foreach ([$base . '/releases/v1/public', $base . '/releases/v1', $base . '/releases', $base, $temporary . '/private/public', $temporary . '/private', $temporary . '/htdocs-other', $temporary] as $directory) rmdir($directory);
}
echo "Site root containment and diagnostic tests passed.\n";
