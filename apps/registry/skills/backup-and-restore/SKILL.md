---
name: backup-and-restore
description: Back up, schedule, copy off-site, restore or recover a website and its databases on a Panelavo server. Use when the user asks for a backup, wants to undo a change, get lost files or data back, or before a risky change.
---

# Back up and restore

Read the `panelavo` skill first for connection types and permission rules.

## Make a backup

1. Read what exists: `panelavo_get_site_section` with section `backups`.
2. Call `panelavo_create_backup`. Include the files and the databases that matter, and write a short note that says why.
3. For a large website use `panelavo_start_site_job` with a backup job, then check `panelavo_get_site_job` until it ends.
4. Read section `backups` again and confirm that the new backup is listed and complete.

## Make backups automatic

- `panelavo_configure_backup_schedule`: daily or weekly, in UTC, and how many to keep. Compare the size of one backup with the free disk space first (`panelavo_get_server_resources`).
- A backup on the same server does not help if that server is lost. For an S3-compatible copy use `panelavo_configure_offsite_backup`, test it, then send one with `panelavo_manage_offsite_backup`. The user can enter storage keys on the website's Backups page instead of in chat.

`panelavo_get_site_automation` shows the current schedule and copies.

## Restore

A restore changes a live website. Before you start, tell the user which backup, from when, and which part: `all`, `files` or `databases`.

Explain what it does not do:

- Files are put back over the current ones. Files added since the backup stay.
- Databases are imported again, so data added since the backup is lost.
- A database deleted since the backup is skipped.

Then:

1. Choose the smallest part that solves the problem. For one lost file, do not restore a database.
2. Run section `backups` of `panelavo_manage_site_section` with the action `restore`, the backup `id` and the `scope`. For an off-site copy use `panelavo_manage_offsite_backup` with `restore`. Panelavo first takes its own recovery backup of the present state.
3. Check the website, its log and the data the user was missing.

If a restore stopped half-way, section `backups` names the recovery backup. Use `recover` with that id to return to the state before the restore. Panelavo refuses new backups and restores until this is done.

## Rules

- Never delete a backup to make room without a yes from the user. Say which one and its date.
- Deleting a website does not keep its backups safe: send a copy off-site or let the user download one first.
- Report the backup id, what it contains and where it is stored.

LanceDB tables inside a Docker website have their own tools: `panelavo_inspect_lancedb`, `panelavo_create_lancedb_snapshot` and `panelavo_restore_lancedb_snapshot`.
