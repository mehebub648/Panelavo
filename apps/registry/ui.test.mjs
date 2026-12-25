import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { JSDOM } from "jsdom";
import { renderChatgpt, renderPermissions } from "./views.mjs";

const script = await readFile(new URL("./public/app.js", import.meta.url), "utf8");

function render(body, url = "https://panelavo.cloud/chatgpt") {
  const dom = new JSDOM(`<!doctype html><html><body>${body}</body></html>`, {
    runScripts: "dangerously",
    url,
  });
  dom.window.eval(script);
  dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded"));
  return dom;
}

function enhance(dom) {
  dom.window.eval(script);
  dom.window.document.dispatchEvent(new dom.window.Event("DOMContentLoaded"));
}

test("saving one of several edited permissions preserves the others and Save changes persists the rest", async () => {
  const modes = new Map([["$write", "ask"], ["$sensitive", "ask"], ["$ssh", "ask"]]);
  const body = () => `<section data-panel="permissions">${[...modes].map(([tool, mode]) => `<form data-policy-form method="post" action="/chatgpt/access-policy"><input name="csrf" value="csrf" type="hidden"><input name="serverId" value="account" type="hidden"><input name="tool" value="${tool}" type="hidden"><input name="action" value="" type="hidden"><small class="policy-source">Custom</small>${["allow", "ask", "block"].map(value => `<label><input type="radio" name="mode" value="${value}" ${value === mode ? "checked" : ""}>${value}</label>`).join("")}<div class="policy-save"><small data-unsaved hidden></small><button type="submit">Save</button></div></form>`).join("")}</section>`;
  const dom = new JSDOM(body(), { runScripts: "dangerously", url: "https://panelavo.cloud/permissions" });
  const posts = [];
  let fail = false;
  dom.window.fetch = async (url, options) => {
    if (options.method !== "POST") return { ok: true, text: async () => body() };
    assert.equal(url, "/chatgpt/access-policy", "the action input cannot shadow the form URL");
    const params = new URLSearchParams(options.body);
    posts.push(params);
    if (fail) return { ok: false, json: async () => ({ ok: false, message: "Could not save this permission" }) };
    modes.set(params.get("tool"), params.get("mode"));
    return { ok: true, json: async () => ({ ok: true, setting: { mode: params.get("mode"), exactOverride: true }, sourceLabel: "Custom · Blocked" }) };
  };
  enhance(dom);
  const { document, Event } = dom.window;
  const forms = [...document.querySelectorAll('[data-policy-form]')];
  for (const form of forms) {
    const block = form.querySelector('[value="block"]');
    block.checked = true; block.dispatchEvent(new Event("change", { bubbles: true }));
  }
  const settle = () => new Promise(resolve => dom.window.setTimeout(resolve, 0));
  assert.match(document.querySelector('.policy-save-bar').textContent, /3 unsaved changes/);
  forms[0].querySelector('button[type="submit"]').click();
  await settle(); await settle();
  assert.equal(posts.length, 1);
  assert.equal(modes.get("$write"), "block");
  assert.equal(modes.get("$sensitive"), "ask");
  assert.equal(forms[1].elements.namedItem("mode").value, "block", "the other unsaved card is not reverted by save or authoritative refresh");
  assert.equal(forms[2].elements.namedItem("mode").value, "block");
  assert.match(forms[0].querySelector('[data-unsaved]').textContent, /^Saved$/);
  assert.match(document.querySelector('.policy-save-bar').textContent, /2 unsaved changes/);
  assert.equal(dom.window.location.href, "https://panelavo.cloud/permissions", "saving does not navigate");

  fail = true;
  document.querySelector('.policy-save-bar button').click();
  await settle(); await settle();
  assert.equal(forms[1].elements.namedItem("mode").value, "block");
  assert.match(forms[1].querySelector('[role="alert"]').textContent, /Could not save/);
  assert.equal(modes.get("$ssh"), "ask", "a batch stops on failure and keeps later edits pending");
  assert.match(document.querySelector('.policy-save-bar').textContent, /2 unsaved changes/);

  fail = false;
  document.querySelector('.policy-save-bar button').click();
  await settle(); await settle();
  assert.deepEqual([...modes.values()], ["block", "block", "block"]);
  assert.equal(document.querySelector('.policy-save-bar').hidden, true);
  const refreshed = new JSDOM(body());
  assert.deepEqual([...refreshed.window.document.querySelectorAll('input[name="mode"]:checked')].map(input => input.value), ["block", "block", "block"]);
  refreshed.window.close(); dom.window.close();
});

test("advanced search opens matching groups and restores their original disclosure state", () => {
  const dom = render(`<div data-filter-scope><input data-filter-input><details data-filter-group><summary>Files</summary><div data-filter-item>Read file</div></details><details data-filter-group open><summary>Servers</summary><div data-filter-item>Restart server</div></details></div>`);
  const { document, Event } = dom.window;
  const groups = document.querySelectorAll("[data-filter-group]");
  const input = document.querySelector("input");
  input.value = "read"; input.dispatchEvent(new Event("input"));
  assert.equal(groups[0].open, true);
  assert.equal(groups[1].hidden, true);
  input.value = ""; input.dispatchEvent(new Event("input"));
  assert.equal(groups[0].open, false);
  assert.equal(groups[1].open, true);
  assert.equal(groups[1].hidden, false);
  dom.window.close();
});

test("saving returns to the exact permission row with its surrounding disclosures open", () => {
  const dom = render(`<div data-policy-saved>Saved</div><details id="server"><summary>Server</summary><details id="advanced"><summary>Advanced</summary><details id="group"><summary>Files</summary><div id="policy-example" data-policy-focus>Saved rule</div></details></details></details><details id="unrelated"><summary>Other server</summary></details>`, "https://panelavo.cloud/permissions?saved=1&focus=policy-example");
  const { document } = dom.window;
  for (const id of ["server", "advanced", "group"]) assert.equal(document.getElementById(id).open, true);
  assert.equal(document.getElementById("unrelated").open, false);
  assert.ok(document.getElementById("policy-example").classList.contains("policy-focused"));
  assert.equal(new URL(dom.window.location.href).searchParams.get("focus"), "policy-example");
  assert.equal(new URL(dom.window.location.href).searchParams.has("saved"), false);
  let scrolled = 0;
  document.getElementById("policy-example").scrollIntoView = () => { scrolled += 1; };
  assert.equal(scrolled, 0);
  dom.window.dispatchEvent(new dom.window.Event("load"));
  assert.equal(scrolled, 1, "reveal after navigation restores its hash/scroll position");
  dom.window.close();
});

test("old saved feedback disappears on a new edit or failed validation and does not survive refresh URLs", () => {
  const dom = render(`<div data-policy-saved role="status">Permissions saved.</div><form data-policy-form><input name="tool" value="$ssh" type="hidden"><select name="mode"><option value="ask">Ask</option><option value="allow">Permitted</option></select><div data-ssh-risk><input type="checkbox" name="acknowledgeSshRisk"></div><small data-unsaved hidden>Unsaved changes</small><button>Save</button></form>`, "https://panelavo.cloud/permissions?saved=1");
  const { document, Event } = dom.window;
  assert.equal(dom.window.location.search, "");
  assert.equal(document.querySelector("[data-policy-saved]").hidden, false);
  const form = document.querySelector("form");
  const mode = form.elements.namedItem("mode");
  mode.value = "allow"; mode.dispatchEvent(new Event("change", { bubbles: true }));
  assert.equal(document.querySelector("[data-policy-saved]").hidden, true);
  assert.equal(form.checkValidity(), false);
  assert.equal(document.querySelector("[data-unsaved]").textContent, "Unsaved changes");
  let submits = 0; form.addEventListener("submit", (event) => { submits += 1; event.preventDefault(); });
  assert.equal(submits, 0);
  dom.window.close();
});

test("the sidebar links directly to each workspace and keeps administration owner-only", () => {
  for (const role of ["owner", "member"]) {
    const dom = new JSDOM(renderChatgpt({ account: { username: "sample", role } }));
    const nav = dom.window.document.querySelector(".workspace-nav");
    const paths = ["/servers", "/chatgpt", "/permissions", "/ssh", "/activity", "/account"];
    if (role === "owner") paths.push("/admin");
    assert.deepEqual([...nav.querySelectorAll("a")].map(a => a.getAttribute("href")), paths);
    assert.equal(nav.querySelector('[aria-current="page"]').getAttribute("href"), "/chatgpt");
    assert.ok(nav.querySelector('form[action="/logout"]'));
    dom.window.close();
  }
});

test("account settings start closed and reveal the active form for setup or errors", async () => {
  const { renderAccount } = await import("./views.mjs");
  const page = (options) => new JSDOM(renderAccount(options)).window.document;
  const settings = page({ account: { username: "sam", mfaEnabled: true }, recent: true });
  assert.equal(settings.querySelectorAll('details[name="setting"]').length, 5);
  assert.equal(settings.querySelector(".account-card[open]"), null);
  assert.ok(page({ mfaSetup: { secret: "sample" } }).querySelector(".account-card[open] #mfa-code"));
  assert.ok(page({ error: "Invalid username", openSetting: "user" }).querySelector(".account-card[open] #account-username"));
});

test("filter searches rendered text and data-search and updates its empty state", () => {
  const dom = render(`<section data-filter-scope>
    <form method="get"><input data-filter-input name="query"></form>
    <span data-filter-count></span>
    <article data-filter-item>91.108.104.57 Frankfurt</article>
    <article data-filter-item data-search="canary europe">187.124.29.68</article>
    <p data-filter-empty hidden>No servers found</p>
  </section>`);
  const { document, Event } = dom.window;
  const input = document.querySelector("[data-filter-input]");
  const items = document.querySelectorAll("[data-filter-item]");

  assert.equal(document.querySelector("[data-filter-count]").textContent, "2");
  input.value = "canary";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  assert.equal(items[0].hidden, true);
  assert.equal(items[1].hidden, false);
  assert.equal(document.querySelector("[data-filter-count]").textContent, "1");

  input.value = "missing";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  assert.equal(document.querySelector("[data-filter-empty]").hidden, false);
  assert.equal(document.querySelector("[data-filter-count]").textContent, "0");
  dom.window.close();
});

test("filter does not duplicate a server-rendered empty state when no items exist", () => {
  const dom = render(`<section data-filter-scope>
    <form method="get"><input data-filter-input name="query"></form>
    <p data-server-empty>No connected servers</p>
    <p data-filter-empty>No matching servers</p>
  </section>`);
  const { document, Event } = dom.window;
  const input = document.querySelector("[data-filter-input]");

  assert.equal(document.querySelector("[data-server-empty]").hidden, false);
  assert.equal(document.querySelector("[data-filter-empty]").hidden, true);
  input.value = "anything";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  assert.equal(document.querySelector("[data-filter-empty]").hidden, true);
  dom.window.close();
});

test("copy feedback preserves icon markup and reports success and failure", async () => {
  const dom = render(`<div data-copy-root>
    <button type="button" data-copy="91.108.104.57"><span data-icon>icon</span><span data-copy-label>Copy IP</span></button>
    <span data-copy-status aria-live="polite"></span>
  </div>`);
  const { document } = dom.window;
  const button = document.querySelector("[data-copy]");
  const label = document.querySelector("[data-copy-label]");
  const status = document.querySelector("[data-copy-status]");
  const copied = [];
  Object.defineProperty(dom.window.navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (value) => copied.push(value) },
  });

  button.click();
  await new Promise((resolve) => dom.window.setTimeout(resolve, 0));
  assert.deepEqual(copied, ["91.108.104.57"]);
  assert.equal(label.textContent, "Copied");
  assert.equal(document.querySelector("[data-icon]").textContent, "icon");
  assert.equal(status.textContent, "Copied to clipboard");

  Object.defineProperty(dom.window.navigator, "clipboard", {
    configurable: true,
    value: { writeText: async () => { throw new Error("denied"); } },
  });
  button.click();
  await new Promise((resolve) => dom.window.setTimeout(resolve, 0));
  assert.equal(status.textContent, "Could not copy");
  assert.equal(document.querySelector("[data-icon]").textContent, "icon");
  dom.window.close();
});

test("SSH risk acknowledgement appears only for an allowed SSH tool", () => {
  const dom = render(`<form data-policy-form>
    <select name="tool">
      <option value="panelavo_list_websites">List websites</option>
      <option value="panelavo_ssh_command" selected>SSH command</option>
    </select>
    <label><input type="radio" name="mode" value="ask" checked>Ask</label>
    <label><input type="radio" name="mode" value="allow">Permitted</label>
    <div data-ssh-risk><input type="checkbox" name="acknowledgeSshRisk"> I understand</div>
    <span data-unsaved hidden>Unsaved</span>
  </form>`);
  const { document, Event } = dom.window;
  const form = document.querySelector("form");
  const tool = form.elements.namedItem("tool");
  const allow = form.querySelector('[name="mode"][value="allow"]');
  const ask = form.querySelector('[name="mode"][value="ask"]');
  const acknowledgement = form.elements.namedItem("acknowledgeSshRisk");
  const risk = form.querySelector("[data-ssh-risk]");
  const unsaved = form.querySelector("[data-unsaved]");

  assert.equal(risk.hidden, true);
  assert.equal(acknowledgement.required, false);
  assert.equal(unsaved.hidden, true);

  allow.checked = true;
  allow.dispatchEvent(new Event("change", { bubbles: true }));
  assert.equal(risk.hidden, false);
  assert.equal(acknowledgement.required, true);
  assert.equal(acknowledgement.checked, false);
  assert.equal(unsaved.hidden, false);

  acknowledgement.checked = true;
  tool.value = "panelavo_list_websites";
  tool.dispatchEvent(new Event("change", { bubbles: true }));
  assert.equal(risk.hidden, true);
  assert.equal(acknowledgement.required, false);
  assert.equal(acknowledgement.checked, false);

  tool.value = "$ssh";
  ask.checked = true;
  ask.dispatchEvent(new Event("change", { bubbles: true }));
  assert.equal(risk.hidden, true);
  assert.equal(acknowledgement.required, false);
  dom.window.close();
});

test("rendered ChatGPT settings progressively enhance without changing or submitting policy values", () => {
  const csrf = "c".repeat(64);
  const serverId = "123e4567-e89b-42d3-a456-426614174000";
  const html = renderPermissions({
    account: { id: "account", username: "mukut", displayName: "Mukut", role: "owner" },
    csrf,
    connections: [{ id: serverId, origin: "https://panel.example", serverIp: "203.0.113.10", region: "Dhaka", status: "active" }],
    policies: [
      { serverId: null, tool: "$read", action: null, mode: "block" },
      { serverId, tool: "panelavo_ssh_command", action: "id", mode: "allow" },
    ],
  });
  const dom = new JSDOM(html, {
    runScripts: "dangerously",
    url: "https://panelavo.cloud/permissions",
  });
  const { document, Event } = dom.window;
  const panels = Array.from(document.querySelectorAll("[data-panel]"));

  assert.deepEqual(panels.map((panel) => panel.getAttribute("data-panel")), ["permissions"]);
  assert.ok(panels.every((panel) => panel.hidden === false), "all settings remain visible without JavaScript");

  const findPolicy = (tool, selectedServerId, action = "") => Array.from(document.querySelectorAll("[data-policy-form]")).find((form) =>
    form.elements.namedItem("tool")?.value === tool
      && form.elements.namedItem("serverId")?.value === selectedServerId
      && form.elements.namedItem("action")?.value === action
  );
  const readDefault = findPolicy("$read", "account");
  const sshOverride = findPolicy("panelavo_ssh_command", serverId, "id");
  assert.ok(readDefault);
  assert.ok(sshOverride);
  assert.equal(readDefault.elements.namedItem("csrf").value, csrf);
  assert.equal(readDefault.elements.namedItem("mode").value, "block");
  assert.equal(sshOverride.elements.namedItem("csrf").value, csrf);
  assert.equal(sshOverride.elements.namedItem("serverId").value, serverId);
  assert.equal(sshOverride.elements.namedItem("tool").value, "panelavo_ssh_command");
  assert.equal(sshOverride.elements.namedItem("action").value, "id");
  assert.equal(sshOverride.elements.namedItem("mode").value, "allow");

  let submits = 0;
  document.addEventListener("submit", (event) => {
    submits += 1;
    event.preventDefault();
  });
  enhance(dom);

  assert.ok(document.querySelector('a[href="/permissions"][aria-current="page"]'));
  assert.equal(document.querySelector('[data-panel="permissions"]').hidden, false);
  assert.equal(document.querySelector('[data-panel="overview"]'), null);
  assert.equal(readDefault.elements.namedItem("mode").value, "block");
  assert.equal(sshOverride.elements.namedItem("mode").value, "allow");

  const risk = sshOverride.querySelector("[data-ssh-risk]");
  const acknowledgement = sshOverride.elements.namedItem("acknowledgeSshRisk");
  assert.equal(risk.hidden, false);
  assert.equal(acknowledgement.required, true);
  assert.equal(acknowledgement.checked, false);
  assert.equal(sshOverride.checkValidity(), false);

  acknowledgement.checked = true;
  acknowledgement.dispatchEvent(new Event("change", { bubbles: true }));
  assert.equal(sshOverride.checkValidity(), true);
  assert.equal(submits, 0, "enhancement never posts a policy form automatically");
  assert.equal(sshOverride.elements.namedItem("csrf").value, csrf);
  assert.equal(sshOverride.elements.namedItem("serverId").value, serverId);
  assert.equal(sshOverride.elements.namedItem("tool").value, "panelavo_ssh_command");
  assert.equal(sshOverride.elements.namedItem("action").value, "id");
  assert.equal(sshOverride.elements.namedItem("mode").value, "allow");
  dom.window.close();
});

test("home page and AI assistants page cover ChatGPT, Claude and Claude Code", async () => {
  const { renderHome } = await import("./views.mjs");
  const home = new JSDOM(renderHome()).window.document;
  assert.match(home.querySelector(".intro").textContent, /ChatGPT or Claude/);
  assert.deepEqual([...home.querySelectorAll(".demo-request input")].map((item) => item.value), ["allow", "ask", "block"], "the demo shows each rule");
  for (const mode of ["allow", "ask", "block"]) assert.ok(home.querySelector(`.demo-answer.demo-${mode} .demo-reply`), mode);
  assert.equal(home.querySelectorAll(".demo-request input:checked").length, 1);
  assert.equal(home.querySelectorAll(".step-grid li").length, 3);
  assert.ok(home.querySelectorAll(".faq-item").length >= 5);
  for (const id of ["chatgpt", "claude", "claude-code", "codex", "cursor", "vscode", "gemini", "other"]) assert.ok(home.querySelector(`a.assistant-card[href="/integrations#${id}"]`), id);

  for (const page of [renderChatgpt({}), renderChatgpt({ account: { id: "a", username: "member" }, csrf: "c" })]) {
    const document = new JSDOM(page).window.document;
    assert.equal(document.querySelector("h1").textContent, "AI assistants");
    const copies = (id) => [...document.getElementById(id).querySelectorAll("[data-copy]")].map((item) => item.getAttribute("data-copy"));
    assert.deepEqual([...document.querySelectorAll(".connect-app")].map((item) => item.id), ["chatgpt", "claude", "claude-code", "codex", "cursor", "vscode", "gemini", "other"], "every app is shown signed in and signed out");
    assert.deepEqual(copies("chatgpt"), ["https://panelavo.cloud/mcp"]);
    assert.deepEqual(copies("claude-code"), ["claude mcp add --transport http panelavo https://panelavo.cloud/mcp", "claude mcp login panelavo"]);
    assert.deepEqual(copies("codex"), ["codex mcp add panelavo --url https://panelavo.cloud/mcp", "codex mcp login panelavo"]);
    const link = new URL(document.querySelector("#claude a").getAttribute("href"));
    assert.equal(link.hostname, "claude.ai");
    assert.equal(link.searchParams.get("connectorUrl"), "https://panelavo.cloud/mcp");
    assert.match(document.getElementById("connect").textContent, /submits a short report/);
    assert.ok(document.querySelector('nav a[aria-current="page"]').textContent.match(/AI assistants|Integrations/));
  }
});

test("the servers page leads to each overview and starts a new account with the connect form", async () => {
  const { renderDashboard } = await import("./views.mjs");
  const account = { id: "a", username: "member" };
  const id = "123e4567-e89b-42d3-a456-426614174000";
  const server = { id, origin: "https://panel.example", serverIp: "203.0.113.10", region: "Dhaka", status: "active" };
  const page = (model) => new JSDOM(renderDashboard({ account, csrf: "c", ...model })).window.document;

  const empty = page({ connections: [] });
  assert.ok(empty.querySelector('.first-server form[action="/servers/connect"] input[name="origin"]'));
  assert.equal(empty.querySelectorAll('input[name="origin"]').length, 1);
  assert.equal(empty.querySelector(".connect-server"), null);

  const listed = page({ connections: [server] });
  assert.equal(listed.querySelector(`.server-card-head .server-actions a[href="/servers/${id}"]`)?.textContent, "Overview");
  assert.equal(listed.querySelector(".server-identity [data-copy]").dataset.copy, server.serverIp);
  assert.equal(listed.querySelector("#server-search"), null, "a short list needs no search");
  assert.ok(listed.querySelector('.connect-server input[name="origin"]'));
  assert.ok(page({ connections: [{ ...server, status: "reauthorize" }] }).querySelector(`.server-card-head form[action="/servers/${id}/reconnect"]`));

  const noMatch = page({ connections: [], query: "nothing" });
  assert.equal(noMatch.querySelector("#server-search").value, "nothing");
  assert.equal(noMatch.querySelector("[data-filter-empty]").hidden, false);
  assert.ok(noMatch.querySelector('[data-filter-empty] a[href="/servers"]'));
});

test("the servers page shows the synced state and nickname without asking the server", async () => {
  const { renderDashboard } = await import("./views.mjs");
  const id = "123e4567-e89b-42d3-a456-426614174000";
  const base = { id, origin: "https://panel.example", serverIp: "203.0.113.10", version: "0.1.209", lastCheckedAt: "2026-11-25T14:33:31.750Z", status: "active" };
  const render = (connection) => new JSDOM(renderDashboard({ account: { id: "a", username: "member" }, csrf: "c", connections: [connection] }), { runScripts: "dangerously", url: "https://panelavo.cloud/servers" });
  const requested = [];
  const fresh = render(base);
  fresh.window.fetch = async (url) => { requested.push(url); throw new Error("no requests"); };
  enhance(fresh);
  await new Promise((resolve) => fresh.window.setTimeout(resolve, 5));
  assert.deepEqual(requested, [], "pages never ping servers");
  assert.equal(fresh.window.document.querySelector(".server-card .badge").textContent, "Pending");
  assert.equal(fresh.window.document.querySelector("[data-server-version]").textContent, "0.1.209 on 25 Nov 2026");
  assert.equal(fresh.window.document.querySelector(".disconnected-note"), null);
  fresh.window.close();

  const down = render({ ...base, nickname: "Server 2", state: "offline", stateCheckedAt: "2026-12-17T10:00:00.000Z", uptime: { percent: { month: 99.5 } } }).window.document;
  assert.equal(down.querySelector(".server-card h2").textContent, "Server 2");
  assert.equal(down.querySelector(".server-label").textContent, "203.0.113.10");
  assert.equal(down.querySelector(".server-card .badge").textContent, "Offline");
  assert.match(down.querySelector(".server-card .badge").title, /Checked 17 Dec 2026/);
  assert.ok(down.querySelector(".disconnected-note"));
  assert.match(down.querySelector(".server-summary").textContent, /Uptime, 30 days99\.50%/);
  assert.equal(down.querySelector(".server-label-editor"), null, "no label editor");

});

test("the page class of a server never overrides the room that <body> keeps for the sidebar", async () => {
  const css = (await readFile(new URL("./public/styles.css", import.meta.url), "utf8")).replace(/\/\*[\s\S]*?\*\//g, "");
  assert.match(css, /\.app-body \{ padding-left: 240px; \}/);
  assert.match(css, /main\.full-panel-main \{/);
  assert.doesNotMatch(css, /(?:^|body|[\s,{}])\.full-panel-main\s*[,{]/m, "layout() puts the class on <body> as well as <main>");
});
