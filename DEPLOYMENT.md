# Deployment & Operations (PM2)

panelavo runs as a **production** Next.js server managed by
[PM2](https://pm2.keymetrics.io/). Process name: **`panelavo`** — private
listener **`127.0.0.1:10443`**, proxied only through the HTTPS CloudPanel vhost.

On a fresh server, `sudo bash setup.sh` does everything below automatically
(CloudPanel install, site creation, build, PM2, boot persistence). This
document is for manual operation and updates afterwards. Run all commands as
the panel's site user from the application directory
(`/home/<site-user>/htdocs/<panel-domain>`).

Generated Admin and site-user credentials are staged in `/root/.panelavo-setup-credentials` with mode 0600 before their accounts are created. If a later installation step fails, rerunning setup reuses the pending credentials; the file is deleted only after the successful summary is printed. An explicitly supplied `ADMIN_PASSWORD` resets the matching existing active Admin during a retry. On an installed panel, setup asks no Super Admin questions and changes no Admin account unless `ADMIN_USER`, `ADMIN_PASSWORD` or `ADMIN_EMAIL` is set.

Current production safeguards, the tested platform boundary, panel-state recovery, deployment/backup guarantees and ChatGPT support are documented in [Production readiness and recovery](docs/PRODUCTION-READINESS.md). The Cloud background-job policy fix also requires reloading only `panelavo-registry` after backing up its exact changed source and private runtime state. Preserve connections, policies, sessions, signing keys and encrypted credentials. Destructive disposable-VPS acceptance remains pending.

Release-specific deployment notes up to v0.1.210 are archived in [changelog/deployment-notes-v0.1.139-v0.1.210.md](changelog/deployment-notes-v0.1.139-v0.1.210.md); later releases list their deployment steps under **Notes** in their own changelog.

## Existing Docker applications

Before operating an existing Docker application, inspect **Compose project** in Operations preflight. Panelavo selects a project only from verified evidence in that site's private daemon, resolves configuration with its exact name, and retains generated volume/network names. Conflicting or incomplete evidence blocks execution; do not work around it by starting the generated default project. Read-only runtime inspection and deployment through MCP use the same identity checks. New empty applications retain Panelavo's stable generated name.

For a container manager, keep the source mount exactly `/run/user/<site-uid>/docker.sock:/var/run/docker.sock`, publish the application on CloudPanel's loopback upstream, and review **Rootless socket access** in native **Operations → Prepare**. Authorization is browser-only and audited, grants control of the entire private daemon, and binds the exact requesting services, mount targets, selected Compose file, site identity and application root. Native preflight and each execution recheck the actual socket and rootless daemon. Image/environment updates retain the same grant; adding a socket-bearing service, changing the Unix identity/root or selected file requires another review. Other outside-root mounts and volume-driver options remain rejected. Revoking blocks future socket-bearing Panelavo deployments without disrupting running containers; remove the mount and recreate existing holders to end their access. Do not claim live acceptance from local fixtures alone.

---

## Prerequisites (one time)

1. **Node 20+ / pnpm on PATH.** PM2's daemon uses a minimal environment, so
   `ecosystem.config.js` calls Next's binary directly and does not need pnpm.
   You only need pnpm for `install` / `build`. Node.js releases do not always
   bundle Corepack, so the portable command is:

   ```bash
   npx -y pnpm@10.12.1 --version
   ```

2. **Environment.** Copy `.env.example` to `.env.local` and fill it in
   (setup.sh generates one automatically). For production make sure:

   | Variable                     | Notes                                                                                           |
   | ---------------------------- | ----------------------------------------------------------------------------------------------- |
   | `SESSION_SECRET`             | **≥ 32 chars.** Required in production or the app refuses to start.                             |
   | `CREDENTIALS_ENCRYPTION_KEY` | Separate ≥ 32-char secret for encrypting Cloudflare tokens.                                     |
   | `PANEL_ADDRESS_MODE`         | `sslip` (recommended/default) or `custom`; inferred from the base domain for existing installs. |
   | `PANEL_BASE_DOMAIN`          | Custom base domain, or `sslip.io` for the recommended mode.                                     |
   | `PANEL_UPDATE_REPOSITORY`    | Optional public HTTPS `.git` updater source; setup can infer a compatible checkout origin.      |

   All host-specific values are detected dynamically — you do **not** need to
   set `APP_BASE_URL` or `SERVER_PUBLIC_IP`:

   - The CSRF origin check compares the request `Origin` against the HTTP
     `Host` preserved by Nginx. It deliberately does not trust a supplied
     `X-Forwarded-Host` value.
   - The server's public IP for DNS "pointed" checks is auto-detected
     (`SERVER_PUBLIC_IP` still works as an optional override).
   - The Databases section shows database sizes, imports a `.sql` or
     `.sql.gz` file from the site home after a database-only backup, and
     rotates database-user passwords (bridge protocol 39, so `setup.sh` must
     install the bridge first). It also links to the standalone phpMyAdmin
     database manager. `DATABASE_MANAGER_URL` (written by `setup.sh` after it
     provisions the site) overrides the derived
     `https://database.<ip>.<base-domain>` address.
   - The session cookie's `Secure` flag follows Nginx's trusted
     `X-Forwarded-Proto`. Public login is HTTPS-only; port 10443 is bound to
     loopback and is available only through an explicit SSH recovery tunnel.
   - Do **not** set `NODE_ENV` in `.env.local` — Next ignores it in `start`
     mode and it only causes confusion. PM2 sets `NODE_ENV=production`.

---

## Build

A production build is required before (re)starting. Run it after every code
change, from the application directory:

```bash
pnpm install --frozen-lockfile   # only when dependencies changed
pnpm build
```

---

## Run

Start (or restart) under PM2 using the committed config:

```bash
pm2 start ecosystem.config.js
```

Persist the process list so it survives a reboot:

```bash
pm2 save                 # snapshot the current process list
pm2 startup              # prints a one-time `sudo ...` command — run it once
```

The panel is now reachable on `https://<panel-domain>` (proxied to the private
`127.0.0.1:10443` listener). Never publish that listener directly.

The same public HTTPS vhost serves the underlying MCP endpoint at `https://<panel-domain>/mcp` and its same-origin OAuth routes. No additional server listener, firewall rule, OAuth secret, or environment variable is required. AI Access leads with the private Panelavo web plugin's Install → Connect flow and keeps manual setup at `https://<panel-domain>/connect/openai/mcp` and the authenticated portable plugin ZIP under Advanced. Existing compatible personal-token and OAuth clients continue to work. `setup.sh` narrows CloudPanel's direct-file `/.well-known` location to ACME challenges so MCP discovery reaches Panelavo through the ordinary proxy. The canonical issuer/resource comes from the configured panel self-domain, so MCP is deliberately unavailable through an alternate host or insecure production request. Keep Nginx's original `Host` and trusted `X-Forwarded-Proto` behavior; the existing long proxy timeout bounds synchronous MCP Operations and Backups, while background MCP jobs return immediately and enforce their own maximum 30-minute timeout. After upgrading from a version without MCP, run the frozen dependency install and production build before reloading Panelavo.

Background MCP job state lives in private `.data/mcp-jobs.json` and is preserved by normal Panelavo upgrades. Keep Panelavo as one PM2 process: cancellation controllers and active broker process groups are process-local, while a restart deliberately changes any orphaned queued or running record to `interrupted`. This release does not change the root broker protocol and therefore does not require a new trusted setup run when protocol 14 is already healthy.

The file manager accepts base64 JSON files up to 64 MiB. MCP artifact sessions accept connector-managed chunks up to 2 MiB decoded or authenticated raw HTTP chunks up to 32 MiB; complete files can reach 2 GiB only when the declared SHA-256 matches. Run `sudo bash setup.sh` after upgrading so the panel vhost receives its required `client_max_body_size 96m` and `proxy_request_buffering off` directives. Setup validates Nginx and restores the previous vhost if validation fails. Chunk requests remain authenticated on every call and are bound to the originating MCP credential and current writable-site access.

The phpMyAdmin database manager accepts SQL imports up to 512 MiB: setup writes a `.user.ini` with matching PHP upload/execution limits into the manager's document root, raises phpMyAdmin's execution cap, and adds a `client_max_body_size 512m` directive (plus one-hour FastCGI timeouts) to the manager vhost with the same validate-and-restore safety net. Existing installs pick this up on the next `sudo bash setup.sh` run.

Super Admins can perform normal application updates from Settings. The update check shallow-fetches the candidate release metadata, compares its stable semantic version with the installed version, and verifies the installed root broker before enabling installation. It never labels an older repository release as latest, never installs a different commit that reuses the installed version, and sends update notifications only for a strictly newer, broker-compatible release. The worker independently repeats the version-direction and broker checks after cloning, then verifies that the deployed application directories are writable by the panel site user, builds in staging, and preserves `.data` and `.env.local` while deploying and reloading only the Panelavo PM2 process. Release synchronization does not preserve staged owner or group metadata. Trusted `setup.sh` repairs legacy root-ownership drift before its root-run deployment and leaves the application tree site-user-owned. The updater never runs `setup.sh` or a root migration. Before the first update from 0.1.36 or older, run `sudo bash setup.sh` from a trusted checkout once; later incompatible broker releases are blocked before deployment with the installed and required protocol shown when they can be identified. Other expected validation failures are also shown there, while unexpected build or deployment failures point to the private update log. A successful trusted setup reconciles the persisted updater state to the version and commit it installed, clearing any stale failed-update marker without replacing the configured repository.

From v0.1.178, updates retain one complete working code/build/dependency copy under `.data/previous-release` (allow disk space for that copy plus staging). The worker survives PM2 reload and marks success only after a changed running PID and private-port readiness. A failed activation or readiness probe restores and rechecks the previous release automatically; Settings reports recovery through the failed-update message. `.data` and `.env.local` are preserved in both directions. If recovery fails or the worker is abruptly lost, preserve `.data/previous-release`, inspect `.data/update-recovery.json` and `.data/update.log`, and recover manually before retrying; unfinished journals intentionally block overwriting the copy. This is code recovery, not a rollback of runtime data or an atomic cutover. Trusted setup now exits unsuccessfully when its final readiness check fails.

## Long-lived broker

`setup.sh` also runs the root broker as a service, `panelavo-broker`, so panel
calls skip the PHP start-up and CloudPanel boot that the one-shot `sudo` broker
repeats on every call. The service boots CloudPanel once and forks a fresh
worker for each request on `/run/panelavo-broker/broker.sock`. The socket is
root-owned with an ACL for the panel site user only, the same callers the sudo
rule admits; `setup.sh` checks that another account is refused.

- The panel sends a call there only when the socket exists and the call is
  short (two minutes or less) with no progress events or cancellation.
  Operations, backups, imports and deployments keep the one-shot broker. A
  worker that runs longer than 150 seconds is killed.
- If the socket is missing, or a stale service refuses the protocol, the panel
  uses the one-shot broker, so stopping the service never breaks the panel:
  `systemctl disable --now panelavo-broker`.
- Installing a new bridge or updating CloudPanel restarts the service on its own; running workers
  finish their requests. Check it with `systemctl status panelavo-broker` and
  `journalctl -u panelavo-broker`.
- The service needs PHP's `pcntl` and `posix` extensions and `setfacl`. If
  its health check fails, `setup.sh` disables it with a warning and the panel
  keeps the one-shot broker.

## Broker-only refresh for servers with live websites

A full `setup.sh` run upgrades packages, restarts MySQL when its listener configuration changed (always before v0.1.300) and may upgrade Docker
and ProxySQL. When a release raises the broker protocol on a server that already
hosts websites, refresh only the root broker from a root-owned checkout of that
release, then update the panel:

```bash
git clone --depth 1 --branch <branch> https://github.com/mehebub648/Panelavo.git /root/panelavo-src
cd /root/panelavo-src && PANELAVO_BROKER_ONLY=true bash setup.sh
```

Between the two steps a panel cannot check accounts when the broker protocol changed. Panels before v0.1.399 answer Panelavo Cloud with 401 then, and the Cloud shows **Reconnect required** if its 10-minute sync falls into that gap: start right after a sync, and check the server in the Cloud afterwards.

This runs only step 8: the bridge and its gates, the broker sudo rule and the
CloudPanel `clpctlWrapper` boundary, the Panelavo Cloud SSH transport user and
its validated `sshd` drop-in (a reload keeps existing connections), the
`panelavo-move` SSH account for website moves with its own drop-in and sudo rule,
and the long-lived broker. It installs no packages and leaves CloudPanel, Node.js,
MySQL, ProxySQL, Docker, the application, PM2, the firewall and certificates
alone. It needs an existing installation with `node` and `php` on root's
`PATH`, and it warns rather than fails when the database gateway was never
provisioned. The boundary stops site users from running CloudPanel's wrapper
through `sudo`; check that no site automation depends on it before the first run.

From that moment until the update finishes, the running panel cannot use the
broker (the protocol must match exactly), so panel actions fail for a few
minutes; websites are not affected. Start the in-panel updater right away as
the panel user. `sudo` resets `PATH`, so pass the `PATH` of the running panel
process (`/proc/<pid>/environ`), which finds the panel's own `node` and `pm2`.
A transient unit keeps the build from competing with websites:

```bash
systemd-run --unit=panelavo-update --uid=<panel-user> --gid=<panel-user> \
  --working-directory=<app-root> --setenv=PATH=<panel PATH> \
  -p Nice=10 -p CPUWeight=20 -p IOWeight=20 -p MemoryMax=4500M \
  /usr/bin/bash <copy of scripts/self-update.sh> <repository> <branch> <app-root>
```

The Next.js 15.5 build peaks above 3 GB during its type check; a lower cap kills it
(`oom-kill` in `journalctl -u panelavo-update`). If the build fails, nothing is deployed; restore the previous
`/usr/local/libexec/panelavo` files and `systemctl disable --now panelavo-broker`
so the old panel can use its broker again, or fix the cause and rerun the updater.

---

## Managed website Operations

The Operations tab manages applications hosted by CloudPanel; it is separate from updating Panelavo itself. CloudPanel's [configured site type](https://www.cloudpanel.io/docs/v2/frontend-area/add-site/), runtime, serving/document root, app port, and reverse-proxy upstream remain authoritative for web traffic. Panelavo stores an optional application-root override in `.data/site-roots.json` for Git, File Manager, Terminal defaults, Environment, Operations, cron working-directory guidance, and backups. Both paths stay within `/home/<site-user>/htdocs`; when no override exists, the CloudPanel serving root is also the application root. Panelavo inspects only that application root and reports architecture evidence separately from runtime/tool availability, permission, configuration validity, and safety checks. A root-level Compose file always wins, but when none exists Panelavo also discovers a Compose file kept in a subfolder (for example `docker/`) via a bounded, deterministic scan that skips dependency and VCS trees. Apart from locating that single Compose file, it does not recursively search a repository for deployable apps.

`setup.sh` installs the host ACL, uidmap, D-Bus user-session, and slirp4netns prerequisites used by the root-owned broker. ACL enforcement stays under `/home/<site-user>/htdocs`, grants the site user named `rwX`, and applies default directory entries for future descendants. Existing installations must run the trusted `setup.sh` once when upgrading to broker protocol 10 so the root-owned bridge can execute narrowly allow-listed scheduled backups, private off-site staging, self-service CloudPanel MFA enrollment, and atomic pull-plus-operation plans; the ordinary in-panel updater intentionally cannot install host packages or replace the root-owned broker.

Broker protocol 11 adds the website-attributed resource snapshot and its bounded root-owned process/container inspection. Existing installations must run the trusted `setup.sh` before deploying a protocol 11 application release. The in-panel updater refuses the release while protocol 10 is installed, preventing the new Resources UI from running against the older response contract.

Broker protocol 12 adds the on-demand whole-filesystem storage analysis used by Disk details. Existing installations must run the trusted `setup.sh` before deploying a protocol 12 application release; the in-panel updater refuses this release while protocol 11 is installed. The scan runs only when requested, uses low CPU and idle-I/O priority, is bounded to five minutes, and caches complete results for thirty minutes. It reads allocation metadata only and never prunes Docker, deletes files, or changes hosted sites.

Broker protocol 13 adds the Super Admin-only safe BuildKit cache reclaim used by Disk details. Existing installations must run the trusted `setup.sh` before deploying a protocol 13 application release; the in-panel updater refuses this release while protocol 12 is installed. Cleanup is explicitly confirmed, host-wide serialized, and sequential across exact rootless site-user sockets. It runs only when Docker supports `--max-used-space`, retains up to 5 GB of build cache per site, and never prunes containers, images, volumes, databases, backups, or application files.

Broker protocol 14 adds contained tar.gz/tgz compression and extraction to the site File Manager and MCP section tool. The bridge lists tar members before extraction, rejects traversal, links, and special entries, and extracts only as the site user. Existing installations must run trusted `setup.sh` before deploying this application release; setup also installs the streaming proxy directive used by resumable MCP artifacts.

Broker protocol 15 adds checksum-bound managed artifact releases. Existing installations must run trusted `setup.sh` before deploying a protocol 15 application release; the in-panel updater refuses it while protocol 14 is installed. The release root must be a directory below the site's `htdocs` and cannot contain another mounted filesystem. Node.js, static-build, PHP, and Python releases use an atomic application-root pointer plus public HTTPS health gating and automatic rollback. Existing managed environment files are preserved. At most ten versioned site-user-owned releases are retained. Compose releases remain blocked until their bind mounts and datastores can be covered by the data-aware deployment contract.

Broker protocol 16 adds explicit MCP recovery routing for configured proxy diagnosis, contained site ACL repair, one-site private rootless-runtime restart, and journaled rootful-to-rootless migration recovery. Existing installations must run trusted `setup.sh` before deploying a protocol 16 application release. These are fixed broker operations rather than a privileged terminal: MCP supplies only the site and an enum, the broker rechecks the live role and assignment, and migration recovery remains Super Admin-only.

Broker protocol 17 adds selective LanceDB table snapshots and validated restore/swap for safe rootless Compose sites. Existing installations must run trusted `setup.sh` before deploying a protocol 17 application release. Snapshot and restore briefly stop only the selected site's Compose project, so use a real readiness path such as `/ready`; optional numeric JSON checks should cover business-critical counts. The broker accepts only physical application-root-relative datastore paths and whole validated `.lance` directories. It checks the stored SHA-256 before restore and puts prior tables back when restart, readiness, or data validation fails. A killed host process cannot promise application-level atomicity, so operators should retain a normal whole-site backup for disaster recovery.

Broker protocol 18 adds ownership-aware Project Endpoint inventory and verification. Existing installations must run trusted `sudo bash setup.sh` before deploying a protocol 18 application release. The bridge exposes only high loopback listeners owned by the parent site's Unix boundary, rejects foreign, wildcard/public, and CloudPanel-reserved ports, and performs a bounded site-user HTTP check before activation. Pending reservations create no public proxy. Active endpoint changes are health-gated and restore the previous NGINX upstream when the post-change check fails.

Broker protocol 19 makes website creation return the authoritative CloudPanel site record. Existing installations must run trusted `sudo bash setup.sh` before deploying a protocol 19 application release; this keeps creation-time labels bound to the real upstream record instead of a temporary local identity.

Broker protocol 20 adds fingerprinted fresh-PHP-site scaffold replacement during Git clone. Existing installations must run trusted `sudo bash setup.sh` before deploying a protocol 20 application release. Only unchanged creation-time regular files are eligible; the bridge preserves ACME state, clones into staging first, restores the scaffold on promotion failure, and keeps every other non-empty root blocked.

Broker protocol 21 adds the site-scoped Operations port-source repair. Existing installations must run trusted `sudo bash setup.sh` before deploying a protocol 21 application release. The bridge edits only one unique numeric `.env` `PORT` or literal short Compose entry mapping, refuses conflicting/ambiguous evidence and non-port Compose safety failures, validates a staged source, retains a verified root-owned backup, installs the source atomically, and never restarts the website automatically.

Broker protocol 22 added host-wide port reservation inventory, ownership-aware readiness, and collision checks at create, settings-update, deploy, and final verification time. Sites created under its former offset convention keep their configured CloudPanel upstreams. Current new-site creation defaults the application port to the site id and does not migrate existing/custom ports automatically. Existing installations must run trusted `sudo bash setup.sh` before deploying a protocol 22-or-newer application release.

Broker protocol 23 adds the production database gateway, host maintenance inventory, automatic disk-pressure cleanup, and the direct-`clpctlWrapper` denial boundary. Trusted `sudo bash setup.sh` is mandatory before deploying this release: setup first refuses active non-loopback database clients, makes ports 3306/33060 loopback-only, installs the dedicated ProxySQL and Nginx Stream layers, provisions a localhost-only TLS monitor for ProxySQL, prepares firewall rules for managed ports 43000–43255, and validates the complete fail-closed gateway contract. Supply `DATABASE_GATEWAY_CERTIFICATE_FILE`, `DATABASE_GATEWAY_PRIVATE_KEY_FILE`, and optionally `DATABASE_GATEWAY_CA_FILE` for a publicly trusted wildcard identity; otherwise the installer creates a private Panelavo client CA. A later gateway fault closes endpoints but does not block panel authentication or ordinary site management. The ordinary updater cannot perform these root-owned changes.

Broker protocol 24 adds the Super Admin-only WireGuard host gateway and its non-mutating broker self-test. Existing installations must run trusted `sudo bash setup.sh` from this release before the in-panel updater can deploy the protocol-24 application. VPN installation itself remains explicit and on demand from `/vpn`; trusted setup installs only the updated root-owned broker and does not alter routes, forwarding, firewall state, or install WireGuard packages.

To change a panel address, first add the new domain's DNS and a CloudPanel alias on the existing panel site, then issue its certificate. Do not move the app directory or remove the old vhost. Use Settings → Advanced panel settings → Panel address to verify the new endpoint. Preserve `.data/panel-address.json`, including pending migration progress, with the rest of runtime state. Keep the old domain routed to this installation for existing links. Personal OAuth clients can require reconnection after the issuer changes; unrelated websites are untouched. Passkeys for local sign-in belong to the old domain and stop working on the new one; make sure every user knows their password (and has their authenticator app) first.

Preserve all of `.data` and `.env.local` on deployment. Fleet (panel-to-panel connections) was removed in v0.1.289 and needs no broker change: its `.data/fleet-*.enc.json` files are no longer read. Keep them until a rollback below v0.1.289 is no longer needed, then delete them.

Navigation completion observes both pathname and query string so switching remote tabs does not leave the loading overlay blocking an already rendered page.

### Concurrent session persistence

Session startup shares one disk load, and atomic saves run in order. Refreshes cannot restore revoked sessions. Persistence failures remain best-effort and are retried on later requests; no session format or deployment migration is required.

### Adaptive update status polling

Visible idle tabs check update status once per minute, switching to every two seconds when an update is detected. Hidden tabs pause checks and refresh when visible again. Requests never overlap and are cancelled on hiding or unmounting; the maintenance lock survives transient failures. This frontend change needs only the normal panel build and reload.

### Optional installation registry

Optional registration with `https://panelavo.cloud` remains default-off. Existing installations remain unregistered and require no migration or broker upgrade. Preserve registration state under `.data` and keep enrollment codes and reporting secrets out of logs. Reports contain the random installation UUID, public server IP, Panelavo version, and timestamps; blocked or unavailable outbound HTTPS never blocks the panel. Region is an approximate public-IP estimate resolved locally from DB-IP City Lite, with the required DB-IP attribution in the UI and no third-party geolocation request.

The separate `apps/registry` service runs as its own unprivileged site user on its CloudPanel-assigned loopback port. Configure its owner password hash, session secret, canonical HTTPS origin, persistent data path, and optional DB-IP database path through private environment settings. Preserve the same session secret and back up it, the data file, DB-IP file, and private SSO signing file beside the data file (normally `.data/panelavo-sso-signing.json`) together. The secret encrypts per-user OAuth delegation, one-use approval review payloads and optional SSH private keys; the signing file anchors Login with Panelavo identities and must not be regenerated during a normal deployment.

Ensure the registry vhost proxies the exact `/.well-known/openid-configuration` path to its application port with the existing trusted forwarding headers. CloudPanel's default direct-file `/.well-known` location must not intercept OIDC discovery; retain its ACME challenge handling. Verify public discovery JSON and `/sso/jwks` after deployment before linking accounts.

Panelavo Cloud accounts are separate service accounts; they do not create or modify CloudPanel accounts. Version 0.1.188 adds **Login with Panelavo** while retaining local login. The first Login with Panelavo through a connection links itself to the local account that approved that connection's live grant (since v0.1.377); linking also works from an authenticated local Profile page after a current-password POST, and a link removed there is not recreated automatically. The OIDC-style exchange uses the fixed cloud issuer, exact native HTTPS origin as client ID, one-use code, S256 PKCE, short signed identity token, and immutable cloud-subject, installation, connection, MCP-client, and local-user claims. Native links are encrypted in `.data/panelavo-sso.enc`; every SSO-created session revalidates its live MCP grant and local user, and native MFA remains required when enabled. Removing the link revokes its sessions. Panelavo Cloud never receives the local password or native cookie, but operates as the explicitly trusted identity authority for linked accounts.

**Open in panel** opens the selected server's own Panelavo interface in a new tab and starts Login with Panelavo for that connection. The resulting first-party native session is bound to the exact cloud connection and linked local user; the server clears stale embedded-interface cookies before starting it. Current MFA, live grant status, local role, and website assignments remain authoritative, and local login remains available as a fallback. The registry neither embeds nor proxies the interface and never receives the native session cookie. Deprecated frame endpoints may remain for compatibility, but Panelavo Cloud does not expose or launch them. The owner page remains metadata-only and exposes neither another user's identity link nor server capability.

Version 0.1.190 renders **Switch server** as a dropdown inside the native panel for every user role, with account-owned IP/region metadata and exact connection-bound manager links opening in new tabs. Deploy the registry's optional `panelavo:servers:read` SSO scope and bearer-only `/api/account/servers` endpoint before updating native panels. Existing `openid` sign-ins remain supported. Registry startup adds the `serverListGrants` array without removing existing state; no new environment variables, packages, or broker upgrade are required.

The native encrypted `.data/panelavo-sso.enc` store also holds bounded account-list credentials. Preserve it with the normal private SSO state and encryption secret. Cloud retains only credential hashes and validates the source connection and account session version on every use; credentials expire with the Cloud session, at most 12 hours after issuance. They may list the account's servers, never change management permissions or SSH access. Server labels were retired in v0.1.361 (the label endpoint answers 410); the list's `label` field now carries each server's own nickname. Existing links populate the dropdown after their next Login with Panelavo; an expired or absent list credential offers sign-in in a new tab and keeps the original panel open. Public profile link responses must redact these credentials. From v0.1.191, new panels request label metadata with `x-panelavo-account-servers-version: 2`; Cloud preserves the old response shape for earlier panels during staged rollout. The Cloud picker remains available separately, while native `/switch-server` bookmarks open the native dropdown.

Upgrading does not automatically link a cloud identity or authorize SSH. Preserve `.data/cloud-interface.json`, `.data/panelavo-sso.enc`, `.data/cloud-ssh.json`, and the normal `.data` session store during updates and backups; the frame-context file remains compatibility state even though the cloud no longer launches the embedded interface. Users without a link are linked on their first Open in panel through a live connection, or from their local Profile; expired or revoked OAuth connections must be reconnected. Disconnecting or revoking the grant invalidates its connection-bound SSO sessions and associated cloud capabilities without changing an unrelated local-login session.

Optional Cloud SSH requires trusted `sudo bash setup.sh` from the v0.1.188 source so broker protocol 31 can install the root-owned command gate, root-owned authorized-key file and sshd policy, plus the locked, unprivileged `panelavo-cloud` transport user. A code-only update deliberately does not install any key. Each website requires separate approval; the cloud's encrypted private key is bound by purpose and associated-data identifiers, the server host key is pinned, and each command uses a one-use 60-second nonce. The gate provides no TTY, forwarding, password login, root key, or general shell: Panelavo rechecks the live grant, user, website assignment and Unix identity, then runs the exact command through the existing site-user Terminal boundary. Temporary private-key and known-host files are removed after each connection. The ordinary browser Terminal does not depend on Cloud SSH. See [Panelavo Cloud deployment](apps/registry/README.md).

Version 0.1.193 requires trusted broker protocol 32 before application activation. Run the release's root-owned `setup.sh` so it installs and self-tests the Account SSH bridge actions, forced-command gate and narrow wrapper from trusted source; a site-user code deployment cannot install or replace this boundary. Account SSH is then requested from the Cloud **ChatGPT** page, approved by a live local Super Admin for one exact Unix account, and enabled only for an app that was reconnected with the explicit administration and Account SSH consent. Every command receives a one-use 60-second nonce and is revalidated immediately before the forced gate starts the target user's noninteractive login shell. The key is restricted against TTY, forwarding and user startup hooks. It still carries the target Unix account's full authority: approving root or a passwordless-sudo account can bypass Panelavo's other tool blocks and confirmations. The Cloud UI therefore requires a separate risk acknowledgement before an SSH policy can be set to **Permitted**. Revoke first disables Cloud use and deletes its usable encrypted private key; if native key cleanup cannot complete, keep the visible `revocation_pending` state until it succeeds.

Deploy `apps/registry` as its own service and reload only its PM2 process. Its account data is additive: preserve OAuth clients/grants, app policies and approvals, Account SSH authorizations, delegated credentials, the session secret and signing key. Verify `/dashboard`, `/setup`, `/servers`, `/chatgpt`, `/permissions`, `/ssh`, `/activity`, `/account` and owner-only `/admin`. The older `/switch-server` and `/owner` paths still redirect. Keep the three OAuth discovery locations on the Cloud vhost and preserve ACME and OIDC routes. No Nginx change is needed for the policy or navigation update. From v0.1.362 the Cloud writes synced server activity to `server-activity/` beside `registry.json` in its data folder; back it up with `.data`. Panels before v0.1.362 have no activity tool and simply contribute no website activity.

Version 0.1.194 is a registry-only interface release. Deploy the updated `apps/registry` assets and reload only the registry PM2 process; do not roll this version to native panels, whose current release remains 0.1.193. The redesigned pages add client-side tabs, visible-list filtering and copy buttons for non-secret values only. Tabs and filters are transient UI state; permission, connection, profile and SSH changes continue to require their existing explicit CSRF-protected form submissions. No data migration, broker change, host package, firewall rule or Nginx change is required.

### Bounded concurrent website monitoring

Website uptime and TLS checks run through four workers instead of a sequential queue. A slow or failing site no longer delays every later site, while the existing twelve-second network limits, failure thresholds and recovery alerts remain in place. HTTPS response bodies are cancelled after checking headers to release resources. Only the Panelavo process needs reloading; hosted applications are unchanged.
### PHP website creation ports

PHP creation checks the selected runtime's next CloudPanel pool port against reserved ports and live listeners. A conflict blocks only that PHP version and asks the user to choose another; unrelated legacy application ports no longer block all PHP creation. Panelavo creation requests are serialized. Deploy the updated root-owned bridge with v0.1.131; existing sites and Admin assignment boundaries remain unchanged.

The self-updater resolves PM2 from the panel site user's PATH before staging and uses that executable to reload only Panelavo. Both shared /usr/local/bin and distribution /usr/bin installations are supported; missing PM2 blocks before deployment.

Legacy MCP clients use credential- and live-actor-bound in-memory HTTP sessions so negotiated elicitation capabilities and confirmation replies survive across requests. Sessions expire after 30 minutes of inactivity, are capped globally and per credential, and are lost on a Panelavo restart; clients must initialize again. Every HTTP request still authenticates against live CloudPanel access. Routine site-user terminal commands, deployments and non-destructive file-manager work do not require elicitation; live permissions and broker restrictions still apply. Other sensitive actions retain their one-use confirmation checks. Cancelled and declined MCP confirmations are reported separately as client responses; both prevent execution.

Direct MCP tools are available for common website work: `panelavo_list_files`, `panelavo_read_file`, `panelavo_write_file`, `panelavo_upload_file`, `panelavo_read_site_log`, and `panelavo_restart_site` (PM2 or rootless Compose). `panelavo_read_site_log` returns at most 512 KiB with its byte positions and reads further back with `offset` and `limit`; PM2 logs are named `.pm2/<file>`. They reuse the validated File Manager, Logs and Operations services, including live website-write authorization, contained paths, size limits and restart preflight. Generic section and terminal tools remain available. Reconnect an existing MCP client if it caches the tool list.

The update launcher normalizes shell line endings before execution and records worker startup or early-exit failures. Queued attempts that never enter the worker expire after two minutes on the next status check, releasing maintenance mode without interrupting an active build or reload.

Broker protocol 25 adds paired bare-domain to www redirects. Run trusted setup.sh from this release to install the root-owned broker before updating the application; the ordinary updater refuses an incompatible broker. Existing domain pairs default to serving both addresses.

### Deployment workflow release (0.1.137)

Protocol 26 is required for shared jobs, exact-commit updates, sequence validation, health checks and progress events. Install the trusted broker from the same release before activating the application; the updater must refuse incompatible brokers. Connected nodes need this release before using their new deployment actions. Saved after-pull recipes remain compatible; no database migration is required.

Preserve `.data` and `.env.local`, build the staged release, and reload only the `panelavo` PM2 process. Setup now updates existing nested proxy read/send timeouts in the panel vhost to 1900 seconds, preserving comments and validating/restoring on failure. Applying that correction requires a validated Nginx reload. Check existing site HTTP and process continuity around the targeted rollout.

Automation remains off until enabled for a configured branch. Use the selected server's HTTPS deployment URL and a website-specific token in CI secrets. Submit the tested full commit plus an idempotency key and poll the saved result. A panel restart marks unfinished jobs interrupted without replay.

Operations uses four user-facing steps: Review website, Prepare, Deploy, and Verify. Review performs a bounded, structure-aware application-folder scan and shows the configured serving root and actual upstream. Prepare contains server-verified blockers and narrowly available repairs. Deploy retains the server-owned plan and bounded job flow. Verify reports application health, listener/port ownership, proxy response, and public reachability separately.

Structure-aware Operations requires trusted broker protocol 29. Install the root-owned broker from the same release before activating the built application; the non-root updater refuses incompatible brokers. Preserve `.data`, `.env.local`, and the existing configured website upstreams.

## Optional plugin connection service

From v0.1.192 the production portable plugin uses the standalone Cloud service at `https://panelavo.cloud/mcp`. Deploy `apps/registry` with its frozen pnpm 10.12.1 lockfile and Node 22, including the MCP server SDK and Zod dependencies. Stage and run the registry tests before replacing code/dependencies and reloading only its PM2 process. Preserve the current `.env`, data file, session encryption secret and SSO signing key; the plugin collections are additive. No native panel, broker, host package, firewall or Nginx changes are required when the existing proxy forwards these paths.

Verify public `/.well-known/oauth-authorization-server`, both `/.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/mcp`, the unauthenticated `/mcp` Bearer challenge, and `/chatgpt`. `/plugin/oauth/*` must reach the same service. The OIDC `/.well-known/openid-configuration` and `/sso/*` routes remain separate. The app consent uses a normal Cloud session and CSRF, exact resource/redirect/client bindings and S256 PKCE; test only read-only native tools for live verification. Users revoke app grants on `/chatgpt` without removing server connections. Existing native gateway instructions below remain compatibility behavior.

Enable only the chosen public gateway host with `PANELAVO_PLUGIN_ENABLED=1` and `PANELAVO_PLUGIN_PUBLISHER` set to its public operator name. Keep the existing stable `CREDENTIALS_ENCRYPTION_KEY` or `SESSION_SECRET`: `.data/plugin-connections.enc.json` holds encrypted upstream OAuth credentials and must be preserved with the other private state. This remains a single-process deployment.

For a separate public gateway hostname, set `PANELAVO_PLUGIN_ORIGIN` to its exact public HTTPS origin, without a path, credentials, query, fragment, or non-443 port. Preserve `Host` and trusted `X-Forwarded-Proto` at the proxy. Expose `/connect`, `/connect/`, and the OAuth discovery paths; keep ordinary panel pages and `/mcp` off that vhost. Serve ACME and OpenAI's exact domain-verification challenge separately. The configured gateway site is protected from normal website listing and management. Requests on the original panel host retain their original plugin issuer/resource, so existing grants remain compatible. The main panel address and ordinary MCP host policy do not change. Keep public review videos outside the application release tree so a self-update cannot delete them. The separate public origin exposes concrete operation tools for review; refresh/rescan its saved draft after a tool-contract change. Keep the original panel-origin gateway unchanged for existing private clients.

AI access leads with the Panelavo account address and the plugin download, which need no setting. This panel's own `/mcp` address, the private web plugin, the hosted gateway address and the Codex plugin ZIP stay in its collapsed section; only the gateway and gateway packages (`?connection=panel`) need this service. The ZIP packages `plugin.json`, `mcp.json`, the icon, and the Panelavo skills, and declares OAuth dynamic registration without embedding credentials. A gateway package is rewritten to this panel's verified public origin and is refused with the `PANELAVO_PLUGIN_ENABLED=1` prerequisite when the hosted service is disabled. Existing OAuth grants and personal-token clients remain compatible and are not revoked by this UI change.

The service uses `/connect/openai/mcp`, issuer `/connect`, discovery under `/.well-known/oauth-authorization-server/connect` and `/.well-known/oauth-protected-resource/connect/openai/mcp`, and `/connect` for browser setup and disconnection. Source servers need v0.1.142 or equivalent backports of the OAuth browser handoff fix and the stable account ID/server IP fields in `panelavo_whoami`. Older sources fail profile validation with an update message. Preserve the encrypted profile-ID associations across deployments and reconnects. The gateway flag stays off on those servers. Publish only an HTTPS hostname whose DNS resolves exclusively to public addresses on port 443. Outgoing OAuth/MCP requests pin DNS, validate TLS, and reject redirects and private addresses.

Set `PANELAVO_OPENAI_APPS_CHALLENGE` only when a separately authorized publication workflow requires domain verification; the enabled gateway serves it at `/.well-known/openai-apps-challenge`. Reload only Panelavo after environment changes. The private download derives the endpoint from the verified panel origin. Keep credentials and other private state out of the ZIP.

For v0.1.143 listener diagnostics, install the updated root-owned bridge through trusted setup.sh. Existing ports are not reassigned. Healthy HTTP responses do not override failed ownership or loopback verification. Artifact binary requests need the creating MCP credential's bearer token; connector-managed tokens may be unavailable to shell tools, so use the direct file-upload tool for files up to 64 MiB or create the session with a client controlling its own credential.

From v0.1.149, new domain additions and creation expose an explicit www companion choice. Existing host lists are preserved; adding a www companion attaches its routing before DNS and SSL preparation.

When changing a website port to an already-running site-owned listener, start and verify the application first, then save the exact port in Settings. Existing listeners are health-gated before and after the proxy update; the previous proxy setting is restored if the target fails the second check.

Save automatic deployment settings before generating a CI workflow or token. Pending branch edits do not change the workflow until saved. Use the normal deployment action when build and restart hooks are needed; Update files only is an advanced Git action.

A successful website/domain creation can include a DNS or HTTPS warning. Use Check DNS status for a read-only lookup; use Configure DNS & HTTPS when missing provider records or certificate setup should be changed. A saved DNS record remains pending until verified by a fresh lookup. The attached website remains available through its system domain. New sites show the same numeric site id and default application port, while existing/custom sites show their actual configured CloudPanel upstream without reassignment. This UI update requires only the panel build and reload, preserves `.data` and `.env.local`, and does not change the broker protocol or hosted website configuration.

Use website Domains to attach an address; use Cloudflare DNS for provider record administration.

If a covering certificate is installed but inactive, Configure DNS & HTTPS activates it without another issuance. Activation failures are shown for recovery.

v0.1.180 changes only the Domains display: Your domains comes first, and active trusted certificates appear above collapsed inactive history. It requires the normal panel build and reload only; no DNS records, certificates, website ports or hosted applications are changed by deployment or by expanding history.

Broker protocol 28 adds both canonical-address redirect directions. Install the trusted root-owned broker from this release before the application; the ordinary updater refuses an incompatible broker. Existing bare-to-www preferences remain compatible.

Use Website traffic in Operations to compare the configured proxy port with detected application listeners. Resolve an inspection-unavailable warning before relying on ownership verification or port repair.

Existing CNAME aliases can be kept when they reach this origin. For a conflicting CNAME, change or remove the exact record in Cloudflare and retry website DNS setup.

Cloudflare-proxied addresses can be ready even when public DNS returns edge IPs. Connect the relevant zone so Panelavo can verify the origin. A DNS-ready badge does not prove HTTP routing or certificate activation; verify those independently.

A rejected port change now reports its specific ownership, reservation or health failure. If the target fails after the change, the message distinguishes a restored proxy from a rollback failure.

Certificate coverage and activation shown beneath Domains refresh after successful changes, so users do not need to reload the page manually.

Operations uses separate Deployment, Runtime and Advanced tools tabs. Tab and step URL parameters survive refresh and browser history. Cron jobs and Logs are their own workspace sections; deployment verification links to Logs. Logs lists the files in `~/logs` (one folder deep) and the PM2 logs in `~/.pm2/logs` with their size and age, with rotated copies folded away. The viewer loads the newest 512 KiB, loads earlier parts on request, searches the loaded lines, follows new entries every 3 seconds (starting again from the newest part after a rotation), strips terminal colour codes and downloads what is loaded. Successful log reads are not written to the audit log, because following polls; clearing is. Cron jobs lists each job with a plain-language schedule (in the server's time zone) and when cron last started it, read from the system journal for the past eight days after the list shows. Jobs can be added, edited, paused, resumed, run once now and deleted. CloudPanel has no paused flag, so pausing comments out the job's command in its crontab line: cron still starts `/bin/sh`, which does nothing. Run now executes the command once as the site user from its home folder with cron's `PATH` and `%` handling, waits up to five minutes and shows the exit code and up to 64 KiB of output.

Git failures distinguish authentication, dirty working trees, diverged history, missing upstreams, missing identity, empty history, SSH host identity, and network failures. Recovery messages identify the relevant repository view without exposing raw command output or recommending deletion of existing application files.

Broker protocol 30 adds preserved Git imports, exact branch/upstream actions, structured history and validated conflict recovery. Install the trusted broker from this release before activating the application. Imports revalidate exact file fingerprints, preserve `.well-known`, and keep a site-user private originals backup outside the application root. Git mutations retain the website lock and fixed argument arrays; no force checkout, automatic stash, reset, or force push is added.

Git & Deploy uses accessible tabs with a persistent `gitTab` URL. Failed mutations refresh server state and keep an actionable error visible; conflict results show a recovery notice. Branch switching, merging, version replacement and abort require explicit review. The history graph uses the broker's exact commit hashes and parent links; read-only users retain status, branches and history.

Connection & Recovery exposes the website public deployment key before cloning. Failed key reads offer a read-only Retry without creating credentials. Conflict Files links open the actual File Manager route.

When clone preserves an existing root ACME directory, its private Git exclusion keeps `/.well-known/` from making the new checkout dirty. Nested application files remain visible, existing exclusions are preserved, and unsafe exclusion paths fail before promotion. Preserved-file import results show the retained backup location and recovery layout. Broker protocol remains 30.

The bounded Git graph uses topological ordering, so branch tips and children appear before their shared parents even when commit timestamps tie.

Authenticated browser section reads support Git refresh, deployment public keys, scheduled jobs and logs with standard JSON errors. Git reads reuse current website access; keys, jobs and logs require live website-write permission. Other sections are not exposed through this GET endpoint.

Git mutation dialogs display failed-action messages inside the open form. Duplicate or invalid refs link to Branches; protected local files and a missing initial commit link to Changes. Repository refresh after a rejected action keeps the failure visible.

Interrupted Git requests explain that the operation may already have completed and offer a read-only repository refresh. The interface hides raw HTML/JSON transport errors and never automatically repeats a mutation after losing its response.

The 0.1.211 Account SSH discovery and diagnostic changes ship in the Cloud registry. After deploying the registry, verify overview and exact-schema discovery with an SSH-consented app on an enrolled server.

**Cloud password reset command (v0.1.382).** `setup.sh`, including `PANELAVO_BROKER_ONLY=true`, installs a root-owned `/usr/local/bin/panelavo-cloud-password-reset` (v0.1.384; v0.1.382 used `/usr/local/sbin`, which the panel user's `PATH` does not include) with the panel folder filled in. Root or the panel user runs `panelavo-cloud-password-reset <cloud-username>` to get a one-time, 15-minute Panelavo Cloud reset link for an account that has this server connected. On a server without the installed copy, run `bash <panel folder>/scripts/panelavo-cloud-password-reset <cloud-username>`. The panel must run v0.1.382 or newer, which adds `POST /api/cloud/password-reset`.

**Status page (v0.1.383).** Every server answers on `status.<IPv4>.sslip.io` with the panel's own uptime record (`/`, `/status.json`) and a plain `/health`. New installs get it from `setup.sh` step 12. On an existing server, update the panel to v0.1.383 and then, as root in the source checkout, run `bash scripts/provision-status-site.sh <server IPv4>`. It adds one Nginx vhost, checks it with `nginx -t` before every reload, installs certbot when it is missing and issues one HTTP-01 certificate. It does not touch the server's websites. The page replaces the hand-made `health.server<octet>.mehebub.com` vhosts.

## Moving websites between servers (protocol 40)

Broker protocol 40 adds website moves. Both servers need trusted `setup.sh` from this release (or the broker-only refresh above) before the application; the ordinary updater refuses an incompatible broker. Setup refuses to run while a website is being copied or switched.

- The new server connects to the SSH port of the old one, and the old server forwards visitors to ports 80 and 443 of the new one. Allow both in any firewall in front of the servers. The check tells you when a port is closed.
- Setup adds the locked account `panelavo-move`, `/etc/ssh/sshd_config.d/01-panelavo-move.conf`, `/etc/ssh/panelavo-move-keys` and `/etc/sudoers.d/zz-panelavo-move`. An SSH server that refuses the drop-in keeps its old configuration; setup then prints a warning and only moves are unavailable. An `AllowUsers` or `AllowGroups` line in the SSH configuration must include `panelavo-move`.
- State, logs and keys of moves are in `/var/lib/panelavo/moves` (root only). Never delete that folder while a website forwards: the old server needs it to forward visitors and to start the old copy again.
- Following a move by hand: `systemctl status 'panelavo-move-*'` and the `log` file of the move. The page shows the same log.
- Keep the old server until every DNS name of a moved website points to the new one.
