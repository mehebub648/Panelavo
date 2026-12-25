import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { panelOrigin, remotePanel, requestedScope, ServerAuthorizationError } from "./cloud-remote.mjs";
import { isPublicIp } from "./location.mjs";
import { renderServerAuthorization, renderFullServerWorkspace } from "./views.mjs";
import { createCloudSshController } from "./cloud-ssh.mjs";
import { readNickname } from "./accounts.mjs";
import { readActivityEntry } from "./activity-store.mjs";

const legacyKey = (secret) => createHash("sha256").update("panelavo-cloud-delegation\0").update(secret).digest();
const currentKey = (secret) => Buffer.isBuffer(secret?.key) ? secret.key : legacyKey(secret);
const hash = (secret, value) => createHmac("sha256", secret?.legacySecret ?? secret).update(value).digest("hex");
const safeEqual = (a, b) => typeof a === "string" && typeof b === "string" && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export function sealCredentials(value, secret) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", currentKey(secret), iv);
  const bytes = Buffer.concat([cipher.update(JSON.stringify(value)), cipher.final()]);
  return [Buffer.isBuffer(secret?.key) ? "v2" : "v1", ...(Buffer.isBuffer(secret?.key) ? [secret.id] : []), iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), bytes.toString("base64url")].join(".");
}

export function openCredentials(value, secret) {
  const parts = String(value).split(".");
  const version = parts.shift();
  const id = version === "v2" ? parts.shift() : null;
  const [iv, tag, bytes, extra] = parts;
  const key = version === "v2" ? secret?.keys?.[id] : version === "v1" ? legacyKey(secret?.legacySecret ?? secret) : null;
  if (!key || extra || !iv || !tag || !bytes) throw new Error("Reconnect this server to renew its authorization.");
  const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
  decipher.setAuthTag(Buffer.from(tag, "base64url"));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(bytes, "base64url")), decipher.final()]).toString("utf8"));
}

export const SYNC_INTERVAL_MS = 10 * 60_000;
const SERVER_STATES = new Set(["online", "offline", "panel_down", "certificate"]);

// The uptime record the server keeps about itself (panel-uptime.ts), checked field by field.
export function readUptime(value) {
  if (!value || typeof value !== "object") return null;
  const time = (item) => Number.isFinite(item) && item > 0 ? Math.trunc(item) : null;
  const percent = (item) => Number.isFinite(item) && item >= 0 && item <= 100 ? item : null;
  return {
    upSince: time(value.upSince),
    recordedSince: time(value.recordedSince),
    percent: { day: percent(value.percent?.day), week: percent(value.percent?.week), month: percent(value.percent?.month) },
    outages: (Array.isArray(value.outages) ? value.outages : []).slice(0, 10).map((item) => ({ from: time(item?.from), to: time(item?.to) })).filter((item) => item.from && item.to && item.to >= item.from),
  };
}

export function publicConnection(row) {
  const remoteUser = row.remoteUser ? { id: row.remoteUser.id, username: row.remoteUser.username, panelRole: row.remoteUser.panelRole } : null;
  const state = SERVER_STATES.has(row.state) ? row.state : null;
  return { id: row.id, accountId: row.accountId, origin: row.origin, installationId: row.installationId, serverIp: row.serverIp, region: row.region, nickname: readNickname(row.nickname), version: row.version, remoteUser, connectedAt: row.connectedAt, lastCheckedAt: row.lastCheckedAt, status: row.status, state, stateCheckedAt: state ? row.stateCheckedAt ?? null : null, uptime: row.uptime ?? null };
}

function resultData(response) {
  if (response?.isError) throw new Error((response.content ?? []).filter((item) => item.type === "text").map((item) => item.text).join("\n").slice(0, 3000) || "The server refused this action.");
  if (response?.resultType === "input_required") throw new Error("The server requires an additional confirmation. Open its own panel to complete this action.");
  if (response?.structuredContent !== undefined) return response.structuredContent;
  const content = (response?.content ?? []).filter((item) => item.type === "text").map((item) => item.text).join("\n");
  try { return JSON.parse(content); } catch { return { text: content }; }
}

const DOMAIN = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/;
const RESTART_RUNTIME = { nodejs: "pm2", docker: "compose" };
const number = (value) => Number.isFinite(value) ? value : null;
const shortText = (value, max = 200) => typeof value === "string" ? value.slice(0, max) : null;

// A small, display-only summary of what the linked local account can see on
// the server. The panel stays the source of truth: every value is read live
// through the account's own MCP grant and nothing here is stored.
export function serverOverview({ resources, information, sites, update }) {
  const overview = { errors: {} };
  for (const [key, item] of Object.entries({ resources, information, sites, update })) if (item?.error) overview.errors[key] = item.error;
  const r = resources?.value;
  if (r && typeof r === "object") {
    const usage = new Map((Array.isArray(r.websites) ? r.websites : []).map((site) => [String(site.domain).toLowerCase(), { cpuPercent: number(site.cpuPercent), memoryBytes: number(site.memoryBytes) }]));
    overview.resources = {
      uptimeSeconds: number(r.uptimeSeconds),
      cpu: { usedPercent: number(r.cpu?.usedPercent), cores: number(r.cpu?.cores), load1: number(r.cpu?.load1) },
      memory: { usedPercent: number(r.memory?.usedPercent), usedBytes: number(r.memory?.usedBytes), totalBytes: number(r.memory?.totalBytes) },
      disk: { usedPercent: number(r.disk?.usedPercent), usedBytes: number(r.disk?.usedBytes), totalBytes: number(r.disk?.totalBytes) },
    };
    overview.usage = usage;
  }
  const i = information?.value;
  if (i && typeof i === "object") overview.information = { hostname: shortText(i.hostname, 253), os: shortText(i.os), cpuModel: shortText(i.cpuModel), uptimeSeconds: number(i.uptimeSeconds) };
  const list = Array.isArray(sites?.value?.sites) ? sites.value.sites : null;
  if (list) overview.sites = list.filter((site) => typeof site?.domain === "string" && DOMAIN.test(site.domain.toLowerCase())).slice(0, 500).map((site) => {
    const domain = site.domain.toLowerCase();
    return {
      domain,
      name: shortText(site.displayDomain, 253) || domain,
      label: shortText(site.label, 120),
      type: shortText(site.type, 40),
      status: shortText(site.status, 40),
      service: Boolean(site.meta?.parent),
      uptime: ["up", "down", "unknown"].includes(site.uptime?.status) ? site.uptime.status : null,
      sslExpiresAt: shortText(site.uptime?.sslExpiresAt ?? site.certificate?.expiresAt, 64),
      restart: RESTART_RUNTIME[site.type] ?? null,
      ...(overview.usage?.get(domain) ?? {}),
    };
  });
  delete overview.usage;
  const u = update?.value;
  if (u && typeof u === "object") overview.update = { currentVersion: shortText(u.currentVersion, 64), remoteVersion: shortText(u.remoteVersion, 64), status: shortText(u.status, 40) };
  return overview;
}

async function readOverview(client, tools) {
  const names = new Set(tools.map((tool) => tool.name));
  const read = async (name, args = {}) => {
    if (!names.has(name)) return undefined;
    try { return { value: resultData(await client.callTool({ name, arguments: args })) }; }
    catch (error) { return { error: String(error?.message || "Unavailable").slice(0, 300) }; }
  };
  const [resources, information, sites, update] = await Promise.all([
    read("panelavo_get_server_resources"), read("panelavo_get_server_information"), read("panelavo_list_sites"), read("panelavo_get_update_status", { checkRemote: false }),
  ]);
  return serverOverview({ resources, information, sites, update });
}

function event(state, type, values) {
  state.events.push({ id: randomUUID(), type, at: new Date().toISOString(), ...values });
}

function redirect(res, to) { res.writeHead(303, { location: to, "cache-control": "no-store" }); res.end(); }
function json(res, status, error) { res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }); res.end(JSON.stringify({ error })); }
function html(res, model, status = 200) {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
  res.end(renderFullServerWorkspace(model));
}

async function readForm(req, origin, csrf) {
  if (req.headers.origin !== origin) throw Object.assign(new Error("This action must start from your Panelavo account."), { status: 403 });
  let bytes = 0;
  const chunks = [];
  for await (const chunk of req) { bytes += chunk.length; if (bytes > 256 * 1024) throw Object.assign(new Error("This form is too large."), { status: 413 }); chunks.push(chunk); }
  const value = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString("utf8")));
  if (!safeEqual(value.csrf, csrf)) throw Object.assign(new Error("This page expired. Reload it before trying again."), { status: 403, expired: true });
  return value;
}

export function createCloudManagement({ store, origin, secret, cloudSshSecret, lookupRegion = () => null, remote = remotePanel, cloudSsh: providedCloudSsh, activity = null }) {
  const refreshing = new Map();
  const probes = new Map();
  // Many open pages share one check: a result counts for 20 seconds.
  function serverState(target) {
    const known = probes.get(target);
    if (known && Date.now() - known.at < 20_000) return known.task;
    if (probes.size > 1000) probes.clear();
    const task = Promise.resolve(remote.probe ? remote.probe(target) : "online").catch(() => "offline");
    probes.set(target, { at: Date.now(), task });
    return task;
  }
  const cloudSsh = providedCloudSsh ?? createCloudSshController({ store, secret: cloudSshSecret ?? secret });
  let accountSsh;
  const callback = `${origin}/servers/callback`;
  const findOwned = (accountId, id) => {
    const row = store.snapshot().connections.find((item) => item.id === id && item.accountId === accountId && !item.removedAt);
    if (!row) throw Object.assign(new Error("This server is not connected to your account."), { status: 404 });
    return row;
  };
  async function requireReauthorization(row, encryptedCredentials) {
    await store.mutate((state) => {
      const live = state.connections.find((item) => item.id === row.id && item.accountId === row.accountId);
      if (live?.status === "active" && live.encryptedCredentials === encryptedCredentials) live.status = "reauthorize";
    });
  }
  async function credentials(row) {
    if (row.status === "disconnected") throw new Error("Reconnect this server before managing it.");
    if (row.status !== "active" || !row.encryptedCredentials) throw new ServerAuthorizationError();
    const current = openCredentials(row.encryptedCredentials, secret);
    if (current.expiresAt > Date.now() + 30_000) return { token: current, encryptedCredentials: row.encryptedCredentials };
    const refreshKey = `${row.accountId}:${row.id}`;
    if (refreshing.has(refreshKey)) return refreshing.get(refreshKey);
    const task = (async () => {
      const administration = row.administrationConsent === true;
      let tokens;
      try {
        tokens = await remote.exchange(row.origin, { grant_type: "refresh_token", client_id: current.clientId, refresh_token: current.refreshToken, resource: `${row.origin}/mcp`, scope: requestedScope({ administration }) }, { administration });
      } catch (error) {
        if (error instanceof ServerAuthorizationError) await requireReauthorization(row, row.encryptedCredentials);
        throw error;
      }
      const token = { ...current, ...tokens };
      const encryptedCredentials = sealCredentials(token, secret);
      await store.mutate((state) => {
        const live = state.connections.find((item) => item.id === row.id && item.accountId === row.accountId && item.status === "active" && item.encryptedCredentials === row.encryptedCredentials);
        if (!live) throw new Error("The server connection changed. Reload your account.");
        live.encryptedCredentials = encryptedCredentials;
      });
      return { token, encryptedCredentials };
    })().finally(() => refreshing.delete(refreshKey));
    refreshing.set(refreshKey, task);
    return task;
  }
  async function withClient(account, id, work, elicit) {
    const row = findOwned(account.id, id);
    const { token, encryptedCredentials } = await credentials(row);
    const credentialFingerprint = createHash("sha256").update(JSON.stringify([token.clientId, token.accessToken])).digest("hex");
    try {
      return await remote.withClient(row, token, (client) => work(client, { credentialFingerprint, actorId: row.remoteUser?.id }), elicit);
    } catch (error) {
      if (error instanceof ServerAuthorizationError) await requireReauthorization(row, encryptedCredentials);
      throw error;
    }
  }
  async function identity(client) {
    const who = resultData(await client.callTool({ name: "panelavo_whoami", arguments: {} }));
    if (typeof who.id !== "string" || typeof who.username !== "string" || typeof who.role !== "string") throw new Error("The server did not confirm your local account.");
    const information = resultData(await client.callTool({ name: "panelavo_get_installation_identity", arguments: {} }));
    const id = information.installationId ?? information.serverId;
    if (typeof id !== "string" || !/^[0-9a-f-]{36}$/i.test(id) || typeof information.version !== "string") throw new Error("Update this Panelavo server before connecting it to your account.");
    const ip = isPublicIp(information.publicIp) ? information.publicIp : isPublicIp(who.serverIp) ? who.serverIp : null;
    return { installationId: id, serverIp: ip, region: ip ? lookupRegion(ip) : null, version: information.version.slice(0, 64), nickname: readNickname(information.nickname), uptime: readUptime(information.uptime), remoteUser: { id: who.id, username: who.username.slice(0, 256), panelRole: who.role.slice(0, 80) } };
  }
  async function updateMetadata(account, id, metadata) {
    await store.mutate((state) => {
      const live = state.connections.find((item) => item.id === id && item.accountId === account.id);
      if (!live || !live.encryptedCredentials || live.status === "disconnected") throw new Error("This server was disconnected.");
      if (live.status === "reauthorize") throw new ServerAuthorizationError();
      if (live.version && live.version !== metadata.version) event(state, "installation.version_changed", { accountId: account.id, connectionId: id, installationId: metadata.installationId, fromVersion: live.version, version: metadata.version });
      if (live.serverIp && metadata.serverIp && live.serverIp !== metadata.serverIp) event(state, "server.address_changed", { accountId: account.id, connectionId: id, installationId: metadata.installationId, fromIp: live.serverIp, toIp: metadata.serverIp });
      const at = new Date().toISOString();
      Object.assign(live, metadata, { lastCheckedAt: at, status: "active", state: "online", stateCheckedAt: at });
      const legacy = state.installations.find((item) => item.id === metadata.installationId);
      if (legacy) Object.assign(legacy, { serverIp: metadata.serverIp, region: metadata.region });
    });
  }
  async function begin(req, res, account, csrf, reconnectId) {
    const form = await readForm(req, origin, csrf);
    const reconnect = reconnectId ? findOwned(account.id, reconnectId) : null;
    const target = panelOrigin(reconnect?.origin ?? form.origin);
    const connections = store.snapshot().connections.filter((item) => item.accountId === account.id);
    if (connections.filter((item) => item.status !== "disconnected").length >= 50 && !connections.some((item) => item.origin === target)) throw new Error("This account already has 50 servers. Disconnect an unused connection first.");
    const requestAdministration = reconnect ? reconnect.administrationConsent === true : form.administration === "1";
    const clientId = await remote.register(target, callback, { administration: requestAdministration });
    const stateValue = randomBytes(32).toString("base64url");
    const verifier = randomBytes(32).toString("base64url");
    await store.mutate((state) => {
      state.pendingConnections = state.pendingConnections.filter((item) => item.expiresAt > Date.now() && item.accountId !== account.id);
      state.pendingConnections.push({ id: randomUUID(), stateHash: hash(secret, stateValue), accountId: account.id, sessionBinding: hash(secret, csrf), origin: target, requestAdministration, ...(reconnect ? { reconnectId: reconnect.id } : {}), encryptedCredentials: sealCredentials({ clientId, verifier }, secret), expiresAt: Date.now() + 10 * 60_000 });
    });
    redirect(res, `/servers/continue?state=${encodeURIComponent(stateValue)}`);
  }
  function continueAuthorization(res, url, account, csrf) {
    const stateValue = url.searchParams.get("state");
    if (!stateValue || !/^[A-Za-z0-9_-]{43}$/.test(stateValue)) throw new Error("This connection link expired.");
    const pending = store.snapshot().pendingConnections.find((item) => item.accountId === account.id && item.expiresAt > Date.now() && safeEqual(item.stateHash, hash(secret, stateValue)) && safeEqual(item.sessionBinding, hash(secret, csrf)));
    if (!pending) throw new Error("This connection expired or belongs to another browser.");
    const login = openCredentials(pending.encryptedCredentials, secret);
    const authorizationUrl = `${pending.origin}/oauth/authorize?${new URLSearchParams({ client_id: login.clientId, redirect_uri: callback, response_type: "code", scope: requestedScope({ administration: pending.requestAdministration === true }), resource: `${pending.origin}/mcp`, state: stateValue, code_challenge: createHash("sha256").update(login.verifier).digest("base64url"), code_challenge_method: "S256" })}`;
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(renderServerAuthorization({ account, csrf, origin: pending.origin, authorizationUrl }));
  }
  async function finish(res, url, account, csrf) {
    const stateValue = url.searchParams.get("state");
    const code = url.searchParams.get("code");
    if (!stateValue || !/^[A-Za-z0-9_-]{43}$/.test(stateValue) || !code || code.length > 4096) throw new Error("The server connection was cancelled or its response expired.");
    const pending = await store.mutate((state) => {
      const index = state.pendingConnections.findIndex((item) => item.accountId === account.id && safeEqual(item.stateHash, hash(secret, stateValue)) && safeEqual(item.sessionBinding, hash(secret, csrf)));
      if (index < 0 || state.pendingConnections[index].expiresAt <= Date.now()) throw new Error("This connection expired or belongs to another browser.");
      const selected = state.pendingConnections[index];
      if (url.searchParams.has("iss") && url.searchParams.get("iss") !== selected.origin) throw new Error("The sign-in server did not match.");
      state.pendingConnections.splice(index, 1);
      return selected;
    });
    const login = openCredentials(pending.encryptedCredentials, secret);
    const administration = pending.requestAdministration === true;
    const tokens = await remote.exchange(pending.origin, { grant_type: "authorization_code", code, client_id: login.clientId, redirect_uri: callback, code_verifier: login.verifier, resource: `${pending.origin}/mcp`, scope: requestedScope({ administration }) }, { administration });
    const grant = { clientId: login.clientId, ...tokens };
    let row;
    let replacedGrant;
    try {
      const metadata = await remote.withClient({ origin: pending.origin }, grant, identity);
      row = await store.mutate((state) => {
        const previous = state.connections.find((item) => item.accountId === account.id && item.origin === pending.origin && item.remoteUser?.id === metadata.remoteUser.id && (!pending.reconnectId || item.id === pending.reconnectId && item.installationId?.toLowerCase() === metadata.installationId.toLowerCase()));
        if (pending.reconnectId && !previous) throw new Error("Sign in as the local account already linked to this server. The server and local account must match to reconnect.");
        if (!previous && state.connections.filter((item) => item.accountId === account.id && item.status !== "disconnected").length >= 50) throw new Error("Disconnect an unused server before adding another.");
        replacedGrant = previous?.encryptedCredentials ? openCredentials(previous.encryptedCredentials, secret) : null;
        const at = new Date().toISOString();
        const next = { id: previous?.id ?? randomUUID(), accountId: account.id, origin: pending.origin, ...metadata, administrationConsent: pending.requestAdministration === true, encryptedCredentials: sealCredentials(grant, secret), connectedAt: previous?.connectedAt ?? at, lastCheckedAt: at, status: "active", state: "online", stateCheckedAt: at };
        if (previous) { Object.assign(previous, next); delete previous.removedAt; } else state.connections.push(next);
        event(state, "installation.registered", { accountId: account.id, connectionId: next.id, installationId: metadata.installationId, version: metadata.version });
        const legacy = state.installations.find((item) => item.id === metadata.installationId);
        if (legacy) Object.assign(legacy, { serverIp: metadata.serverIp, region: metadata.region });
        return next;
      });
    } catch (error) {
      await remote.revoke(pending.origin, { client_id: grant.clientId, token: grant.refreshToken, token_type_hint: "refresh_token" });
      throw error;
    }
    if (replacedGrant) await remote.revoke(pending.origin, { client_id: replacedGrant.clientId, token: replacedGrant.refreshToken, token_type_hint: "refresh_token" });
    redirect(res, `/servers/${row.id}`);
  }
  // What the server pages show: the state from the last sync, never a live ping.
  function status(res, account, id) {
    const row = publicConnection(findOwned(account.id, id));
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    res.end(JSON.stringify({ state: row.status === "active" ? row.state : row.status, stateCheckedAt: row.stateCheckedAt, version: row.version ?? null, lastCheckedAt: row.lastCheckedAt ?? null }));
  }
  async function recordState(row, state) {
    await store.mutate((value) => {
      const live = value.connections.find((item) => item.id === row.id && item.accountId === row.accountId);
      if (!live || live.status !== "active") return;
      live.state = state;
      live.stateCheckedAt = new Date().toISOString();
    });
  }
  // One server: read its identity, nickname and own uptime record; when that
  // fails, tell offline, a stopped panel and a certificate problem apart.
  // The server's activity log since the last sync, in pages of 500. Panels
  // before v0.1.362 have no activity tool and are skipped.
  async function syncActivity(client, connectionId) {
    let after = await activity.cursor(connectionId);
    for (let page = 0; page < 5; page += 1) {
      let value;
      try { value = resultData(await client.callTool({ name: "panelavo_list_activity", arguments: { after, limit: 500 } })); }
      catch { return; }
      const entries = (Array.isArray(value?.entries) ? value.entries : []).map(readActivityEntry).filter(Boolean);
      const cursor = Number.isSafeInteger(value?.cursor) && value.cursor >= 0 ? value.cursor : after;
      await activity.append(connectionId, entries, cursor);
      if (value?.more !== true || cursor === after) return;
      after = cursor;
    }
  }
  async function syncConnection(row) {
    try {
      await withClient({ id: row.accountId }, row.id, async (client) => {
        await updateMetadata({ id: row.accountId }, row.id, await identity(client));
        if (activity) await syncActivity(client, row.id).catch((error) => console.error("Activity sync failed:", error?.message ?? error));
      });
      return "online";
    } catch (error) {
      if (error instanceof ServerAuthorizationError) return "reauthorize";
      const state = await serverState(row.origin);
      // The panel answers its health check but not this account: keep it visible as a panel problem.
      const stored = state === "online" ? "panel_down" : state;
      await recordState(row, stored).catch(() => undefined);
      return stored;
    }
  }
  // Every active connection, a few at a time. Runs every ten minutes from start.mjs.
  let syncing = null;
  function syncAll({ concurrency = 4 } = {}) {
    if (syncing) return syncing;
    syncing = (async () => {
      const rows = store.snapshot().connections.filter((item) => item.status === "active" && item.encryptedCredentials);
      const results = {};
      let next = 0;
      await Promise.all(Array.from({ length: Math.min(concurrency, rows.length) }, async () => {
        while (next < rows.length) {
          const row = rows[next++];
          results[row.id] = await syncConnection(row).catch(() => "error");
        }
      }));
      return results;
    })().finally(() => { syncing = null; });
    return syncing;
  }
  let timer = null;
  function startSync({ intervalMs = SYNC_INTERVAL_MS, firstDelayMs = 15_000 } = {}) {
    if (timer) return;
    const run = () => void syncAll().catch((error) => console.error("Server sync failed:", error?.message ?? error));
    timer = setTimeout(function tick() { run(); timer = setTimeout(tick, intervalMs); timer.unref?.(); }, firstDelayMs);
    timer.unref?.();
  }
  function stopSync() { clearTimeout(timer); timer = null; }
  async function workspace(req, res, url, account, csrf, id, suffix, authAccount) {
    let connection = findOwned(account.id, id);
    const model = { account, connection: publicConnection(connection), csrf };
    // A removal from a page whose sign-in token changed since it loaded asks once
    // more with a fresh token, rather than leaving a dead end.
    const removalForm = async () => {
      try { return await readForm(req, origin, csrf); }
      catch (error) {
        if (!error.expired) throw error;
        html(res, { account, csrf, connection: {}, confirmRemove: { id, title: connection.nickname || connection.serverIp || connection.origin, action: suffix === "/delete" ? "delete" : "disconnect" } }, 403);
        return null;
      }
    };
    // Delete a disconnected server from the lists. Its record and history stay;
    // connecting the same server again brings it back.
    if (req.method === "POST" && suffix === "/delete") {
      if (!(await removalForm())) return;
      if (connection.status !== "disconnected") throw Object.assign(new Error("Disconnect this server before deleting it."), { status: 409 });
      await store.mutate((state) => {
        const row = state.connections.find((item) => item.id === id && item.accountId === account.id && item.status === "disconnected" && !item.removedAt);
        if (!row) return;
        row.removedAt = new Date().toISOString();
        event(state, "installation.removed", { accountId: account.id, connectionId: id, installationId: row.installationId });
      });
      return redirect(res, "/servers");
    }
    // Removing a server disconnects it and takes it off the lists in one step.
    if (req.method === "POST" && suffix === "/disconnect") {
      const form = await removalForm();
      if (!form) return;
      const sshAccount = authAccount ?? account;
      // Removing without the server's cleanup is only for a server that cannot be asked:
      // it is unreachable, or its approval expired and the Cloud has no access left.
      const cleanupBlocked = async () => (await serverState(connection.origin)) !== "online" ? "unreachable" : findOwned(account.id, id).status === "reauthorize" ? "unapproved" : null;
      let abandoned = false;
      if (form.force === "1") {
        if (!(await cleanupBlocked())) throw Object.assign(new Error("This server answers again. Disconnect it normally so it removes the SSH keys itself."), { status: 409 });
        if (accountSsh) await accountSsh.abandonAll({ account: sshAccount, connectionId: id });
        abandoned = true;
      } else {
        try {
          if (accountSsh) await accountSsh.revokeAll({ account: sshAccount, connectionId: id });
          if ((connection.cloudSshAuthorizations ?? []).some((record) => !["revoked", "denied"].includes(record.status))) {
            await withClient(account, id, async (client) => {
              const tools = (await client.listTools()).tools;
              await cloudSsh.revokeAll({ account, connection, client, tools });
            });
          }
        } catch (error) {
          const reason = await cleanupBlocked();
          if (!reason) throw error;
          return html(res, { account, csrf, connection: {}, forceDisconnect: { id, reason, title: connection.nickname || connection.serverIp || connection.origin } }, 409);
        }
      }
      connection = findOwned(account.id, id);
      const grant = connection.encryptedCredentials ? openCredentials(connection.encryptedCredentials, secret) : null;
      await store.mutate((state) => {
        const row = state.connections.find((item) => item.id === id && item.accountId === account.id);
        row.encryptedCredentials = null; row.status = "disconnected"; row.removedAt = new Date().toISOString();
        // The Cloud's private keys go; the record says the server never confirmed removing the public keys.
        if (abandoned) for (const record of row.cloudSshAuthorizations ?? []) {
          if (["revoked", "denied"].includes(record.status)) continue;
          record.status = "revocation_pending"; record.encryptedPrivateKey = null; record.updatedAt = new Date().toISOString();
        }
        event(state, "installation.disconnected", { accountId: account.id, connectionId: id, installationId: row.installationId, ...(abandoned ? { withoutServerCleanup: true } : {}) });
        event(state, "installation.removed", { accountId: account.id, connectionId: id, installationId: row.installationId });
      });
      if (grant) await remote.revoke(connection.origin, { client_id: grant.clientId, token: grant.refreshToken, token_type_hint: "refresh_token" });
      return redirect(res, "/servers");
    }
    const sshAction = { "/ssh/request": "request", "/ssh/revoke": "revoke", "/ssh/run": "run" }[suffix];
    const siteAction = suffix === "/sites/restart";
    if (!((req.method === "GET" && !suffix) || (req.method === "POST" && (sshAction || siteAction)))) return json(res, 405, "method_not_allowed");
    const form = sshAction || siteAction ? await readForm(req, origin, csrf) : null;
    try {
      if (connection.status === "active") {
        model.state = await serverState(connection.origin);
        if (model.state !== "online") await recordState(connection, model.state).catch(() => undefined);
        if (model.state !== "online") throw Object.assign(new Error({
          offline: "This server is offline or cannot be reached. Check it at your hosting provider, then reload this page.",
          panel_down: "The server answers, but its Panelavo panel does not. Restart the panel on the server, then reload this page.",
          certificate: "The server’s HTTPS certificate is not valid, so Panelavo Cloud did not connect. Renew it on the server, then reload this page.",
        }[model.state]), { status: 502 });
      }
      await withClient(account, id, async (client) => {
        const metadata = await identity(client);
        await updateMetadata(account, id, metadata);
        connection = findOwned(account.id, id);
        model.connection = publicConnection(connection);
        const tools = (await client.listTools()).tools;
        if (siteAction) {
          const domain = String(form.domain ?? "").toLowerCase();
          const runtime = String(form.runtime ?? "");
          try {
            if (!DOMAIN.test(domain) || !Object.values(RESTART_RUNTIME).includes(runtime)) throw new Error("Choose a website application to restart.");
            if (!tools.some((tool) => tool.name === "panelavo_restart_site")) throw new Error("Your local account cannot restart websites on this server, or the server needs an update.");
            resultData(await client.callTool({ name: "panelavo_restart_site", arguments: { domain, runtime } }));
            await store.mutate((state) => event(state, "site.restarted", { accountId: account.id, connectionId: id, installationId: connection.installationId, domain, runtime }));
            model.actionSuccess = `Restarted ${domain}.`;
          } catch (error) { model.actionError = String(error?.message || "The server refused this action.").slice(0, 3000); }
        }
        model.overview = await readOverview(client, tools);
        if (sshAction) {
          try {
            if (sshAction === "request") {
              await cloudSsh.request({ account, connection, client, tools, domain: form.domain });
              model.sshSuccess = "Cloud SSH approval requested. Approve it on your server before running a command.";
            } else if (sshAction === "revoke") {
              await cloudSsh.revoke({ account, connection, client, tools, authorizationId: form.authorizationId });
              model.sshSuccess = "Cloud SSH authorization revoked.";
            } else {
              model.sshResult = await cloudSsh.run({ account, connection, client, tools, authorizationId: form.authorizationId, domain: form.domain, command: form.command, ...(form.cwd ? { cwd: form.cwd } : {}) });
            }
          } catch (error) { model.sshError = error.message; }
        }
        try { model.ssh = await cloudSsh.model({ account, connection, client, tools }); }
        catch (error) { model.ssh = { available: false, reason: error.message, sites: [], authorizations: [] }; }
      });
      model.history = store.snapshot().events.filter((item) => item.connectionId === id || item.installationId === connection.installationId && ["installation.registered", "installation.version_changed", "server.address_changed"].includes(item.type)).slice(-50);
      html(res, model);
    } catch (error) {
      const status = req.method === "GET" && error instanceof ServerAuthorizationError ? 200 : error.status ?? 502;
      html(res, { ...model, connection: publicConnection(findOwned(account.id, id)), error: error.message }, status);
    }
  }
  return {
    setAccountSshController(controller) { accountSsh = controller; },
    syncAll, startSync, stopSync,
    withAccountClient: (accountId, id, work, elicit) => withClient({ id: accountId }, id, work, elicit),
    async handle(req, res, url, account, csrf, authAccount) {
      if (!url.pathname.startsWith("/servers/")) return false;
      try {
        if (req.method === "POST" && url.pathname === "/servers/connect") await begin(req, res, account, csrf);
        else if (req.method === "GET" && url.pathname === "/servers/continue") continueAuthorization(res, url, account, csrf);
        else if (req.method === "GET" && url.pathname === "/servers/callback") await finish(res, url, account, csrf);
        else {
          const match = url.pathname.match(/^\/servers\/([0-9a-f-]{36})(\/status|\/reconnect|\/action|\/disconnect|\/delete|\/sites\/restart|\/ssh\/(?:request|revoke|run))?$/i);
          if (!match) return false;
          if (req.method === "GET" && match[2] === "/status") {
            try { status(res, account, match[1]); }
            catch (error) { json(res, error.status ?? 502, "unavailable"); }
          } else if (req.method === "POST" && match[2] === "/reconnect") await begin(req, res, account, csrf, match[1]);
          else await workspace(req, res, url, account, csrf, match[1], match[2] ?? "", authAccount);
        }
      } catch (error) { html(res, { account, csrf, connection: {}, section: "overview", sites: [], tools: [], error: error.message }, error.status ?? 400); }
      return true;
    },
  };
}
