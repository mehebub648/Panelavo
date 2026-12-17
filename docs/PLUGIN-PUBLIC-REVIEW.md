# Panelavo public plugin preparation

The v1.1.2 listing, gateway, recording and reviewer notes below describe the earlier public-review preparation. Its gateway, `connect.panelavo.cloud`, was retired on 2026-12-18: the host no longer resolves, so that endpoint, its `/connect` pages and the saved draft built on it no longer work. The plugin's support and terms links now point to `https://panelavo.cloud/support` and `/terms`. The current private v1.2.0 source uses `https://panelavo.cloud/mcp` and Cloud account sign-in; it has not been publicly submitted. A future public submission needs a new recording, account-based reviewer setup and a package verified against that Cloud endpoint. Do not reuse the older endpoint, packaging command or recording as proof of the new flow.

Maintain public-upload source in `plugins/panelavo` separately from the working private ChatGPT plugin. The public source contains one portable OAuth/DCR MCP declaration and the Panelavo skill. Never copy a private `.app.json`, non-null `apps` declarations, credentials, tokens, or generated Portal bindings into the author-supplied ZIP. Keep Portal-generated bindings in the saved submission after conversion.

Run `node scripts/package-public-plugin.mjs /path/to/panelavo-public-v<version>.zip` after installing the project's dependencies. It reuses the tested archive builder, connects the package to `https://panelavo.cloud/mcp` and exports the public internal identity `panelavo-cloud`, while the existing local/private source keeps `panelavo-servers`. Both display as Panelavo. This separate public identity is necessary because OpenAI's existing `panelavo-servers` drafts have an immutable MCP URL on the older panel hostname; changing their URL is rejected. Do not restore the old public endpoint merely to bypass that validation.

## Confirmed listing

- Plugin: Panelavo, portable package v1.1.2.
- Intended publisher: Mehebub Mukut; verify the selected developer identity and saved public name in the submission portal.
- Countries: all available countries (`publication.countries: []`).
- Commerce: no payments, purchases, or paid access through the plugin.
- Endpoint (retired): `https://connect.panelavo.cloud/connect/openai/mcp`.
- Public pages (retired): `/connect`, `/connect/support`, `/connect/privacy`, and `/connect/terms` on that host.
- Icons: actual 512px light and dark PNGs. Starter prompts retain their existing order.

The package contains five distinct read-only cases: identify connected servers, list assigned websites, inspect hosting configuration, inspect domains/DNS, and inspect the active certificate. Three negative cases cover account administration, payments, and unconnected servers. Expectations name the concrete operation tools exposed on the public gateway, each with the selected `serverId`; no case requests changes to hosted websites. The public tool catalog includes supported write operations so a read-only review account does not limit the capabilities published for future users. Actual access is still checked against the selected server on every call. Existing private panel-origin clients retain the older discovery/read/change wrappers.

## Reviewer access and recording

The dedicated `panelavo-plugin-review` account on `91.108.104.57` is read-only and assigned only `plugin-demo.91.108.104.57.mehebub.com`. Keep its existing credentials and access instructions in secure portal fields only. Never give reviewers the operator's administrator account. Confirm sign-in, one-site visibility, and the saved draft's cases before submission. The sample site's self-signed certificate is an expected inspection result; do not claim it is publicly trusted or bypass a browser warning.

The motion walkthrough uses actual captured development-preview browser/ChatGPT steps with explanatory title and boundary cards. It is evidence of that captured flow, not a new public installation or a demonstration of write operations. Keep recording provenance with the preparation evidence, verify playback and reviewer access, and host the recording outside the panel release tree. Rehearsal results do not replace testing the exact saved submission.

## Finish the public release

Use the [official submission workflow](https://developers.openai.com/plugins/deploy/submission). Verify all four public pages, the actual recording, ZIP inventory, PNG dimensions, listing limits, review cases, and publication fields before upload. Select the intended organization/project and verified developer identity; reuse the existing eligible public draft where supported rather than creating confusing duplicate private plugins.

After an authorized draft upload, verify imported metadata, connect the declared MCP endpoint through OAuth, complete the exact domain challenge, enter reviewer access securely, and resolve required tool/skill scans. Run five positive and three negative cases on that saved version. The authorized developer must complete legal/policy attestations. Submission for review and publication after approval are separate actions.

After publication, verify the returned public install URL, update AI Access to that URL, and remove its private-availability notice. Do not substitute a private preview URL or claim public availability before approval and publication.
