---
name: deploy-website
description: Deploy or update the code of an existing website on a Panelavo server, from Git, an uploaded build or files, then verify it and roll back if it fails. Use when the user wants to deploy, publish, release, push an update, pull from Git, rebuild or roll back a site.
---

# Deploy a website

Read the `panelavo` skill first for connection types and permission rules.

## 1. Look before you deploy

1. `panelavo_get_site`: type, application folder, port and public address.
2. `panelavo_get_site_section` with section `actions`: which deployment plans and commands are ready, and what blocks the others. A `package.json` or Compose file alone does not mean a plan can run. Use only a plan marked ready.
3. Section `git`, if the code comes from Git: branch, remote and uncommitted changes on the server.

Note how the website answers now, so you can tell later what changed.

## 2. Back up

Call `panelavo_create_backup` with files, and the databases the release may change. Skip it only for an empty website or when the user says so.

## 3. Bring in the code

Choose the way that fits:

- **Git:** section `git` of `panelavo_manage_site_section`. Use `clone` the first time and `pull` later. If the server has uncommitted changes, show them and ask. Never use `discard` or `discard-all` unasked.
- **A finished build (`.tar.gz`):** the safest way for larger releases.
  1. `panelavo_begin_artifact_upload` with the exact size and SHA-256.
  2. `panelavo_upload_artifact_chunk`, at most 2 MiB each, always at the offset Panelavo reports.
  3. `panelavo_deploy_artifact_release` with a `healthPath`. It switches over in one step and restores the previous release when the check fails. Docker Compose is not supported here.
- **A few files:** `panelavo_write_file` or `panelavo_upload_file`. Read a file before you replace it.

Keep the server's environment files. Never commit or upload secrets.

## 4. Run the plan

- Call `panelavo_deploy_site` with the ready plan: `compose`, `node`, `static-build`, `php` or `python`.
- For a build that may take minutes, call `panelavo_start_site_job` instead, then check `panelavo_get_site_job` until it ends. A queued or running job is not a finished deployment.
- Run database migrations only after a database backup, with `panelavo_run_site_operation`, such as `artisan-migrate` or `django-migrate`.

Do not replace a blocked plan with your own terminal commands. Fix what blocks it: a missing tool, the wrong folder, a port conflict.

## 5. Verify

Check each of these and report them separately:

1. The process or container runs.
2. It listens on the configured port at `127.0.0.1`: `panelavo_diagnose_site_proxy`.
3. The public address returns the new version, not only a success code.
4. The newest lines of the log are clean: `panelavo_read_site_log`.

A DNS or SSL warning does not mean that the app failed.

## 6. If it fails

1. Read the job log and the website log. Find the first real error, not the last line.
2. A small clear cause (a missing environment value, a wrong start script, a port): fix it and deploy once more.
3. Anything else: restore service first. Use `panelavo_rollback_site_release` for managed releases, or check out the last working commit and deploy that. Then explain the cause.

Do not repeat the same deployment hoping for another result.

## Every later deployment

To make each Git pull deploy by itself, set the steps with `panelavo_configure_deploy_hooks`.

Tell the user what was deployed (commit or version), to which website, what you verified and what is left.
