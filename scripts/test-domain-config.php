<?php
// Exercise only the pure template transformer; never boot the root broker.
$source = file_get_contents(__DIR__ . '/cloudpanel-bridge.php');
$start = strpos($source, 'function applyDomainConfig(');
$end = strpos($source, '// Latest nvm-managed', $start);
eval(substr($source, $start, $end - $start));
function check(bool $condition, string $message): void {
    if (!$condition) throw new RuntimeException($message);
}
$template = "server {\n  server_name system.example.com;\n}\n";
$aliases = ['example.com', 'www.example.com'];
$enabled = applyDomainConfig($template, $aliases, 'none', 'system.example.com', '', ['example.com' => 'www']);
check(str_contains($enabled, 'if ($host = "example.com")'), 'Only the bare host must redirect');
check(str_contains($enabled, 'return 301 https://www.example.com$request_uri;'), 'Preserve path and query');
check(str_contains($enabled, 'acme-challenge/'), 'Exempt ACME requests');
check(!str_contains($enabled, 'if ($host = "www.example.com")'), 'Do not redirect www to itself');
check(applyDomainConfig($enabled, $aliases, 'none', 'system.example.com', '', ['example.com' => 'www']) === $enabled, 'Repeated application must be idempotent');
$disabled = applyDomainConfig($enabled, $aliases, 'none', 'system.example.com', '');
check(!str_contains($disabled, 'panel_www_redirect'), 'Disabling must remove redirect rules');
check(str_contains($disabled, 'example.com www.example.com;'), 'Both aliases must remain hosted');
$apex = applyDomainConfig($enabled, $aliases, 'none', 'system.example.com', '', ['example.com' => 'apex']);
check(str_contains($apex, 'if ($host = "www.example.com")'), 'The www host must redirect when apex is preferred');
check(str_contains($apex, 'return 301 https://example.com$request_uri;'), 'The apex redirect must preserve path and query');
$both = applyDomainConfig($apex, $aliases, 'none', 'system.example.com', '', ['example.com' => 'both']);
check(!str_contains($both, 'panel_www_redirect'), 'Keeping both addresses must remove canonical redirect rules');
$blocked = applyDomainConfig($enabled, $aliases, 'error', 'system.example.com', '', ['example.com' => 'www']);
check(str_contains($blocked, 'return 403;') && str_contains($blocked, 'return 301'), 'System-domain policy must coexist');
$cloudPanel = "server {\n  listen 80;\n  listen 443 ssl;\n  server_name system.example.com;\n  if (\$scheme != \"https\") {\n    rewrite ^ https://\$host\$request_uri permanent;\n  }\n}\nserver {\n  listen 8080;\n  server_name system.example.com;\n}\n";
$forced = applyDomainConfig($cloudPanel, $aliases, 'redirect', 'system.example.com', 'example.com', ['example.com' => 'apex']);
check(substr_count($forced, 'return 301 https://$host$request_uri;') === 1, 'Only the TLS block that forces HTTPS gets the one-hop HTTPS rule');
$www = strpos($forced, 'return 301 https://example.com$request_uri;');
$system = strpos($forced, 'panel_block = "1"');
$https = strpos($forced, '#panel:https:start');
check($www !== false && $system !== false && $https !== false && $www < $https && $system < $https, 'Host redirects must answer before the generic HTTPS redirect');
check($https < strpos($forced, 'rewrite ^ https://'), 'The one-hop rule must precede the query-duplicating CloudPanel rewrite');
check(applyDomainConfig($forced, $aliases, 'redirect', 'system.example.com', 'example.com', ['example.com' => 'apex']) === $forced, 'HTTPS rule must be idempotent');
check(!str_contains(applyDomainConfig($template, $aliases, 'none', 'system.example.com', ''), 'panel:https'), 'Templates that do not force HTTPS stay untouched');
echo "Domain configuration tests passed.\n";
