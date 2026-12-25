import test from "node:test";
import assert from "node:assert/strict";
import {
  createRemotePanel,
  panelFetch,
  panelOrigin,
  readTokens,
  registrationRequest,
  remotePanel,
  resolvePanel,
  ServerAuthorizationError,
} from "./cloud-remote.mjs";

test("panel origins allow only credential-free public HTTPS domains", () => {
  assert.equal(
    panelOrigin("  https://Panel.Example.com/  "),
    "https://panel.example.com",
  );

  for (const value of [
    "http://panel.example.com",
    "https://user:password@panel.example.com",
    "https://panel.example.com:444",
    "https://panel.example.com/path",
    "https://panel.example.com/?next=1",
    "https://panel.example.com/#fragment",
    "https://127.0.0.1",
    "https://[::1]",
    "https://localhost",
    "https://panel",
    "not a URL",
    "",
  ]) {
    assert.throws(() => panelOrigin(value));
  }
});

test("panel DNS must contain only ordinary public addresses", async () => {
  const calls = [];
  const publicOnly = async (...args) => {
    calls.push(args);
    return [
      { address: "2606:4700:4700::1111", family: 6 },
      { address: "1.1.1.1", family: 4 },
    ];
  };
  const resolved = await resolvePanel("https://panel.example.com", publicOnly);
  assert.equal(resolved.url.origin, "https://panel.example.com");
  assert.deepEqual(resolved.address, { address: "1.1.1.1", family: 4 });
  assert.deepEqual(calls, [
    ["panel.example.com", { all: true, verbatim: true }],
  ]);

  for (const addresses of [
    [],
    [
      { address: "1.1.1.1", family: 4 },
      { address: "10.0.0.5", family: 4 },
    ],
    [{ address: "192.168.1.5", family: 4 }],
    [{ address: "2001:0000:4136:e378:8000:63bf:3fff:fdd2", family: 6 }],
    [{ address: "2002:c000:0204::", family: 6 }],
    [{ address: "::ffff:8.8.8.8", family: 6 }],
  ]) {
    await assert.rejects(
      resolvePanel("https://panel.example.com", async () => addresses),
      /exclusively to public internet addresses/,
    );
  }
});

test("OAuth token responses are bounded and expose only stored credentials", () => {
  const before = Date.now();
  const tokens = readTokens({
    access_token: "access-token",
    refresh_token: "refresh-token",
    token_type: "Bearer",
    expires_in: 900,
    scope: "panelavo:access",
    ignored: "not persisted",
  });
  const after = Date.now();
  assert.equal(tokens.accessToken, "access-token");
  assert.equal(tokens.refreshToken, "refresh-token");
  assert.ok(tokens.expiresAt >= before + 900_000);
  assert.ok(tokens.expiresAt <= after + 900_000);
  assert.deepEqual(Object.keys(tokens).sort(), [
    "accessToken",
    "expiresAt",
    "refreshToken",
  ]);
  assert.equal(readTokens({ access_token: "admin-access", refresh_token: "admin-refresh", token_type: "Bearer", expires_in: 900, scope: "panelavo:server-admin panelavo:access" }, { administration: true }).accessToken, "admin-access");

  const valid = {
    access_token: "secret-access",
    refresh_token: "secret-refresh",
    token_type: "bearer",
    expires_in: 60,
    scope: "panelavo:access",
  };
  for (const invalid of [
    null,
    {},
    { ...valid, access_token: "" },
    { ...valid, access_token: "a".repeat(4097) },
    { ...valid, refresh_token: "" },
    { ...valid, refresh_token: "r".repeat(4097) },
    { ...valid, token_type: "Basic" },
    { ...valid, expires_in: 0 },
    { ...valid, expires_in: 86_401 },
    { ...valid, expires_in: 1.5 },
    { ...valid, scope: "panelavo:other" },
    { ...valid, scope: "panelavo:access panelavo:server-admin" },
  ]) {
    assert.throws(
      () => readTokens(invalid),
      (error) =>
        error.message === "The panel returned an invalid authorization response." &&
        !error.message.includes("secret-access") &&
        !error.message.includes("secret-refresh"),
    );
  }
  for (const scope of ["panelavo:access", "panelavo:server-admin", "panelavo:access panelavo:server-admin extra", "panelavo:access panelavo:access panelavo:server-admin"]) assert.throws(() => readTokens({ ...valid, scope }, { administration: true }), /invalid authorization response/);
});

test("dynamic registration advertises only the explicitly requested scope set", () => {
  const callback = "https://panelavo.cloud/servers/callback";
  assert.equal(registrationRequest(callback).scope, "panelavo:access");
  assert.equal(registrationRequest(callback, { administration: true }).scope, "panelavo:access panelavo:server-admin");
});

test("pinned transport rejects non-Panelavo endpoints before network access", async () => {
  for (const url of [
    "https://panel.example.com/",
    "https://panel.example.com/admin",
    "https://panel.example.com/mcp?next=1",
    "https://panel.example.com/oauth/token#fragment",
  ]) {
    await assert.rejects(
      panelFetch(url),
      /not an allowed Panelavo connection endpoint/,
    );
  }
});

test("the SDK transport uses the pinned fetch path without a network fallback", async () => {
  await assert.rejects(
    remotePanel.withClient(
      { origin: "https://127.0.0.1" },
      { accessToken: "must-not-leak" },
      async () => assert.fail("an invalid origin must never reach MCP work"),
    ),
    (error) =>
      /Panelavo HTTPS domain|normal port/.test(error.message) &&
      !error.message.includes("must-not-leak"),
  );
});

test("only rejected stored grants produce the server authorization error", async () => {
  const origin = "https://panel.example.com";
  for (const [status, code, requiresAuthorization] of [[400, "invalid_grant", true], [401, "invalid_client", true], [400, "invalid_scope", false], [429, "too_many_requests", false], [502, "server_error", false]]) {
    const remote = createRemotePanel(async () => Response.json({ error: code, error_description: "private upstream details" }, { status }));
    await assert.rejects(remote.exchange(origin, { grant_type: "refresh_token" }), (error) =>
      (error instanceof ServerAuthorizationError) === requiresAuthorization && !error.message.includes("private upstream details"));
    await assert.rejects(remote.exchange(origin, { grant_type: "authorization_code" }), (error) => !(error instanceof ServerAuthorizationError));
  }
});

test("a native MCP 401 reaches Cloud as a server authorization error without retry", async () => {
  let calls = 0;
  const remote = createRemotePanel(async (_url, init) => {
    calls++;
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer stored-access");
    return Response.json({ error: "unauthorized" }, { status: 401 });
  });
  await assert.rejects(remote.withClient({ origin: "https://panel.example.com" }, { accessToken: "stored-access" }, () => assert.fail("work must not start")), ServerAuthorizationError);
  assert.equal(calls, 1);
});

test("a panel that cannot check the account right now keeps its authorization", async () => {
  const remote = createRemotePanel(async () => Response.json({ error: "temporarily_unavailable" }, { status: 503, headers: { "retry-after": "60" } }));
  await assert.rejects(remote.withClient({ origin: "https://panel.example.com" }, { accessToken: "stored-access" }, () => assert.fail("work must not start")), (error) => !(error instanceof ServerAuthorizationError));
});

test("a server counts as offline only after two checks without an answer", async () => {
  const { probePanel } = await import("./cloud-remote.mjs");
  const sequence = (...answers) => { let calls = 0; return { read: async () => { const answer = answers[calls++]; if (answer instanceof Error) throw answer; return answer; }, calls: () => calls }; };
  const refused = Object.assign(new Error("refused"), { code: "ECONNREFUSED" });
  for (const [answers, expected, calls] of [
    [[200], "online", 1], [[429], "online", 1], [[502], "panel_down", 1], [[404], "panel_down", 1],
    [[refused, 200], "online", 2], [[refused, refused], "offline", 2],
    [[Object.assign(new Error("expired"), { code: "CERT_HAS_EXPIRED" })], "certificate", 1],
  ]) {
    const run = sequence(...answers);
    assert.equal(await probePanel("https://panel.example", run.read), expected);
    assert.equal(run.calls(), calls);
  }
});
