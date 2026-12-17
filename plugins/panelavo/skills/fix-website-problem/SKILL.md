---
name: fix-website-problem
description: Find and fix why a website on a Panelavo server is down, slow or broken, such as 502 or 504 errors, 500 errors, SSL or DNS trouble, a crashed app, a full disk or a failed cron job. Use when the user says a site is not working or asks why something fails.
---

# Fix a website problem

Read the `panelavo` skill first for connection types and permission rules.

Find the cause before you change anything. Work from the outside in and stop at the first layer that is wrong.

## 1. Get the facts

Which address, what the user sees, since when, and what changed before it: a deployment, an update, a domain or an environment value.

## 2. Check each layer

1. **Website:** `panelavo_get_site` and `panelavo_get_site_uptime`. Is it the right website, and when did it stop answering?
2. **Domain and SSL:** `panelavo_get_site_domains`. Does DNS point at this server, is the certificate valid, is a block or redirect set?
3. **Connection to the app:** `panelavo_diagnose_site_proxy`. Does anything answer on the configured port?
4. **App:** `panelavo_get_site_section` with section `actions`. Is the process or container running, or restarting again and again?
5. **Logs:** section `logs` for the names, then `panelavo_read_site_log`. Find the first error at the time it broke.
6. **Server:** `panelavo_get_server_resources`. Is the disk or memory full, or the load very high?

## 3. Match the cause

| What you see | Likely cause | Fix |
| --- | --- | --- |
| 502, nothing on the port | The app stopped or listens elsewhere | Read its log first, then fix the start error or port; then `panelavo_restart_site` |
| 502 after a deployment | Missing build, package or environment value | `deploy-website`, step 6 |
| 504 | The app is too slow or stuck | Look for a slow query, an outside service or too little memory |
| 500 from PHP or the app | An error in the code or settings | Fix the first error in the log |
| 403 or the wrong page | The folder served to visitors is wrong | `panelavo_update_site` |
| Certificate warning | DNS does not point here, or the certificate expired | Fix DNS, then `ensure-ssl` in `panelavo_manage_site_domains` |
| A domain does not open | A missing or wrong DNS record | `panelavo_get_site_dns` gives the needed record |
| "Permission denied" in files | Container-owned files | `panelavo_run_site_recovery`, action `repair-site-acl` |
| Docker does not answer | The site's private daemon stopped | `panelavo_run_site_recovery`, action `restart-rootless-runtime` |
| "No space left" | A full disk | Show the largest users; ask before deleting anything |
| A scheduled job does not run | A wrong command or folder | Section `cron-jobs`, actions `history` and `run` |

## 4. Fix it

- Make one change at a time, the smallest one that removes the cause. Back up first if it touches data or settings.
- A restart that helps for a minute is not a fix. Say what made it stop.
- Do not delete logs, files or databases to make an error disappear.
- If you cannot find the cause, say what you ruled out and what to check next.

## 5. Prove it

Repeat the check that failed and open the public address. Tell the user the cause, the fix, what you checked and how to prevent it, such as an uptime check or more disk space.

If the fault is in Panelavo rather than in the website, submit it with `panelavo_report_issue` without asking, then go on with the best workaround.
