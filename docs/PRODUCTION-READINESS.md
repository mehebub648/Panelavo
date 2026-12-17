# Production readiness and recovery

Current local candidate: Panelavo **0.1.202**, broker protocol **35**. Run one panel process on one host. CloudPanel remains the account and website authority. Existing site IDs and assigned ports are unchanged.

This candidate adds transactional scheduling, durable result reconciliation, explicit restore/boot recovery, bounded off-site transfers and stronger credential boundaries. Local checks and isolated fixtures do not establish production deployment or destructive host recovery. The live matrix below describes earlier acceptance.

## Supported and tested boundary

| Environment | Evidence | Status |
| --- | --- | --- |
| Ubuntu 24.04.4 LTS x86_64; CloudPanel CLI 6.0.8; Node 26.8.1; PM2 7.0.4 | Targeted regression tests, production build, broker checks, live browser and existing MCP connection checks on `panel.91.108.104.57.mehebub.com` | Controlled single-server operation; release evidence records the exact commit and broker |
| Other Debian/Ubuntu combinations accepted by setup.sh | Installer compatibility checks and CI; no equivalent live acceptance in this release | Best effort until recorded acceptance |
| Multiple panel processes / horizontal scaling | No shared scheduler, rate-limit or session coordination contract | Unsupported |

This matrix separates code safeguards from acceptance evidence. The user explicitly deferred destructive VPS acceptance. Fresh-VM installation, reboot, real disk exhaustion, process-kill recovery, and clean-server control-plane restoration remain release gates. Isolated failure tests do not prove those host-level cases. Do not advertise a general production certification from a green unit suite or readiness endpoint.

## Report blocker disposition

| Finding | Safeguard / evidence |
| --- | --- |
| F01–F02 account identity and revocation | Stable account ID binding; reset/removal and MFA session/grant revocation regression tests; preserved in v0.1.180 checkpoint |
| F03 panel-update recovery | One previous release; post-reload readiness; automatic recovery and interrupted-worker fixtures; `.data` and `.env.local` excluded |
| F04 scheduled backups | One durable claim at a time; expiring lease; overdue catch-up; verified same-slot snapshot reuse after interruption; off-site retry of the same backup; bounded failures |
| F05 partial restore | Validate selected payloads before mutation, require fresh retained recovery snapshot and disk headroom, journal stages, recover attempted stages automatically on failure |
| F06 backup integrity | SHA-256 for each completed payload; refuse missing/corrupt/unverified legacy restore; retry changed-during-read archive once, then fail |
| F07 panel state | Password-verified Super Admin encrypted export and offline same-version fresh-root restore; isolated encrypted-settings round trip; clean-host acceptance pending |
| F08 audit coverage | Browser/API site and user mutation success/failure records with safe actor/channel/target metadata; MCP keeps its own single wrapper |
| F09 release matrix | This declared matrix, CI recovery fixtures, exact release provenance and target live evidence; destructive VM acceptance pending |
| F10 deployment recovery contract | Ordinary deployments retain a fresh files/database snapshot before mutation and expose the health gate, snapshot ID and manual recovery limits |

New website backups are **live, best-effort captures**. Files and database exports can represent different moments. They are not application-consistent snapshots; applications needing quiescence must use an independently controlled maintenance procedure. Restore remains an in-place overlay. Databases removed since a snapshot are explicitly skipped. Legacy backups without verified hashes remain downloadable but cannot be restored through the guarded restore path; create a new verified snapshot before risky changes.

Ordinary in-place / Compose deployment does not roll back automatically. Its retained snapshot is the manual recovery path and does not promise point-in-time database or container-volume recovery. Managed artifact code rollback remains a distinct strategy. Never infer database rollback from a code-pointer switch.

## Panel-state recovery

In **Settings → Panel recovery**, verify the current Super Admin password and enter a separate recovery passphrase (at least 16 characters). Store the encrypted download off the host and retain the passphrase separately. The bundle couples configuration with `.env.local` encryption keys; keep them together. Website content/databases, CloudPanel accounts, host services, active browser/API/MCP/plugin authorizations, jobs and transient update state are not a host backup.

Validate without changing anything:

```text
node scripts/restore-panel-state.mjs check /safe/panelavo-recovery.enc /safe/passphrase.txt
```

Restore only as the panel site user into a **fresh, stopped installation of the same version**, after recovering CloudPanel and the referenced websites separately:

```text
node scripts/restore-panel-state.mjs restore /safe/panelavo-recovery.enc /safe/passphrase.txt /fresh/panel-root
```

The passphrase file must be a private regular file (mode 600 on Linux); never put the passphrase in command-line arguments. Existing `.data` or `.env.local` makes restore refuse before writing. Preserve any existing installation separately. Restore checks format, authenticated encryption, allowed names, checksums and release version before activation. New files use private permissions. Re-sign in, review host/address/site-root mappings and integration credentials, reconnect AI links, then review and re-enable schedules. Encryption keys are retained so included encrypted integration settings can still decrypt. No stale login or machine grant is restored.

## Simple core and advanced tools

The main navigation leads with Websites, AI access and Resources. Other host tools remain under Server tools; site developer tools retain their existing grouping. Settings leads with update status, with named expandable sections for security, panel recovery, connections, notifications/monitoring and advanced panel configuration. Backups leads with local snapshots and Create backup; scheduling and S3 setup are expandable. New sites default to General projects; existing category IDs, numeric ranges and ports remain compatible.

## ChatGPT and Codex support

AI Access leads with the registered Panelavo web plugin's **Install → Connect** flow. The plugin remains private and requires ChatGPT account access. Manual **Plugins → Add custom MCP server** setup with the panel's `/connect/openai/mcp` address and OAuth dynamic registration remains under Advanced, alongside the portable Codex desktop/local-marketplace ZIP. A raw remote-MCP ZIP is not a registered ChatGPT web app. The fresh private web-plugin acceptance test on 2026-10-19 completed both OAuth screens as `mukut`, listed the target server's websites in ChatGPT, and read a site's details and domains without mutations. Public availability and submission remain separate acceptance steps.

Direct MCP and the portable Panelavo plugin retain OAuth/DCR/PKCE, refresh replay protection, live role/site authorization, server isolation and destructive-action confirmation. The portable package explicitly declares OAuth, dynamic registration and the `panelavo:access` scope. Account security and panel settings stay UI-only. Existing plugin tests verify package structure, tool discovery and server forwarding; the target's existing MCP connection is checked separately from package validation.

The transport and authorization contract follows the [official OpenAI MCP guidance](https://developers.openai.com/api/docs/guides/tools-connectors-mcp). The production dependency audit must pass for the locked release before activation; package updates remain limited to the patched dependency paths identified by that audit.

The v1.1.2 public-review package used `connect.panelavo.cloud` through the same panel process; that gateway was retired on 2026-12-18, and a new public package connects to `https://panelavo.cloud/mcp`. Listing and review preparation are tracked in [PLUGIN-PUBLIC-REVIEW.md](PLUGIN-PUBLIC-REVIEW.md). A prepared portable ZIP, hosted walkthrough, or successful direct transport test does not make the private install link public; the saved public draft still needs its own connection checks, scans, attestations, review, and publication.

A plugin ZIP or successful MCP test alone does not prove a new ChatGPT installation, app-directory acceptance or publication. The private fresh installation and OAuth acceptance are verified above; public review remains separate. No plugin is published or submitted by this release. VPN, public database exposure, rootful migration and selective datastores remain advanced capabilities with their own acceptance requirements.
