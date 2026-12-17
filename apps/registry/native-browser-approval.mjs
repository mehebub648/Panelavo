import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID } from "node:crypto";

const PURPOSE = "native-confirmation-v1";
export function nativeConfirmationError(reason = "unavailable", executionStatus = "not_resubmitted") {
  const messages = {
    pending: "The human decision is still pending. No new native request was sent. Wait for that decision; do not recreate the request.",
    expired: "This confirmation expired. No new native request was sent. Do not automatically generate another approval; a fresh request requires the human to be ready and a supported approval channel.",
    declined: "This browser confirmation was declined. No new native request was sent. Stop; do not switch channels or retry automatically.",
    cancelled: "This browser confirmation was cancelled. No new native request was sent. Stop; do not retry automatically.",
    already_used: "This confirmation was already used. No new native request was sent. Its earlier operation may have run; inspect the website or job result before considering another attempt.",
    request_changed: "This confirmation does not match the request or app credential. No new native request was sent. Do not reuse it for different arguments.",
    unavailable: "This confirmation is unavailable or no longer authorized. No new native request was sent. An earlier accepted operation may have run; inspect its result before considering another attempt.",
    client_declined: "The MCP client returned decline. Panelavo did not execute this action. This does not establish that the human clicked Decline. Stop automatic retries; if no prompt was shown, in-chat confirmation remains blocked on host support.",
    client_cancelled: "The MCP client returned cancel. Panelavo did not execute this action. Stop automatic retries; do not substitute another approval channel.",
    unsupported: "This confirmation cannot be continued through the selected channel. No approval was inferred. Keep the action blocked until a supported human confirmation channel is available; do not change client settings or open a browser fallback automatically.",
    invalid_response: "The confirmation response is missing or does not match the requested input. No new native request was sent. A chat message or an agent-supplied approval is not a replacement.",
  };
  return Object.assign(new Error(messages[reason] ?? messages.unavailable), { status: 409, nativeConfirmationStatus: Object.hasOwn(messages, reason) ? reason : "unavailable", executionStatus });
}
const unavailable = nativeConfirmationError;
const stable = (value) => JSON.stringify(value, (_, item) => item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
const identity = (auth) => ({ accountId: auth.accountId, clientId: auth.clientId, grantId: auth.grantId, credentialId: auth.credentialId, sessionVersion: auth.sessionVersion });
const hash = value => createHash("sha256").update(value).digest("hex");

function confirmationForm(response) {
  const entries = Object.entries(response.inputRequests ?? {});
  if (entries.length !== 1 || typeof response.requestState !== "string" || response.requestState.length > 32_000) throw unavailable();
  const [inputKey, request] = entries[0], schema = request.params?.requestedSchema;
  if (request.method !== "elicitation/create" || ![undefined, "form"].includes(request.params?.mode) || schema?.type !== "object" || schema.properties?.confirm?.type !== "boolean" || !schema.required?.includes("confirm")) throw unavailable();
  const keys = Object.keys(schema.properties);
  if (keys.some(key => !["confirm", "confirmation"].includes(key)) || schema.required.some(key => !keys.includes(key))) throw unavailable();
  let phrase;
  if (schema.properties.confirmation) {
    phrase = /^Type (.{1,253}) exactly$/.exec(schema.properties.confirmation.title ?? "")?.[1];
    if (schema.properties.confirmation.type !== "string" || !schema.required.includes("confirmation") || !phrase) throw unavailable();
  }
  // The native server verifies this signed state. We only read its deadline to
  // shorten our own lifetime; it can never extend native validity.
  let envelope;
  try {
    if (!response.requestState.startsWith("v1.")) throw unavailable();
    envelope = JSON.parse(Buffer.from(response.requestState.slice(3, response.requestState.lastIndexOf(".")), "base64url").toString("utf8"));
  } catch { throw unavailable(); }
  if (!Number.isSafeInteger(envelope.exp) || !Number.isSafeInteger(envelope.p?.expiresAt)) throw unavailable();
  const expiresAt = Math.min(Date.now() + 120_000, envelope.exp * 1000, envelope.p.expiresAt);
  if (expiresAt <= Date.now()) throw unavailable();
  return { inputKey, ...(phrase ? { phrase } : {}), expiresAt };
}

export function createNativeBrowserApprovals({ store, accessPolicy, origin, secret }) {
  const url = new URL(origin);
  if (url.protocol !== "https:" || url.username || url.password || url.origin !== origin || typeof secret !== "string" || secret.length < 32) throw new Error("Native browser confirmations require a private key and canonical HTTPS origin.");
  const key = createHash("sha256").update(`panelavo:${PURPOSE}\0${secret}`).digest();
  const digest = (auth, values) => createHmac("sha256", key).update(stable({ auth: identity(auth), values })).digest("hex");
  const aad = row => Buffer.from(stable({ purpose: row.purpose, id: row.id, accountId: row.accountId, serverId: row.serverId, expiresAt: row.expiresAt, digest: row.digest }));
  const seal = (payload, row) => {
    const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", key, iv);
    cipher.setAAD(aad(row));
    const bytes = Buffer.concat([cipher.update(JSON.stringify(payload)), cipher.final()]);
    return [iv, cipher.getAuthTag(), bytes].map(value => value.toString("base64url")).join(".");
  };
  const open = row => {
    const parts = String(row.encryptedPayload).split(".");
    if (parts.length !== 3) throw unavailable();
    const [iv, tag, bytes] = parts.map(value => Buffer.from(value, "base64url"));
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAAD(aad(row)); decipher.setAuthTag(tag);
    return JSON.parse(Buffer.concat([decipher.update(bytes), decipher.final()]).toString("utf8"));
  };
  const prune = state => {
    state.nativeConfirmations = (state.nativeConfirmations ?? []).filter(row => row.expiresAt + 600_000 > Date.now());
    for (const row of state.nativeConfirmations) if (row.expiresAt <= Date.now() || !["pending", "approved"].includes(row.status)) {
      delete row.encryptedPayload; delete row.opaqueHash;
    }
  };
  const validate = async (row, payload) => {
    if (row.purpose !== PURPOSE || row.expiresAt <= Date.now() || !["pending", "approved"].includes(row.status) || digest(payload.auth, payload.values) !== row.digest) throw unavailable();
    const state = store.snapshot(), connection = state.connections.find(item => item.id === row.serverId && item.accountId === row.accountId && item.status === "active" && item.encryptedCredentials);
    if (!connection || connection.remoteUser?.id !== payload.remoteBinding.actorId || state.accounts.find(item => item.id === row.accountId)?.sessionVersion !== payload.auth.sessionVersion) throw unavailable();
    await accessPolicy.revalidate({ auth: payload.auth, serverId: row.serverId, tool: payload.values.tool, args: payload.values.arguments, readOnly: false, authorization: payload.permission.authorization });
  };
  const event = (state, row, outcome) => {
    state.appPolicyEvents.push({ id: randomUUID(), type: `native.confirmation_${outcome}`, at: new Date().toISOString(), accountId: row.accountId, serverId: row.serverId, approvalId: row.id, fingerprint: row.digest });
    if (state.appPolicyEvents.length > 10_000) state.appPolicyEvents.splice(0, state.appPolicyEvents.length - 10_000);
  };
  const find = (state, accountId, opaque) => /^[A-Za-z0-9_-]{32}$/.test(opaque ?? "") ? (state.nativeConfirmations ?? []).find(row => row.purpose === PURPOSE && row.accountId === accountId && row.opaqueHash === hash(opaque)) : undefined;
  const checkResume = (row, auth, values) => {
    if (!row || row.accountId !== auth.accountId || row.purpose !== PURPOSE) throw unavailable();
    if (row.digest !== digest(auth, values)) throw unavailable("request_changed");
    if (row.status === "consumed") throw unavailable("already_used");
    if (row.status === "denied") throw unavailable("declined");
    if (row.status === "cancelled") throw unavailable("cancelled");
    if (row.expiresAt <= Date.now()) throw unavailable("expired");
    if (row.status === "pending") throw unavailable("pending");
    if (row.status !== "approved") throw unavailable();
  };

  return {
    async create({ auth, values, permission, response, remoteBinding }) {
      if (!remoteBinding?.actorId || !/^[a-f0-9]{64}$/.test(remoteBinding.credentialFingerprint ?? "") || permission.authorized !== true) throw unavailable();
      const form = confirmationForm(response);
      const payload = { auth: identity(auth), values, permission, nativeState: response.requestState, remoteBinding, form };
      if (Buffer.byteLength(JSON.stringify(payload)) > 128_000) throw new Error("This request is too large for browser confirmation. Use the native Panelavo interface.");
      const opaque = randomBytes(24).toString("base64url"), row = { purpose: PURPOSE, id: randomUUID(), accountId: auth.accountId, serverId: values.serverId, digest: digest(auth, values), opaqueHash: hash(opaque), expiresAt: form.expiresAt, status: "pending" };
      await validate(row, payload);
      row.encryptedPayload = seal(payload, row);
      await store.mutate(async state => {
        prune(state);
        await validate(row, payload);
        if (state.nativeConfirmations.length >= 5000 || state.nativeConfirmations.filter(item => item.accountId === auth.accountId && ["pending", "approved"].includes(item.status) && item.expiresAt > Date.now()).length >= 25) throw new Error("Too many browser confirmations are pending. Wait for them to expire.");
        state.nativeConfirmations.push(row); event(state, row, "requested");
      });
      return { approvalRequired: true, approvalPurpose: "native-confirmation", confirmationStatus: "pending", executionStatus: "not_executed", automaticRetry: false, approvalId: row.id, approvalUrl: `${origin}/chatgpt/native-approvals/${opaque}`, expiresAt: row.expiresAt, message: "The explicitly selected browser confirmation is pending. The human must submit the form and the exact request must resume before expiresAt. Opening the link does not approve or run anything. Do not automatically renew an expired link." };
    },
    async inspect({ auth, values, approvalId }) {
      const row = (store.snapshot().nativeConfirmations ?? []).find(item => item.id === approvalId && item.accountId === auth.accountId);
      checkResume(row, auth, values);
      const payload = open(row); await validate(row, payload);
      return payload;
    },
    async consume({ auth, values, approvalId, remoteBinding }) {
      return store.mutate(async state => {
        prune(state);
        const row = state.nativeConfirmations.find(item => item.id === approvalId && item.accountId === auth.accountId);
        checkResume(row, auth, values);
        const payload = open(row); await validate(row, payload);
        if (stable(payload.remoteBinding) !== stable(remoteBinding)) throw unavailable();
        row.status = "consumed"; row.consumedAt = Date.now(); delete row.encryptedPayload; delete row.opaqueHash;
        event(state, row, "consumed");
        return { nativeState: payload.nativeState, inputResponses: payload.inputResponses, permission: payload.permission };
      });
    },
    async get({ accountId, opaque }) {
      try {
        const row = find(store.snapshot(), accountId, opaque);
        if (!row || row.status !== "pending") return null;
        const payload = open(row); await validate(row, payload);
        const args = payload.values.arguments, connection = store.snapshot().connections.find(item => item.id === row.serverId);
        // Deliberate allow-list: arbitrary arguments, passwords, tokens, scripts
        // and native messages never appear in the review page or tool result.
        return { tool: payload.values.tool, serverIp: connection.serverIp, nickname: typeof connection.nickname === "string" ? connection.nickname : null, domain: typeof args.domain === "string" ? args.domain : null, section: typeof args.section === "string" ? args.section : null, action: typeof args.operation?.action === "string" ? args.operation.action : typeof args.action === "string" ? args.action : null, operation: typeof args.command === "string" ? args.command : typeof args.job?.command === "string" ? args.job.command : null, enabled: typeof args.operation?.active === "boolean" ? args.operation.active : null, phrase: payload.form.phrase ?? null, expiresAt: row.expiresAt };
      } catch { return null; }
    },
    async decide({ accountId, opaque, decision, confirm, confirmation }) {
      if (!["approve", "deny", "cancel"].includes(decision)) return false;
      return store.mutate(async state => {
        prune(state);
        const row = find(state, accountId, opaque);
        if (!row || row.status !== "pending") return false;
        const payload = open(row);
        try { await validate(row, payload); } catch { return false; }
        if (decision === "approve") {
          if (confirm !== "yes" || payload.form.phrase && confirmation !== payload.form.phrase) return false;
          payload.inputResponses = { [payload.form.inputKey]: { action: "accept", content: { confirm: true, ...(payload.form.phrase ? { confirmation } : {}) } } };
          row.encryptedPayload = seal(payload, row); row.status = "approved";
        } else { row.status = decision === "deny" ? "denied" : "cancelled"; delete row.encryptedPayload; delete row.opaqueHash; }
        row.decidedAt = Date.now(); event(state, row, row.status);
        return true;
      });
    },
  };
}
