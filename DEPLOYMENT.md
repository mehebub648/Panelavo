# Deployment & Operations (PM2)

## Version 0.1.210 linked server recovery

Deploy the Cloud Registry and native Panelavo changes to enable recovery links in both MCP and the native manager sign-in flow. The Cloud Registry uses the existing `reauthorize` connection state and requires no store migration or broker update. Existing connections can renew in place by approving access again on the same server with the same local account. This is separate from the ChatGPT app's tool catalog, which can be refreshed from **Manage app** for the existing Panelavo App.

## Version 0.1.209 AI issue reporting

Deployed on **14 November 2026 (Asia/Dhaka)** to all six connected native servers: `91.108.104.57`, `31.220.60.201`, `191.215.42.224`, `69.62.85.111`, `152.239.123.12`, and `187.124.29.68`. Each server built its isolated candidate as the existing `panelavo` user and passed 74 focused Linux tests, loopback and public HTTPS readiness. Fresh Cloud connector reads confirm version **0.1.209** and access-policy protocol **1** on all six. Broker protocol **35** is unchanged. Only Panelavo's own PM2 processes reloaded; no root assets, host packages, Nginx/MySQL/SSH services, or hosted applications changed. No OVE website requests were made.

The native overlay SHA-256 is `41ed6122931b4eca490e58c7ad5824906c8737ef1812f6a29384c5a28a06b59a`. Reporting additions were applied to each live 0.1.208 source with exact anchors, preserving unrelated working-tree differences. Stable environment, configuration, keys and registration credentials were verified unchanged; normal OAuth rotations and installation-version heartbeats remain permitted. Prior code, build, private state and environment copies are retained under each host's `/root/panelavo-issue-reporting-0.1.209/backups/`; older recovery copies were preserved. Task-created user-home build stages were removed after activation.

Cloud deployment changed only `feedback.mjs`, `store.mjs`, `plugin-mcp.mjs`, `server.mjs`, and `views.mjs`, including the report collection migration. The candidate passed 28 focused checks against the production **MCP SDK 2.2.0**, which remains installed. Only `panelavo-registry` reloaded, with existing account/connection/grant bindings, policies, signing/configuration files and unrelated services preserved. Broader local Cloud MFA/keyring/recovery changes remain excluded. Its private rollback is `/root/panelavo-issue-reporting-0.1.209/backup-20261113T210933Z` on `91.108.104.57`.

The authenticated Cloud tool submits reports directly and does not need a healthy connected server. Native MCP and session-authenticated `POST /api/feedback` forward only through an existing confirmed, enabled installation registration to `https://panelavo.cloud/api/v1/installations/<installationId>/feedback`, using its private reporting token. Disabled, pending or disconnected registrations fail visibly without enabling reporting. No native user identity, website files, environment values, logs or conversation transcript is automatically forwarded; only the submitted sanitized fields and native version are sent. Keep Cloud data backups private: the owner inbox includes submitted diagnostic text. Reports have 24-hour duplicate suppression and a 20-new-reports/hour reporter limit. Confirm receipt IDs and all three owner-only inbox categories after deployment.

Live HTTPS OAuth consent with PKCE → Cloud `/mcp` → durable JSON → authenticated owner `/admin` verification passed for all three categories. Clearly labelled deployment-verification reports are `94dbb8e1-bbe1-43d4-8f43-57aec5ce9307` (bug), `acf7b913-9ce8-41a4-b1da-3ebea61635d6` (limitation), and `d32451e0-d187-444e-a313-40aefd0f6e78` (improvement). An identical repeat returned the first receipt with `duplicate: true`; synthetic credentials were absent from storage and inbox output. Temporary verification access/grant records were removed through the disconnect flow, and the revoked bearer returned 401. Only harmless public test-client registration metadata remains, without active credentials or grants. Browser login and MFA UI were not tested.

Actual native MCP forwarding on `91.108.104.57`, using its existing delegated credential and active installation registration, produced report `37a22398-e662-4b39-bc36-957fd345ac03`. Cloud stored source `native-panel`, canonical version `0.1.209`, and redacted synthetic environment text, and the report appeared in the authenticated owner inbox. Existing encrypted delegation credentials stayed unchanged. This server's prior registration remains enabled; the other five remain disabled. No installation was enrolled for testing.

The existing private USER plugin `plugin_asdk_app_6ad9e642f51c81918c03b0400228f5dc` is saved as **1.2.7**, release `pluginrel_6af77cc3394c819187c644da116d4be9`. Read-back verifies the new skill and unchanged App binding, presentation and private audience. The deployed MCP endpoint advertises eight tools. This chat retains seven cached tools: the existing app's **Refresh tools** action and a new chat are still needed to import the added action. Browser-control initialization failed with a kernel-assets path error, so that host refresh was not automated or verified. This was a private plugin update, not a public-directory submission.

Sanitized deployment and end-to-end evidence is under local `60-Codex/2026-11-14/panelavo-issue-reporting-deploy`; private rollback and verification evidence also remain on the servers.

## Version 0.1.208 deployment compatibility fixes

Deployed on **11 November 2026 (Asia/Dhaka)** to all six connected native servers, with broker protocol **35**, native access-policy protocol **1**, and the scoped Cloud gateway patch. Installation identity declares the access-policy protocol independently of package and broker versions. Writes lacking compatible capability evidence are blocked during discovery and before dispatch. Compatibility diagnosis requests `panelavo_get_update_status` with `checkRemote: true` when available; an ahead installation must not be downgraded based on a cached version record.

| Connected server | IP | Installed native version |
| --- | --- | --- |
| Server 2 | 91.108.104.57 | 0.1.208 |
| @roche1237 | 31.220.60.201 | 0.1.208 |
| @joshua | 191.215.42.224 | 0.1.208 |
| Server 1 | 69.62.85.111 | 0.1.208 |
| @daniel | 152.239.123.12 | 0.1.208 |
| @morellistefano | 187.124.29.68 | 0.1.208 |

This rollout used verified local source archive SHA-256 `e2cae02ea82cdd3fefba804d3a0cac39aba62e4042c842e880c8d2c2fcd7d297`; it did not publish a Git release or claim an invented commit. The configured public channel remains older. Each server built separately as the Panelavo site user using its existing Node executable, pinned pnpm and lower CPU/I/O priority. Only Panelavo's fixed root broker assets and its own PM2 boot-recovery drop-in were installed; full `setup.sh`, system package/runtime upgrades, SSH/firewall changes and hosted-app deployments were excluded. Only PM2 `panelavo` reloaded on each native server. Private state/environment backups and the previous code/build/dependencies remain available for rollback.

Cloud deployment changed only `plugin-mcp.mjs`, the chunk-tool classification in `access-policy.mjs`, and its label in `views.mjs`. Production dependencies remain on MCP SDK 2.2.0; the broader local Cloud MFA, recovery and account changes were excluded. The three files passed syntax checks and 31 applicable isolated gateway/policy/settings checks against that production SDK before activation. Only `panelavo-registry` reloaded; configuration/signing hashes and core account/connection/grant/policy counts were preserved. Its rollback is `/root/panelavo-rollout-0.1.208/cloud-backups/20261110T205436Z-78531` on 91.108.104.57.

All six panels passed loopback and HTTPS JSON readiness and live connector checks. Fifty-four non-OVE website response baselines and 60 container identities/states matched; Nginx/MySQL/SSH main processes and protected configuration hashes stayed unchanged. One Zapo process restart at **20:39:09 UTC on 10 November** came from a separate authorized reply-recovery deployment in another chat, before this host's Panelavo preparation/activation. The original baseline and that independent change were retained separately; Zapo stayed online afterward. OVE sites received no verification requests. The warranty calculator's JSON health response stayed identical with `status: ok` and 1,843 vehicles.

Native builds, PHP containment/broker checks and the 10-test site-automation file passed on every Linux stage. The local full suite passed 870 of 872 tests; two off-site automation tests encountered the Windows machine's real disk-pressure guard (over 92% used), and the full affected file passed on all Linux targets. Two existing unused-variable lint warnings remain. No unrelated test or application fix was included. Detailed sanitized records are under the local `60-Codex/2026-11-11/panelavo-rollout-0.1.208` directory and each server's root-private rollout directory.

Install the updated root-owned bridge through trusted setup to receive serving-root validation and structured root-path rejections. Both roots and their canonical symlink targets must stay inside `/home/<site-user>/htdocs`; a private sibling elsewhere in the same home is outside that boundary. A contained layout such as `htdocs/project` with `htdocs/project/public` is supported. Rejections identify the requested path, resolved target and boundary without changing permissions outside the application tree.

Connectors can transfer artifacts up to 2 GiB through `panelavo_upload_artifact_chunk`, using sequential chunks of at most 2 MiB decoded with exact offsets and totals. Each call retains live site-write authorization and the originating credential binding; completion still requires the declared SHA-256. Callers do not need the connector's bearer token.

PHP application routing needs application-specific regression checks: verify a PATH_INFO health route's JSON content type and expected schema, and require 404 responses for unknown and private routes. A generic HTTP 200 check cannot establish correct routing or content. This release does not change CloudPanel's generic PHP Nginx template or the calculator application.

## Version 0.1.207 conversational AI access policy

Permitted proceeds carefully without another confirmation; Ask instructs the AI to ask in chat before invocation; Blocked and live access remain enforced. Per-action forms/cards/switches/browser approval links are retired. Authentication, MFA, OAuth/administration consent, SSH enrollment and command safety are unchanged. Old continuation/approval arguments are rejected. Servers still using the old native form contract require an update rather than an automatically answered form.

Cloud's scoped three-file deployment and fixture removal were verified at 17:38 UTC on 24 October 2026. Backup/status: `/home/site-22002/backups/registry-access-policy-20261024`. Configuration, stored policies, app/account/enrollment state and unrelated services were preserved; three HTTP baselines remained 200. All 36 focused candidate tests passed on live SDK 2.2.0, with the unrelated unreleased recovery-action assertion adapted to the existing hosted catalogue.

Native server **91.108.104.57** received only the conversation-policy backport on its **v0.1.199 / broker 34** baseline. Isolated build `0V9Nt2r9pqs6alo9Gfrfy` completed before activation. Backup/status: `/home/panelavo/backups/mcp-chat-policy-20261024`, containing 33 verified source/configuration/state files and the previous build for rollback. Only `src/server/mcp/confirmation.ts`, two instruction/description strings in `server.ts`, and the compiled build changed. Only PM2 `panelavo` reloaded. Critical state/configuration, `pm2-logrotate`, Nginx/MySQL/SSH and four before/after HTTP 200 checks were verified. The package version intentionally stays 0.1.199 to avoid claiming the full local 0.1.207 candidate or broker 35 is deployed. Other native servers were not updated.

Private app-backed plugin **1.2.6** (`pluginrel_6adcec7cd6c081918a1b0b8cf584ffd0`) saves the matching skill; read-back verifies its app binding, presentation, scope and private audience are unchanged. The existing app's supported **Refresh tools** action imports updated descriptions and removes the temporary fixture. Codex configuration and app permissions remain unchanged. No Zapo data/process action is part of this deployment.

The following 0.1.206 investigation notes are historical and superseded by the explicit conversation-policy design above.

## Version 0.1.206 isolated confirmation investigation

The human subsequently reported that the real host form appeared and was submitted in the Zapo chat. The same fixture's bound read recorded `hostAction: accept` but `confirmed: false`; the human was unsure whether the checkbox had been checked. The original raw content was not retained, so false/missing/invalid cannot be distinguished retrospectively. This is transport evidence, not affirmative consent or a schema-bug finding. At 16:57 UTC, only the fixture module was updated to append safe content presence/type/key and boolean-confirm diagnostics to its existing `reason` field. No form schema or response mapping changed; no new test was started. All 29 focused local tests and 19 hosted fixture/gateway tests passed, including checked/unchecked/missing/null/wrong-type/decline/cancel cases. Scoped backup and verified configuration/state/service/HTTP continuity: `/home/site-22002/backups/registry-inline-form-shape-20261024`. The same catalogue schema and v3 card remain usable; the next human test is pending. No test can authorize a protected operation.

At 16:44 UTC on 24 October 2026, a separate harmless app-originated OpenAI form probe was temporarily activated. The v3 card calls the app-only diagnostic tool, which returns `input_required` with an empty core schema and the boolean form under `openai/elicitation` metadata. Both core and OpenAI form capabilities are required. A signed two-minute continuation binds the current credential, fixture, exact arguments and one-use nonce. No native client or approval store is available to the probe. All 28 focused local tests and 18 fixture/existing hosted-gateway tests passed against the live SDK 2.2.0. Backup and verified activation status: `/home/site-22002/backups/registry-inline-form-20261024`; configuration, protected state except expected grant activity, native processes, host services and three HTTP 200 baselines were preserved. The existing app catalogue was refreshed and verified as Write 3 / Read 6. A new normal chat turn is required to load the starter into the callable tool list; real form presentation and a human response remain pending. Protected-operation behavior is unchanged.

The fixture is disabled by default in normal registration. Its initial five tests and the 21 gateway tests passed locally and against the existing live SDK 2.2.0. The supported private-app catalogue update is **Plugins → Panelavo → Manage → Refresh tools**; the connected plugin tools do not expose that management action. Use the existing app and OAuth connection. Do not use a plugin-wrapper update or local MCP configuration reload as a catalogue refresh. OpenAI documents starting a fresh conversation after refreshing metadata; verify tool availability before invocation.

On 24 October 2026 at 16:02 UTC, the correct dedicated fixture and gateway were temporarily activated with `confirmationFixture: true` in the account-MCP factory. Backup and verified status: `/home/site-22002/backups/registry-inline-catalogue-20261024`. Only `panelavo-registry` reloaded; exact active hashes, protected state except the expected app-grant activity timestamp, environment/signing keys, native processes, host services and three healthy HTTP baselines were verified. The existing authenticated app-management view's **Refresh tools** action completed. Its advertised app tool list now contains `panelavo_confirmation_fixture` and the app-only `panelavo_confirmation_fixture_observe`; the existing private app identity and connection were retained. The current running turn still has the previous callable tool list. Real card rendering and a human callback remain pending. Do not treat an ordinary `panelavo_available_actions` result or a diagnostic callback as approval; no native operation is attached.

The following normal chat turn did expose the dedicated starter. Its live invocation created a pending test; no callback was recorded. Earlier desktop logs showed a Panelavo sandbox initialization timeout, and a focused widget test exposed an unconditional-startup requirement: preloaded `window.openai.toolOutput` must not skip `ui/initialize` and `ui/notifications/initialized`. Version 2 of the resource always completes the handshake before enabling a response, accepts compatibility data separately, prevents pre-init callbacks, and leaves consumed response cards disabled. The old resource URI remains registered for cached descriptors. Six fixture tests pass locally; those six plus 11 existing hosted gateway tests passed on live SDK 2.2.0. At 16:15 UTC only the fixture module was updated, with verified backup/status at `/home/site-22002/backups/registry-inline-init-20261024` and the same protected-state/service/HTTP checks. The app's **Refresh tools** action was used again for the new URI. A visible human click and a trusted approval channel remain unverified.

The human subsequently confirmed the v2 card was visible and clicked its test button. An earlier status read was rejected after the host renewed its app credential; the same client/grant were retained, and credential binding was not relaxed. A fresh test then produced `response_observed` / `test_click`, verified by a successful bound read immediately after the human's click. No model callback was submitted. The callback carried only ordinary organization/request/subject metadata names, without a verified human-action receipt; it still reports `humanVerified: false` and `operationExecuted: false`. Sanitized evidence is saved as `inchat-test-result.json` in the same private backup. This proves the catalogue-to-card-to-server round-trip, while protected native operations remain disconnected.

At 16:27 UTC, the completed diagnostic was removed and the exact v0.1.205 Cloud gateway hash restored. `cleanup-status.json` records verified source/configuration/private-state preservation, unchanged native and host services, and three HTTP 200 checks. The existing app's **Refresh tools** control was used to remove the temporary catalogue entries. Source and evidence remain private/local for follow-up. No native approval adapter, Codex setting change, app-permission change, browser approval link or Zapo operation was performed.

On 24 October 2026, an earlier transport-only probe was temporarily activated at 15:45 UTC and removed at 15:47 UTC, reloading only `panelavo-registry`. It returned protocol `2026-07-28` and capabilities `io.modelcontextprotocol/ui`, `openai/elicitation`, and `openai/form`. The cached tool returned JSON but no accessible MCP App; it lacked a registered UI descriptor, so this does not establish host rendering incompatibility. No human callback, native approval or website action occurred. The final local fixture corrects descriptor registration and is not deployed.

All 25 initial gateway/fixture tests passed locally and against live SDK 2.2.0. After restoring the exact v0.1.205 gateway and removing the new runtime module, source hashes, environment/signing files, native processes, Nginx/MySQL/SSH and three HTTP baselines were verified. The first strict state comparison stopped on a normally refreshed delegated credential. Private inspection confirmed only access/refresh tokens and expiry changed, with the same client and other credential fields; refreshed credentials were retained. The expected app-grant activity timestamp also changed. Evidence, integrity-checked backups and the follow-up rollback verification are in `/home/site-22002/backups/registry-inchat-fixture-20261024`. Codex settings, app permissions, native Panelavo, its broker and Zapo were unchanged.

## Version 0.1.205 confirmation recovery

On 24 October 2026 at 20:25 Dhaka time (14:25 UTC), only `apps/registry/plugin-mcp.mjs`, `native-browser-approval.mjs` and the approval-page copy in `views.mjs` were activated in Cloud as `site-22002` on `91.108.104.57`. The live baseline was preserved; unrelated local native/MFA work was not deployed. The verified backup, manifests, staged tests and deployment status are at `/home/site-22002/backups/registry-confirmation-recovery-20261024`. Only `panelavo-registry` reloaded. Its interrupted MCP response was followed by a read of the persisted `verified` result, not another deployment.

All 28 focused tests passed locally and against the existing live SDK 2.2.0. Verification covered unchanged exact accepted responses, terminal client decline/cancel, no automatic fallback, expired browser resume without renewal/native dispatch, consumed-request recovery, transport uncertainty, argument/credential binding, typed phrases, concurrency, expiry and revocation. The active three file hashes matched; accounts, connections, policies, SSH authorizations, clients, grants, sessions and native-confirmation records were unchanged except the expected grant `lastUsedAt` timestamp. Environment/signing keys, native processes and Nginx/MySQL/SSH were preserved; Cloud/native/unrelated-site HTTP checks remained 200. A fresh read-only action-catalog request returned the new `confirmationSupport` contract through the cached plugin.

The hosted gateway now defaults to host-managed in-chat confirmation and reports `confirmationStatus`, `executionStatus` and `automaticRetry: false` for its handled confirmation failures. Browser approval stays explicit opt-in. Unknown native outcomes and previously consumed approvals must be inspected, not replayed; an unavailable browser page no longer claims that nothing ever ran. Matching runtime guidance is live. Private app-backed plugin release **1.2.5** (`pluginrel_6adcca92dfe481919a9e1b2afcc47bd5`) saves the same approval guidance, including no Codex configuration or app-permission change recommendations. Read-back verified the skill, identity, app binding, presentation and private audience. The local host still had cached release 1.2.4 at verification, so activation in existing chats is not claimed. These additive runtime results need no new wrapper arguments or local configuration changes.

The full requested in-chat approval under the unchanged non-interactive host policy remains **blocked on host support**. This release improves compatibility reporting and recovery, not approval authority. It performs no Zapo approval request, password-protection change, data/process mutation or host-policy edit. Native Panelavo remains v0.1.199; the full local native candidate still requires broker protocol 35.

## Version 0.1.204 browser confirmation

The Cloud-only adapter lets a caller explicitly choose browser confirmation before a fresh native request without changing its MCP client's local approval settings. Inside `panelavo_change_server.arguments`, set `_panelavoConfirmation: {channel: "browser"}`. Return the ordinary result's `approvalUrl` to the human. After their browser submission, repeat the exact native arguments with `{channel: "browser", approvalId: "<returned UUID>"}` for `approvalPurpose: "native-confirmation"`. A preceding Cloud Ask approval instead uses `policyApprovalId`; it never satisfies native confirmation. Do not combine IDs or automatically retry declined, cancelled or uncertain requests. Both human submission and resume must precede `expiresAt`, bounded by two minutes and the native deadline. Credential rotation, permission changes and replay reject the request. No plugin schema refresh is required for this reserved argument metadata.

On 24 October 2026 at 12:46 UTC, five existing Cloud files (`plugin-mcp.mjs`, `cloud-management.mjs`, `server.mjs`, `views.mjs`, `access-policy.mjs`) and the new `native-browser-approval.mjs` were activated as `site-22002` on `91.108.104.57`. Changes were applied to the live baseline without deploying unrelated local native/MFA work. Integrity-checked private backup, source hashes and verification status are retained at `/home/site-22002/backups/registry-browser-approval-20261024-1239`. Only `panelavo-registry` reloaded. Account/connection/policy/SSH authorization/client/grant/session state, environment and signing key were preserved; only the expected grant `lastUsedAt` timestamp was excluded. Native processes and Nginx/MySQL/SSH were unchanged, and Cloud/native/unrelated-site HTTP checks stayed 200. The reload interrupted its own MCP response; a fresh status read confirmed `verified`, so activation was not repeated.

Verification: 57 focused local approval/gateway/management/policy tests plus the targeted HTTP route test passed; 33 staged tests passed on the existing live SDK 2.2.0. These cover explicit human decisions, typed phrases, decline/cancel, atomic one-use consumption, argument/actor/credential binding, revocation/expiry, redaction, Origin/CSRF and an automatically declining MCP client receiving zero elicitation calls in browser mode. A live unauthenticated GET returns a login redirect preserving the approval return URL. Actual protected-application acceptance remains with the deployment chat and requires the human browser submission, exact resume and HTTP challenge check. Native Panelavo remains v0.1.199; no native/broker/dependency/configuration update was performed.

The deployment chat confirmed that its cached plugin accepted the browser marker for the authorized Basic Auth request and returned an ordinary native-confirmation approval URL without MCP elicitation or a client configuration change. The human received the link; this initial acceptance does not establish submission, execution or the final HTTP challenge.

## Version 0.1.203 Cloud approval correction

The runtime changes are in `apps/registry/access-policy.mjs`, `plugin-mcp.mjs` and `cloud-remote.mjs`: classify `security.basic-auth` as a reviewed website write, return safe browser-approval retry diagnostics, and relay native confirmations through modern MCP `inputRequired` continuations. Back up the affected files and private Registry state before a scoped Cloud deployment, then reload only `panelavo-registry`. No native-panel, broker or dependency update is required. Preserve exact Ask/Blocked policies, app grants and native confirmations. Verify Basic Auth through an authorized request and an unauthenticated HTTP challenge before starting a protected application. Local tests do not establish this live acceptance.

On 24 October 2026, only the one-line Basic Auth classification was deployed to Cloud on `91.108.104.57` as `site-22002`; the retry diagnostics and native candidate remain local. Backup: `/home/site-22002/backups/registry-basic-auth-20261024-1005`. Verified active policy-file SHA-256: `296e718b9b9030ae9bc4d7f8a3956f83f9de1e21bdd6623261ab6cacdea1e4ed`. Only `panelavo-registry` was reloaded. Protected account/connection/policy/grant state, environment/signing key, native processes and Nginx/MySQL/SSH were preserved; only the expected grant `lastUsedAt` activity timestamp was excluded from the exact comparison after inspecting the changed field. Cloud/native/unrelated-site HTTP checks stayed 200. The live catalog reports Basic Auth as write/allow under the existing policy; actual password-protection acceptance remains a separate native-confirmation and HTTP check.

The full error text subsequently identified both Basic Auth and `node-install` failures as a confirmation-protocol mismatch, not malformed operation arguments. At 10:37 UTC the same day, the two relay files were deployed after 22 isolated tests passed against the existing live SDK 2.2.0. Backup: `/home/site-22002/backups/registry-confirmation-20261024-1034`. The deployment status records verified source hashes and the same protected-state, process, service and HTTP continuity checks. Native Panelavo remains v0.1.199; safe retry diagnostics remain local. Outstanding relay confirmations expire on a Cloud process reload and must be requested again.

The first live Basic Auth retry after this repair reached native confirmation and returned a client decline; it made no website change. The calling Codex chat was configured with `approval_policy = "never"`, consistent with a non-interactive client rejecting a prompt. This is not evidence that the human clicked Decline. Do not retry automatically or replace that outcome. A separately authorized fresh request can now explicitly use the v0.1.204 browser channel above; interactive elicitation and the native UI remain alternatives. Password-protection acceptance still requires the actual human decision and HTTP check.

## Version 0.1.202 preservation and activation

This local candidate requires **broker protocol 35**. Trusted `sudo bash setup.sh` installs the matching root-owned bridge, site-user-executed `panelavo-update-recover`, private `/var/lib/panelavo/operations` and PM2 systemd pre/post-start recovery hooks. Preserve the single process, existing site IDs, ports, users, databases and rootless daemons. Do not activate this app against protocol 34. No SSH key is installed or approved by the release itself.

Preserve native `.data`, `.env.local`, previous release, restore/update/operation journals and existing root-owned socket grants. Back up Cloud `.env`, persistent data, adjacent signing file and `${REGISTRY_DATA_PATH}.keys.json` together with private permissions. Startup validates and atomically rewraps legacy delegation/SSH ciphertext under independent versioned keys. Missing keys for migrated records or failed decryption stop startup without replacing data. Restore original matching keys; never generate replacements for existing ciphertext. Rotate offline only after a private verified backup, retaining old key versions until dependent records have been verified.

Existing Cloud accounts keep password sign-in and website access. Enroll MFA and retain recovery codes before expanding privileges. Sensitive consent/policy/SSH actions require recent password plus TOTP/recovery verification; older app grants remain website-only until renewed strong consent. Native SSH approval requires local sign-in, password and MFA. Existing connections/keys are retained.

Never erase unresolved journals or blindly retry after a crash. Backups exposes recovery from the retained pre-restore snapshot. The installed boot helper can recover interrupted activation even with a missing active manifest, then verifies readiness; invalid evidence or failed verification requires inspection. Broker results reconcile work that outlives Panelavo. Unknown/legacy outcomes without a durable result block new work for operator inspection. Completed root-owned operation records retain 14 days; unresolved records remain.

Validate native/Cloud tests, typecheck, lint, build, PHP backup/operation self-tests and isolated update recovery. Production activation, forced process loss, disk exhaustion, fresh-host restoration and reboot acceptance still require a disposable Linux/CloudPanel server with console recovery. This local candidate claims no live deployment or destructive host acceptance.


Cloud-only release v0.1.201 updates Registry styles and the shared layout's stylesheet cache key. Back up these exact files and private runtime state, then reload only panelavo-registry. No native panel, broker or hosted-application update is needed.

Release v0.1.200 changed the Registry server response policy and login error recovery. Keep the proxy referrer policy consistent at same-origin.

Release v0.1.199 adds public branding assets under `public/branding`, `/favicon.ico`, and `/site.webmanifest`; deploy these with the build. Share-image URLs use the verified panel address at request time. Broker protocol 34 is unchanged. Panelavo Cloud serves its matching assets from its own `public` directory.

v0.1.198 requires trusted broker protocol **34** before activating the native application. It discovers existing rootless Compose project identities and revalidates them before execution; the ordinary updater must refuse an older broker. Install through the existing trusted `setup.sh` workflow, preserve `.data`, `.env.local`, and root-owned `/var/lib/panelavo/rootless-socket-grants`, then reload only `panelavo`. Back up those exact grant files separately from the existing panel-state export, which does not include them. No socket permission is granted by installing the release.

Before operating an existing Docker application, inspect **Compose project** in Operations preflight. Panelavo selects a project only from verified evidence in that site's private daemon, resolves configuration with its exact name, and retains generated volume/network names. Conflicting or incomplete evidence blocks execution; do not work around it by starting the generated default project. Read-only runtime inspection and deployment through MCP use the same identity checks. New empty applications retain Panelavo's stable generated name.

For a container manager, keep the source mount exactly `/run/user/<site-uid>/docker.sock:/var/run/docker.sock`, publish the application on CloudPanel's loopback upstream, and review **Rootless socket access** in native **Operations → Prepare**. Authorization is browser-only and audited, grants control of the entire private daemon, and binds the exact requesting services, mount targets, selected Compose file, site identity and application root. Native preflight and each execution recheck the actual socket and rootless daemon. Image/environment updates retain the same grant; adding a socket-bearing service, changing the Unix identity/root or selected file requires another review. Other outside-root mounts and volume-driver options remain rejected. Revoking blocks future socket-bearing Panelavo deployments without disrupting running containers; remove the mount and recreate existing holders to end their access. Do not claim live acceptance from local fixtures alone.

Current production safeguards, the tested platform boundary, panel-state recovery, deployment/backup guarantees and ChatGPT support are documented in [Production readiness and recovery](docs/PRODUCTION-READINESS.md). The Cloud background-job policy fix also requires reloading only `panelavo-registry` after backing up its exact changed source and private runtime state. Preserve connections, policies, sessions, signing keys and encrypted credentials. Destructive disposable-VPS acceptance remains pending.

Account-security compatibility for v0.1.177: keep `.data` and `.env.local` as usual. Existing authenticated browser sessions with their stored account ID and already site-bound deployment tokens remain compatible. General API tokens created before this release have no trustworthy owner ID and must be recreated in Profile after updating; pending MFA sign-ins must restart. No broker upgrade is introduced by this release (protocol 30 remains required). Verify password reset, account disabling and MFA changes with disposable accounts before live acceptance; the update does not itself revoke every active session.

For v0.1.139, install trusted broker protocol 27 before activating the app. The panel update does not change firewall rules. The existing VPN install confirmation supports standard Docker iptables-nft forwarding; custom layouts remain blocked. Run `php scripts/test-vpn-firewall.php` for non-mutating classification, drift, isolation, lifecycle and rollback fixtures. Live firewall/reboot/client-handshake acceptance still requires provider-console recovery and the disposable-VM procedure. Preserve hosted-site HTTP/container baselines; never change the global FORWARD policy to unblock VPN.

panelavo runs as a **production** Next.js server managed by
[PM2](https://pm2.keymetrics.io/). Process name: **`panelavo`** — private
listener **`127.0.0.1:10443`**, proxied only through the HTTPS CloudPanel vhost.

On a fresh server, `sudo bash setup.sh` does everything below automatically
(CloudPanel install, site creation, build, PM2, boot persistence). This
document is for manual operation and updates afterwards. Run all commands as
the panel's site user from the application directory
(`/home/<site-user>/htdocs/<panel-domain>`).

Generated Admin and site-user credentials are staged in `/root/.panelavo-setup-credentials` with mode 0600 before their accounts are created. If a later installation step fails, rerunning setup reuses the pending credentials; the file is deleted only after the successful summary is printed. An explicitly supplied `ADMIN_PASSWORD` resets the matching existing active Admin during a retry.

---

Cloud permission release v0.1.196 changes only the registry service. Back up its changed source, runtime state and signing file; deploy as the registry site user and reload only `panelavo-registry`. Verify several edited controls together: save one without navigation, confirm the remaining edits stay pending, save them with **Save changes**, then refresh and check persistence. Verify validation failures preserve selections. Native applications and broker protocol 32 are unchanged.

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

Connected servers use application peer protocol 1 and broker protocol 24; this redesign requires no installer, broker, port, or firewall changes. Run Panelavo 0.1.121 or newer on both panels for native-interface switching through signed peer actions. Each panel requires a publicly resolvable hostname with a valid certificate on HTTPS port 443. Private-only addresses, custom ports, self-signed certificates, and redirects remain unsupported. Normal pages prohibit framing; connected-server switching does not require third-party cookies, cross-origin frames, or proxy-header changes.

To change a panel address, first add the new domain's DNS and a CloudPanel alias on the existing panel site, then issue its certificate. Do not move the app directory or remove the old vhost. Use Settings → Advanced panel settings → Panel address to verify the new endpoint and notify all direct peers. Preserve `.data/panel-address.json`, including pending migration progress, with the rest of runtime state. If any peer is unavailable or outdated, keep both domains routed to this installation and retry the pending change after recovery. The current canonical origin stays unchanged until all peers acknowledge. Personal OAuth clients can require reconnection after the issuer changes; unrelated websites and server trust keys are untouched.

Preserve all of `.data` and `.env.local` on deployment. Existing `.data/fleet-state.enc.json` identities and pinned connections migrate from a single incoming grant to multiple independent incoming grants without changing keys. Legacy wire identifiers and protocol 1 are retained for compatibility, but installations no longer have exclusive Hub/Node roles. Back up state before upgrading; an older binary does not understand multiple incoming grants, so rolling back this migration requires deliberate state recovery rather than silently dropping connections.

A token is created in one click by a signed-in Super Admin and submitted by a signed-in Super Admin on the server granting access. Tokens expire after ten minutes and are single-use. Generate a separate token for each direction and each server. Deployment never creates or expands grants, and disconnecting never changes hosted apps. No Node password, browser session, or private signing key is forwarded to the managing panel. Existing `.data/delegated-tickets.enc.json` files from v0.1.119-v0.1.120 are unused and may be retained harmlessly during upgrade; do not delete `.data` during deployment.

Remote panel controls (v0.1.122): full-scope Super Admin connections expose panel address changes, server sharing and user invitations on the selected server. Both panels must run this release; older limited links require reauthorization. Address changes retain the existing same-panel HTTPS proof and peer acknowledgement flow. Remote pages request only their section; account/site reads are deduplicated only within a server render, and host software inventory is cached for 30 seconds after checking live authority. Deployment needs no broker or hosted-application restart.
Navigation completion observes both pathname and query string so switching remote tabs does not leave the loading overlay blocking an already rendered page.

### Concurrent session persistence

Session startup shares one disk load, and atomic saves run in order. Refreshes cannot restore revoked sessions. Persistence failures remain best-effort and are retried on later requests; no session format or deployment migration is required.

### Bounded Fleet health sweeps

The minute-based Fleet scheduler skips ticks while its previous sweep is running, including across module reloads. Failed sweeps release the guard so monitoring resumes on the next tick. Existing per-sweep concurrency remains bounded; deployment requires no broker or data migration.

### Adaptive update status polling

Visible idle tabs check update status once per minute, switching to every two seconds when an update is detected. Hidden tabs pause checks and refresh when visible again. Requests never overlap and are cancelled on hiding or unmounting; the maintenance lock survives transient failures. This frontend change needs only the normal panel build and reload.

### Lightweight remote health reports

Background Fleet checks request a compact authenticated health report from the shared minute resource sampler, avoiding site lists, software inventory and detailed runtime scans. Samples older than two minutes are omitted. Full summaries remain available on demand, and older peers remain compatible by returning their existing summary. Deploying peers one at a time requires no protocol or broker upgrade.

### Optional installation registry

Optional registration with `https://panelavo.cloud` remains default-off. Existing installations remain unregistered and require no migration or broker upgrade. Preserve registration state under `.data` and keep enrollment codes and reporting secrets out of logs. Reports contain the random installation UUID, public server IP, Panelavo version, and timestamps; blocked or unavailable outbound HTTPS never blocks the panel. Region is an approximate public-IP estimate resolved locally from DB-IP City Lite, with the required DB-IP attribution in the UI and no third-party geolocation request.

The separate `apps/registry` service runs as its own unprivileged site user on its CloudPanel-assigned loopback port. Configure its owner password hash, session secret, canonical HTTPS origin, persistent data path, and optional DB-IP database path through private environment settings. Preserve the same session secret and back up it, the data file, DB-IP file, and private SSO signing file beside the data file (normally `.data/panelavo-sso-signing.json`) together. The secret encrypts per-user OAuth delegation, one-use approval review payloads and optional SSH private keys; the signing file anchors Login with Panelavo identities and must not be regenerated during a normal deployment.

Ensure the registry vhost proxies the exact `/.well-known/openid-configuration` path to its application port with the existing trusted forwarding headers. CloudPanel's default direct-file `/.well-known` location must not intercept OIDC discovery; retain its ACME challenge handling. Verify public discovery JSON and `/sso/jwks` after deployment before linking accounts.

Panelavo Cloud accounts are separate service accounts; they do not create or modify CloudPanel accounts. Version 0.1.188 adds **Login with Panelavo** while retaining local login. Initial linking starts only from an authenticated local Profile page after a current-password POST. The OIDC-style exchange uses the fixed cloud issuer, exact native HTTPS origin as client ID, one-use code, S256 PKCE, short signed identity token, and immutable cloud-subject, installation, connection, MCP-client, and local-user claims. Native links are encrypted in `.data/panelavo-sso.enc`; every SSO-created session revalidates its live MCP grant and local user, and native MFA remains required when enabled. Removing the link revokes its sessions. Panelavo Cloud never receives the local password or native cookie, but operates as the explicitly trusted identity authority for linked accounts.

**Open manager** opens the selected server's own Panelavo interface in a new tab and starts Login with Panelavo for that connection. The resulting first-party native session is bound to the exact cloud connection and linked local user; the server clears stale embedded-interface cookies before starting it. Current MFA, live grant status, local role, and website assignments remain authoritative, and local login remains available as a fallback. The registry neither embeds nor proxies the interface and never receives the native session cookie. Deprecated frame endpoints may remain for compatibility, but Panelavo Cloud does not expose or launch them. The owner page remains metadata-only and exposes neither another user's identity link nor server capability.

Version 0.1.190 renders **Switch server** as a dropdown inside the native panel for every user role, with account-owned IP/region metadata and exact connection-bound manager links opening in new tabs. Deploy the registry's optional `panelavo:servers:read` SSO scope and bearer-only `/api/account/servers` endpoint before updating native panels. Existing `openid` sign-ins remain supported. Registry startup adds the `serverListGrants` array without removing existing state; no new environment variables, packages, or broker upgrade are required.

The native encrypted `.data/panelavo-sso.enc` store also holds bounded account-list credentials. Preserve it with the normal private SSO state and encryption secret. Cloud retains only credential hashes and validates the source connection and account session version on every use; credentials expire with the Cloud session, at most 12 hours after issuance. They may list the account's servers; only new credentials issued with `panelavo:servers:labels` can update personal connection labels, never management permissions or SSH access. Existing read-only credentials must be renewed through Login with Panelavo before editing labels. Existing links populate the dropdown after their next Login with Panelavo; an expired or absent list credential offers sign-in in a new tab and keeps the original panel open. Public profile link responses must redact these credentials. From v0.1.191, new panels request label metadata with `x-panelavo-account-servers-version: 2`; Cloud preserves the old response shape for earlier panels during staged rollout. Native and Cloud label editors save account-owned metadata only, and require no broker upgrade or website changes. The Cloud picker remains available separately, while native `/switch-server` bookmarks open the native dropdown.

Upgrading does not automatically link a cloud identity or authorize SSH. Preserve `.data/cloud-interface.json`, `.data/panelavo-sso.enc`, `.data/cloud-ssh.json`, and the normal `.data` session store during updates and backups; the frame-context file remains compatibility state even though the cloud no longer launches the embedded interface. Existing users link Login with Panelavo once from their local Profile; expired or revoked OAuth connections must be reconnected. Disconnecting or revoking the grant invalidates its connection-bound SSO sessions and associated cloud capabilities without changing an unrelated local-login session.

Optional Cloud SSH requires trusted `sudo bash setup.sh` from the v0.1.188 source so broker protocol 31 can install the root-owned command gate, root-owned authorized-key file and sshd policy, plus the locked, unprivileged `panelavo-cloud` transport user. A code-only update deliberately does not install any key. Each website requires separate approval; the cloud's encrypted private key is bound by purpose and associated-data identifiers, the server host key is pinned, and each command uses a one-use 60-second nonce. The gate provides no TTY, forwarding, password login, root key, or general shell: Panelavo rechecks the live grant, user, website assignment and Unix identity, then runs the exact command through the existing site-user Terminal boundary. Temporary private-key and known-host files are removed after each connection. The ordinary browser Terminal does not depend on Cloud SSH. See [Panelavo Cloud deployment](apps/registry/README.md).

Version 0.1.193 requires trusted broker protocol 32 before application activation. Run the release's root-owned `setup.sh` so it installs and self-tests the Account SSH bridge actions, forced-command gate and narrow wrapper from trusted source; a site-user code deployment cannot install or replace this boundary. Account SSH is then requested from the Cloud **ChatGPT** page, approved by a live local Super Admin for one exact Unix account, and enabled only for an app that was reconnected with the explicit administration and Account SSH consent. Every command receives a one-use 60-second nonce and is revalidated immediately before the forced gate starts the target user's noninteractive login shell. The key is restricted against TTY, forwarding and user startup hooks. It still carries the target Unix account's full authority: approving root or a passwordless-sudo account can bypass Panelavo's other tool blocks and confirmations. The Cloud UI therefore requires a separate risk acknowledgement before an SSH policy can be set to **Permitted**. Revoke first disables Cloud use and deletes its usable encrypted private key; if native key cleanup cannot complete, keep the visible `revocation_pending` state until it succeeds.

Deploy `apps/registry` as its own service and reload only its PM2 process. Its account data is additive: preserve OAuth clients/grants, app policies and approvals, Account SSH authorizations, delegated credentials, the session secret and signing key. The signed-in routes are `/servers`, `/chatgpt`, `/account`, and owner-only `/admin`; the older `/dashboard`, `/switch-server`, and `/owner` paths remain redirects. Keep the three OAuth discovery locations on the Cloud vhost and preserve ACME and OIDC routes. No Nginx change is needed for the policy or navigation update.

Version 0.1.194 is a registry-only interface release. Deploy the updated `apps/registry` assets and reload only the registry PM2 process; do not roll this version to native panels, whose current release remains 0.1.193. The redesigned pages add client-side tabs, visible-list filtering and copy buttons for non-secret values only. Tabs and filters are transient UI state; permission, connection, profile and SSH changes continue to require their existing explicit CSRF-protected form submissions. No data migration, broker change, host package, firewall rule or Nginx change is required.

### Separate Fleet telemetry and replay persistence

Fleet health and replay records now use separate encrypted files, so routine requests do not rewrite connection credentials. Replay identifiers are saved before requests are accepted; missing or corrupt replay state fails closed. Migration merges existing records before marking the split complete, and health cannot reactivate pending or suspended connections. Preserve all three fleet-*.enc.json files in backups. Before downgrading below v0.1.127, stop Panelavo for at least five minutes to expire all previously signed requests; never delete the replay file from a running installation.

### Bounded concurrent website monitoring

Website uptime and TLS checks run through four workers instead of a sequential queue. A slow or failing site no longer delays every later site, while the existing twelve-second network limits, failure thresholds and recovery alerts remain in place. HTTPS response bodies are cancelled after checking headers to release resources. Only the Panelavo process needs reloading; hosted applications are unchanged.
### Connected-server information

Panelavo v0.1.129 enriches the existing authenticated `system.info` Fleet action with the configured panel origin and public address families. No Fleet protocol or broker upgrade is required. Deploy connected nodes before the host for the complete response during rollout; the host UI falls back to the earlier response shape until each node is upgraded.

### PHP website creation ports

PHP creation checks the selected runtime's next CloudPanel pool port against reserved ports and live listeners. A conflict blocks only that PHP version and asks the user to choose another; unrelated legacy application ports no longer block all PHP creation. Panelavo creation requests are serialized. Deploy the updated root-owned bridge with v0.1.131; existing sites and Admin assignment boundaries remain unchanged.

The self-updater resolves PM2 from the panel site user's PATH before staging and uses that executable to reload only Panelavo. Both shared /usr/local/bin and distribution /usr/bin installations are supported; missing PM2 blocks before deployment.

Legacy MCP clients use credential- and live-actor-bound in-memory HTTP sessions so negotiated elicitation capabilities and confirmation replies survive across requests. Sessions expire after 30 minutes of inactivity, are capped globally and per credential, and are lost on a Panelavo restart; clients must initialize again. Every HTTP request still authenticates against live CloudPanel access. Routine site-user terminal commands, deployments and non-destructive file-manager work do not require elicitation; live permissions and broker restrictions still apply. Other sensitive actions retain their one-use confirmation checks. Cancelled and declined MCP confirmations are reported separately as client responses; both prevent execution.

Direct MCP tools are available for common website work: `panelavo_list_files`, `panelavo_read_file`, `panelavo_write_file`, `panelavo_upload_file`, `panelavo_read_site_log`, and `panelavo_restart_site` (PM2 or rootless Compose). `panelavo_read_site_log` returns at most 512 KiB with its byte positions and reads further back with `offset` and `limit`; PM2 logs are named `.pm2/<file>`. They reuse the validated File Manager, Logs and Operations services, including live website-write authorization, contained paths, size limits and restart preflight. Generic section and terminal tools remain available. Reconnect an existing MCP client if it caches the tool list.

The update launcher normalizes shell line endings before execution and records worker startup or early-exit failures. Queued attempts that never enter the worker expire after two minutes on the next status check, releasing maintenance mode without interrupting an active build or reload. This applies equally to local and Fleet-initiated updates.

Broker protocol 25 adds paired bare-domain to www redirects. Run trusted setup.sh from this release to install the root-owned broker before updating the application; the ordinary updater refuses an incompatible broker. Existing domain pairs default to serving both addresses.

### Deployment workflow release (0.1.137)

Protocol 26 is required for shared jobs, exact-commit updates, sequence validation, health checks and progress events. Install the trusted broker from the same release before activating the application; the updater must refuse incompatible brokers. Connected nodes need this release before using their new deployment actions. Saved after-pull recipes remain compatible; no database migration is required.

Preserve `.data` and `.env.local`, build the staged release, and reload only the `panelavo` PM2 process. Setup now updates existing nested proxy read/send timeouts in the panel vhost to 1900 seconds, preserving comments and validating/restoring on failure. Applying that correction requires a validated Nginx reload. Check existing site HTTP and process continuity around the targeted rollout.

Automation remains off until enabled for a configured branch. Use the selected server's HTTPS deployment URL and a website-specific token in CI secrets. Submit the tested full commit plus an idempotency key and poll the saved result. A panel restart marks unfinished jobs interrupted without replay.

Operations uses four user-facing steps: Review website, Prepare, Deploy, and Verify. Review performs a bounded, structure-aware application-folder scan and shows the configured serving root and actual upstream. Prepare contains server-verified blockers and narrowly available repairs. Deploy retains the server-owned plan and bounded job flow. Verify reports application health, listener/port ownership, proxy response, and public reachability separately.

Structure-aware Operations requires trusted broker protocol 29. Install the root-owned broker from the same release before activating the built application; the non-root updater refuses incompatible brokers. Preserve `.data`, `.env.local`, and the existing configured website upstreams.

## Optional plugin connection service

From v0.1.192 the production v1.2.1 portable plugin uses the standalone Cloud service at `https://panelavo.cloud/mcp`. Deploy `apps/registry` with its frozen pnpm 10.12.1 lockfile and Node 22, including the MCP server SDK and Zod dependencies. Stage and run the registry tests before replacing code/dependencies and reloading only its PM2 process. Preserve the current `.env`, data file, session encryption secret and SSO signing key; the plugin collections are additive. No native panel, broker, host package, firewall or Nginx changes are required when the existing proxy forwards these paths.

Verify public `/.well-known/oauth-authorization-server`, both `/.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/mcp`, the unauthenticated `/mcp` Bearer challenge, and `/chatgpt`. `/plugin/oauth/*` must reach the same service. The OIDC `/.well-known/openid-configuration` and `/sso/*` routes remain separate. The app consent uses a normal Cloud session and CSRF, exact resource/redirect/client bindings and S256 PKCE; test only read-only native tools for live verification. Users revoke app grants on `/chatgpt` without removing server connections. Existing native gateway instructions below remain compatibility behavior.

Enable only the chosen public gateway host with `PANELAVO_PLUGIN_ENABLED=1` and `PANELAVO_PLUGIN_PUBLISHER` set to its public operator name. Keep the existing stable `CREDENTIALS_ENCRYPTION_KEY` or `SESSION_SECRET`: `.data/plugin-connections.enc.json` holds encrypted upstream OAuth credentials and must be preserved with the other private state. This remains a single-process deployment.

For a separate public gateway hostname, set `PANELAVO_PLUGIN_ORIGIN` to its exact public HTTPS origin, without a path, credentials, query, fragment, or non-443 port. Preserve `Host` and trusted `X-Forwarded-Proto` at the proxy. Expose `/connect`, `/connect/`, and the OAuth discovery paths; keep ordinary panel pages and `/mcp` off that vhost. Serve ACME and OpenAI's exact domain-verification challenge separately. The configured gateway site is protected from normal website listing and management. Requests on the original panel host retain their original plugin issuer/resource, so existing grants remain compatible. The main panel address and ordinary MCP host policy do not change. Keep public review videos outside the application release tree so a self-update cannot delete them. The separate public origin exposes concrete operation tools for review; refresh/rescan its saved draft after a tool-contract change. Keep the original panel-origin gateway unchanged for existing private clients.

AI Access leads with the registered Panelavo web plugin's **Install → Connect** flow. The linked plugin is currently private and requires ChatGPT account access; this UI does not publish it or change its audience. Manual custom MCP setup with the hosted gateway address and OAuth remains under collapsed **Advanced**, alongside the portable Codex desktop/local-marketplace ZIP. Both paths add servers independently in the hosted browser flow. The ZIP packages `plugin.json`, `mcp.json`, the icon, and the Panelavo skill; rewrites the package to this panel's verified public origin; and declares OAuth dynamic registration without embedding credentials. It refuses the download with the `PANELAVO_PLUGIN_ENABLED=1` prerequisite when the hosted service is disabled. Existing OAuth grants and personal-token clients remain compatible and are not revoked by this UI change.

The service uses `/connect/openai/mcp`, issuer `/connect`, discovery under `/.well-known/oauth-authorization-server/connect` and `/.well-known/oauth-protected-resource/connect/openai/mcp`, and `/connect` for browser setup and disconnection. Source servers need v0.1.142 or equivalent backports of the OAuth browser handoff fix and the stable account ID/server IP fields in `panelavo_whoami`. Older sources fail profile validation with an update message. Preserve the encrypted profile-ID associations across deployments and reconnects. The gateway flag stays off on those servers. Publish only an HTTPS hostname whose DNS resolves exclusively to public addresses on port 443. Outgoing OAuth/MCP requests pin DNS, validate TLS, and reject redirects and private addresses.

Set `PANELAVO_OPENAI_APPS_CHALLENGE` only when a separately authorized publication workflow requires domain verification; the enabled gateway serves it at `/.well-known/openai-apps-challenge`. Reload only Panelavo after environment changes. The private download derives the endpoint from the verified panel origin. Keep credentials and other private state out of the ZIP.

For v0.1.143 listener diagnostics, install the updated root-owned bridge through trusted setup.sh. Existing ports are not reassigned. Healthy HTTP responses do not override failed ownership or loopback verification. Artifact binary requests need the creating MCP credential's bearer token; connector-managed tokens may be unavailable to shell tools, so use the direct file-upload tool for files up to 64 MiB or create the session with a client controlling its own credential.

From v0.1.149, new domain additions and creation expose an explicit www companion choice. Existing host lists are preserved; adding a www companion attaches its routing before DNS and SSL preparation.

When changing a website port to an already-running site-owned listener, start and verify the application first, then save the exact port in Settings. Existing listeners are health-gated before and after the proxy update; the previous proxy setting is restored if the target fails the second check.

Save automatic deployment settings before generating a CI workflow or token. Pending branch edits do not change the workflow until saved. Use the normal deployment action when build and restart hooks are needed; Update files only is an advanced Git action.

A successful website/domain creation can include a DNS or HTTPS warning. Use Check DNS status for a read-only lookup; use Configure DNS & HTTPS when missing provider records or certificate setup should be changed. A saved DNS record remains pending until verified by a fresh lookup. The attached website remains available through its system domain. New sites show the same numeric site id and default application port, while existing/custom sites show their actual configured CloudPanel upstream without reassignment. This UI update requires only the panel build and reload, preserves `.data` and `.env.local`, and does not change the broker protocol or hosted website configuration.

Use website Domains to attach an address; use Cloudflare DNS for provider record administration. Both local and connected-server navigation use these names.

If a covering certificate is installed but inactive, Configure DNS & HTTPS activates it without another issuance. Activation failures are shown for recovery.

v0.1.180 changes only the Domains display: Your domains comes first, and active trusted certificates appear above collapsed inactive history. It requires the normal panel build and reload only; no DNS records, certificates, website ports or hosted applications are changed by deployment or by expanding history.

Broker protocol 28 adds both canonical-address redirect directions. Install the trusted root-owned broker from this release before the application; the ordinary updater refuses an incompatible broker. Existing bare-to-www preferences remain compatible.

Use Website traffic in Operations to compare the configured proxy port with detected application listeners. Resolve an inspection-unavailable warning before relying on ownership verification or port repair.

Existing CNAME aliases can be kept when they reach this origin. For a conflicting CNAME, change or remove the exact record in Cloudflare and retry website DNS setup.

Cloudflare-proxied addresses can be ready even when public DNS returns edge IPs. Connect the relevant zone so Panelavo can verify the origin. A DNS-ready badge does not prove HTTP routing or certificate activation; verify those independently.

A rejected port change now reports its specific ownership, reservation or health failure. If the target fails after the change, the message distinguishes a restored proxy from a rollback failure.

Certificate coverage and activation shown beneath Domains refresh after successful changes, so users do not need to reload the page manually.

Operations uses separate Deployment, Runtime and Advanced tools tabs on local and connected-server routes. Tab and step URL parameters survive refresh and browser history. Cron jobs and Logs are their own workspace sections; deployment verification links to Logs. Logs lists the files in `~/logs` (one folder deep) and the PM2 logs in `~/.pm2/logs` with their size and age, with rotated copies folded away. The viewer loads the newest 512 KiB, loads earlier parts on request, searches the loaded lines, follows new entries every 3 seconds (starting again from the newest part after a rotation), strips terminal colour codes and downloads what is loaded. Successful log reads are not written to the audit log, because following polls; clearing is. Cron jobs lists each job with a plain-language schedule (in the server's time zone) and when cron last started it, read from the system journal for the past eight days after the list shows. Jobs can be added, edited, paused, resumed, run once now and deleted. CloudPanel has no paused flag, so pausing comments out the job's command in its crontab line: cron still starts `/bin/sh`, which does nothing. Run now executes the command once as the site user from its home folder with cron's `PATH` and `%` handling, waits up to five minutes and shows the exit code and up to 64 KiB of output.

Git failures distinguish authentication, dirty working trees, diverged history, missing upstreams, missing identity, empty history, SSH host identity, and network failures. Recovery messages identify the relevant repository view without exposing raw command output or recommending deletion of existing application files.

Broker protocol 30 adds preserved Git imports, exact branch/upstream actions, structured history and validated conflict recovery. Install the trusted broker from this release before activating the application. Imports revalidate exact file fingerprints, preserve `.well-known`, and keep a site-user private originals backup outside the application root. Git mutations retain the website lock and fixed argument arrays; no force checkout, automatic stash, reset, or force push is added.

Git & Deploy uses accessible tabs with a persistent `gitTab` URL. Failed mutations refresh server state and keep an actionable error visible; conflict results show a recovery notice. Branch switching, merging, version replacement and abort require explicit review. The history graph uses the broker's exact commit hashes and parent links; read-only users retain status, branches and history.

Connection & Recovery exposes the website public deployment key before cloning. Failed key reads offer a read-only Retry without creating credentials. Conflict Files links open the actual File Manager route.

When clone preserves an existing root ACME directory, its private Git exclusion keeps `/.well-known/` from making the new checkout dirty. Nested application files remain visible, existing exclusions are preserved, and unsafe exclusion paths fail before promotion. Preserved-file import results show the retained backup location and recovery layout. Broker protocol remains 30.

The bounded Git graph uses topological ordering, so branch tips and children appear before their shared parents even when commit timestamps tie.

Authenticated browser section reads support Git refresh, deployment public keys, scheduled jobs and logs with standard JSON errors. Git reads reuse current website access; keys, jobs and logs require live website-write permission. Other sections are not exposed through this GET endpoint. Connected-server proxy reads retain the same actor-aware service boundary.

Git mutation dialogs display failed-action messages inside the open form. Duplicate or invalid refs link to Branches; protected local files and a missing initial commit link to Changes. Repository refresh after a rejected action keeps the failure visible.

Interrupted Git requests explain that the operation may already have completed and offer a read-only repository refresh. The interface hides raw HTML/JSON transport errors and never automatically repeats a mutation after losing its response.

The 0.1.211 Account SSH discovery and diagnostic changes ship in the Cloud registry. After deploying the registry, verify overview and exact-schema discovery with an SSH-consented app on an enrolled server.
