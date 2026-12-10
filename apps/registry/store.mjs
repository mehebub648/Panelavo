import { mkdir, open, readFile, rename, chmod } from "node:fs/promises";
import { dirname, join } from "node:path";

const EMPTY = Object.freeze({
  schemaVersion: 1,
  clients: [],
  installations: [],
  invites: [],
  events: [],
  accounts: [],
  connections: [],
  pendingConnections: [],
  ssoCodes: [],
  serverListGrants: [],
  pluginClients: [],
  pluginRequests: [],
  pluginGrants: [],
  pluginCodes: [],
  pluginAccessTokens: [],
  pluginRefreshTokens: [],
  pluginRefreshFamilies: [],
  appPolicies: [],
  appApprovals: [],
  appPolicyEvents: [],
  accountSshAuthorizations: [],
  feedbackReports: [],
});

function freshStore() {
  return structuredClone(EMPTY);
}

function validateStore(value) {
  if (
    !value ||
    value.schemaVersion !== 1 ||
    !Array.isArray(value.clients) ||
    !Array.isArray(value.installations) ||
    !Array.isArray(value.invites) ||
    !Array.isArray(value.events) ||
    !Array.isArray(value.accounts) ||
    !Array.isArray(value.connections) ||
    !Array.isArray(value.pendingConnections) ||
    !Array.isArray(value.ssoCodes) ||
    !Array.isArray(value.serverListGrants) ||
    !Array.isArray(value.pluginClients) ||
    !Array.isArray(value.pluginRequests) ||
    !Array.isArray(value.pluginGrants) ||
    !Array.isArray(value.pluginCodes) ||
    !Array.isArray(value.pluginAccessTokens) ||
    !Array.isArray(value.pluginRefreshTokens) ||
    !Array.isArray(value.pluginRefreshFamilies) ||
    !Array.isArray(value.appPolicies) ||
    !Array.isArray(value.appApprovals) ||
    !Array.isArray(value.appPolicyEvents) ||
    !Array.isArray(value.accountSshAuthorizations) ||
    !Array.isArray(value.feedbackReports)
  ) {
    throw new Error("Registry data is invalid");
  }
  return value;
}

function normalizeStore(value) {
  if (!value || typeof value !== "object") return value;
  for (const key of ["accounts", "connections", "pendingConnections", "ssoCodes", "serverListGrants", "pluginClients", "pluginRequests", "pluginGrants", "pluginCodes", "pluginAccessTokens", "pluginRefreshTokens", "pluginRefreshFamilies", "appPolicies", "appApprovals", "appPolicyEvents", "accountSshAuthorizations", "feedbackReports"]) {
    if (value[key] === undefined) value[key] = [];
  }
  if (Array.isArray(value.accounts)) {
    for (const account of value.accounts) {
      if (!Number.isInteger(account.sessionVersion) || account.sessionVersion < 0) account.sessionVersion = 0;
    }
  }
  return value;
}

export class RegistryStore {
  #path;
  #state;
  #queue = Promise.resolve();

  constructor(path) {
    this.#path = path;
  }

  async load() {
    if (this.#state) return this.snapshot();
    await mkdir(dirname(this.#path), { recursive: true, mode: 0o700 });
    await chmod(dirname(this.#path), 0o700).catch(() => {});
    try {
      const parsed = JSON.parse(await readFile(this.#path, "utf8"));
      const needsSave = parsed.accounts === undefined || parsed.connections === undefined || parsed.pendingConnections === undefined || parsed.ssoCodes === undefined || parsed.serverListGrants === undefined || parsed.pluginClients === undefined || parsed.pluginRequests === undefined || parsed.pluginGrants === undefined || parsed.pluginCodes === undefined || parsed.pluginAccessTokens === undefined || parsed.pluginRefreshTokens === undefined || parsed.pluginRefreshFamilies === undefined || parsed.appPolicies === undefined || parsed.appApprovals === undefined || parsed.appPolicyEvents === undefined || parsed.accountSshAuthorizations === undefined || parsed.feedbackReports === undefined || (Array.isArray(parsed.accounts) && parsed.accounts.some((account) => !Number.isInteger(account.sessionVersion)));
      this.#state = validateStore(normalizeStore(parsed));
      if (needsSave) await this.#save(this.#state);
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      this.#state = freshStore();
      await this.#save(this.#state);
    }
    return this.snapshot();
  }

  snapshot() {
    if (!this.#state) throw new Error("Registry store is not loaded");
    return structuredClone(this.#state);
  }

  mutate(change) {
    const operation = this.#queue.then(async () => {
      const draft = this.snapshot();
      const result = await change(draft);
      validateStore(draft);
      await this.#save(draft);
      this.#state = draft;
      return result;
    });
    this.#queue = operation.catch(() => {});
    return operation;
  }

  async #save(value) {
    const directory = dirname(this.#path);
    const temporary = join(directory, `.registry-${process.pid}-${Date.now()}.tmp`);
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(`${JSON.stringify(value)}\n`, "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    await chmod(temporary, 0o600).catch(() => {});
    await rename(temporary, this.#path);
    await chmod(this.#path, 0o600).catch(() => {});
    const directoryHandle = await open(directory, "r").catch(() => null);
    if (directoryHandle) {
      try {
        // Linux persists the directory rename; Windows can reject directory fsync.
        await directoryHandle.sync().catch((error) => {
          if (process.platform !== "win32") throw error;
        });
      } finally {
        await directoryHandle.close();
      }
    }
  }
}
