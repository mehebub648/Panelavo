<?php

declare(strict_types=1);

// Checks of the parts that need no server. `--self-test-site-move` runs them
// in CI and before setup.sh installs this code; scripts/test-site-move.php
// copies a real folder and database between two accounts.

function moveExpect(string $what, mixed $expected, mixed $actual): void
{
    if ($expected === $actual) return;
    fwrite(STDERR, 'site-move self-test failed: ' . $what . "\nexpected " . json_encode($expected) . "\nreceived " . json_encode($actual) . "\n");
    exit(1);
}

function moveExpectRefused(string $what, callable $action): void
{
    try {
        $action();
    } catch (MoveProblem) {
        return;
    }
    moveExpect($what, 'refused', 'accepted');
}

/** A complete manifest as an old server sends it. */
function moveTestManifest(): array
{
    $vhost = "server {\n  listen 80;\n  listen 443 quic;\n  listen 443 ssl;\n  listen [::]:443 ssl;\n  http2 on;\n  ssl_certificate_key /etc/nginx/ssl-certificates/shop.example.com.key;\n  ssl_certificate /etc/nginx/ssl-certificates/shop.example.com.crt;\n"
        . "  server_name shop.example.com www.shop.example.com;\n  root /home/shop/htdocs/shop.example.com;\n  access_log /home/shop/logs/nginx/access.log main;\n  if (\$scheme != \"https\") { return 301 https://\$host\$request_uri; }\n"
        . "  location / { proxy_pass http://127.0.0.1:3005; }\n}\nserver {\n  listen 8080;\n  server_name shop.example.com;\n  location ~ \\.php\$ { include fastcgi_params; fastcgi_pass 127.0.0.1:19005; }\n}\n";
    return [
        'version' => PANELAVO_MOVE_VERSION,
        'host' => ['os' => 'ubuntu', 'osVersion' => '24.04', 'osName' => "Ubuntu\n24.04", 'architecture' => 'x86_64', 'glibc' => '2.39', 'timezone' => 'UTC', 'php' => ['8.3' => ['curl', 'zend opcache']], 'packages' => ['nginx', 'libc6']],
        'members' => [[
            'site' => [
                'domain' => 'shop.example.com', 'user' => 'shop', 'type' => 'nodejs', 'root' => 'shop.example.com/public', 'template' => "server {\n  listen 80;\n  {{ssl_certificate}}\n  server_name shop.example.com;\n}\n", 'rendered' => $vhost,
                'application' => 'Nodejs', 'reverseProxyUrl' => null, 'cloudflareOnly' => false, 'pageSpeed' => false, 'varnish' => false, 'pageSpeedSettings' => null, 'sshKeys' => null, 'php' => null,
                'node' => ['version' => '22', 'port' => 3005], 'python' => null, 'certificates' => [], 'basicAuth' => null, 'blockedIps' => ['203.0.113.7'], 'blockedBots' => ['SemrushBot'],
                'cron' => [['minute' => '*/5', 'hour' => '*', 'day' => '*', 'month' => '*', 'weekday' => '*', 'command' => 'php /home/shop/run.php']], 'sshUsers' => [],
            ],
            'accounts' => [['name' => 'shop', 'uid' => 1005, 'gid' => 1006, 'gecos' => '', 'home' => '/home/shop', 'kind' => 'main', 'hash' => '$y$j9T$abcdefgh$ijklmnopqrstuvwxyz', 'crontab' => null]],
            'applicationRoot' => 'shop.example.com', 'socketGrant' => false, 'subUid' => ['start' => 231072], 'subGid' => ['start' => 231072],
            'runtime' => ['linger' => true, 'docker' => null, 'userUnits' => [], 'pm2' => ['home' => '/home/shop/.pm2', 'apps' => [['name' => 'shop', 'online' => true]]], 'services' => [], 'manual' => [], 'ports' => [['port' => 3005, 'protocol' => 'tcp', 'public' => false]]],
            'cronFiles' => ['shop-report' => "# report\nMAILTO=\"\"\n0 3 * * * shop /home/shop/report.sh\n"],
        ]],
        'spaces' => [['member' => 0, 'account' => 0, 'home' => '/home/shop', 'scan' => ['files' => 10, 'size' => 1000, 'bytes' => 4096, 'exclude' => []], 'mounts' => ['skip' => []]]],
        'databases' => [['name' => 'shop_db', 'member' => 0, 'charset' => 'utf8mb4', 'collation' => 'utf8mb4_unicode_ci', 'version' => '8.4.13', 'tables' => 3, 'bytes' => 100, 'users' => [['name' => 'shop', 'permissions' => 'rw', 'password' => 'a b\'c']], 'gateway' => null]],
        'databaseAccounts' => [['user' => 'shop', 'host' => '%', 'plugin' => 'caching_sha2_password', 'secret' => '244124', 'grants' => ['shop_db' => ['SELECT']]]],
        'panelUsers' => [], 'redis' => ['3' => 12], 'blockers' => [], 'notices' => [['code' => 'dns', 'message' => "Two\nlines", 'ask' => true]],
    ];
}

function moveSelfTest(): never
{
    if (!class_exists('App\Entity\Site')) {
        $stub = new class {
            const TYPE_PHP = 'php';
            const TYPE_NODEJS = 'nodejs';
            const TYPE_STATIC = 'static';
            const TYPE_PYTHON = 'python';
            const TYPE_REVERSE_PROXY = 'reverse-proxy';
        };
        class_alias($stub::class, 'App\Entity\Site');
    }

    // The manifest: a good one passes unchanged, a hostile value never does.
    $manifest = moveTestManifest();
    $checked = moveCheckManifest($manifest);
    $member = $checked['members'][0];
    moveExpect('website names', ['shop.example.com', 'www.shop.example.com'], $member['names']);
    moveExpect('public servers', [['listen' => ['80', '443 quic', '443 ssl', '[::]:443 ssl'], 'names' => ['shop.example.com', 'www.shop.example.com'], 'tls' => true]], $member['servers']);
    moveExpect('website folder', ['shop.example.com/public', 'shop.example.com'], [$member['site']['root'], $member['applicationRoot']]);
    moveExpect('cron file', ['shop-report' => [['set', 'MAILTO=""'], ['job', '0 3 * * *', '/home/shop/report.sh']]], $member['cronFiles']);
    moveExpect('Redis databases', [3 => 12], $checked['redis']);
    moveExpect('notes have one line', 'Two lines', $checked['notices'][0]['message']);
    moveExpect('host facts have no control characters', 'Ubuntu24.04', $checked['host']['osName']);
    moveExpect('container ids', true, $member['containerIds']);
    $hostile = [
        'another version' => ['version', 2],
        'a website address with a path' => ['members.0.site.domain', '../../etc/passwd'],
        'an account that is a path' => ['members.0.accounts.0.name', '../root'],
        'the account root' => ['members.0.accounts.0.uid', 0],
        'a system account' => ['members.0.accounts.0.gid', 33],
        'another main account' => ['members.0.site.user', 'www-data'],
        'an account name with a colon' => ['members.0.accounts.0.gecos', 'x:0:0'],
        'a website folder outside htdocs' => ['members.0.site.root', '../../../etc'],
        'an application folder outside htdocs' => ['members.0.applicationRoot', 'a/../..'],
        'a proxy address with a quote' => ['members.0.site.reverseProxyUrl', 'http://127.0.0.1:1/";}'],
        'an unfinished configuration' => ['members.0.site.rendered', 'server { listen 80;'],
        'a cron file of another user' => ['members.0.cronFiles.shop-report', "* * * * * root id\n"],
        'a cron file name with a dot' => ['members.0.cronFiles', ['../x' => '']],
        'a cron job with a line break' => ['members.0.site.cron.0.command', "true\n* * * * * root id"],
        'the folder of another account' => ['spaces.0.home', '/home/other'],
        'a folder without a website' => ['spaces.0.member', 4],
        'a left out folder above home' => ['spaces.0.mounts.skip', ['../other']],
        'the server\'s own database' => ['databases.0.name', 'mysql'],
        'a database name with a backtick' => ['databases.0.name', 'a`b'],
        'rights on another database' => ['databaseAccounts.0.grants', ['other' => ['SELECT']]],
        'an unknown right' => ['databaseAccounts.0.grants', ['shop_db' => ['SUPER']]],
        'a secret that is SQL' => ['databaseAccounts.0.secret', "'; DROP"],
        'a service name with a slash' => ['members.0.runtime.services', [['name' => '../x.service']]],
        'a PM2 folder outside home' => ['members.0.runtime.pm2.home', '/root/.pm2'],
        'a list that is a map' => ['members', ['a' => $manifest['members'][0]]],
        'a PHP limit with a second pool' => ['members.0.site.php', ['pool' => ['pm.max_requests' => "500\n[x]\nuser = clp"]]],
        'an unknown PHP limit' => ['members.0.site.php', ['pool' => ['user' => 'clp']]],
        'a cron schedule with a form feed' => ['members.0.cronFiles.shop-report', "*\f* * * * shop root id\n"],
        'a cron job with a vertical tab' => ['members.0.site.cron.0.command', "true\v* * * * * root id"],
        'a cron field with a blank' => ['members.0.site.cron.0.minute', '* *'],
    ];
    foreach ($hostile as $what => [$path, $value]) {
        $copy = $manifest;
        $place = &$copy;
        foreach (explode('.', $path) as $key) $place = &$place[$key];
        $place = $value;
        unset($place);
        moveExpectRefused($what, static fn() => moveCheckManifest($copy));
    }
    moveExpect('a schedule keeps single blanks', [['job', '0 3 * * *', 'run  it']], moveCheckCronFiles(['a' => "0  3\t* * *\tshop   run  it\n"], 'shop')['a']);

    // The web server configuration.
    $context = ['home' => '/home/shop', 'domain' => 'shop.example.com', 'ports' => [3005, 19005]];
    moveExpect('a usual configuration has no findings', [[], []], moveVhostFindings(moveNginxParse($manifest['members'][0]['site']['rendered']), $context));
    foreach ([
        'location / { alias /etc/; }' => 'uses the folder /etc/', 'include /root/x.conf;' => 'loads /root/x.conf', 'location / { proxy_pass http://unix:/run/x.sock; }' => 'connects to http://unix:/run/x.sock',
        'root /home/shop/../other;' => 'uses the folder /home/shop/../other', 'listen 25;' => 'listens on 25', 'location / { content_by_lua_block { x; } }' => 'uses "content_by_lua_block"',
        'listen 127.0.0.1:8080;' => 'listens on 127.0.0.1:8080', 'listen 80 ssl;' => 'listens on 80 ssl', 'listen 443 ssl proxy_protocol;' => 'listens on 443 ssl proxy_protocol', 'listen 443 ssl default_server;' => 'listens on 443 ssl default_server',
        'disable_symlinks off;' => 'uses "disable_symlinks"', 'root /home/shop/$arg_x;' => 'uses the folder /home/shop/$arg_x', 'alias $x;' => 'uses the folder $x', 'access_log /home/shop/$host;' => 'uses the folder /home/shop/$host',
        'pagespeed LoadFromFile "https://x" "/etc/";' => 'uses the folder /etc/', 'modsecurity_rules_file /x;' => 'uses "modsecurity_rules_file"',
    ] as $line => $finding) moveExpect('nginx: ' . $line, [$finding], moveVhostFindings(moveNginxParse('server { listen 80; ' . $line . ' }'), $context)[0]);
    foreach (['try_files $uri $uri/ /index.php?$args;' => 0, 'try_files /$arg_x =404;' => 1, 'rewrite ^ /index.php last;' => 0, 'rewrite ^ https://$host$request_uri permanent;' => 0, 'rewrite ^(.*)$ $1/$arg_x permanent;' => 0, 'rewrite ^ /$request_uri;' => 1, 'rewrite ^/(.*)$ /x/$1?$args;' => 0, 'alias /home/shop/$1;' => 1, 'include /home/shop/a.conf;' => 1] as $line => $count) {
        moveExpect('nginx asks: ' . $line, [[], $count], (static fn(array $found): array => [$found[0], count($found[1])])(moveVhostFindings(moveNginxParse('server { listen 80; ' . $line . ' }'), $context)));
    }
    moveExpect('folders for unfinished uploads are left out', "a;\nclient_max_body_size 1m; proxy_temp_path /x;\n", moveNginxFolders("a;\n  client_body_temp_path /dev/shm/x 1 2;\nclient_max_body_size 1m; proxy_temp_path /x;\n", 'a.b'));
    $cache = moveNginxFolders("fastcgi_cache_path /home/shop/cache levels=1:2 keys_zone=shop:9m;\nserver { listen 80; }\n", 'a.b');
    moveExpect('a cache moves to a folder of Nginx', [1, [[], []]], [preg_match('#^fastcgi_cache_path /var/cache/nginx/[0-9a-f]{16} levels=1:2 keys_zone=shop:9m;\n#', $cache), moveVhostFindings(moveNginxParse($cache), $context)]);
    foreach (['proxy_cache_path /home/shop/cache keys_zone=x:1m;' => 'keeps a cache in /home/shop/cache, which Nginx would create as root', 'proxy_cache_path /var/cache/nginx/.. keys_zone=x:1m;' => 'keeps a cache in /var/cache/nginx/.., which Nginx would create as root',
        'geo $g { ranges; include /home/shop/geo.txt; }' => 'loads /home/shop/geo.txt in its "geo"', 'map $uri $m { "include" /etc/shadow; }' => 'loads /etc/shadow in its "map"', 'geo $HTTP_x_block { default 1; }' => 'gives $http_x_block another meaning for all websites'] as $text => $finding) {
        moveExpect('nginx, beside a server: ' . $text, [[$finding], []], moveVhostFindings(moveNginxParse($text), $context));
    }
    // Nginx ends a word at a blank or ";", whatever stands around it.
    foreach (['default_type ${a; access_log /etc/cron.d/x p; set $b c};', "default_type a\x0c#; access_log /etc/cron.d/x;", 'default_type "a"b; access_log /etc/cron.d/x;', 'default_type a${b c};'] as $text) moveExpectRefused('nginx: ' . $text, static fn() => moveNginxParse($text));
    foreach (['default_type ${a}#; access_log /etc/cron.d/x;', 'default_type ${a}"; access_log /etc/cron.d/x; set $b c";', 'default_type a\\ "; access_log /etc/cron.d/x; set $b c";', "default_type a\\;#; access_log /etc/cron.d/x;\nset \$b c;", 'set $b c}; access_log /etc/cron.d/x;', "# a\rb; {\naccess_log /etc/cron.d/x;"] as $text) {
        moveExpect('nginx: ' . $text, ['uses the folder /etc/cron.d/x'], moveVhostFindings(moveNginxParse('server { listen 80; ' . $text . ' }'), $context)[0]);
    }
    moveExpect('nginx: words', [['a', ['b"c', "d\te", '\\.php$', '${x}y', '{{port}}z', ')'], null], ['{{own}}', [], null]], moveNginxParse("a b\\\"c d\\te \\.php$ \${x}y {{port}}z \")\"; {{own}}\n"));
    // Where requests go.
    foreach (['HTTP://127.0.0.1:3005' => 0, 'http://LOCALHOST:3005/x' => 0, 'http://api' => 0, 'https://api.example.com/v1' => 0, 'http://8.8.8.8:8080' => 0, 'HTTP://127.0.0.1:8443' => 1, 'http://127.1:3005' => 1, 'http://[::ffff:127.0.0.1]:3005' => 1, 'http://localtest.me:17001' => 1, 'http://api:81' => 1, 'http://127.0.0.1:3005$request_uri' => 0, 'http://127.0.0.1:3005$other' => 1, 'http://127.0.0.1:$port' => 1, 'http://10.0.0.5' => 1, 'http://{{x}}' => 1] as $target => $count) {
        moveExpect('nginx asks where to: ' . $target, [[], $count], (static fn(array $found): array => [$found[0], count($found[1])])(moveVhostFindings(moveNginxParse('upstream api { server 127.0.0.1:3005; } server { listen 80; location / { proxy_pass "' . $target . '"; } }'), $context)));
    }
    foreach (['HTTP://unix:/run/x.sock:/', 'UNIX:/run/x.sock'] as $target) moveExpect('nginx: ' . $target, ['connects to ' . $target], moveVhostFindings(moveNginxParse('server { listen 80; proxy_pass ' . $target . '; }'), $context)[0]);
    moveExpect('nginx: PHP of another website', 1, count(moveVhostFindings(moveNginxParse('server { listen 80; fastcgi_pass a.example.com:17001; }'), $context)[1]));
    // Names that count for all websites of a server.
    $upgrade = 'map $http_upgrade $connection_upgrade { default upgrade; \'\' close; }';
    $shared = moveSharedNames(moveNginxParse($upgrade . ' map $host $backend { default a; } upstream App { server 127.0.0.1:1; }'));
    moveExpect('the same map twice', ['variables' => [], 'groups' => [], 'patterns' => []], moveSharedConflicts($shared, ['a.conf' => str_replace(' {', "  {\n", $upgrade) . ' server { proxy_set_header Connection $connection_upgrade; }']));
    moveExpect('another map, and a use of the name', ['variables' => ['connection_upgrade' => 'a.conf', 'backend' => 'b.conf'], 'groups' => ['app' => 'b.conf'], 'patterns' => []], moveSharedConflicts($shared, ['a.conf' => str_replace('close', "''", $upgrade), 'b.conf' => 'server { set $x ${BACKEND}; proxy_pass http://app/x; }']));
    $named = moveNginxParse('server { listen 80; location ~ ^/(?<args>x)(?P<Backend>y)(?<=z)$ { auth_request_set $http_x_y z; } }');
    moveExpect('names in patterns', [['gives $args another meaning for all websites', 'gives $http_x_y another meaning for all websites'], []], moveVhostFindings($named, $context));
    moveExpect('a pattern that takes a variable away', ['variables' => [], 'groups' => [], 'patterns' => ['backend' => 'a.conf']], moveSharedConflicts(moveSharedNames($named), ['a.conf' => 'map $host $backend { default a; }', 'b.conf' => 'server { listen 80; }']));
    // The generated address of a website changes with its server.
    [$was, $is] = ['site-21000.11.22.33.10.sslip.io', 'site-21007.11.22.33.20.sslip.io'];
    $block = '  if ($host = "' . $was . '") { set $panel_block "1"; }';
    moveExpect('a generated address changes', "server {\n  server_name $is shop.org www.shop.org $was; #panel:orig=$is\n$block\n" . str_replace($was, $is, $block) . "\n  fastcgi_param X \$server_name;\n}\nserver {\n  server_name www.$was;\n}\nserver { listen 80; server_name $is $was; root /x; }\nserver {\n  server_name $is $was; #panel:orig=$is\n}",
        moveRenameDomain("server {\n  server_name $was shop.org www.shop.org; #panel:orig=$was\n$block\n  fastcgi_param X \$server_name;\n}\nserver {\n  server_name www.$was;\n}\nserver { listen 80; server_name $was; root /x; }\nserver {\n  server_name $was;\n}", $was, $is));
    moveExpect('the old address as one of several', "server_name $is shop.org $was; #panel:orig=$is\n", moveRenameDomain("server_name $was shop.org $was; #panel:orig=$was\n", $was, $is));
    if (function_exists('applyDomainConfig')) {
        // The next change of the domains must give the same names again.
        $template = moveRenameDomain(applyDomainConfig("server {\n  listen 80;\n  server_name $was;\n}", ['shop.org'], 'redirect', $was, 'shop.org'), $was, $is);
        $again = applyDomainConfig($template, ['shop.org', $was], 'redirect', $is, 'shop.org');
        moveExpect('names after the next change of the domains', [[$is, 'shop.org', $was], 1, 1], [moveNginxParse($again)[0][2][1][1], substr_count($again, 'set $panel_block "1"'), substr_count($again, '#panel:orig=' . $is)]);
    }
    $ports = [21000 => 21050, 21001 => 21051];
    foreach (['PORT=21000' => 'PORT=21050', '"127.0.0.1:21000:3000"' => '"127.0.0.1:21050:3000"', '${PORT:-21000}' => '${PORT:-21050}', '${PORT-21001}' => '${PORT-21051}', 'next start -p21000' => 'next start -p21050', '-p21000' => '-p21050', '--port=21001 --port 21000' => '--port=21051 --port 21050', '21000/tcp' => '21050/tcp', 'http://127.0.0.1:21000/21000x' => 'http://127.0.0.1:21050/21000x'] as $text => $wanted) {
        moveExpect('a port in ' . $text, $wanted, movePorts((string) $text, $ports));
    }
    foreach (['DB_DATABASE=site-21000', 'postgres://site-21000:x@db/app_21000', 'site-21000-data:', 'PASS=ab21000cd', 'site-21000.1.2.3.4.sslip.io', '121000', '21000.5', '1.21000', 'x_21000', '21000_x'] as $text) moveExpect('no port in ' . $text, $text, movePorts($text, $ports));
    moveExpect('ports of a program', 'http://LOCALHOST:22/ http://0.0.0.0:22$request_uri 10.0.0.0:21 127.0.0.1:210 127.0.0.1:33', moveLoopbackPorts('http://LOCALHOST:21/ http://0.0.0.0:21$request_uri 10.0.0.0:21 127.0.0.1:210 127.0.0.1:22', [21 => 22, 22 => 33]));
    moveExpect('a variable gets its own name', 'map $host $backend_1f { } proxy_pass http://${backend_1f}/$backends;', moveRenameVariables('map $host $backend { } proxy_pass http://${backend}/$backends;', ['backend'], '1f'));
    moveExpect('names of every server', ['a.example.com', 'b.example.com'], moveServerNames(moveNginxParse('server { listen 80; server_name a.example.com; } server { listen 8080; server_name B.example.com.; }')));
    moveExpect('nginx: another program', ['sends requests to http://127.0.0.1:8443, which is not part of the website'], moveVhostFindings(moveNginxParse('server { listen 80; location / { proxy_pass http://127.0.0.1:8443; } }'), $context)[1]);
    moveExpect('nginx: quotes, braces and comments', [['server', [], [['add_header', ['A', 'x; } "y'], null], ['location', ['~', '^/a{2}#b$'], [['return', ['200', '${a}b'], null]]]]]],
        moveNginxParse("server { # } ;\n add_header A 'x; } \"y'; location ~ \"^/a{2}#b$\" { return 200 \${a}b; } }"));
    foreach (['server {', '}', 'a "b;'] as $broken) moveExpectRefused('nginx: ' . $broken, static fn() => moveNginxParse($broken));
    if (function_exists('openssl_x509_parse')) {
        $forward = moveNginxParse(moveForwardVhost(['domain' => 'shop.example.com', 'root' => 'shop.example.com', 'accounts' => [['name' => 'shop']], 'servers' => $member['servers']], '203.0.113.9', 'abcdef0123456789', '/etc/nginx/panelavo-moves/a.pem'));
        moveExpect('the forwarding configuration is well formed', ['map', 'server'], array_column($forward, 0));
        $certificate = static function (string $name): string {
            $key = openssl_pkey_new(['private_key_bits' => 2048]);
            openssl_x509_export(openssl_csr_sign(openssl_csr_new(['commonName' => $name], $key), null, $key, 2), $pem);
            return $pem;
        };
        $both = $certificate('*.example.com');
        $one = $certificate('www.example.com');
        $none = $certificate('site-1.5.6.7.8.sslip.io');
        $names = ['shop.example.com', 'www.example.com'];
        $shop = ['domain' => 'shop.example.com', 'root' => '', 'accounts' => [['name' => 'shop']], 'servers' => [['listen' => ['443 ssl'], 'names' => $names, 'tls' => true]]];
        $issuer = openssl_pkey_new(['private_key_bits' => 2048]);
        openssl_x509_export(openssl_csr_sign(openssl_csr_new(['commonName' => 'Private issuer'], $issuer), null, $issuer, 2), $root);
        $private = openssl_pkey_new(['private_key_bits' => 2048]);
        openssl_x509_export(openssl_csr_sign(openssl_csr_new(['commonName' => '*.example.com'], $private), $root, $issuer, 2), $issued);
        $trust = tmpfile();
        fwrite($trust, $both . $one . $none . $issued);
        fflush($trust);
        $checks = static function (string $pem, string $name) use ($shop, $trust): array {
            preg_match_all('/proxy_ssl_(?:name|verify) ([^;]+);/', moveForwardVhost($shop, '203.0.113.9', 'abcdef0123456789', stream_get_meta_data($trust)['uri'], ['certificate' => $pem, 'name' => $name]), $found);
            return $found[1];
        };
        if (is_executable('/usr/bin/openssl')) {
            moveExpect('a certificate whose issuer is missing', ['$host', 'off'], $checks($issued, ''));
            fwrite($trust, $root);
            fflush($trust);
            moveExpect('a certificate of a known private issuer', ['$host', 'on'], $checks($issued, ''));
        }
        // The certificate in the files counts, whatever CloudPanel has a record of.
        openssl_pkey_export($private, $key);
        $record = static fn(string $pem, bool $served): array => ['certificate' => $pem, 'served' => $served, 'default' => $served];
        $marks = static fn(array $records): array => array_map(static fn(array $item): array => [$item['certificate'], $item['served'], $item['chain'] ?? null], $records);
        moveExpect('the served certificate', [
            [[$issued, true, null]], [[$one, false, null], [$issued, true, null]], [[$one, false, null], [trim($issued), true, trim($root)]], [[$one, true, null]],
        ], [
            $marks(moveServedCertificate([$record($issued, true)], $issued . $root, $key)), $marks(moveServedCertificate([$record($one, true), $record($issued, false)], $issued, $key)),
            $marks(moveServedCertificate([$record($one, true)], $issued . $root, $key)), $marks(moveServedCertificate([$record($one, true)], $issued, 'x')),
        ]);
        moveExpect('a served certificate without a record can be copied', true, moveCheckCertificate(moveServedCertificate([], $issued . $root, $key)[0]) !== null);
        moveExpect('which name the forwarding checks', [['$host', 'on'], ['www.example.com', 'on'], ['site-1.5.6.7.8.sslip.io', 'on'], ['$host', 'off']], [$checks($both, ''), $checks($one, 'site-1.5.6.7.8.sslip.io'), $checks($none, 'site-1.5.6.7.8.sslip.io'), $checks($none, '')]);
        moveExpect('a certificate for visitors of the old server', [true, false, false, true, false], [moveShowsCertificate($names, $both, $both), moveShowsCertificate($names, $both, $one), moveShowsCertificate($names, $none, $none), moveShowsCertificate($names, '', $one), moveShowsCertificate($names, '', $none)]);
        moveExpect('the forwarding keeps names and ports', $member['servers'], movePublicServers($forward));
    }
    moveExpect('the waiting page is well formed', 1, count(moveNginxParse(moveWaitingVhost('shop.example.com', $member['servers']))));

    // Containers: Python as the first process ignores SIGTERM, MySQL handles it, systemd keeps it blocked and tini sleeps until it comes.
    $process = static fn(string $blocked, string $caught, string $inside = "\t1"): string => "Uid:\t100000\nNSpid:\t4711" . $inside . "\nSigBlk:\t" . $blocked . "\nSigCgt:\t" . $caught . "\n";
    [$none, $term, $every, $poll] = ['0000000000000000', '0000000000004000', 'fffffffe7fc1feff', "7 0x7ffd 0x1 0xffffffff 0x0 0x8 0x0 0x7ffc 0x7f1c\n"];
    moveExpect('which programs react to a stop signal', [false, false, true, true, true, true, true, false, true, true, true], [
        moveHeedsSignal($process($none, '0000000000000002'), 15, $poll), moveHeedsSignal($process($none, $none), 15, $poll), moveHeedsSignal($process($none, $term), 15, $poll), moveHeedsSignal($process($term, $none), 15, $poll),
        moveHeedsSignal($process($none, $every), 64, $poll), moveHeedsSignal($process($none, $none, ''), 15, $poll), moveHeedsSignal($process($none, $none), 0, $poll), moveHeedsSignal($process($none, $term), 3, $poll),
        moveHeedsSignal($process($none, $none), 15, "128 0x7ffd 0x7ffc 0x7ffb 0x8 0x0 0x0 0x7ffc 0x7f1c\n"), moveHeedsSignal($process($none, $none), 15, "running\n"), moveHeedsSignal($process($none, $none), 15, ''),
    ]);
    moveExpect('how long a container may take to stop', [90, 90, 3, 10, 10, 60, 90, 90], [
        moveStopPatience(true, true, 'null'), moveStopPatience(false, true, '5'), moveStopPatience(false, false, '60'), moveStopPatience(true, false, 'null'),
        moveStopPatience(true, false, '1'), moveStopPatience(true, false, '60'), moveStopPatience(true, false, '-1'), moveStopPatience(true, false, '600'),
    ]);

    // Commands that the panel runs for a page are no programs of the website.
    $line = static fn(int $parent, int $uid, string $command, float $start): array => ['ppid' => $parent, 'uid' => $uid, 'argv' => explode(' ', $command), 'start' => $start];
    $running = [
        10 => $line(1, 0, '/usr/bin/php /x/cloudpanel-bridge.php --daemon', 5.0), 11 => $line(10, 0, '/usr/bin/php /x/cloudpanel-bridge.php --daemon', 50.5),
        12 => $line(11, 0, '/usr/bin/sudo -n -u shop -- git status', 51.0), 13 => $line(12, 1000, 'git status', 51.0),
        20 => $line(1, 0, '/usr/bin/php /x/cloudpanel-bridge.php --site-move-run id switch', 40.0), 21 => $line(20, 1000, 'node app.js', 52.0),
        30 => $line(1, 1000, '/usr/bin/php /x/cloudpanel-bridge.php', 53.0), 40 => $line(1, 0, 'sudo -u shop /x/cloudpanel-bridge.php', 53.0), 41 => $line(40, 1000, 'node worker.js', 53.0),
    ];
    moveExpect('which commands a page of the panel runs', [50.5, null, null, null], [movePanelRequest(13, $running), movePanelRequest(21, $running), movePanelRequest(30, $running), movePanelRequest(41, $running)]);
    moveExpect('names of stop signals', [15, 3, 15, 2, 37, 0], array_map('moveSignal', ['', 'SIGQUIT', 'TERM', '2', 'SIGRTMIN+3', 'SIGFOO']));

    // Services: only settings that cannot reach root.
    $record = moveUnitRecord('shop.service', "[Unit]\nRequires=x.service\n[Service]\nUser=shop\nExecStart=/usr/bin/node \\\n  app.js\nEnvironment=\"A=b c\"\nWorkingDirectory=/home/shop/app\n[Install]\nWantedBy=multi-user.target\n", 'shop', '/home/shop');
    moveExpect('a usual service', [[], []], [$record['unit'], $record['problems']]);
    moveExpect('a joined line', '/usr/bin/node app.js', preg_replace('/\s+/', ' ', $record['service'][0][1]));
    foreach (['php artisan queue:work', '-/usr/bin/node app.js', '/bin/bash -c "a ; b"', "/bin/sh -c 'a; b' x"] as $command) moveExpect('a plain program: ' . $command, true, movePlainCommand($command));
    foreach (['+/bin/sh', ' +/bin/sh', '"+/bin/sh" x', "'!/bin/sh'", '-+/bin/sh', '/bin/true ; +/bin/sh', '/bin/true ;', '/bin/sh "a\\" ; +/bin/sh "', '/bin/sh "a" ; b "c"', '|/bin/sh', ''] as $command) moveExpect('not a plain program: ' . $command, false, movePlainCommand($command));
    foreach (["ExecStartPre=+/bin/id" => 'ExecStartPre that is not a plain program', 'RuntimeDirectory=mysqld' => 'RuntimeDirectory', 'EnvironmentFile=/etc/shadow' => 'EnvironmentFile outside the website', 'StandardOutput=append:/etc/cron.d/x' => 'StandardOutput', 'AmbientCapabilities=CAP_SYS_ADMIN' => 'AmbientCapabilities', 'WorkingDirectory=/root' => 'WorkingDirectory outside the website'] as $line => $problem) {
        moveExpect('service: ' . $line, [$problem], moveUnitRecord('x.service', "[Service]\n" . $line . "\n", 'shop', '/home/shop')['problems']);
    }

    // Commands of a service whose variables are in a file that systemd no longer reads.
    $command = static function (string $exec, bool $file = true): string {
        $unit = moveUnitText(moveUnitRecord('x.service', "[Service]\n" . ($file ? "EnvironmentFile=/home/shop/.env\n" : '') . 'ExecStart=' . $exec . "\n", 'shop', '/home/shop'), ['name' => 'shop', 'uid' => 1005, 'gid' => 1005]);
        preg_match('/^ExecStart=(?:.*run-service )?(.*)$/m', $unit, $match);
        return $match[1];
    };
    moveExpect('variables of a service', ['--env /home/shop/.env --expand yes -- /usr/bin/x -b 127.0.0.1:$${PORT} $$W $$$$1', '--env /home/shop/.env -- /usr/bin/x ${PORT}', '--env /home/shop/.env -- /usr/bin/x a', '/usr/bin/x ${PORT}'], [$command('/usr/bin/x -b 127.0.0.1:${PORT} $W $$1'), $command(':/usr/bin/x ${PORT}'), $command('/usr/bin/x a'), $command('/usr/bin/x ${PORT}', false)]);
    moveExpect('a supervisor command has no variables', '/usr/bin/x $$A', array_column(moveSupervisorPrograms("[program:x]\nuser=shop\ncommand=/usr/bin/x \$A\n", 'shop', '/home/shop')[0]['service'], 1, 0)['ExecStart']);

    // Triggers, which MariaDB keeps as they were typed.
    $trigger = static fn(string $sql): string => moveExtraStatement(['kind' => 'TRIGGER', 'name' => 'log_it', 'sql' => $sql], '`u`@`localhost`');
    $body = ' BEFORE INSERT ON `t` FOR EACH ROW SET NEW.a = 1';
    foreach (['CREATE DEFINER=`a`@`%` TRIGGER `log_it`', 'CREATE DEFINER=`a`@`%` TRIGGER log_it', 'CREATE OR REPLACE DEFINER=`a`@`%` TRIGGER shop.log_it', 'CREATE DEFINER=`a`@`%` TRIGGER IF NOT EXISTS `shop`.log_it', 'CREATE TRIGGER shop . `log_it`'] as $start) {
        moveExpect('a trigger: ' . $start, 'CREATE DEFINER=`u`@`localhost` TRIGGER `log_it`' . $body, $trigger($start . $body));
    }
    foreach (['CREATE TRIGGER other', 'CREATE TRIGGER log_it.other', 'CREATE PROCEDURE log_it', 'DROP TRIGGER log_it'] as $start) moveExpectRefused('a trigger: ' . $start, static fn() => $trigger($start . $body));

    moveExpect('folders of /run', [null, 'RuntimeDirectory', null, 'RuntimeDirectoryMode'], [moveServiceValueProblem('RuntimeDirectory', 'x-media', '/home/shop', 'x.service'), moveServiceValueProblem('RuntimeDirectory', 'xmedia', '/home/shop', 'x.service'), moveServiceValueProblem('RuntimeDirectoryMode', '0700', '/home/shop', 'x.service'), moveServiceValueProblem('RuntimeDirectoryMode', '4755', '/home/shop', 'x.service')]);
    foreach (['nologin', 'sshd', 'user', 'docker', 'php', 'panelavo-broker'] as $folder) moveExpect('a folder of the whole server: ' . $folder, 'RuntimeDirectory', moveServiceValueProblem('RuntimeDirectory', $folder, '/home/shop', $folder . '.service'));
    moveExpect('a value that swallows the next line', ['Environment', null], [moveServiceValueProblem('Environment', 'A=b\\', '/home/shop', 'shop.service'), moveServiceValueProblem('RuntimeDirectory', 'shop', '/home/shop', 'x.service')]);

    // Programs: what can be started again, and what only looks like the website's.
    foreach ([['npm start', '/usr/bin/node'], ['node', '/home/shop/.nvm/versions/node/v22.1.0/bin/node'], ['redis-server 127.0.0.1:6400', '/usr/bin/redis-server'], ['python3', '/usr/bin/python3.12']] as [$title, $executable]) moveExpect('a title: ' . $title, true, moveRetitled([$title, ''], $executable));
    foreach ([[['node', 'app.js'], '/usr/bin/node'], [['/home/shop/server'], '/home/shop/server']] as [$argv, $executable]) moveExpect('a command: ' . $argv[0], false, moveRetitled($argv, $executable));
    $process = static fn(int $parent, int $uid, string $name, array $argv = []): array => ['ppid' => $parent, 'uid' => $uid, 'name' => $name, 'argv' => $argv ?: [$name], 'cgroup' => '', 'tty' => false];
    $processes = [
        10 => $process(1, 0, 'sshd'), 11 => $process(10, 1005, 'sshd-session'), 12 => $process(11, 1005, 'bash', ['-bash']), 13 => $process(12, 1005, 'node', ['node', 'a.js']), 14 => $process(13, 1005, 'node', ['node', 'b.js']),
        20 => $process(10, 990, 'sshd-session'), 21 => $process(20, 0, 'sudo'), 22 => $process(21, 1005, 'rsync'), 30 => $process(1, 1005, 'node', ['node', 'c.js']),
    ];
    moveExpect('helpers of the move are not the website', [10, 11, 12, 13, 14, 30], array_keys(moveWithoutHelpers($processes, 990)));
    moveExpect('programs of an open session', [13], moveSessionPrograms([11, 12, 13, 14], $processes));
    moveExpect('programs of @reboot', [true, true, false], array_map(static fn(array $argv): bool => moveFromReboot($argv, ['cd /home/shop && node "app.js" --port 3000 >> log']), [['/bin/sh', '-c', 'cd /home/shop && node "app.js" --port 3000 >> log'], ['node', 'app.js', '--port', '3000'], ['php', 'cron.php']]));

    // What a move would leave behind without a word.
    moveExpect('databases in configuration files', ['shop', 'wp-db', 'other', 'app'], moveConfiguredDatabases("DB_DATABASE=shop\n# DB_NAME=old\nDATABASE_URL=\"mysql://u:p%2F@127.0.0.1:3306/other?x=1\"\n#A=mysql://a@b/no\nexport MYSQL_DATABASE='app'\ndefine( 'DB_NAME', 'wp-db' );\nDATABASE_URL=postgres://a@b/pg\n") === ['shop', 'app', 'wp-db', 'other'] ? ['shop', 'wp-db', 'other', 'app'] : null);
    foreach (["ExecStart=/usr/bin/x /home/shop/run" => true, 'User=shop' => true, '*/5 * * * * shop php x' => true, '@daily shop php x' => true, '# /home/shop' => false, 'ExecStart=/home/shopping/run' => false, 'ExecStart=/mnt/home/shop' => false, '0 1 * * * root /usr/bin/x' => false, 'x= /home/shop/a.service' => true] as $text => $mentions) moveExpect('a file that names the website: ' . $text, $mentions, moveMentionsSite("[Unit]\n" . $text . "\n", ['shop']));

    // Changes beside the vhost editor become part of the template.
    $render = static fn(string $text): string => str_replace(['{{cert}}', '{{port}}', '{{settings}}', '{{root}}'], ["ssl_certificate a;\n  ssl_certificate_key b;", '3000', '', 'root /home/shop;'], $text);
    $template = "server {\n  listen 80;\n  {{cert}}\n  {{settings}}\n  location / {\n    proxy_pass http://127.0.0.1:{{port}}/;\n  }\n  {{root}}\n}\n";
    $live = $render($template);
    moveExpect('an unchanged file keeps its template', $template, moveMergedTemplate($template, $live, $render));
    $changed = str_replace(['  location / {', '  listen 80;', '  root /home/shop;'], ["  if (\$host != a.b) {\n    return 308 https://a.b;\n  }\n  location / {\n    proxy_read_timeout 900s;", "  listen 80;\n  client_max_body_size 9m;", '  root /home/shop/x;'], $live);
    $merged = (string) moveMergedTemplate($template, $changed, $render);
    moveExpect('added lines are kept', moveNginxParse($changed), moveNginxParse($render($merged)));
    moveExpect('untouched placeholders stay', [1, 1, 1, 0], array_map(static fn(string $name): int => substr_count($merged, $name), ['{{cert}}', '{{port}}', '{{settings}}', '{{root}}']));
    moveExpect('a removed line stays away', false, str_contains((string) moveMergedTemplate($template, str_replace("  listen 80;\n", '', $live), $render), 'listen'));
    moveExpect('a file that looks like a template is refused', null, moveMergedTemplate($template, $live . '# {{x}}', $render));

    // The web server while the two servers check each other.
    $held = moveHeldVhost("server {\n  listen 80;\n}\nupstream a { server 127.0.0.1:1; }\n", str_repeat('ab', 16), ['203.0.113.9']);
    moveExpect('the held website is well formed', ['geo', 'map', 'server', 'upstream'], array_column(moveNginxParse($held), 0));
    moveExpect('only servers are held', 1, substr_count($held, 'return 503'));
    moveExpect('servers on one line are held', 2, substr_count(moveHeldVhost("server{ listen 80; } server { listen 443 ssl; }", str_repeat('ab', 16), []), 'return 503'));
    moveExpectRefused('a server that cannot be held', static fn() => moveHeldVhost("server # {\n{ listen 80; }", str_repeat('ab', 16), []));
    moveExpect('the reason of Nginx', ' nginx: [emerg] unknown directive "x" in /a:2', moveReason(['code' => 1, 'stderr' => "nginx: [alert] could not open error log file\nnginx: [emerg] unknown directive \"x\" in /a:2\nnginx: configuration file /a test failed"]));
    if (PHP_OS_FAMILY === 'Linux') moveExpect('the code of a command that ended', 3, moveFinish(moveOpen([PHP_BINARY, '-r', 'exit(3);']))['code']);
    $order = [];
    $first = static function (int $item) use (&$order): void {
        $order[] = $item;
        if ($item < 3) throw new MoveProblem('failed ' . $item);
    };
    try {
        moveEach([1, 2, 3], $first);
    } catch (MoveProblem $error) {
        $order[] = $error->getMessage();
    }
    moveExpect('one failure does not stop the others', [1, 2, 3, 'failed 1'], $order);
    moveExpect('lines of a configuration', ['listen 80;', 'location /a { deny all; }'], moveNginxLines(moveNginxParse('server { listen 80; location /a { deny all; } }')));

    // Addresses, ids and text.
    foreach (['8.8.8.8' => true, '10.0.0.1' => false, '127.0.0.1' => false, '100.64.1.1' => false, '169.254.169.254' => false, '224.0.0.1' => false, '1.2.3' => false, '::1' => false, 'example.com' => false] as $address => $public) moveExpect('address ' . $address, $public, movePublicIpv4((string) $address));
    moveExpect('ids of a move', [true, false, false], array_map('moveIsId', ['7f0a2f1e-0a3b-4c5d-8e6f-001122334455', '../7f0a2f1e-0a3b-4c5d-8e6f-00112233', null]));
    if (function_exists('posix_getpwnam')) {
        $ids = moveIds([['name' => 'a', 'uid' => 1005, 'gid' => 1006], ['name' => 'b', 'uid' => 1007, 'gid' => 1006]], ['start' => 231072], null);
        moveExpect('ids of a website', [[0, 1005, 1], [1, 231072, 65536], [65537, 1007, 1]], array_slice($ids['uids'], 0, 3));
        moveExpect('a shared group appears once', [0, 1006, 1], $ids['gids'][0]);
        moveExpect('own processes', [true, true, true, false, false], array_map(static fn(int $uid): bool => moveOwnUid($ids, $uid), [1005, 1007, 231072, 33, 0]));
    }
    if (function_exists('openssl_x509_parse')) {
        $key = openssl_pkey_new(['private_key_bits' => 2048]);
        $request = openssl_csr_new(['commonName' => 'shop.example.com'], $key);
        openssl_x509_export(openssl_csr_sign($request, null, $key, 2), $pem);
        openssl_pkey_export($key, $private);
        openssl_pkey_export(openssl_pkey_new(['private_key_bits' => 2048]), $other);
        moveExpect('names of a certificate', ['shop.example.com'], moveCertificateNames($pem));
        moveExpect('a usable certificate', true, moveCheckCertificate(['type' => '3', 'uid' => '1', 'certificate' => $pem, 'key' => $private]) !== null);
        moveExpect('a key of another certificate', null, moveCheckCertificate(['type' => '3', 'uid' => '1', 'certificate' => $pem, 'key' => $other]));
    }
    moveExpect('names of a wildcard certificate', [true, true, false, false], array_map(static fn(string $name): bool => moveCertificateCovers(['*.example.com', 'example.com'], $name), ['a.example.com', 'example.com', 'a.b.example.com', 'example.org']));
    echo "site-move self-test ok\n";
    exit(0);
}
