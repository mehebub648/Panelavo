<?php
declare(strict_types=1);

// Exercise batched site-section request validation without CloudPanel.
$source = file_get_contents(__DIR__ . '/cloudpanel-bridge.php');
$start = strpos($source, 'const SITE_SECTIONS_READING_PROJECT_TREE');
$end = strpos($source, 'function siteSectionData(', $start);
if ($start === false || $end === false) throw new RuntimeException('Section helpers not found in the bridge.');
eval(substr($source, $start, $end - $start));

final class InvalidRequest extends RuntimeException {}
function invalidBrokerRequest(): never { throw new InvalidRequest('INVALID_REQUEST'); }
function check(bool $condition, string $message): void { if (!$condition) throw new RuntimeException($message); }
function rejected(array $input): bool
{
    try {
        requestedSiteSections($input);
        return false;
    } catch (InvalidRequest) {
        return true;
    }
}

check(requestedSiteSections(['section' => 'git']) === ['git'], 'Legacy single section is kept');
check(requestedSiteSections([]) === [''], 'Missing legacy section still reaches the default branch');
check(requestedSiteSections(['sections' => ['security', 'users']]) === ['security', 'users'], 'A batch keeps its order');
check(requestedSiteSections(['sections' => ['a', 'b', 'c', 'd']]) === ['a', 'b', 'c', 'd'], 'Four sections are allowed');
check(rejected(['sections' => []]), 'An empty batch is rejected');
check(rejected(['sections' => ['a', 'b', 'c', 'd', 'e']]), 'More than four sections are rejected');
check(rejected(['sections' => ['git', 'git']]), 'Duplicate sections are rejected');
check(rejected(['sections' => ['git'], 'section' => 'env']), 'Mixing section and sections is rejected');
check(rejected(['sections' => 'git']), 'A non-list batch is rejected');
check(rejected(['sections' => ['first' => 'git']]), 'An associative batch is rejected');
check(rejected(['sections' => ['../env']]), 'Malformed names are rejected');
check(rejected(['sections' => ['Git']]), 'Uppercase names are rejected');
check(rejected(['sections' => [1]]), 'Non-string names are rejected');
check(array_intersect(['security', 'users'], SITE_SECTIONS_READING_PROJECT_TREE) === [], 'Metadata sections skip the project ACL check');
check(array_intersect(['users', 'git'], SITE_SECTIONS_READING_PROJECT_TREE) !== [], 'A batch with a tree section keeps the project ACL check');

echo "Batched site-section validation tests passed.\n";
