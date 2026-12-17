import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AppError } from "@/server/cloudpanel/errors";
import type { CloudPanelSession, CloudPanelUser } from "@/types/cloudpanel";

// Real routes, sessions, stores and rate limits in a temporary folder; only
// CloudPanel and the browser's cookie jar are simulated.
const fake = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { mkdtempSync } = require("node:fs") as typeof import("node:fs");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { tmpdir } = require("node:os") as typeof import("node:os");
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const path = require("node:path") as typeof import("node:path");
  const directory = mkdtempSync(path.join(tmpdir(), "panelavo-passkeys-"));
  process.cwd = () => directory;
  process.env.PANEL_DATA_DIR = path.join(directory, ".data");
  process.env.SESSION_SECRET = "a-test-secret-that-is-at-least-32-characters";
  process.env.PANEL_SELF_DOMAIN = "panel.example.test";
  return {
    directory,
    jar: new Map<string, string>(),
    address: "203.0.113.1",
    audit: vi.fn(),
    blocked: vi.fn(),
  };
});

vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) =>
      fake.jar.has(name) ? { value: fake.jar.get(name) } : undefined,
    set: (name: string, value: string, options: { maxAge: number }) => {
      if (options.maxAge === 0) fake.jar.delete(name);
      else fake.jar.set(name, value);
    },
  }),
  headers: async () => new Headers({ "x-forwarded-proto": "https" }),
}));
vi.mock("@/server/security/log", () => ({ audit: fake.audit }));
vi.mock("@/server/security/sign-in-alerts", () => ({
  reportBlockedSignIn: fake.blocked,
}));
vi.mock("@/server/updates/panel-updater", () => ({
  isPanelUpdateRunning: async () => false,
}));
vi.mock("@/server/mcp/oauth", () => ({ revokeAllMcpConnections: vi.fn() }));
vi.mock("@/server/notifications/send", () => ({
  sendNotification: vi.fn(async () => undefined),
}));
vi.mock("@/server/cloudpanel", () => ({ getCloudPanelClient: () => client }));

type Account = CloudPanelUser & { password: string };
let accounts: Account[] = [];
const account = (session: CloudPanelSession) => {
  const found = accounts.find(
    (item) => item.username === session.usernameHint && item.status !== false,
  );
  if (!found) throw new AppError("SESSION_EXPIRED", "Not active.", 401);
  return found;
};
const client = {
  getCurrentUser: async (session: CloudPanelSession) => {
    const { password: _password, ...user } = account(session);
    void _password;
    return user;
  },
  verifyPassword: async (session: CloudPanelSession, password: string) => {
    if (account(session).password !== password)
      throw new AppError("INVALID_CREDENTIALS", "Wrong password.", 401);
  },
  verifyTwoFactor: async (input: {
    session: CloudPanelSession;
    code: string;
  }) => {
    if (input.code !== "123456")
      throw new AppError("INVALID_TWO_FACTOR_CODE", "Wrong code.", 401);
    return { status: "authenticated" };
  },
  listUsers: async () => accounts,
  manageUser: async (_: unknown, input: Record<string, unknown>) => {
    const target = accounts.find((item) => item.username === input.username)!;
    if (input.action === "delete")
      accounts = accounts.filter((item) => item !== target);
    if (input.action === "update") target.status = input.status as boolean;
  },
};

import { POST as signInRoute } from "@/app/api/auth/passkey/route";
import {
  DELETE as removeRoute,
  POST as addRoute,
} from "@/app/api/profile/passkeys/route";
import { managePanelUser } from "@/server/administration/user-service";
import type { PanelActor } from "@/server/auth/site-access";
import { clearRateLimitStoreForTests } from "@/server/security/request";
import {
  clearSessionStoreForTests,
  createSession,
  getSession,
  revokeAllUserSessions,
} from "./session";
import { listPasskeys, passkeysWorkOnHost, revokeAllPasskeys } from "./passkeys";

const DOMAIN = "panel.example.test";
const ORIGIN = `https://${DOMAIN}`;
const PASSWORD = "correct horse battery";
const sha256 = (value: string | Buffer) =>
  createHash("sha256").update(value).digest();

type Forgery = {
  origin?: string;
  rp?: string;
  flags?: number;
  count?: number;
  type?: string;
  crossOrigin?: boolean;
};

/** What a phone or security key does, in software. */
function device() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", {
    namedCurve: "P-256",
  });
  const id = randomBytes(32);
  const jwk = publicKey.export({ format: "jwk" });
  const cose = Buffer.concat(
    [jwk.x!, jwk.y!].map((part) => Buffer.from(part, "base64url")),
  );
  let counter = 0;
  const head = (flags: number, rp: string) => {
    const count = Buffer.alloc(4);
    count.writeUInt32BE(counter);
    return Buffer.concat([sha256(rp), Buffer.from([flags]), count]);
  };
  const clientData = (kind: string, challenge: string, forgery: Forgery) =>
    Buffer.from(
      JSON.stringify({
        type: forgery.type ?? kind,
        challenge,
        origin: forgery.origin ?? ORIGIN,
        crossOrigin: forgery.crossOrigin ?? false,
      }),
    );
  return {
    id: id.toString("base64url"),
    create(challenge: string, forgery: Forgery = {}) {
      const length = Buffer.alloc(2);
      length.writeUInt16BE(id.length);
      return {
        id: id.toString("base64url"),
        algorithm: -7,
        transports: ["internal", "bogus"],
        clientDataJSON: clientData(
          "webauthn.create",
          challenge,
          forgery,
        ).toString("base64url"),
        authenticatorData: Buffer.concat([
          head(forgery.flags ?? 0x45, forgery.rp ?? DOMAIN),
          Buffer.alloc(16),
          length,
          id,
          cose,
        ]).toString("base64url"),
        publicKey: publicKey
          .export({ format: "der", type: "spki" })
          .toString("base64url"),
      };
    },
    get(challenge: string, forgery: Forgery = {}) {
      counter = forgery.count ?? counter + 1;
      const data = head(forgery.flags ?? 0x05, forgery.rp ?? DOMAIN);
      const json = clientData("webauthn.get", challenge, forgery);
      return {
        id: id.toString("base64url"),
        clientDataJSON: json.toString("base64url"),
        authenticatorData: data.toString("base64url"),
        signature: sign(
          "sha256",
          Buffer.concat([data, sha256(json)]),
          privateKey,
        ).toString("base64url"),
      };
    },
  };
}

type Reply = {
  status: number;
  data: { challenge: string } & Record<string, unknown>;
  message?: string;
};

async function call(
  route: (request: NextRequest) => Promise<Response>,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Reply> {
  const response = await route(
    new NextRequest(`${ORIGIN}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        host: DOMAIN,
        origin: ORIGIN,
        "x-real-ip": fake.address,
        ...headers,
      },
      body: JSON.stringify(body),
    }),
  );
  const result = await response.json();
  return {
    status: response.status,
    data: result.data,
    message: result.error?.message,
  };
}
const auth = (body: unknown, headers?: Record<string, string>) =>
  call(signInRoute, "/api/auth/passkey", body, headers);
const profile = (body: unknown, headers?: Record<string, string>) =>
  call(addRoute, "/api/profile/passkeys", body, headers);
const remove = (id: string) =>
  call(removeRoute, "/api/profile/passkeys", { id });

const find = (username: string) =>
  accounts.find((item) => item.username === username)!;

/** Uses another browser: each has its own cookies. */
async function browser<T>(work: () => Promise<T>) {
  const saved = new Map(fake.jar);
  fake.jar.clear();
  try {
    return await work();
  } finally {
    fake.jar.clear();
    for (const [key, value] of saved) fake.jar.set(key, value);
  }
}

async function passwordSession(username = "alice") {
  const user = find(username);
  await createSession({
    cloudPanel: {
      cookies: {},
      usernameHint: username,
      userId: user.id,
      cliAuthenticated: true,
    },
    user,
  });
}

async function add(
  key: ReturnType<typeof device>,
  name = "Phone",
  proof: Record<string, string> = { currentPassword: PASSWORD },
) {
  const options = await profile({ step: "options", ...proof });
  if (options.status !== 200) return options;
  return profile({
    step: "finish",
    name,
    response: key.create(options.data.challenge),
  });
}

async function signIn(key: ReturnType<typeof device>, forgery?: Forgery) {
  const options = await auth({ step: "options" });
  expect(options.status).toBe(200);
  return auth({
    step: "finish",
    response: key.get(options.data.challenge, forgery),
  });
}

const superAdmin = {
  user: { id: "1", username: "root", panelRole: "super-admin" },
  cloudPanel: {},
} as unknown as PanelActor;

beforeEach(() => {
  rmSync(join(fake.directory, ".data"), { recursive: true, force: true });
  clearSessionStoreForTests();
  clearRateLimitStoreForTests();
  fake.jar.clear();
  fake.audit.mockClear();
  fake.blocked.mockClear();
  accounts = ["alice", "bob"].map((username, index) => ({
    id: String(index + 2),
    username,
    password: PASSWORD,
    role: "user",
    status: true,
    mfa: false,
    canCreateSites: false,
  }));
});
afterAll(() => {
  clearRateLimitStoreForTests();
  rmSync(fake.directory, { recursive: true, force: true });
});

describe("using passkeys", () => {
  it("adds several, signs in with each without a password, and removes one", async () => {
    await passwordSession();
    const phone = device();
    const laptop = device();
    expect((await add(phone, " My \u0007phone ")).status).toBe(200);
    expect((await add(laptop, "Laptop")).status).toBe(200);
    expect((await add(phone, "Again")).message).toMatch(/already in use/);
    expect((await listPasskeys(find("alice"))).map((item) => item.name)).toEqual(
      ["My phone", "Laptop"],
    );
    expect(await listPasskeys(find("bob"))).toEqual([]);

    for (const key of [phone, laptop])
      await browser(async () => {
        expect((await signIn(key)).status).toBe(200);
        const session = await getSession();
        expect(session?.record.user?.username).toBe("alice");
        expect(session?.record.twoFactorPending).toBeUndefined();
      });
    expect(fake.audit).toHaveBeenCalledWith(
      "authentication.passkey",
      "success",
      expect.objectContaining({ user: "alice" }),
    );

    expect((await remove(laptop.id)).status).toBe(200);
    await browser(async () => {
      expect((await signIn(laptop)).message).toMatch(/not linked/);
      expect((await signIn(phone)).status).toBe(200);
    });
  });

  it("keeps only public keys and metadata on disk", async () => {
    await passwordSession();
    await add(device());
    const [stored] = JSON.parse(
      readFileSync(join(fake.directory, ".data", "passkeys.json"), "utf8"),
    ).passkeys;
    expect(Object.keys(stored).sort()).toEqual(
      [
        "algorithm",
        "counter",
        "createdAt",
        "id",
        "name",
        "publicKey",
        "rpId",
        "synced",
        "transports",
        "userId",
        "username",
      ].sort(),
    );
    expect(stored.transports).toEqual(["internal"]);
  });

  it("ends the sessions of a removed passkey but not the one removing it", async () => {
    await passwordSession();
    const key = device();
    await add(key);
    fake.jar.clear();
    await signIn(key);
    const other = await browser(async () => {
      await signIn(key);
      return new Map(fake.jar);
    });
    expect((await remove(key.id)).status).toBe(200);
    expect(await getSession()).not.toBeNull();
    fake.jar.clear();
    for (const [name, value] of other) fake.jar.set(name, value);
    expect(await getSession()).toBeNull();
  });

  it("stops at twenty passkeys", async () => {
    await passwordSession();
    for (let index = 0; index < 20; index++) {
      clearRateLimitStoreForTests();
      expect((await add(device())).status).toBe(200);
    }
    clearRateLimitStoreForTests();
    expect((await add(device())).message).toMatch(/20 passkeys/);
  });
});

describe("adding a passkey", () => {
  it("needs a session, the password, and the code when MFA is on", async () => {
    expect((await add(device())).status).toBe(401);
    await passwordSession();
    expect(
      (await add(device(), "x", { currentPassword: "stolen session" })).status,
    ).toBe(401);
    find("alice").mfa = true;
    expect((await add(device())).message).toMatch(/6-digit/);
    expect(
      (await add(device(), "x", { currentPassword: PASSWORD, code: "000000" }))
        .status,
    ).toBe(401);
    expect(await listPasskeys(find("alice"))).toEqual([]);
    expect(
      (await add(device(), "x", { currentPassword: PASSWORD, code: "123456" }))
        .status,
    ).toBe(200);
  });

  it("rejects a finish without fresh proof, or from another session or account", async () => {
    await passwordSession();
    const key = device();
    expect(
      (
        await profile({
          step: "finish",
          name: "x",
          response: key.create(randomBytes(32).toString("base64url")),
        })
      ).message,
    ).toMatch(/expired/);
    for (const username of ["alice", "bob"]) {
      const { data } = await profile({
        step: "options",
        currentPassword: PASSWORD,
      });
      await browser(async () => {
        await passwordSession(username);
        expect(
          (
            await profile({
              step: "finish",
              name: "x",
              response: key.create(data.challenge),
            })
          ).message,
        ).toMatch(/expired/);
      });
    }
    // A sign-in challenge, which anyone can request, proves no password.
    const open = await auth({ step: "options" });
    expect(
      (
        await profile({
          step: "finish",
          name: "x",
          response: key.create(open.data.challenge),
        })
      ).status,
    ).toBe(400);
    expect(await listPasskeys(find("alice"))).toEqual([]);
    expect(await listPasskeys(find("bob"))).toEqual([]);
  });

  it("drops a password-only proof when MFA is turned on before the finish", async () => {
    await passwordSession();
    const { data } = await profile({
      step: "options",
      currentPassword: PASSWORD,
    });
    find("alice").mfa = true;
    expect(
      (
        await profile({
          step: "finish",
          name: "x",
          response: device().create(data.challenge),
        })
      ).message,
    ).toMatch(/expired/);
  });

  it("rejects foreign, unverified and swapped-key responses", async () => {
    await passwordSession();
    const key = device();
    const attempts: ((challenge: string) => object)[] = [
      (value) => key.create(value, { origin: "https://evil.example" }),
      (value) => key.create(value, { rp: "evil.example" }),
      (value) => key.create(value, { flags: 0x41 }),
      (value) => key.create(value, { crossOrigin: true }),
      (value) => key.create(value, { type: "webauthn.get" }),
      (value) => ({
        ...key.create(value),
        publicKey: device().create(value).publicKey,
      }),
    ];
    for (const attempt of attempts) {
      const { data } = await profile({
        step: "options",
        currentPassword: PASSWORD,
      });
      expect(
        (
          await profile({
            step: "finish",
            name: "x",
            response: attempt(data.challenge),
          })
        ).status,
      ).toBe(400);
    }
    expect(await listPasskeys(find("alice"))).toEqual([]);
  });

  it("limits password guesses through this route", async () => {
    await passwordSession();
    const guess = () => profile({ step: "options", currentPassword: "guess" });
    for (let index = 0; index < 10; index++)
      expect((await guess()).status).toBe(401);
    expect((await guess()).status).toBe(429);
    expect((await add(device())).status).toBe(429);
  });
});

describe("attacks on passkey sign-in", () => {
  async function ready() {
    await passwordSession();
    const key = device();
    expect((await add(key)).status).toBe(200);
    fake.jar.clear();
    return key;
  }

  it("rejects foreign, unverified and forged responses", async () => {
    const key = await ready();
    for (const forgery of [
      { origin: "https://evil.example" },
      { origin: `http://${DOMAIN}` },
      { rp: "evil.example" },
      { flags: 0x01 },
      { crossOrigin: true },
      { type: "webauthn.create" },
    ])
      expect((await signIn(key, forgery)).status).toBe(401);
    const { data } = await auth({ step: "options" });
    const forged = { ...device().get(data.challenge), id: key.id };
    expect((await auth({ step: "finish", response: forged })).status).toBe(401);
    expect(await getSession()).toBeNull();
    expect(fake.audit).toHaveBeenLastCalledWith(
      "authentication.passkey",
      "failure",
      expect.objectContaining({ user: "alice", address: "203.0.113.1" }),
    );
  });

  it("accepts an answer once and only in the browser that asked", async () => {
    const key = await ready();
    const { data } = await auth({ step: "options" });
    const answer = { step: "finish", response: key.get(data.challenge) };
    await browser(async () => {
      expect((await auth(answer)).message).toMatch(/expired/);
      await auth({ step: "options" });
      expect((await auth(answer)).message).toMatch(/expired/);
    });
    const { data: next } = await auth({ step: "options" });
    const valid = { step: "finish", response: key.get(next.challenge) };
    expect((await auth(valid)).status).toBe(200);
    expect((await auth(valid)).status).toBe(401);
  });

  it("rejects a copied key whose counter does not advance", async () => {
    const key = await ready();
    expect((await signIn(key, { count: 9 })).status).toBe(200);
    expect((await signIn(key, { count: 9 })).status).toBe(401);
    expect((await signIn(key, { count: 3 })).status).toBe(401);
    expect((await signIn(key, { count: 10 })).status).toBe(200);
  });

  it("refuses cross-site requests and other addresses", async () => {
    await ready();
    expect(
      (await auth({ step: "options" }, { origin: "https://evil.example" }))
        .status,
    ).toBe(403);
    expect(
      (await auth({ step: "options" }, { host: "old.example", origin: "https://old.example" }))
        .message,
    ).toMatch(/only on https:\/\/panel\.example\.test/);
    expect(passkeysWorkOnHost("127.0.0.1:10443")).toBe(false);
  });

  it("blocks and reports an address after ten tries", async () => {
    await ready();
    const stranger = device();
    for (let index = 0; index < 10; index++)
      expect((await signIn(stranger)).status).toBe(401);
    expect((await signIn(stranger)).status).toBe(429);
    expect(fake.blocked).toHaveBeenCalledWith("203.0.113.1", "passkey");
  });
});

describe("the live CloudPanel account decides", () => {
  async function aliceWithKey() {
    await passwordSession();
    const key = device();
    await add(key);
    return key;
  }

  it("refuses a disabled account even when it was disabled outside Panelavo", async () => {
    const key = await aliceWithKey();
    fake.jar.clear();
    find("alice").status = false;
    expect((await signIn(key)).message).toMatch(/disabled, removed/);
    expect(await getSession()).toBeNull();
  });

  it("gives a recreated username none of the old passkeys", async () => {
    const key = await aliceWithKey();
    fake.jar.clear();
    find("alice").id = "99";
    expect((await signIn(key)).message).toMatch(/replaced/);
    expect(await listPasskeys(find("alice"))).toEqual([]);
  });

  it("uses the current role, not the one at registration", async () => {
    const key = await aliceWithKey();
    fake.jar.clear();
    find("alice").role = "admin";
    await signIn(key);
    expect((await getSession())?.record.user?.role).toBe("admin");
  });

  it.each([
    { action: "reset-password" },
    { action: "delete" },
    { action: "update", role: "user", status: false },
  ])("revokes passkeys and their sessions after $action", async (body) => {
    const key = await aliceWithKey();
    await browser(async () => {
      await passwordSession("bob");
      await add(device(), "Bob's");
    });
    const alice = { ...find("alice") };
    fake.jar.clear();
    await signIn(key);
    await managePanelUser(superAdmin, { ...body, username: "alice" });
    expect(await getSession()).toBeNull();
    expect(await listPasskeys(alice)).toEqual([]);
    expect(await listPasskeys(find("bob"))).toHaveLength(1);
    // Enabling the account again does not bring the passkeys back.
    if (find("alice")) find("alice").status = true;
    expect((await signIn(key)).message).toMatch(/not linked/);
  });

  it("takes back a passkey saved while an administrator resets the account", async () => {
    await passwordSession();
    const { data } = await profile({
      step: "options",
      currentPassword: PASSWORD,
    });
    const key = device();
    const response = key.create(data.challenge);
    const live = client.getCurrentUser;
    // The reset lands after this request was authorized, before it saves.
    vi.spyOn(client, "getCurrentUser").mockImplementationOnce(
      async (session) => {
        const user = await live(session);
        await revokeAllUserSessions("alice");
        await revokeAllPasskeys("2", "alice");
        return user;
      },
    );
    expect((await profile({ step: "finish", name: "x", response })).status).toBe(
      401,
    );
    expect(await listPasskeys(find("alice"))).toEqual([]);
  });
});

it("marks passkeys of an earlier address and refuses them on the new one", async () => {
  await passwordSession();
  const key = device();
  await add(key);
  process.env.PANEL_SELF_DOMAIN = "new.example.test";
  try {
    expect(await listPasskeys(find("alice"))).toEqual([
      expect.objectContaining({ otherAddress: DOMAIN }),
    ]);
    const there = { host: "new.example.test", origin: "https://new.example.test" };
    const { data } = await auth({ step: "options" }, there);
    const response = key.get(data.challenge, {
      origin: there.origin,
      rp: there.host,
    });
    expect((await auth({ step: "finish", response }, there)).status).toBe(401);
  } finally {
    process.env.PANEL_SELF_DOMAIN = DOMAIN;
  }
});
