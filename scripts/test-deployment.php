<?php
declare(strict_types=1);
// Run real pure broker functions without booting CloudPanel or executing mutations.
$source = file_get_contents(__DIR__ . '/cloudpanel-bridge.php');
function loadFunctions(string $startName, string $endName): void {
    global $source;
    $start = strpos($source, 'function ' . $startName . '(');
    $end = strpos($source, 'function ' . $endName . '(', $start);
    eval(substr($source, $start, $end - $start));
}
function respond(array $value): never { throw new RuntimeException($value['code'] ?? 'INVALID_REQUEST'); }
function invalidBrokerRequest(): never { throw new RuntimeException('INVALID_REQUEST'); }
function check(bool $condition, string $message): void { if (!$condition) throw new RuntimeException($message); }
loadFunctions('deploymentHttpSucceeded', 'deploymentEvent');
loadFunctions('envDriftForRunning', 'actionsSection');
final class Site {
    const TYPE_NODEJS = 'nodejs';
    const TYPE_STATIC = 'static';
    const TYPE_PHP = 'php';
    const TYPE_PYTHON = 'python';
    public string $type = 'reverse-proxy';
    public function getType(): string { return $this->type; }
}
$site = new Site();
function dotenvOperationEnv(Site $site, string $root): array { return []; }
loadFunctions('nodeProcessName', 'resolveOperationStep');
loadFunctions('resolveOperationStep', 'resolveDeploymentPlan');
loadFunctions('resolveDeploymentPlan', 'executeOperationSteps');
loadFunctions('resolveCustomDeployment', 'deploymentHealthStep');
foreach ([200, 204, 301, 399] as $status) check(deploymentHttpSucceeded('HTTP ' . $status), 'Accept successful/redirect responses');
foreach ([0, 100, 400, 401, 404, 500, 503] as $status) check(!deploymentHttpSucceeded('HTTP ' . $status), 'Reject error and missing responses');
check(redactDeploymentText('https://user:sec@ret@git.test/repo Bearer abc123') === 'https://[redacted]@git.test/repo Bearer [redacted]', 'Remote URL and bearer credentials are redacted');
$row = ['Service' => 'app', 'State' => 'running', 'Health' => 'healthy'];
check(composeDeploymentReady(json_encode([$row]), ['app'], [], 'app'), 'Healthy service');
check(!composeDeploymentReady(json_encode([$row + ['unused' => true]]), ['app', 'db'], [], 'app'), 'Missing service blocks');
foreach (['starting', 'unhealthy'] as $health) check(!composeDeploymentReady(json_encode([array_replace($row, ['Health' => $health])]), ['app'], [], 'app'), 'Wait for health');
check(!composeDeploymentReady(json_encode([array_replace($row, ['State' => 'exited'])]), ['app'], [], 'app'), 'Stopped app blocks');
check(composeDeploymentReady(json_encode($row), ['app'], [], 'app'), 'Compose JSON-lines output');
$dotenv = ['PORT' => '127.0.0.1:31000', 'APP_MODE' => 'production'];
$resolved = ['APP_MODE' => 'production'];
check(envDriftForRunning($resolved, [['APP_MODE' => 'production']]) === [['key' => 'APP_MODE', 'status' => 'match']], 'Interpolation-only PORT is not expected inside the container');
check(envDriftForRunning($resolved, [['APP_MODE' => 'development']])[0]['status'] === 'differs', 'Real environment change remains visible');
$state = ['path' => '/app', 'tools' => ['python' => ['available' => true]], 'packageManager' => null, 'pythonManager' => ['id' => 'pip', 'available' => true], 'venvPython' => null, 'hasPythonVenv' => false, 'scripts' => [], 'hasRequirements' => true];
$steps = resolveCustomDeployment($site, $state, [['command' => 'python-create-venv'], ['command' => 'python-install']]);
check($steps[1]['args'][0] === '/app/.venv/bin/python', 'Later install uses environment created by the first step');
try { resolveCustomDeployment($site, $state, [['command' => 'python-install']]); throw new LogicException('Missing environment accepted'); } catch (RuntimeException $error) { check($error->getMessage() === 'ACTION_UNAVAILABLE', 'Missing prerequisite blocks'); }
$pm2 = ['path' => '/app', 'scripts' => [], 'tools' => ['pm2' => ['available' => true], 'npm' => ['available' => true]], 'packageManager' => ['id' => 'npm'], 'pythonManager' => null, 'ecosystemFile' => null, 'hasStartScript' => true, 'processName' => 'app', 'pm2ProcessNames' => ['app']];
check(resolveOperationStep($site, $pm2, 'pm2-start', [])['args'] === ['pm2', 'restart', 'app', '--update-env'], 'A second deployment restarts the existing application instead of creating a duplicate');
$old = 'site-21000.203.0.113.9.sslip.io';
$new = 'site-21007.198.51.100.7.sslip.io';
check([nodeProcessName($new, []), nodeProcessName($new, [$old, $old, 'worker']), nodeProcessName($new, [$old, $new]), nodeProcessName($new, ['worker'])] === [$new, $old, $new, $new], 'A website that moved keeps the PM2 name it was started under');
$labels = static fn(array $steps): array => array_column($steps, 'label');
$plan = ['tools' => ['npm' => ['available' => true], 'pm2' => ['available' => true], 'curl' => ['available' => true]], 'packageManager' => ['id' => 'npm', 'available' => true], 'hasPackageJson' => true, 'hasPackageLock' => true, 'hasBuildScript' => true, 'scripts' => [['name' => 'build', 'command' => 'next build']], 'expectedPort' => 31000, 'domain' => 'app.example.com'] + $pm2;
$site->type = Site::TYPE_NODEJS;
check($labels(resolveDeploymentPlan($site, $plan, 'node')) === ['Install dependencies', 'Build application', 'Start or reload process', 'Persist process state', 'Verify application port'], 'The Node.js plan resolves every step');
$site->type = Site::TYPE_STATIC;
check($labels(resolveDeploymentPlan($site, $plan, 'static-build')) === ['Install dependencies', 'Build static assets'], 'The static build plan resolves every step');
$site->type = Site::TYPE_PYTHON;
check($labels(resolveDeploymentPlan($site, ['hasManagePy' => false, 'hasEcosystem' => false] + $state, 'python')) === ['Create virtual environment', 'Sync Python dependencies'], 'The Python plan resolves every step');
$manageStart = strpos($source, 'function manageDeployment(');
$manageEnd = strpos($source, 'function parseGitRemoteBranches(', $manageStart);
$manage = substr($source, $manageStart, $manageEnd - $manageStart);
$backupPosition = strpos($manage, '$backup = createBackup(');
$sourcePosition = strpos($manage, '$source = updateDeploymentSource(');
check($backupPosition !== false && $sourcePosition !== false && $backupPosition < $sourcePosition, 'Recovery backup must complete before source mutation');
check(str_contains($manage, "'databases' => siteDatabaseNames(\$site)"), 'Recovery backup includes every existing database');
check(str_contains($manage, "'prune' => false"), 'Deployment recovery snapshot is retained');
check(str_contains($manage, "'healthGate' => 'required'"), 'Deployment result declares its health gate');
check(str_contains($manage, "'restoreMode' => 'manual'"), 'Deployment result does not imply automatic rollback');
echo "Deployment health, Compose readiness, environment, and sequence tests passed.\n";
