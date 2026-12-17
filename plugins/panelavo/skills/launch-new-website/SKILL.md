---
name: launch-new-website
description: Create and put online a new website or app on a Panelavo server, from choosing the type to domain, SSL and first deployment. Use when the user wants to host, launch, set up or add a new site, WordPress, Node.js, Python, PHP, static or Docker app.
---

# Launch a new website

Read the `panelavo` skill first for connection types and permission rules.

## 1. Settle what is needed

Find out from the conversation or the code: what kind of app it is, where its code comes from (Git address, files or nothing yet), and which domain it should use. Ask only for what you cannot work out. A domain is optional: every website gets a working system domain.

| The project has | Type |
| --- | --- |
| A Compose file | `docker` |
| `package.json` with a server (Next.js, Express, Nest) | `nodejs` |
| `package.json` that only builds static files, or plain HTML | `static` |
| `composer.json`, PHP files or WordPress | `php` |
| `requirements.txt`, `pyproject.toml` or Django | `python` |
| An app that already listens on this server | `reverse-proxy` |

## 2. Create it

1. Call `panelavo_get_site_creation_options` and use only the categories, runtimes and templates it returns.
2. Call `panelavo_list_sites` to make sure the website does not exist already.
3. Call `panelavo_create_site`. Panelavo chooses the system domain, site user and port, then sets up aliases and SSL.
4. Read the new website with `panelavo_get_site`. Keep its domain, folders and port for every later step.

If creation returns an error, check `panelavo_list_sites` before trying again, so you do not create it twice.

## 3. Make the app fit

- **Node.js, Python and other servers** must read `PORT` and listen on `127.0.0.1`. The default application port matches the site id. Remove a hard-coded port that conflicts.
- **Docker** must publish the entry service only on `127.0.0.1:<application-port>`. Keep the port inside the container as it is.
- **PHP and static** sites need the folder served to visitors to be right, such as `public` for Laravel or `dist` for a build. Change it with `panelavo_update_site`.

## 4. Add a database and environment values

Create a database through section `databases` of `panelavo_manage_site_section`, with a strong generated password. Save the connection values through section `env` with the `upsert` action. Do not print secrets in chat.

## 5. Deploy

Follow the `deploy-website` skill.

## 6. Connect the domain

1. Add the domain with `panelavo_manage_site_domains`, action `add-alias`.
2. Check it with `panelavo_get_site_dns`. If a Cloudflare connection is available, `panelavo_point_site_dns` can create the records. Otherwise give the user the exact record: type, name and the server IP.
3. When DNS points at the server, use `ensure-ssl`. A certificate cannot be issued before that, so a wait is normal.

## 7. Finish

Open the public address and check that it answers. Offer a backup schedule (`panelavo_configure_backup_schedule`) and an uptime check (`panelavo_configure_site_uptime`). Tell the user the address, what runs there, and anything still waiting, such as DNS.
