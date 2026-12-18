# panelavo

In v0.1.210, a linked server that rejects its stored authorization shows **Reconnect server** in Panelavo Cloud. MCP responses link directly to that server's Cloud workspace. Sign in with the same local account and approve fresh access, then try **Open in panel** again. Local sign-in remains available. If MCP reports an unknown outcome for a submitted change, check the website or job before retrying.

The **0.1.209** rollout deployed to all six connected native servers with a scoped Cloud issue-reporting patch. The existing private plugin is updated to **1.2.7** with `panelavo_report_issue` guidance for **Bug reports**, **Panelavo limitations**, and **Improvement suggestions**. Reports are stored privately in Panelavo Cloud and visible only in the Cloud owner's Admin inbox. AI clients may submit concise sanitized findings at their discretion unless the user opts out, then continue the original task. No logs, files, environment values or conversations are collected automatically. The Cloud tool works without contacting a native server. Direct native MCP clients and authenticated browser `POST /api/feedback` use an existing active installation registration to reach the same inbox; they never enable registration implicitly. Reports return an ID only after persistence, suppress matching submissions for 24 hours, and limit new reports to 20 per reporter per hour. Actual HTTPS Cloud OAuth/MCP and native MCP forwarding tests reached the durable owner inbox, including duplicate and redaction checks. If a client still shows an older catalog, refresh the existing Panelavo App's tools and start a new chat. See `DEPLOYMENT.md` for verification and rollback details.

The previous **0.1.208** rollout deployed to all six connected native servers with trusted broker protocol **35** and access-policy protocol **1**, both unchanged by 0.1.209. Its three scoped Cloud compatibility/chunk-policy changes remain active alongside reporting; broader Cloud candidate features remain outside this deployment. Existing application runtimes, hosted apps, Panelavo state and environment files were preserved. Rollback copies remain private on every server.

Panelavo's AI access modes are **Permitted**, **Ask**, and **Blocked**. Permitted tells the AI to carry out the requested work carefully without another confirmation; it asks only when the intent, target, or effect is unclear. Ask instructs the AI to ask the user in the conversation before invoking the action and wait for their direct authorization. Panelavo does not verify a per-action receipt or require a card, switch, elicitation form, or browser approval link. Blocked remains enforced on the server, together with live local permissions, app consent, SSH enrollment, validated commands, and resource boundaries.

Cloud action discovery returns the effective policy and a matching instruction before invocation. `confirmationSupport` reports `defaultChannel: conversation`, `askEnforcement: ai_instruction`, `allowRequiresConfirmation: false`, and `blockEnforcement: server`. Calls use ordinary `serverId`, `tool`, and `arguments`; obsolete approval metadata and continuations are rejected. Unknown execution results still require inspection before a repeat.

Native installation identity declares its access-policy protocol separately from its application version and root broker. Cloud checks that capability before advertising or dispatching writes. Compatibility diagnosis uses a fresh remote update check when available and never recommends downgrading an ahead installation. Root-path rejections identify the submitted path, resolved target and allowed `htdocs` boundary; both application and serving roots are checked, including symlink targets.

The temporary confirmation fixture and its callable tools have been removed. The conversation-policy contract and explicit native capability checks are live across the six connected servers. Every connected native server must declare compatible policy capability before protected actions use this contract. Private plugin **1.2.7** retains its existing identity, connection, and private audience while adding reporting guidance. Codex configuration and app permissions are unchanged.

The separate Cloud candidate adds authenticator MFA and one-use recovery codes. Its privileged consent/policy/SSH actions require a session that passed the second sign-in step (asked once per new browser); these broader Cloud changes remain outside the scoped gateway deployment. Native Account SSH approval requires local sign-in, password and MFA. Existing connections and stored keys are preserved. When deploying that Cloud candidate, back up its private `${REGISTRY_DATA_PATH}.keys.json` with Cloud data, configuration and signing keys; the current gateway still uses its existing protected configuration and signing material.

Backup schedule transitions are serialized transactions. Completed captures publish atomically; interrupted restores retain a journal and expose explicit recovery. Off-site transfers require stable object identity, staging space, byte limits and a four-minute deadline; failures retain local snapshots for retry. Live-capture/overlay-restore limitations remain unchanged. Durable broker records reconcile deployment/MCP results after restart without replay; unknown outcomes remain blocked for inspection. Browser Terminal/Backups likewise preserve uncertain submissions and prevent blind retries.

Configured installations retain existing-site management during generated-hostname DNS failure while new creation remains gated. Read-only Files shows an honest snapshot, creation includes the current domain draft, Settings protects unsaved edits and domain copying is consistent. Use `pnpm test` and `pnpm test:cloud` for the separate native/Cloud suites; runtime archives are excluded from native test/lint/type discovery.


Cloud server details expand within their card, with responsive identity and label controls. Advanced permission searches use a single focused search field at account and server scope.

Panelavo Cloud uses a same-origin referrer policy so browser form submissions retain their verifiable origin. Sign-in rejects missing, opaque and foreign origins and returns a refreshed login form for recovery.

Panelavo includes browser favicons, Apple/home-screen icons, a web app manifest, and generic Open Graph/Twitter previews. Private server pages remain excluded from search indexing; share previews contain no account or server details.

Current production safeguards, the tested platform boundary, panel-state recovery, deployment/backup guarantees and ChatGPT support are documented in [Production readiness and recovery](docs/PRODUCTION-READINESS.md). Release v0.1.202 requires trusted broker protocol 35 and preserves existing Compose project identities using site-local Docker evidence. Ambiguous identities block deployment rather than creating a replacement stack or new data volumes. Panelavo Cloud evaluates background jobs by their nested operation while retaining native permissions and confirmations. Destructive disposable-VPS acceptance remains pending.

panelavo is a small, modern Next.js companion interface for CloudPanel servers. CloudPanel remains the source of truth for accounts, passwords, MFA, roles, site assignments, site types, runtime support, and server-side permissions. panelavo creates no user database and communicates locally through CloudPanel's CLI and an allow-listed Symfony/Doctrine bridge. The bridge reads CloudPanel data and performs narrowly mapped site-management actions; it never exposes an arbitrary command endpoint or accesses the CloudPanel portal.

panelavo works over CloudPanel, but it is not affiliated with, endorsed by, or sponsored by CloudPanel.

## One-command server setup

On a fresh Debian 11/12/13 or Ubuntu 22.04/24.04/26.04 server, clone this repository and run the installer from the repo root:

```bash
git clone https://github.com/<your-org>/panelavo.git
cd panelavo
sudo bash setup.sh
```

The script detects the OS, installs CloudPanel if it is missing, creates the initial panelavo Super Admin using CloudPanel's `admin` role, installs the latest LTS Node.js (refusing prerelease builds) and publishes a non-root-readable runtime under `/usr/local/lib/panelavo-node`, installs a shared PM2 into `/usr/local`, installs and verifies the root-owned allow-listed CloudPanel broker under `/usr/local/libexec/panelavo`, creates a CloudPanel Node.js site, deploys and builds panelavo inside it, and hosts it with PM2 with systemd persistence across reboots. It also provisions a standalone phpMyAdmin database manager as its own CloudPanel PHP site on `database.<ip>.<base-domain>` (recorded in `DATABASE_MANAGER_URL`) with a Let's Encrypt certificate, so the panel's database links never touch CloudPanel's self-signed, firewalled port 8443. The per-database "Manage" button signs in automatically through a one-time server-side token; "Open phpMyAdmin" accepts the database user's own credentials. Corepack is optional; setup uses the pinned pnpm release through `npx` when Node.js does not bundle Corepack. It updates an already-active UFW firewall, but activating an inactive firewall over SSH requires both `ENABLE_UFW=true` and `UFW_CONSOLE_RECOVERY_READY=true` after provider-console recovery has been tested.

When it finishes, it prints the HTTPS panel URL and Super Admin credentials. If setup stops after generating an account, it retains those values in the root-only `/root/.panelavo-setup-credentials` handoff and reuses them on the next run; a successful run removes the handoff. Supplying `ADMIN_PASSWORD` on a retry explicitly resets the matching existing Admin account. Re-running setup on an installed panel does not ask for a Super Admin again and leaves the existing CloudPanel Admins untouched unless `ADMIN_USER`, `ADMIN_PASSWORD` or `ADMIN_EMAIL` is set. The Next.js process listens only on `127.0.0.1:10443`; public authentication always passes through the CloudPanel/Nginx TLS vhost. For emergency recovery, tunnel the private listener with `ssh -L 10443:127.0.0.1:10443 root@<server-ip>` and browse to `http://127.0.0.1:10443`. By default, the CloudPanel site/system user is `panelavo`. The installer offers exactly two address modes: **sslip.io (recommended/default)**, which needs no user-managed DNS, and **Custom domain**, which waits for `*.<server-ip>.<base-domain>` to resolve to the server. Existing custom installations keep their persisted base domain. The existing `ADMIN_USER`, `ADMIN_PASSWORD`, and `ADMIN_EMAIL` environment names configure this Super Admin for backward compatibility. Other overrides include `PANEL_DOMAIN`, `PANEL_ADDRESS_MODE`, `PANEL_BASE_DOMAIN`, `DB_MANAGER_DOMAIN`, `PANEL_SITE_USER`, `DB_ENGINE`, `ENABLE_UFW`, and `UFW_CONSOLE_RECOVERY_READY`. Example:

```bash
sudo PANEL_DOMAIN=panelavo.example.com PANEL_BASE_DOMAIN=example.com bash setup.sh
```

The script is idempotent: re-running skips resources that already exist. If the configured Super Admin email already belongs to an active CloudPanel Admin under a different username, setup reuses that account instead of attempting a duplicate user; username or email collisions with non-Admin or inactive accounts stop with an explicit configuration error.

### SSH lockout protection and recovery

The normal customer workflow remains `git clone` followed by `sudo bash setup.sh`; no security preflight is required. Setup leaves fail2ban's `sshd` jail active because provisioning does not make SSH authentication attempts. Set `KEEP_FAIL2BAN_SSHD_RUNNING=true` only to request a temporary exemption for the detected client IP; the exemption is removed automatically on exit. Because `sudo` can remove `SSH_CONNECTION`, setup recovers the live connection from its process ancestry and preserves the actual SSH port when preparing UFW rules.

The provider-console procedure below is recovery only for a machine whose client was already banned; it is not part of normal installation:

```bash
fail2ban-client set sshd unbanip <client-ip>
```

Older setup versions may have left fail2ban with no active jails. Restore its configured jails from the provider console before reconnecting:

```bash
systemctl restart fail2ban
fail2ban-client status
```

After setup, `fail2ban-client status sshd` should still show the active jail. `FAIL2BAN_SSHD_PREPAUSED=true` remains available only for recovery workflows where an operator deliberately stopped the jail before starting setup.

If SSH times out, use the hosting provider's VNC/serial/web console. Do not assume fail2ban without checking:

```bash
fail2ban-client status sshd
journalctl -u fail2ban --since "30 minutes ago"
ufw status numbered
ss -lntp | grep -E ':(22|2222)\\b'
```

If the connection dropped immediately after setup printed `Enabling ufw`, recover from the provider console with `ufw disable`, confirm SSH works, and review `ufw status numbered` before enabling it again. Current setup versions do not activate inactive UFW remotely by default.

If the client IP appears in `Banned IP list`, recover with `fail2ban-client set sshd unbanip <client-ip>`. If it is not banned, check the provider firewall/security group and `journalctl -u ssh --since "30 minutes ago"`. A timeout means packets are being dropped or cannot reach sshd; it does not by itself prove a fail2ban ban. Do not leave the `sshd` jail stopped after maintenance.

## Roles

panelavo exposes four roles on top of CloudPanel's three native ones:

| panelavo role | Backed by CloudPanel | Capabilities                                                                            |
| ------------- | -------------------- | --------------------------------------------------------------------------------------- |
| Super Admin   | `admin`              | Everything, including user management.                                                  |
| Manager       | `site-manager`       | All sites and site creation, except user management.                                    |
| Admin         | `user` + local flag  | Creates websites; sees and manages only sites assigned to them plus sites they created. |
| User          | `user`               | Sees only assigned sites; cannot create or manage anything else.                        |

The "Admin" tier is stored as a CloudPanel `user` plus an entry in `.data/panel-roles.json`, so CloudPanel itself keeps restricting their site list. Sites an Admin creates are automatically assigned to them; other users' sites stay invisible to them. Role changes and deletes made from the Users page keep the overlay in sync.

## Switching between servers

Panel-to-panel (Fleet) connections were removed in v0.1.289. To manage several servers with one sign-in, connect each server to your Panelavo Cloud account from **Settings → Panelavo Cloud account** and use **Switch server**. The leftover `.data/fleet-*.enc.json` files are no longer read; delete them once you no longer need to roll back below v0.1.289.

The sidebar's **Switch server** button opens a dropdown inside the panel for every signed-in user. It lists that user's linked Panelavo account servers by nickname (the one each server's Super Admin sets in its own **Panel settings → Server identity**; IP-only when it has none), with IP and estimated region below and search by nickname, IP, region, panel address, or local username. Servers have no separate Cloud labels (retired in v0.1.361). Selecting a server starts its exact connection's Login with Panelavo flow in a new tab, leaving the current panel open. Each server applies its linked local user's live permissions and MFA. Local login remains available.

Login with Panelavo gives the linked panel a bounded server-list credential, encrypted in the existing local SSO store and valid no longer than the Cloud session or 12 hours. Cloud stores only its hash. The additional `panelavo:servers:labels` scope is still accepted but grants nothing since labels were retired. The credential can retrieve the account's server metadata; it cannot sign in, change connection permissions, run commands, or authorize SSH. Browser responses never contain this credential or the Cloud session cookie. Existing links acquire it on their next Panelavo sign-in; the dropdown offers sign-in in a separate tab when it needs renewal. Local-login users with multiple linked Panelavo accounts choose one explicitly in the dropdown.

Panelavo Cloud adds an account-based switcher at `panelavo.cloud` without changing CloudPanel's account database. Add a server by its HTTPS Panelavo address and approve its website-scoped OAuth connection on that server. Approving that connection signs in a local account on the server, so the first **Open in panel** links that exact local account to **Login with Panelavo** by itself (the grant it approved must still be live and the account unchanged). The local Profile page can also link it after the current password, and a link removed there stays removed until it is linked again from Profile. Later logins use the fixed `https://panelavo.cloud` identity issuer, the native panel origin as the client ID, a one-use authorization code with S256 PKCE, and immutable cloud subject, server installation, connection, and local-user identifiers. Each resulting session remains bound to the live MCP grant; local MFA still runs when enabled, and ordinary local login remains available. The cloud never receives the local password or native session cookie, but it is a trusted identity authority for accounts the user explicitly links.

**Settings → Advanced panel settings → Panel address** changes the canonical panel domain. First configure the new domain's DNS, its alias on this panel's CloudPanel site, and valid HTTPS; Panelavo verifies it reaches the same installation before switching. Keep the previous address working for existing links. This does not rename websites, move files, or provision DNS/certificates; personal OAuth clients may need reconnection to the new issuer.

**Open in panel** opens the selected server's complete native Panelavo interface in a new tab and starts Login with Panelavo for that exact connection. A successful login creates a normal first-party server session bound to the selected connection and linked local account; stale embedded-interface cookies are cleared before the handoff. The server applies current MFA, grant status, role, and website permissions on every request. If cloud login is unavailable, the server's local login remains available. Panelavo Cloud does not embed or proxy the manager and never receives its native session cookie. Optional **Cloud SSH** is a further per-website authorization: Panelavo Cloud holds an encrypted, purpose-bound key for the dedicated unprivileged `panelavo-cloud` transport account, while the server rechecks live access and executes one prepared command as the exact site Unix user through the existing bounded Terminal service. It never receives a root SSH key or an interactive shell. The cloud owner view remains metadata-only, although the cloud service can issue linked identities and use separately approved Cloud SSH capabilities. Optional passive registration remains metadata-only.

## Stack

Next.js App Router, strict TypeScript, Tailwind CSS, shadcn-style local UI components, Lucide, Zod, pnpm, ESLint, Prettier, and Vitest. Local development requires Node.js 20.9 or newer.

## Local development

```bash
cp .env.example .env.local
# Set SESSION_SECRET to: openssl rand -base64 32
npx pnpm@10.12.1 install
npx pnpm@10.12.1 dev
```

Open `http://localhost:10443`. The app always talks to a real local CloudPanel installation, so server-side development needs the root-owned broker installed by `sudo bash setup.sh`; the application user never receives generic PHP or `clpctl` sudo access.

## Environment

Copy `.env.example` to `.env.local`. Panelavo sends validated JSON to the fixed root-owned broker at `/usr/local/libexec/panelavo/panelavo-broker`. `setup.sh` installs the broker, its immutable bridge, and one exact non-interactive sudoers command for the panel service user. It also starts `panelavo-broker.service`, a long-lived copy of the same broker that boots CloudPanel once; short calls go to its socket and fall back to the one-shot `sudo` broker whenever the service is not running.

The application cookie is opaque, `HttpOnly`, `SameSite=Strict`, scoped to `/`, and `Secure` on the public HTTPS route. Super Admins configure session lifetime and password rules in Settings; `SESSION_MAX_AGE_SECONDS` seeds the lifetime until it is saved there. Sessions are mirrored to the protected `.data` directory so normal process reloads do not sign users out. Profile lists active devices and can revoke individual or all other sessions, while a password change automatically revokes every other session. Login and mutation throttling is also persisted there (flushed asynchronously at most once per second, capped at 50,000 tracked keys), so a restart does not clear abuse counters. Production still runs one Next.js process because session and mutation serialization are single-process concerns.

Super Admins can inspect the retained audit trail at `/audit`. The page and `/api/audit` expose bounded filters for user, site/target, action, outcome, and date range, paginate newest-first, and verify the ledger's content hashes, links, and persisted head before showing the integrity badge. The existing redaction policy applies before events reach the ledger.

Managers and Super Admins can open `/resources` without waiting for the privileged resource snapshot: the route renders first and fills in the live measurements separately. Website rows support search (by domain, label or site user), runtime filtering, active-only filtering, sorting, and pagination. Websites are named as in the Websites list: their first added domain instead of a generated `site-<n>` system domain (shown underneath), with the site label or linked-service name. CPU is sampled per process, including processes that started during the measuring window (PHP-FPM `ondemand` workers live only seconds). The CPU details list every website using CPU, then Shared, System, **Short-lived processes** (process CPU no live process accounts for: work that started and exited between two measurements, mostly PHP workers, whose website cannot be known) and **Steal and interrupts**, so the rows add up to the server total in units of one core; memory uses proportional set size (PSS) when available so shared pages are divided instead of counted repeatedly; each website disk value covers only its configured application root and explicitly marks roots shared by multiple website records. Opening Disk details starts a separate low-priority, cached filesystem analysis so the normal resource poll stays fast. That analysis accounts for complete site-user homes (including rootless Docker stores, backups, and caches), other home users, operating-system files, service data, administrator data, temporary files, filesystem overhead/unclassified allocation, and filesystem-reserved capacity. Site-user drill-downs include Docker-reported image, container, volume, build-cache, and reclaimable figures with an overlap warning for shared layers. A Super Admin can run a confirmed, serialized cache reclaim from this view: Panelavo processes each private site-user daemon in turn, retains up to 5 GB of BuildKit cache per site, and never prunes containers, images, volumes, databases, backups, or application files. Independently, a boot-time fifteen-minute storage guard begins bounded cleanup at 75% usage, tightens only at 90%, and pauses storage-growing actions at 92% or when the filesystem reserve is low. It removes disposable rootless build cache and, only in emergency mode, images older than 30 days that no running or stopped container references; it never prunes containers, volumes, databases, backups, or application files. Trusted setup also installs PM2 log rotation, and each newly initialized rootless Docker daemon defaults to five 20 MB local log files unless the site declares an external logging driver or a stricter Compose policy. The live process snapshot polls every thirty seconds while visible and shares a twenty-five-second server cache, reducing privileged `/proc` scanning and transient allocation across concurrent viewers. Panelavo attributes site-user, rootless-container, root-Docker, and root-owned application processes only when Unix ownership, cgroup, application-path, Compose, or upstream-port evidence identifies one website. Shared or unresolved work remains in separate Shared and System totals rather than being divided or guessed; for example, a common database engine stays System when the operating system cannot prove which website caused its current work.

## Tested CloudPanel CLI integration

The live adapter was validated against CloudPanel frontend asset version **2.5.4** and CLI version **6.0.8**. All CloudPanel access is local (CLI + bridge); no CloudPanel URL needs to be configured.

The root-owned broker uses fixed CloudPanel CLI argument arrays for supported mutations. CloudPanel does not expose password verification, MFA verification, site listing, or all required site-management capabilities through public `clpctl` commands, so the broker's immutable PHP bridge boots CloudPanel's own Symfony kernel locally. It reads CloudPanel's password data, MFA verifier, Doctrine entities, roles, sites, assignments, and runtime settings, and performs only explicitly mapped actions after authorization and validation. CloudPanel's original frontend remains untouched and is never contacted.

### Private databases and public endpoints

The Databases tab lists each database with its users, size and table count (InnoDB sizes are estimates). Site writers can **Import** a `.sql` or `.sql.gz` file that is already in the site's home folder, for example one uploaded with Files: Panelavo first takes a database-only backup that Backups can restore, then runs the file as the database's own user with the `mysql` client running as the site user, so it can change only that database. A gzip file is checked whole before any SQL runs, and a failed import names the backup to restore. **Password** gives one of the database's users a new random password and shows it once; the old password stops working at once, so update the application's configuration (for example `DB_PASSWORD` in `.env`) straight after. Password changes are browser-only; MCP can import but not change passwords.

The main MySQL/MariaDB service is loopback-only. A site writer may expose one selected database from its Databases tab; Panelavo creates a dedicated CloudPanel database user whose grants cover only that schema, assigns a unique `db-<label>.<server-ip>.<base-domain>` hostname and port, requires TLS, and shows the generated password once. Read-only plus an IP/CIDR allowlist is the default; internet-wide and read-write access require an explicit choice and exact-hostname confirmation. ProxySQL enforces TLS, schema lock, per-endpoint port binding, and a 20-connection credential limit, while Nginx Stream enforces the allowlist and per-IP connection limit. Revocation closes the listener, kills active gateway sessions, removes the ProxySQL credential, and deletes the dedicated CloudPanel user before the database is private again. The feature is browser-session-only and requires the current Panelavo password; API tokens and MCP cannot expose a database.

`setup.sh` uses a supplied wildcard certificate when it covers the database suffix. Otherwise it creates a private Panelavo database CA; clients must download that CA from the one-time credential screen and enable hostname verification. Raw ports 3306 and 33060 remain denied, and inactive gateway ports have no listener.

ProxySQL reaches the loopback database through TLS with a dedicated localhost-only monitoring account. A degraded gateway keeps every endpoint fail-closed and disables endpoint changes, but it does not block Panelavo sign-in, site listings, or unrelated site management.

### WireGuard VPN

Standard Docker iptables-nft forwarding protection is supported by **Install WireGuard**: Panelavo adds only tagged VPN-subnet/interface exceptions to `DOCKER-USER`, leaving the default policy, containers and website rules intact. Custom Docker rules or other unknown forwarding layouts remain blocked. There is no firewall-disable or reset shortcut.

Super Admins can install and manage one lightweight full-tunnel WireGuard gateway from `/vpn`. Panelavo uses the kernel WireGuard interface `pnlwg0` and distribution-maintained `wireguard-tools`/`nftables`; it adds no container, dashboard daemon, DNS server, public Panelavo listener, or MCP tool. The root broker re-fetches the live CloudPanel administrator, holds a host-wide lock, validates the OS, kernel, endpoint, UDP port, private `/24`, routes, and firewall, then writes only marker-owned `pnlwg0` configuration, systemd, sysctl, and dedicated nftables resources. Existing WireGuard interfaces, conflicting files/routes/ports, third-party nftables names, inactive UFW, and unexpected default-drop firewalls are never adopted or rewritten.

Client profiles route both `0.0.0.0/0` and `::/0`. Verified global IPv6 receives NAT66 egress; otherwise IPv6 stays inside the tunnel and is dropped, preventing a local-network bypass. VPN clients can use public internet egress and the host's normal TCP 80/443 services, but cannot reach SSH, Panelavo's loopback listener, databases, loopback/private/link-local/CGNAT networks, rootless Docker networks, or another VPN client. The provider firewall must separately allow the selected inbound UDP port. Reachability remains unverified until a real device handshake is observed.

Each device gets a unique `/32`, `/128`, keypair, and preshared key. Its complete configuration and QR code are returned once with non-cacheable responses and are never stored in audit data; only server-side peer material is retained root-only. Device traffic values are current-interface WireGuard counters, not usage history. Endpoint, port, tunnel networks, and DNS are immutable after installation because changing them would invalidate one-time profiles. Uninstall requires an exact typed confirmation, revokes all devices, removes only Panelavo-owned networking resources, conditionally restores prior forwarding values, and deliberately leaves installed packages and unrelated VPNs untouched.

### Authentication and authorization

Browser sessions and API tokens are bound to the original stable CloudPanel account ID, so deleting and recreating a username cannot transfer credentials to the replacement account. Existing authenticated browser sessions retain their stored account binding; pending MFA challenges from before v0.1.177 require a fresh sign-in. Legacy general API tokens without an owner ID are rejected and must be recreated; already site-bound deployment tokens remain valid. MFA enable/disable signs out other browser sessions while keeping the current session. Administrator password reset, account deletion and account disabling revoke all target browser sessions as well as MCP access. General API-token lifetime and manual revocation remain unchanged.

After the CLI bridge accepts credentials and MFA when enabled, the browser receives only a random application-session identifier. Every protected route revalidates the account and current role through the bridge. Restricted site lists are selected from the user's CloudPanel assignments before they reach the browser. Profile includes self-service authenticator enrollment and disable controls: unconfirmed secrets are encrypted in `.data`, expire after ten minutes, and are written to CloudPanel only after its own MFA verifier accepts the first code.

**Passkeys** are an optional way to sign in locally with a fingerprint, face, device PIN or security key instead of the password and authenticator code. **Profile → Passkeys** adds up to 20, each with a name, and removes them one by one; adding one needs the current password, plus a current code when two-factor is on. They work without `panelavo.cloud`. Panelavo stores only each public key and its name in `.data/passkeys.json`, bound to the stable CloudPanel account ID, and reads the live account at every sign-in, so a disabled, deleted or recreated account cannot use them. An administrator's password reset, disable or delete in Panelavo removes the account's passkeys, and removing a passkey ends the sessions it started. Changing your own password, or turning the authenticator app on or off, keeps them. A password reset made directly in CloudPanel also keeps them: remove them in Profile, or reset the password in Panelavo. Passkeys belong to the panel's HTTPS domain: after a panel address change everyone signs in with the password and adds them again.

Profile also issues scoped API tokens for automation. Token secrets are shown once and only an HMAC digest is stored; expiry, revocation, per-token throttling, and current CloudPanel account/role revalidation apply on every use. Send `Authorization: Bearer <token>` to `GET /api/v1/sites`, `GET /api/v1/sites/<domain>/sections/<section>`, or `POST /api/v1/sites/<domain>/sections/<section>`. Read calls require `sites:read`; mutations require `sites:write` and still pass through the same schemas, site assignments, server-owned operation plans, and broker authorization as the browser UI. The versioned API deliberately does not expose Terminal's free-form command surface.

### AI assistant (MCP) access

Every signed-in user has an **AI access** page at `/ai-access`. AI apps connect to the user's Panelavo account (`https://panelavo.cloud/mcp`), not to one server: one sign-in reaches every server on the account, including servers added later, and the account owner can turn single servers off for AI apps in Panelavo Cloud (**Permissions → Servers AI apps can use**). The page first links to adding this server to the account, then lists the AI apps (Claude Code, ChatGPT, Claude, Codex, Cursor, VS Code, Gemini CLI, any other MCP client) with the steps for the chosen one. Claude Code comes first and installs the downloadable Panelavo plugin; the others add the account address as a connector. The same page lists connected apps, starter prompts and, for Super Admins, the reports their assistants submitted. A collapsed section keeps this panel's own address (`https://<panel-domain>/mcp`, for use without a Panelavo account or while the Cloud is unavailable), the private ChatGPT plugin, the earlier `/connect/openai/mcp` address and the Codex plugin package. The page never creates or displays a bearer token.

The steps live in `apps/registry/connect-apps.mjs`, which both the panel page and the Cloud's `/chatgpt` page render.

An MCP connection is not a second administrator account. Its single `panelavo:access` capability means “act as this Panelavo user”; every request re-fetches the live CloudPanel account by both stable user id and username, and every site tool re-resolves the user's current visible site collection. Role downgrades, assignment removal, account disable/delete, token expiry, or connection revocation therefore take effect on the next request. Password changes and MFA enable/disable revoke every MCP connection for that account. Personal bearer tokens, authorization codes, and OAuth bearer credentials are stored only as keyed HMAC digests in the private `.data` directory. OAuth access tokens are short-lived and refresh tokens rotate with replay-family revocation.

The available tools follow the live role: users can inspect assigned websites; site writers can create/update sites, manage supported site sections, domains/DNS/SSL, project endpoints, uptime checks, deployment hooks, scheduled and off-site backups, deployments, allow-listed Operations, the site-user Terminal, managed releases, proxy diagnosis, contained ACL repair, private rootless-runtime restart, and deletion; managers can also inspect server resources; Super Admins can perform host-level website and journaled migration recovery only when the bridge confirms their live CloudPanel role. Routine site-user terminal commands, deployments and non-destructive file-manager work run after live website-write authorization without another MCP prompt. Other destructive or service-disrupting tools follow the conversation policy: `Ask` tells the AI to confirm with the user in the conversation before calling (the server sends no confirmation form), and `Blocked` is refused by the server. Super Admins also get administration tools: list and manage users (role, status, sites, deletion), read and change non-secret panel settings, test notifications, check and install updates, manage the VPN service and devices, and read the audit log. Passwords, MFA, recovery codes, invitations, notification secrets, VPN device credentials, account security and the one-time phpMyAdmin sign-in remain browser-only.

For large non-Git releases, MCP can create a 24-hour artifact upload bound to the current MCP credential, live CloudPanel user, and writable website. Connector clients send sequential base64 chunks through `panelavo_upload_artifact_chunk` (up to 2 MiB decoded per call), with the exact start offset and declared total; authentication stays inside the connector. Clients that manage their own MCP credential may instead stream raw binary chunks (up to 32 MiB each) to the returned HTTPS URL with `Content-Range` and resume from `Upload-Offset`. Declare the complete size plus SHA-256 before sending data. Panelavo accepts files up to 2 GiB and marks an artifact complete only after the final checksum matches; failed, expired, and explicitly deleted artifacts never reach a website. Active artifacts are capped per account to prevent the panel store from becoming an unbounded upload area.

Long MCP deployments, backups, and allow-listed Operations can run as background jobs. Starting a job returns its ID immediately; status calls expose bounded lifecycle logs, result summaries, explicit failure and timeout state, and honest interruption state after a Panelavo restart. A resolved server operation is still recorded as failed when its aggregate run or any reported step has a nonzero exit code or times out, while retaining the bounded result for diagnosis. Jobs are bound to the originating MCP credential and current writable-site access, limited to one active job per website, retained for seven days (up to 100 per actor), and time out within 30 minutes. A job whose outcome is unknown after a restart stops blocking new work on its website once its timeout plus 15 minutes has passed. Cancelling a job sends an abort signal through the shared site service and stops the complete privileged broker process group so child builds cannot continue invisibly. Existing synchronous tools remain available for compatible clients.

Completed tar.gz artifacts can be deployed through managed versioned releases for Node.js, static-build, PHP, and Python plans. Panelavo revalidates the artifact checksum inside the root broker, rejects unsafe archive entries and archives that exceed 10,000 entries or the bounded unpacked-storage allowance, preserves existing managed environment files, checks required paths, and validates the selected server-owned plan before changing the live root. The application root becomes one atomic symlink pointer; the original directory is retained as the first rollback release. Deployment and a caller-selected public HTTPS health path must both pass, otherwise Panelavo swaps back and redeploys the previous release automatically. A one-command rollback has the same health-gated recovery behavior. At most ten site-user-owned release trees are retained. Compose artifacts are intentionally rejected here because their bind mounts and datastores require the separate data-aware deployment contract.

For rootless Compose sites that keep LanceDB in a contained bind directory such as `data/lancedb`, MCP can inventory tables and create selective snapshots with include/exclude globs. Panelavo briefly stops only that site's Compose project, archives complete validated `.lance` table trees with a SHA-256 manifest under the site user's `backups/datastores` folder, and restarts through the normal port and readiness gates. A selective restore swaps whole table directories only after checksum and structure validation, restarts the application so cached LanceDB handles are refreshed, and can require numeric fields such as `directory_donors` from a same-site JSON endpoint. A failed readiness or data-count check restores the previous tables automatically. Because interrupting a table swap could strand the site between states, snapshot and restore jobs cannot be cancelled after they start. This workflow is table-selective and is not a substitute for a complete application/database backup.

Codex CLI setup is:

```bash
codex mcp add panelavo --url https://<panel-domain>/mcp
codex mcp login panelavo
codex mcp list
```

Claude Code can use the same direct endpoint (`claude mcp add --transport http panelavo https://<panel-domain>/mcp`, then `/mcp` → **Authenticate**); its loopback OAuth redirect is accepted by dynamic registration.

The browser UI and MCP share actor-aware services for core sites, sections, domains, project endpoints, and site automation; the scoped `/api/v1` surface shares the core section service. Those boundaries retain live assignments, schema validation, endpoint ownership and health policy, exact server-owned plans, application-root containment, the unprivileged site-user boundary, operation locks, and root-broker checks.

Create permission is derived from CloudPanel's Admin and Site Manager roles. Unknown roles do not receive elevated access.

### Dashboard

Signing in opens the **Dashboard**. Its **Needs attention** list covers the websites you can open:
- monitored websites that are down;
- TLS certificates that have expired or expire within the configured warning window;
- websites whose latest deployment failed or did not finish;
- for users who can change websites, scheduled backups that failed or are retrying.

Each entry links to the website section that fixes it. A Websites card counts websites, monitored websites and websites that are down. Managers and Super Admins also see the server expiry countdown above the list, a **Server details** card below it (IPv4 and IPv6 addresses, operating system, memory, disk and uptime, read locally by the panel like the Information page's details), and the newest CPU, memory and disk sample against the alert thresholds, with the CPU steal percentage under the CPU meter. Certificate expiry comes from CloudPanel's record of each website's installed certificate, so it covers every website. For websites with uptime checks, the certificate visitors are actually served also counts, and the earlier expiry wins. On a server whose root bridge predates v0.1.260, only websites with uptime checks are covered until `sudo bash setup.sh` installs the newer bridge.

### Command palette

Press **Ctrl+K** (**⌘K** on a Mac), or use **Search** in the header, to jump to any page, website or website section you can open. Every word you type must match. Section names match the website you are viewing, so `files` opens its Files; add part of another website's name to reach that one, as in `shop backups`. Typing a tab's name, such as `data`, lists every section in that tab. **Add website** and **Sign out** are there too. Use the arrow keys and Enter, or click. In the code editor, Ctrl+K stays with the editor.

### Site list

The bridge loads sites through CloudPanel's own Doctrine entities. Admins and Site Managers receive all sites; restricted users receive only their assigned collection.

Every site-specific page and API first resolves the caller's current live site collection, then reads or changes Panelavo metadata. Missing and unassigned domains both return 404. This prevents stale assignments or local overlays from granting access when a deleted domain is later recreated for another user, and DNS alias operations are accepted only when their owning live site is visible to the caller.

A website with an open problem shows the most urgent one as a badge in the list, with a count of any others. The badge links to the section that fixes it. These are the Dashboard's checks with the same access rules: down, certificate expiry, failed deployment and, for users who can change websites, failed scheduled backups.

The website list is grouped in the configured Project-category order, with external or legacy sites under **Uncategorized** and active project endpoints immediately below their parent. An optional private label (up to 80 safe characters) can be set during creation or in website Settings. Creation uses the authoritative site-record ID returned by CloudPanel, and labels are stored against both that ID and the normalized domain, so a recreated domain never inherits an old label. Runtime, site user, status, and creation date remain available in the website-specific Settings details card rather than the main list.

### Site identity: categories, ids, and domains

panelavo chooses each website's primary system domain. On creation the user picks a project category; the next free id in that category's range becomes the stable site id and site user. New port-based applications default to the same numeric application port as the site id. Existing and custom websites keep their current CloudPanel upstream unless the operator explicitly changes it:

| Category                   | Site id range |
| -------------------------- | ------------: |
| Client projects            | `20000-20999` |
| Personal projects          | `21000-21999` |
| Business/SaaS projects     | `22000-22999` |
| Relatives/Friends projects | `23000-23999` |
| Demo/Preview projects      | `24000-24999` |
| Internal tools             | `25000-25999` |
| Reserved/Future            | `26000-29999` |

A site with id `23223` is created as `site-23223.<server-ip>.<base domain>` with site user `site-23223`; a new Node.js, Python, Docker, or local reverse-proxy application defaults to `127.0.0.1:23223`. In the default sslip.io mode this becomes `site-23223.<server-ip>.sslip.io`; the panel and database manager use `panel.<server-ip>.sslip.io` and `database.<server-ip>.sslip.io`. Custom mode uses the operator's base domain and one wildcard A record. The address mode is reconfigurable later from Settings, and changes apply to future sites. Every hostname receives its own HTTP-01 certificate; site creation waits for the initial Let's Encrypt attempt to finish and reports a visible retry action if DNS or ACME prevents issuance. sslip.io is not used for wildcard certificates. Identity reservations live in `.data/site-meta.json`; changing a runtime port never changes that identity, system domain, or Unix user.

Customer-entered domains are aliases: the Domains tab and create form add them to the vhost `server_name`, point DNS through the user's connected Cloudflare token when it manages the zone, and issue Let's Encrypt certificates covering selected domains. Manual issuance includes the system domain and exactly the selected aliases; it does not silently add apex/www companions. Site creation and domain addition expose an explicit Also serve www choice. DNS and SSL preparation operate on exactly the hostnames attached to the website. The system subdomain can be blocked with 403 or redirected to an alias; ACME challenge paths stay reachable so renewals keep working.

### Site creation

CloudPanel does not document a public REST API for site creation. Version 2.5.4's documented `clpctl` operations run inside the root-owned broker. The Node process invokes only the broker's exact sudo command, writes versioned JSON to stdin, and receives bounded JSON output. The broker owns the fixed per-type operation map, validation, argument arrays, timeouts, and generic errors. There is no generic command endpoint and no browser-supplied CLI operation.

### Git & Deploy

Each website has two path settings. **Root directory** is the application workspace used by Git, File Manager, Terminal defaults, Environment, Operations, cron working-directory guidance, and backups. **Serving directory** is CloudPanel's NGINX document root. For a PHP or static repository whose public entry point is in `public`, set the root to the repository directory and the serving directory to `<repository>/public`. Both paths are relative to the site user's `htdocs` directory. Existing sites use their current serving directory for both roles until a separate root is saved.

The Git section can initialize an existing application folder or clone into an empty one. For every newly created managed site type, Panelavo fingerprints the small initial CloudPanel scaffold. A clone can replace those exact unchanged files automatically. Other small top-level regular files require an explicit preserve-files choice; directories, symlinks, large files, or ambiguous trees stay blocked. Panelavo stages the repository, revalidates the original inventory after fetching, and keeps originals plus metadata under the site user's private `backups/preserved-git/<id>/` folder. Failed promotion restores the originals. ACME-managed `.well-known` remains intact, and a repository collision with it is rejected. SSH uses the site user's deployment key and non-interactive transport. Add the public key shown in repository connection to private repositories before cloning.

Git reads include exact local and fetched remote branches, bounded structured commit history with parent links, upstream counts, and active merge/rebase/cherry-pick/revert state. Branch creation starts from current HEAD; switching never forces or automatically stashes files. Merging requires a clean working tree and can enter explicit conflict recovery. Each actual conflicted file can be marked resolved after editing; ours/theirs replacement is available only during merge. Continue requires no unresolved paths; abort targets the detected active operation. Updating source remains fast-forward only. Existing deployment plans use allow-listed server-owned operations under the same website lock, with a five-minute Git request limit.

**Deploy latest changes** updates source files, applies the detected plan or saved **Custom deployment steps**, and checks the application response. **Update files only** skips deployment steps and can immediately affect PHP/static sites. **Deploy current files** explicitly includes local modifications. Ordinary deployments update the current application directory and may interrupt traffic; they do not promise automatic rollback. Migrations are excluded from detected plans; existing custom migrations remain visible.

Browser deployments return a saved job immediately, retain failed-step output after navigation, and mark interrupted work after a panel restart without replay. Health requires HTTP 200–399 at the relative health path (default `/`) and required Compose services running/healthy within 90 seconds. History lasts seven days, up to 100 jobs per actor, with bounded, redacted output and truncation markers. Deployment cancellation is not offered.

Automatic deployment is opt-in under deployment settings. Create a website-specific `deployments:write` token (shown once, 90-day default expiry), then POST `{ "branch": "main", "expectedCommit": "<full tested commit>" }` with bearer authentication and an `Idempotency-Key` to `/api/v1/sites/<domain>/deployments`. Poll `/api/v1/sites/<domain>/deployments/<id>`; every final status except `succeeded` must fail CI. Reject stale tested commits. These tokens cannot access unrelated APIs or another website. The UI provides GitHub Actions and generic CI examples; Panelavo does not host a runner.

Every managed application root also carries an inherited POSIX ACL for its CloudPanel site user. Panelavo initializes the ACL across existing paths when the workspace is first accessed and verifies it before section mutations, so files written by Docker containers or other runtime UIDs remain readable, writable, and traversable by the site user. This preserves inode ownership and does not make the project world-writable.

### Site operations

Operations presents one four-step path: **Review website**, **Prepare**, **Deploy**, and **Verify**. Review shows the selected application folder, public document root, assigned/current port, and other plausible application folders found by a bounded structure-aware scan. Prepare keeps blockers, repairs, and advanced commands separate. Deploy shows the server-owned plan and existing deployment controls. Each website also reports how it goes live: **direct** (plain PHP or static files, served as saved, so no deployment is needed), **build** (Composer or frontend build in place), **process** (Node.js/Python under PM2), **containers** (Compose) or **proxy** (another server). Direct and proxy websites have no build plan; deploying them is optional and only takes the recovery backup, pulls Git for latest changes and checks the health path. The website Overview shows "Not needed" instead of "None yet" for them. Verify separates runtime/application health, listener ownership and port alignment, CloudPanel proxy response, and the public website. Deployment, Runtime, Advanced tools, Scheduled jobs, and Logs have separate keyboard-accessible tabs. Detected evidence appears directly in Review; advanced commands use flat groups. The selected tab and deployment step persist in the URL. Logs and scheduled jobs load on first selection and retain their state when switching tabs. Container environment drift compares the resolved entry-service environment with that container, excluding interpolation-only `.env` values. Redeploy to apply changed Compose configuration; ordinary restart does not apply it.

Operations follow the configured CloudPanel site type; Panelavo's Docker overlay is authoritative when a Docker site is represented by CloudPanel as a reverse proxy. Repository files provide architecture evidence inside that boundary, but a detected manifest does not make an action runnable. The Operations page separates architecture evidence from tool, permission, configuration, and safety preflight checks, translates recognized tool failures into operator-facing explanations with concrete remediation, and presents server-owned deployment plans and action groups only when their prerequisites are satisfied. Missing runtimes remain visible and blocked rather than triggering an automatic installation.

CloudPanel's configured upstream/app port is the required website entry port. Operations shows that expected port, the site-owned ports currently listening, and any mismatch. Node/Python launches receive the expected port and loopback host; reverse-proxy and deployment plans verify the endpoint before reporting success. For Compose, Panelavo finds one entry service from explicit labels or unambiguous configuration/dependency evidence, keeps its container port, and maps it privately to `127.0.0.1:<site-port>` in an ephemeral runtime configuration. The temporary resolved model removes Compose-generated null or empty network IPAM placeholders while preserving configured IPAM mappings so it remains valid when loaded for execution. A warning offers **Fix port configuration** when exactly one literal short Compose mapping can be aligned; this persists `127.0.0.1:<site-port>:<container-port>`, restricts other published mappings to loopback, validates the resolved configuration and host-safety policy, and leaves Dockerfile EXPOSE/in-container ports unchanged. Direct Node/Python sites receive the same fix only for one unique numeric `.env` `PORT` with no conflicting managed dotenv, ecosystem, package-script, or live-listener evidence. Every successful source edit keeps a verified root-owned backup and requires a later restart/deploy; Panelavo never restarts automatically. Ambiguous, variable-driven, long/flow-syntax, hard-coded, or otherwise unsafe cases show exact instructions and make no edit. Additional service ports are reported for exposure through connected reverse-proxy sites.

A listener counts as ready only when the broker proves it is a safe loopback socket owned by this site's Unix boundary. A foreign listener on the configured number is a blocking collision; start/deploy actions recheck that ownership and the final HTTP probe cannot succeed against another website by accident.

New reverse-proxy sites default their upstream to `http://127.0.0.1:<site-id>`. Existing and custom sites continue to use the current CloudPanel upstream. A custom HTTP or HTTPS upstream is an advanced exception for an application that cannot follow the normal `PORT` and loopback contract, and Panelavo does not migrate one automatically.

### Project endpoints

A single application often exposes several HTTP processes on different ports — an API, an auth service, or a websocket gateway. A site writer can manage these from the parent website's **Project endpoints** card or the equivalent MCP tools. Panelavo lists only high loopback listeners that the root bridge can prove belong to the parent site's Unix user or application tree; wildcard, public, foreign, and CloudPanel-reserved ports are ineligible. Endpoint access is inherited from live write access to the parent project rather than granted as a separate per-port role.

A stopped service can be saved as a private pending reservation without creating a CloudPanel website or public proxy. Verification activates it only after the listener passes ownership and a bounded HTTP check at `/`; responses below HTTP 500 count as reachable so authenticated and not-found roots can still be proxied. An active endpoint is a normal CloudPanel reverse-proxy site with its own system domain, aliases, and SSL. Port changes are preflighted and checked again after the NGINX update; failure restores the previous upstream automatically. Child-site settings and raw vhost editing cannot bypass this gate. Deleting an endpoint removes only its reservation or child proxy, while deleting a parent remains blocked until all endpoints are removed. The older linked-service MCP tools remain compatible aliases for listing and creating endpoints.

| Configured site | Root-level contracts and managed capabilities                                                                                                                                                                                                                                                                                                                                                                                                    |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Node.js         | `package.json`, one unambiguous npm/pnpm/Yarn/Bun lockfile choice, production scripts, and PM2 ecosystem/process actions.                                                                                                                                                                                                                                                                                                                        |
| PHP             | Composer validation and locked production installs, Laravel cache/storage/queue/migration actions, WordPress checksum/cache/cron actions, and an optional root Node.js frontend build.                                                                                                                                                                                                                                                           |
| Python          | uv, Poetry, Pipenv, or pip dependency workflows; isolated `.venv` support for pip; and Django deployment checks, static collection, and migration actions.                                                                                                                                                                                                                                                                                       |
| Static          | A directly served root `index.html`, or an explicit root production build. Panelavo never guesses the generated output directory or rewrites the document root.                                                                                                                                                                                                                                                                                  |
| Reverse proxy   | Availability and listening-port checks for CloudPanel's configured upstream; repository manifests do not replace the upstream contract.                                                                                                                                                                                                                                                                                                          |
| Docker          | One supported Compose file (in the application root or a discovered subfolder such as `docker/`), a private rootless daemon and image store per site user that a site-write user can self-initialize once `setup.sh` has provisioned the host, entry-service/container-port detection, loopback port mapping and verification, safety validation, status/logs, lifecycle actions, and explicit two-phase migration from legacy rootful projects. |

Detection is intentionally rooted at the configured application directory and does not recursively discover deployable subprojects. Workspaces need runnable root scripts or explicit root-level configuration. Dependency installs follow the selected lockfile instead of updating it; ambiguous or missing lockfile/tool combinations block the plan. Relevant upstream behavior is documented by [npm](https://docs.npmjs.com/cli/commands/npm-ci/), [pnpm](https://pnpm.io/cli/install), [Yarn](https://yarnpkg.com/cli/install), [Bun](https://bun.sh/docs/pm/cli/install), [Composer](https://getcomposer.org/doc/01-basic-usage.md), [WP-CLI](https://developer.wordpress.org/cli/commands/), [uv](https://docs.astral.sh/uv/concepts/projects/sync/), and [Django](https://docs.djangoproject.com/en/dev/howto/deployment/checklist/).

The browser submits validated action or plan identifiers, never executable text. The server expands them into fixed argument arrays with no shell, runs them in the configured root under the intended site user or narrowly authorized host scope, bounds time and output, and takes a per-site lock so two operations cannot overlap. Recommended plans stop on the first failed step. Laravel and Django migrations stay separate destructive actions and require explicit confirmation.

Docker sites use an independent rootless daemon owned by the CloudPanel site user. Panelavo passes its exact Unix socket for every non-interactive command and never retries against the host daemon. The rootless setup tool's Docker context supports direct SSH `docker` commands; Panelavo does not add a competing `DOCKER_HOST` profile export. Ordinary lifecycle actions are available to site-write users because they expose only what the same Unix account can do through SSH. Initialization, host packages, rootful migration/recovery, and legacy cleanup remain explicitly confirmed Super Admin operations. No account is added to the root-equivalent [`docker` group](https://docs.docker.com/engine/install/linux-postinstall/).

The Operations readiness panel checks the per-user systemd manager and D-Bus, linger, subordinate UID/GID ranges, socket, rootless security mode, storage/cgroup/network support, image-store usage, reclaimable data, and filesystem space. Images and volumes live under `/home/<site-user>/.local/share/docker`, so base images are duplicated between sites. Userspace port forwarding may make a proxy address appear as the immediate container peer; applications should trust CloudPanel's configured forwarded headers, not use that peer IP for authorization. Published ports below 1024 are unsupported.

Container managers can opt in to mounting their site's exact `/run/user/<site-uid>/docker.sock` at `/var/run/docker.sock`. In the native panel, open **Operations → Prepare**, review the requesting services and Unix identity, and authorize **Rootless socket access**. This grants those services control of the entire site-user daemon, including its other containers, images, volumes, and files accessible to that Unix user; commands issued through the socket can bypass Panelavo's Compose restrictions within that user's authority. It is not a restricted Docker API. Only a signed-in browser session with website-write access can authorize or revoke it; ChatGPT cannot grant this permission, but can deploy after it is granted. The root-owned grant binds the site identity, UID/GID, application root, selected Compose file and exact service/source/target mounts. Changes to that scope require another review. Socket ownership, the private runtime directory and actual rootless mode are checked again before execution. Rootful sockets, other users' sockets, aliases, unrelated outside-root paths, and volume-driver options remain blocked. Revoking prevents future Panelavo deployments with the mount; it does not stop existing containers or undo daemon changes. Remove the mount and recreate its containers to end existing access.

Legacy rootful projects migrate in two confirmed phases. **Prepare** pulls or builds one service per request in the private daemon while the live project keeps serving; changes to Compose, images, containers, subordinate ranges, or bind ownership invalidate the expiring manifest. Named/external volumes, out-of-root paths, unsupported features, and ambiguous or conflicting owners block migration. **Cut over** stops but retains rootful containers, journals ownership, maps root-owned files to the site UID/GID and a container id `n >= 1` to `subordinateStart + n - 1`, reapplies named/default site-user ACLs, starts only prepared images with `--no-build`, and verifies containers, health, loopback ports, bind access, and HTTP. A failure restores ownership and ACLs and restarts the retained rootful project; an incomplete journal remains a visible recovery blocker.

Operations execute synchronously in a bounded request against the live application root. They do not create atomic releases or automatically roll back code or databases. Back up application data before destructive framework actions and use a separate recovery procedure if a later step fails.

The Operations page also shows an auto-detected **Runtime** panel: PM2 processes (status, CPU, memory, restarts, uptime, PID) with per-process controls, the site's Docker Compose containers (state, health, published ports), site-owned listening ports, and a `.env` drift check that compares configured keys against the running process environment. Only key names and sync verdicts reach the browser — values never do. State is sampled synchronously on load and manual refresh; Panelavo does not stream or poll continuously.

### Environment management

The website's **Deploy › Environment** section is an Environment manager that auto-detects `.env`, `.env.local`, and `.env.production` in the configured application root and edits them with comment-preserving rewrites. The primary `.env` is mirrored into a marker-tagged export block in the site user's `~/.profile`, so login shells, cron jobs, and terminal sessions see the same variables, and PM2 launches from Operations inject the `.env` variables directly (CloudPanel's expected `PORT` always wins over a conflicting `.env` entry). Applications therefore receive their configuration whether or not they parse `.env` themselves. Environment values are loaded and rendered only for users who can manage the website.

### Backups

Each website has a Backups tab that creates on-demand or scheduled, on-server snapshots: a gzip tar of the application root plus a `clpctl` gzip export of each selected database, written under `/home/<site-user>/backups/<id>/` with a manifest. Daily or weekly schedules run at a selected UTC hour from the single Panelavo process and retain the newest 1–100 snapshots. A backup is created atomically — any failed step removes the partial snapshot. Restore extracts the archived files over the live tree and imports each database back into its existing CloudPanel database. Database dumps are signed when Panelavo exports them; a dump without a valid signature (an older backup, or one edited since) is imported with the database's own user rather than the server's administrator account; delete removes a single snapshot. Backups take the same per-site lock as Operations, so two heavy jobs cannot overlap on one website; a scheduled run records a skipped outcome when that lock is busy. On-demand jobs run synchronously; `setup.sh` configures the panel's Nginx proxy to keep their bounded requests open. Snapshots are browsable and downloadable from the File Manager (open the `backups` folder) or over SSH/SFTP for large archives.

An optional per-site S3-compatible destination streams a complete snapshot bundle to S3, Backblaze B2, Cloudflare R2, or a compatible HTTPS endpoint after each successful scheduled backup. Operators can also copy an existing local snapshot, list and delete remote copies, or restore one. Restore is local-first: Panelavo downloads the bundle into a private runtime staging directory, validates and imports it into `/home/<site-user>/backups/<id>/`, then uses the existing restore path. Access keys are AES-256-GCM encrypted in `.data/backup-destinations.enc`; secret keys are never returned to the browser.

Restore remains deliberately honest: it overwrites files in place rather than reproducing an exact point-in-time state (files created after the backup are not removed, and a database deleted since the backup is skipped because it cannot be recreated without its credentials). The archive contains only the configured application root under `htdocs`; it does not include the per-user rootless image store under `~/.local/share/docker`.

### Notifications

Every page shows which server you are in: the top bar names the **server nickname** and its physical **location** (the IP appears on hover, or in place of the location when none is known). Pages name themselves in their own heading, so the top bar has no page trail; a small trail above the heading appears only where it leads back somewhere (Websites → Add website, and website workspaces). Super Admins set the nickname, location and **server expiry date** (the last day the server is paid for) in **Panel settings → Server identity**; they are stored in `.data/panel-settings.json`. The nickname is this server's only name: Panelavo Cloud shows it too, after its next sync (every 10 minutes). An empty location falls back to Panelavo Cloud's IP-based location estimate, which the panel saves whenever a user with a linked Panelavo account loads the server list (and in the background at most every 15 minutes per user while they browse). The panel also keeps its own uptime record: it notes every 5 minutes that it is running (`.data/panel-uptime.json`, 90 days), and a gap over 11 minutes counts as downtime. Managers and Super Admins see a countdown on the Dashboard: it turns amber with a banner in the last 60 days, red with an alert in the last 14 days and after expiry, and the monitoring scheduler sends one email/webhook notification as each stage begins (topic "Server expiry date approaching"). Moving the date on renewal resets the countdown and its alerts.

Super Admins can configure panel-wide SMTP email and a generic HTTPS webhook from Settings. Webhook payloads include generic fields plus Slack-compatible `text` and Discord-compatible `content`. SMTP passwords and webhook URLs are stored in the AES-256-GCM encrypted `.data/notification-settings.enc` store; saved passwords are never returned to the browser. The Settings card can send a live test before monitoring rules are enabled.

Alerts are grouped by topic, and each topic can be switched off:

- **Websites:** a website down or back up, a TLS certificate expiring, a failed deployment (including ones started by a deployment token), a failed scheduled backup.
- **Server:** CPU, CPU steal, memory or disk over its threshold, low disk space, pending security updates or a reboot, a degraded database gateway, an available Panelavo update.
- **Security:** sign-in, passkey or two-factor attempts blocked by the rate limit (at most one alert per address every 15 minutes), and a new Super Admin, whether created, promoted or invited.

Test notifications always send. **Recent deliveries** lists the newest notifications with each channel's result and error. A failed channel is tried again after 1 and 5 minutes, and can be retried by hand.

The existing one-minute resource sampler evaluates panel-wide CPU, CPU steal, memory, and root-disk thresholds by default, with disk warning at 75% and CPU steal at 10%. CPU steal is the share of each minute the hypervisor gave this VM's CPUs to other guests, read from the same `/proc/stat` counters as CPU usage; it stays at 0 on dedicated hardware, and the regular CPU percentage still counts it as busy time. A threshold must remain breached for the configured number of samples before an alert is sent; the same debounce applies before a recovery notice. Each website can enable a 1–60 minute HTTPS uptime check from its Settings tab. The sites list shows the last persisted up/down state, and repeated failures plus recovery produce notifications. Enabled checks also inspect the live TLS certificate every six hours and warn before the configured expiry window. Panel update availability and host security-maintenance state are checked every six hours, storage protection checks every fifteen minutes (it reads disk usage in the panel and calls the root broker only from 75% used or when growth is paused), and scheduled backup failures notify immediately. Monitoring configuration and state survive restarts in `.data/monitoring.json`. The Resources page charts the last hour, 6 hours or 24 hours of one-minute samples, or 7 or 30 days of hourly averages (no longer range is offered: the history keeps nothing older). In a metric’s details, hovering the chart or moving along it with the arrow keys shows the value at that time, and a click or Enter opens a snapshot of that moment: CPU, steal, load averages (recorded from v0.1.380), memory and disk. Top consumers are measured live and not kept in the history, so a snapshot says so instead of showing them. It opens at once with the newest sampled CPU, memory and disk percentages and the history charts (the CPU charts draw steal as a dashed line, and the CPU details download a **CPU steal report** for the VPS provider: a readable `.txt` report with the server's hostname, public IPs, virtualization and vCPUs, how steal is measured, a summary, the periods above the steal alert threshold, sampling gaps and every row, or the same rows as `.csv`; the 24-hour range gives one row per minute, the 30-day range one row per hour with the average and worst minute, all in UTC); live totals and per-website usage fill in when the process snapshot arrives. The page refreshes once a minute, and each refresh fetches only history points newer than those it already shows; a 55-second server cache shares one process scan between concurrent viewers.

### Site terminal

Each website has a Terminal tab that executes one command line at a time strictly as the site's Unix user through a non-interactive login shell — the same privilege boundary as that user's own SSH access, never root. Commands run in a validated working directory inside the site home with a bounded timeout and bounded output, and `cd` persists between commands. The tab also documents how to connect an external SSH/SFTP client as the same site user. Long-lived processes belong in PM2 or Compose, not the terminal.

### File uploads

The file manager accepts individual files up to 64 MiB. Because these interactive uploads are base64-encoded JSON, `setup.sh` idempotently configures the panel's Nginx vhost with a 96 MiB request-body allowance and validates the configuration before reloading Nginx. Large MCP artifacts use resumable connector or raw HTTP chunks, and setup disables Nginx request buffering so a chunk is not copied to proxy temporary storage before Panelavo receives it. Archive compression and extraction support ZIP, 7z, RAR, tar.gz, and tgz. Every file manager action runs as the website's site user, with exactly the permissions that user has over SSH: files owned by root or by a container user cannot be changed there. Extraction accepts a destination folder that does not exist yet; Panelavo creates it inside the site home as the site user. Tar archives are listed before extraction and reject absolute paths, parent traversal, symlinks, hard links, and special entries.

### Panel updates

Super Admins can check and install Panelavo updates from Settings. `setup.sh` seeds the public HTTPS update repository from `PANEL_UPDATE_REPOSITORY` or the checkout's compatible HTTPS `.git` origin; it can be changed later and is persisted in `.data/panel-settings.json`. Without an explicit or inferred repository, Settings remains usable and asks the operator to configure one before checking. An update check reads the candidate release version, commit, and required broker protocol, verifies the installed broker, and offers installation only when the repository contains a strictly newer stable version with an exactly compatible broker. An older repository is shown as behind the installed server, while a different commit that reuses the installed version is blocked as a release error. Panelavo clones an accepted release into a private staging directory, repeats the version-direction and broker checks, installs the locked dependencies, and requires a successful production build before synchronizing the release. `.data` and `.env.local` are preserved. Only the `panelavo` PM2 process reloads, so managed websites are not restarted.

When a release raises the broker protocol on a server that already hosts websites, run `PANELAVO_BROKER_ONLY=true bash setup.sh` as root from a checkout of that release first: it refreshes only the root broker and restarts nothing websites use (see DEPLOYMENT.md).

The updater intentionally runs as the panel site user, not root. While an update is queued or running, Panelavo displays a maintenance screen and rejects normal authenticated API operations; panel pages remain renderable behind that screen so maintenance mode never becomes a server-rendering error. Hosted websites remain online. Before cloning and building, the updater verifies that the application directories are writable by the panel site user; trusted `setup.sh` repairs legacy root-ownership drift before deployment. Release synchronization never attempts to preserve staged owner or group metadata. The detached worker survives the Panelavo reload and retains its lock until verification finishes. It saves one working code/build/dependency copy in `.data/previous-release`, reloads only `panelavo`, and requires a different running PID plus a ready response on the private port before recording success. Activation or readiness failure restores that copy, reloads Panelavo, and reports whether recovery succeeded. Runtime `.data` and `.env.local` are excluded from both synchronization directions. `.data/update-recovery.json` preserves recovery progress; an unfinished or failed recovery blocks another update from overwriting its copy. This is an in-place code recovery, not an atomic switch or a runtime-data rollback; abrupt worker loss or power failure leaves a journal that the trusted boot helper resolves before PM2 starts; invalid evidence or failed verification still requires manual inspection. Host-level migrations are never executed automatically: a missing or incompatible broker blocks before build and deployment and displays the trusted `setup.sh` recovery instruction directly in Settings. Expected validation failures are shown there as well; unexpected build or deployment failures continue to point to `.data/update.log`. Update progress and failures persist in `.data/update-state.json`.

The installer grants the panel service user one exact passwordless sudo command:

```text
NOPASSWD: /usr/local/libexec/panelavo/panelavo-broker
```

Never grant raw PHP, `clpctl`, `bash`, `sh`, or unrestricted sudo to the panel service user. The broker and bridge are root-owned, accept no command-line arguments, validate a versioned JSON protocol, and cannot be replaced by self-update. Trusted setup also overrides CloudPanel's stock all-user `clpctlWrapper` grant for every non-service Unix user, so a website Terminal or SSH account cannot turn that wrapper into host administration; Panelavo's broker remains the only privileged path.

PHP versions are discovered from `/etc/php`. The create form deliberately prefers CloudPanel's Generic PHP vhost template, independent of the order returned by the server. CloudPanel 2.5.4 compatibility fallbacks for Node.js and Python are isolated in the live adapter because no authenticated options page was available during discovery. Validate these against the target server before production use.

## Security assumptions and limitations

- State-changing API requests require JSON, same-origin fetch metadata, and a matching configured origin when supplied.
- Login, passkey, MFA, and site creation have in-process rate limits. Use a shared trusted rate limiter before multi-instance deployment.
- API responses are non-cacheable. Middleware sets CSP, anti-framing, MIME-sniffing, referrer, and permissions headers.
- Audit logs are structured and centrally redact passwords, MFA codes, cookies, CSRF values, and authorization data.
- VPN secrets and complete client profiles are one-time browser payloads; VPN audit events retain only the action and non-secret device identifier.
- Operations are allow-listed server plans with exact argument arrays, root containment checks, per-site serialization, bounded output, and role-aware host access; repository content never becomes a browser-supplied shell command.
- Passwords are never persisted, echoed by APIs, or written to browser storage. A failed create clears the site password.
- TLS verification must remain enabled in production.
- The live authenticated parsers require a credentialed staging acceptance test before production. See the checklist below.
- True release-directory zero-downtime deployments and staging/clone environments remain roadmap items. Both require an explicit design around CloudPanel's authoritative document root; the current after-pull plan operates in place.

## Live acceptance checklist

1. Set a strong `SESSION_SECRET`.
2. Set a separate `CREDENTIALS_ENCRYPTION_KEY` with at least 32 characters.
3. Confirm a trusted TLS chain, or explicitly accept the documented development-only risk.
4. Test an admin, site manager, restricted user, MFA user, and invalid password.
5. Confirm the restricted account sees exactly its assigned sites and cannot call `POST /api/sites`.
6. Create a disposable site of each supported type, confirm it appears, then remove it through the original CloudPanel UI.
7. Confirm the original CloudPanel interface on port 8443 still works (over an SSH tunnel when the firewall rule is active).
8. Confirm the database manager at `https://database.<ip>.<base-domain>` serves phpMyAdmin with a trusted certificate, accepts a database user's credentials, and that a site's "Manage" button opens it already signed in.
9. Before production VPN use, run the documented disposable-VM acceptance pass, add only the required provider UDP rule, and keep provider-console recovery available while validating firewall behavior.

## Commands

```bash
npx pnpm@10.12.1 dev
npx pnpm@10.12.1 typecheck
npx pnpm@10.12.1 lint
npx pnpm@10.12.1 test
npx pnpm@10.12.1 audit
npx pnpm@10.12.1 build
npx pnpm@10.12.1 start
```

## Project layout

```text
src/app                 pages and application-owned API routes
src/components          auth, layout, sites, and local UI components
src/schemas             shared browser/server validation
src/server/auth         opaque application sessions
src/server/cloudpanel   version-isolated live CloudPanel adapter
src/server/sites        site metadata, type overlay, and Operations policy
src/server/security     origin checks, limits, and redacted logs
src/server/storage      private atomic JSON persistence
src/types               CloudPanel adapter contracts
```

Remote panel controls (v0.1.122): full-scope Super Admin connections expose panel address changes, server sharing and user invitations on the selected server. Both panels must run this release; older limited links require reauthorization. Address changes retain the existing same-panel HTTPS proof and peer acknowledgement flow. Remote pages request only their section; account/site reads are deduplicated only within a server render, and host software inventory is cached for 30 seconds after checking live authority. Deployment needs no broker or hosted-application restart.
Navigation completion observes both pathname and query string so switching remote tabs does not leave the loading overlay blocking an already rendered page.

### Concurrent session persistence

Session startup shares one disk load, and atomic saves run in order. Refreshes cannot restore revoked sessions. Persistence failures remain best-effort and are retried on later requests; no session format or deployment migration is required.

### Adaptive update status polling

Visible idle tabs check update status once per minute, switching to every two seconds when an update is detected. Hidden tabs pause checks and refresh when visible again. Requests never overlap and are cancelled on hiding or unmounting; the maintenance lock survives transient failures. This frontend change needs only the normal panel build and reload.

### Optional Panelavo Cloud registration

Super Admins can optionally register this installation from **Panel settings → Panelavo Cloud account** using a one-use code from the private `panelavo.cloud` owner view. Reporting starts disabled and sends only a random installation UUID, the public server IP, the Panelavo version, and report timestamps. Daily reports are best-effort; local operation never depends on the cloud. Disconnect stops reporting, and the registration controls also support erasing the installation's cloud history.

The separate service in `apps/registry` keeps Panelavo Cloud accounts, encrypted per-user OAuth delegation, optional encrypted SSH keys, server connection metadata, owner-entered legacy client records, and installation/version history. A new signup opens optional setup. Returning users land on Dashboard. The sidebar links to Servers, AI assistants, Permissions, SSH access, Activity and Account. Only the Cloud owner sees Administration. Passive reporting credentials remain unrelated to cloud management and cannot access a server. **Open in panel** sends the browser to the selected server in a new tab through Login with Panelavo; the server creates and owns the connection-bound native session. Panelavo Cloud does not embed or proxy the interface and never receives that session cookie. The server preserves linked cloud identities in encrypted `.data/panelavo-sso.enc`, Cloud and Account SSH authorizations in private `.data` stores, sessions in the normal `.data` session store, and `.data/cloud-interface.json` while deprecated frame endpoints remain for compatibility. See [Panelavo Cloud deployment](apps/registry/README.md).

Each panel keeps a readable activity log in `.data/site-activity.json` (90 days, at most 3,000 entries), separate from the hash-chained audit log: files uploaded, edited or deleted, domains and SSL, terminal and account SSH commands, Git, deployments, backups, databases, cron jobs, security, environment keys, website lifecycle and Super Admin user and update changes, each with who did it, from where (browser, API, AI assistant or automatic) and whether it failed. It is recorded once at the shared site services, so every surface is covered. It never stores file contents, passwords or environment values; commands are kept with recognisable secrets (password and token flags, `*_PASSWORD=`-style variables, URL credentials, bearer headers, `mysql -p`) masked, so treat commands as visible to everyone with access to that website. The read-only `panelavo_list_activity` MCP tool returns it from a sequence cursor: Super Admins see everything, other users only the websites they can open, and server-wide entries (account SSH, panel users, updates) are for Super Admins only.

The v0.1.196 Cloud permission controls save in place. Saving one card preserves pending edits elsewhere; **Save changes** saves all pending controls, and failed saves retain their selections. A protected JSON response confirms the stored value before the card shows Saved. The page warns before leaving with unsaved changes and refreshes inherited values without replacing pending selections.

The v0.1.195 Cloud permissions page adds collapsed Advanced controls for individual features and operations at account and server scope. Each control shows its saved or inherited value, saves explicitly, and can reset to the inherited rule. Sensitive arguments and live native permissions still apply. Disconnecting an app removes its authorization, bound credentials and pending approvals while preserving other active authorizations and the shared client registration.

The v0.1.194 Cloud interface uses compact summary cards, icons and progressive disclosure across those routes. Servers lead with IP, editable label, estimated region, version and linked local account; search filters the visible cards immediately while retaining the normal GET result, and non-secret IP values can be copied directly. ChatGPT access is organized into focused tabs for connection, permissions, SSH and activity. Permission changes still save explicitly through the existing CSRF-protected forms; changing a visible tab or filter never changes policy or server state.

### Bounded concurrent website monitoring

Website uptime and TLS checks run through four workers instead of a sequential queue. A slow or failing site no longer delays every later site, while the existing twelve-second network limits, failure thresholds and recovery alerts remain in place. HTTPS response bodies are cancelled after checking headers to release resources. Only the Panelavo process needs reloading; hosted applications are unchanged.
### Complete server information

The Information page shows the copyable panel address, IPv4 and IPv6 addresses, hardware capacity, uptime, operating-system maintenance, and detected software versions. Hardware, OS and addresses are read by the panel process and render immediately; maintenance and software versions stream in afterwards because they run many host tools.

### PHP website creation ports

PHP creation checks the selected runtime's next CloudPanel pool port against reserved ports and live listeners. A conflict blocks only that PHP version and asks the user to choose another; unrelated legacy application ports no longer block all PHP creation. Panelavo creation requests are serialized. Deploy the updated root-owned bridge with v0.1.131; existing sites and Admin assignment boundaries remain unchanged.

The self-updater resolves PM2 from the panel site user's PATH before staging and uses that executable to reload only Panelavo. Both shared /usr/local/bin and distribution /usr/bin installations are supported; missing PM2 blocks before deployment.

Legacy MCP clients use credential- and live-actor-bound in-memory HTTP sessions so negotiated capabilities survive across requests. Sessions expire after 30 minutes of inactivity, are capped globally and per credential, and are lost on a Panelavo restart; clients must initialize again. Every HTTP request still authenticates against live CloudPanel access. Routine site-user terminal commands, deployments and non-destructive file-manager work do not require elicitation; live permissions and broker restrictions still apply. Other sensitive actions follow the Permitted/Ask/Blocked conversation policy described above; the server no longer issues confirmation forms.

Direct MCP tools are available for common website work: `panelavo_list_files`, `panelavo_read_file`, `panelavo_write_file`, `panelavo_upload_file`, `panelavo_read_site_log`, and `panelavo_restart_site` (PM2 or rootless Compose). `panelavo_read_site_log` returns at most 512 KiB with its byte positions and reads further back with `offset` and `limit`; PM2 logs are named `.pm2/<file>`. They reuse the validated File Manager, Logs and Operations services, including live website-write authorization, contained paths, size limits and restart preflight. Generic section and terminal tools remain available. Reconnect an existing MCP client if it caches the tool list.

The update launcher normalizes shell line endings before execution and records worker startup or early-exit failures. Queued attempts that never enter the worker expire after two minutes on the next status check, releasing maintenance mode without interrupting an active build or reload.

When both a domain and its www alias are attached, the Domains tab offers a preferred-address selector: the domain without www, the www address, or both. Redirects preserve the path and query. Both names still need valid certificates. Application-level redirects may also apply.

## AI skills and guides

`plugins/panelavo/skills` holds six short guides: `panelavo` (basics, permissions, which tool does what), `launch-new-website`, `deploy-website`, `fix-website-problem`, `backup-and-restore` and `report-panelavo-issue`. The panel's `/mcp`, the plugin gateway and Panelavo Cloud all serve them with the connection through the MCP skills extension, so AI apps that support it need no download. Every other app can read the same text with the `panelavo_get_guide` tool, and the plugin packages include all six. The Cloud is deployed without the rest of the repository, so `apps/registry/skills` is a copy: edit the plugin's files, then run `node scripts/sync-cloud-skills.mjs`.

The repository is also a plugin marketplace, once these files are on its `main` branch. Claude Code: `/plugin marketplace add mehebub648/Panelavo`, then `/plugin install panelavo@panelavo`. Codex: `codex plugin marketplace add mehebub648/Panelavo`, then `codex plugin add panelavo-servers@panelavo`. Both connect to Panelavo Cloud.

## ChatGPT web and portable plugin connections

The v1.3.0 production plugin source in `plugins/panelavo` connects to `https://panelavo.cloud/mcp`. Users sign in with their Panelavo Cloud account and explicitly authorize the app to access its connected servers, including servers added later. Nine gateway tools provide issue reporting, task guides, account profile, connected-server discovery, direct cross-server website listing, compact action discovery, read and change wrappers, and separately enrolled Account SSH. Every action uses an exact returned `serverId`, the selected server's current schema and live local permissions. The Cloud account can set Permitted, Blocked or Ask policies by account, server, native tool and operation. Unknown actions always Ask. Non-secret user and panel administration requires renewed app consent and a live local Super Admin; passwords, MFA, recovery data, invitation secrets and browser sessions remain browser-only. Account SSH also requires exact native approval for the server and Unix account. Allowing SSH displays a warning because root or passwordless sudo commands can bypass other tool blocks and confirmations. No local password, delegation token or SSH private key is sent to ChatGPT. App connections last up to 30 days and can be revoked at `https://panelavo.cloud/chatgpt`; changing the Cloud password also invalidates them. Private installation is separate from public directory publication.

The native AI Access pages and existing gateway connections below remain supported for compatibility.

The hosted gateway below (`https://<panel-domain>/connect/openai/mcp`) is the earlier way to connect and stays available for existing connections. It needs `PANELAVO_PLUGIN_ENABLED=1`. New connections use the panel's own `/mcp` address or Panelavo Cloud, as shown on **AI access**.

The portable source package remains in `plugins/panelavo` for Codex desktop and local plugin marketplaces. A signed-in user can download it from the collapsed section in **AI access**; its `mcp.json` declares OAuth with dynamic client registration and points at the Panelavo account (`https://panelavo.cloud/mcp`). It is not the ChatGPT web import path. `?connection=panel` still builds the earlier package for this panel's hosted gateway; that one needs `PANELAVO_PLUGIN_ENABLED=1` and otherwise returns that administrator action instead of a broken archive. The included skills provide the port, deployment, health, permission, and safety context automatically.

The same section of **AI access** leads with a Claude Code plugin download (`/api/profile/panelavo-plugin?client=claude`). That ZIP is a one-plugin local marketplace (`panelavo-claude/.claude-plugin/marketplace.json`, marketplace `panelavo-local`, plugin `panelavo`) whose `.mcp.json` points at the Panelavo account (`https://panelavo.cloud/mcp`; this panel's gateway with `&connection=panel`) and which reuses the portable plugin's version, metadata and Panelavo skills; install it with `/plugin marketplace add ./panelavo-claude` and `/plugin install panelavo@panelavo-local`. Claude registers itself through dynamic client registration with its `https://claude.ai` or loopback callback, so no credentials are packaged and no server change is needed.

The plugin connection service uses each source server's existing browser OAuth flow. Live account permissions still apply on every request; passwords remain on those servers. Connections expire after 30 days and can be disconnected in the setup browser or revoked on the originating server's AI Access page. Existing compatible OAuth grants and personal-token clients remain supported by the underlying MCP transport.

The prior public-review gateway at `https://connect.panelavo.cloud/connect/openai/mcp` was retired on 2026-12-18; existing private panel-origin connections retain their original tools and grants. The current source instead uses the Cloud account gateway described above, preserving the light/dark icons and documenting its tools. Public installation still requires OpenAI's saved-draft checks, review, and publication. See [public review preparation](docs/PLUGIN-PUBLIC-REVIEW.md).

Connected-account labels and the server list include detected server IPs. Read-only accounts remain read-only; website-write accounts can create, host, deploy, edit and delete sites and manage domains, SSL, files, databases, environment, cron and backups within their live permissions. Destructive or disruptive actions retain confirmation.

The service does not call a paid OpenAI API or collect payments. It uses the operator's existing hosting resources; users' ChatGPT/Codex plans and limits still apply. The downloaded ZIP is a private package; it is not a public directory publication.

Deployment diagnostics distinguish application HTTP health from listener verification. A site-owned public listener is reported as a bind-address problem; configure loopback binding before retrying. New-site creation explains that the default application port matches the site ID and displays the actual configured upstream; existing sites are not reassigned. Artifact upload responses include connector chunk, authentication and resume instructions; the optional raw HTTP URL still requires the same MCP credential that created the upload.

Removing a domain from a website detaches its alias and related redirect settings. It preserves DNS records; remove provider DNS separately when intended.

Website Settings shows the project folder separately from the advanced public web folder and upstream. Saves submit changed fields only. Routing changes show the exact old and new upstream for confirmation; they do not restart or reconfigure the application.

Environment edits prompt before file switches or page navigation discard them. If Environment cannot load, its section shows a retryable error card instead of an empty page.

After creating an application website, the website list shows its exact assigned website port and next steps. Docker examples publish to 127.0.0.1 only; the website port is the host side of the mapping, separate from the container's internal port.

The website workspace has seven tabs: **Overview** (Overview, Settings), **Deploy** (Operations, Git, Environment, Logs), **Files**, **Terminal**, **Data** (Databases, Backups), **Domains** (Domains, SSL/TLS) and **Advanced** (Security, SSH/FTP, Vhost, Cron jobs). A tab with a single section, such as Files or Terminal, has no second row. A second row lists the sections of the active tab, and each section shows only its own content. Every section keeps its own URL, so existing links and browser Back/Forward still work. Opening a website (`/sites/<domain>`) lands on its **Overview**. It shows:
- the website's open problems, each linked to the section that fixes it;
- uptime, certificate and latest deployment. For websites with uptime checks, this includes uptime over 24 hours and 30 days, average response time, and an hourly strip for the last day;
- scheduled backups, for users who can change websites;
- type, runtime, site user, roots and domains.

Project endpoints show only Overview (without deployments or backups), Settings, Domains and Access.

Website Settings can align the proxy with an already-running application owned by that website. The target must be a healthy private loopback listener and cannot belong to another website; Panelavo checks it again after saving and restores the previous proxy setting if it stops responding.

Git & Deploy uses Deployment, Changes, Branches, History, and Connection & Recovery tabs. Deployment presents the primary deploy workflow and a separate Update files only card, which skips build, migrations and application restart and can immediately change PHP/static pages. Branches offers local/remote switching, creation, upstream selection, and merge review. History draws actual commit-parent connections with an accessible text list. Connection & Recovery provides repository keys, explicit file preservation and active conflict recovery. Tab selection persists through refresh and browser history. Automatic deployment tokens and generated workflows are available only after saving enablement; workflows use the saved branch.

The website Domains page separates read-only Check DNS status from Configure DNS & HTTPS, which can create missing records in connected Cloudflare zones and issue or activate the covering certificate. Saving a DNS record leaves it pending until a fresh lookup verifies it; a successful provider write alone is never shown as verified DNS. Adding addresses and creating websites retain their automatic DNS/certificate preparation and report any remaining work. Installed certificates are displayed below without competing issuance controls. Alias metadata reflects the addresses CloudPanel successfully accepted.

Global Cloudflare DNS manages connected provider zones and records. Attach an address to a website through that website's Domains tab; changing DNS alone does not attach it to a website.

Website Domains shows Your domains before the system-domain controls. Its certificate display shows active trusted certificates first and keeps inactive certificates in collapsed Certificate history. Expanding history only changes the display; the separate certificate administration controls remain available as before.

HTTPS readiness requires the covering trusted certificate to be active. Panelavo activates an existing matching certificate when possible and reports activation failures instead of claiming success.

When a domain and its www companion are served together (at site creation or when a domain is added), Panelavo redirects www to the bare domain by default; the create and add forms, and later website Domains, offer Use www or Keep both instead. Both names stay on the certificate. Plain HTTP and the other name go to the preferred HTTPS address in one 301, with path and query kept once, and a system domain set to redirect goes straight there too. Adding a domain never changes an existing pair's choice; pairs saved before this default keep serving both addresses. After a domain is added, its preferred address changes, or DNS & HTTPS is configured, Panelavo reads the home page through the local web server and warns when its canonical URL or og:url still names the temporary system domain.

Operations always displays Website traffic with the configured private port and any detected website-owned ports. If listener inspection is unavailable, Panelavo reports that uncertainty and blocks ownership-dependent actions instead of claiming the application is stopped.

DNS preparation preserves a valid www CNAME that already leads to this server. A conflicting CNAME is reported with instructions to change it in Cloudflare; Panelavo does not overwrite it automatically.

Domains distinguishes direct DNS from Cloudflare proxy DNS with a verified origin. Proxy edge addresses do not have to match the server address: connected provider records must prove the origin and the hostname must resolve publicly. HTTPS and application health are checked separately.

Settings shows the exact safe reason when a port is reserved, owned by another project, cannot be inspected, or fails health checks. A failed upstream change explains whether the previous proxy setting was restored.

After a successful domain change, installed certificate coverage and active status refresh immediately on the same page.

Git failures distinguish authentication, dirty working trees, diverged history, missing upstreams, missing identity, empty history, SSH host identity, and network failures. Recovery messages identify the relevant repository view without exposing raw command output or recommending deletion of existing application files.

Connection & Recovery exposes the website public deployment key before cloning. Failed key reads offer a read-only Retry without creating credentials. Conflict Files links open the actual File Manager route.

When clone preserves an existing root ACME directory, its private Git exclusion keeps `/.well-known/` from making the new checkout dirty. Nested application files remain visible, existing exclusions are preserved, and unsafe exclusion paths fail before promotion. Preserved-file import results show the retained backup location and recovery layout. Broker protocol remains 30.

The bounded Git graph uses topological ordering, so branch tips and children appear before their shared parents even when commit timestamps tie.

Authenticated browser section reads support Git refresh, deployment public keys, scheduled jobs and logs with standard JSON errors. Git reads reuse current website access; keys, jobs and logs require live website-write permission. Log contents are read with the section POST action `read` (a byte `offset`, `limit` and `follow` are optional), and cron start times with the cron-jobs action `history`; neither is audited when it succeeds. Cron jobs also accept `edit`, `pause`, `resume` and `run` (once now, as the site user). Other sections are not exposed through this GET endpoint.

Git mutation dialogs display failed-action messages inside the open form. Duplicate or invalid refs link to Branches; protected local files and a missing initial commit link to Changes. Repository refresh after a rejected action keeps the failure visible.

Interrupted Git requests explain that the operation may already have completed and offer a read-only repository refresh. The interface hides raw HTML/JSON transport errors and never automatically repeats a mutation after losing its response.

Account SSH users can inspect panelavo_ssh_command in the selected server’s action overview, then call it directly with the approved SSH account ID.
