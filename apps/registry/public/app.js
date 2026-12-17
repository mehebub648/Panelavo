(() => {
  "use strict";

  const tabKeys = new Set(["overview", "permissions", "ssh", "activity"]);
  const sshTools = new Set(["$ssh", "panelavo_ssh_command"]);
  const copyTimers = new WeakMap();
  const policyStates = new Map();
  let savingPolicies = false;
  let updatePolicyBar = () => {};

  function safely(setup) {
    try {
      setup();
    } catch {
      // One enhancement must not prevent the remaining HTML from working.
    }
  }

  function setupTabs(root) {
    const tabs = Array.from(root.querySelectorAll("[data-tab]"));
    const panels = Array.from(root.querySelectorAll("[data-panel]"));
    const panelsByKey = new Map(
      panels
        .map((panel) => [panel.getAttribute("data-panel"), panel])
        .filter(([key]) => tabKeys.has(key)),
    );
    const usableTabs = tabs.filter((tab) => {
      const key = tab.getAttribute("data-tab");
      return tabKeys.has(key) && panelsByKey.has(key);
    });

    if (usableTabs.length === 0) return;

    const keyFromHash = () => {
      let hash = window.location.hash.slice(1);
      try {
        hash = decodeURIComponent(hash);
      } catch {
        return null;
      }
      return usableTabs.some((tab) => tab.getAttribute("data-tab") === hash)
        ? hash
        : null;
    };

    const activate = (key, { focus = false, updateHash = false } = {}) => {
      const activeTab = usableTabs.find(
        (tab) => tab.getAttribute("data-tab") === key,
      );
      if (!activeTab) return;

      for (const tab of usableTabs) {
        const selected = tab === activeTab;
        tab.setAttribute("aria-selected", String(selected));
        tab.tabIndex = selected ? 0 : -1;
      }
      for (const [panelKey, panel] of panelsByKey) {
        panel.hidden = panelKey !== key;
      }

      if (focus) activeTab.focus();
      if (updateHash && window.location.hash !== `#${key}`) {
        window.history.replaceState(null, "", `#${key}`);
      }
    };

    const initiallySelected = usableTabs.find(
      (tab) => tab.getAttribute("aria-selected") === "true",
    );
    activate(
      keyFromHash() || initiallySelected?.getAttribute("data-tab") || usableTabs[0].getAttribute("data-tab"),
    );

    for (const tab of usableTabs) {
      tab.addEventListener("click", (event) => {
        event.preventDefault();
        activate(tab.getAttribute("data-tab"), { updateHash: true });
      });
      tab.addEventListener("keydown", (event) => {
        const currentIndex = usableTabs.indexOf(tab);
        let nextIndex = null;
        if (event.key === "ArrowRight") nextIndex = (currentIndex + 1) % usableTabs.length;
        if (event.key === "ArrowLeft") nextIndex = (currentIndex - 1 + usableTabs.length) % usableTabs.length;
        if (event.key === "Home") nextIndex = 0;
        if (event.key === "End") nextIndex = usableTabs.length - 1;
        if (nextIndex === null) return;

        event.preventDefault();
        activate(usableTabs[nextIndex].getAttribute("data-tab"), {
          focus: true,
          updateHash: true,
        });
      });
    }

    window.addEventListener("hashchange", () => {
      const key = keyFromHash();
      if (key) activate(key);
    });
  }

  function setupFilter(scope) {
    const input = scope.querySelector("[data-filter-input]");
    if (!input) return;

    const items = Array.from(scope.querySelectorAll("[data-filter-item]"));
    const count = scope.querySelector("[data-filter-count]");
    const empty = scope.querySelector("[data-filter-empty]");
    const groups = Array.from(scope.querySelectorAll("[data-filter-group]"));
    const originalGroupStates = new Map();
    const apply = () => {
      const query = input.value.trim().toLocaleLowerCase();
      let visible = 0;
      for (const item of items) {
        const searchable = `${item.textContent || ""} ${item.getAttribute("data-search") || ""}`.toLocaleLowerCase();
        const matches = query === "" || searchable.includes(query);
        item.hidden = !matches;
        if (matches) visible += 1;
      }
      if (count) count.textContent = String(visible);
      if (empty) empty.hidden = items.length === 0 || visible !== 0;
      for (const group of groups) {
        const matches = Array.from(group.querySelectorAll("[data-filter-item]")).some((item) => !item.hidden);
        group.hidden = query !== "" && !matches;
        if (query !== "") {
          if (!originalGroupStates.has(group)) originalGroupStates.set(group, group.open);
          group.open = matches;
        } else if (originalGroupStates.has(group)) {
          group.open = originalGroupStates.get(group);
          originalGroupStates.delete(group);
        }
      }
    };

    input.addEventListener("input", apply);
    apply();
  }

  function findCopyStatus(button) {
    const root = button.closest("[data-copy-root]");
    if (root) return root.querySelector("[data-copy-status]");
    const sibling = button.parentElement?.querySelector("[data-copy-status]");
    return sibling || document.querySelector("[data-copy-status]");
  }

  function setupCopyButton(button) {
    const label = button.querySelector("[data-copy-label]");
    const originalLabel = label?.textContent || "";
    const status = findCopyStatus(button);
    const originalStatus = status?.textContent || "";

    button.addEventListener("click", async (event) => {
      event.preventDefault();
      const value = button.getAttribute("data-copy");
      if (value === null) return;

      const previousTimer = copyTimers.get(button);
      if (previousTimer) window.clearTimeout(previousTimer);

      try {
        if (!navigator.clipboard?.writeText) throw new Error("Clipboard unavailable");
        await navigator.clipboard.writeText(value);
        if (label) label.textContent = "Copied";
        if (status) status.textContent = "Copied to clipboard";
        button.classList.add("is-copied");
      } catch {
        if (status) status.textContent = "Could not copy";
        button.classList.remove("is-copied");
      }

      const timer = window.setTimeout(() => {
        if (label) label.textContent = originalLabel;
        if (status) status.textContent = originalStatus;
        button.classList.remove("is-copied");
        copyTimers.delete(button);
      }, 1800);
      copyTimers.set(button, timer);
    });
  }

  function namedValue(form, name) {
    const control = form.elements.namedItem(name);
    return control && "value" in control ? control.value : "";
  }

  const policySignature = (form) => JSON.stringify(["serverId", "tool", "action", "mode"].map((name) => namedValue(form, name)));
  const policyKey = (form) => JSON.stringify(["serverId", "tool", "action"].map((name) => namedValue(form, name)));
  const policyRow = (form) => form.closest("[data-policy-focus]") || form;
  const dirtyPolicies = () => [...policyStates].filter(([form, state]) => policySignature(form) !== state.baseline);
  let policyRefresh = 0;

  async function refreshPolicyState() {
    const revision = ++policyRefresh;
    try {
      const response = await window.fetch("/chatgpt", { credentials: "same-origin", cache: "no-store", redirect: "error", headers: { Accept: "text/html" } });
      if (!response.ok) return;
      const fresh = new DOMParser().parseFromString(await response.text(), "text/html");
      if (revision !== policyRefresh) return;
      const saved = new Map([...fresh.querySelectorAll('[data-policy-form]')].filter((form) => !form.querySelector('select[name="tool"]')).map((form) => [policyKey(form), form]));
      for (const [form, state] of policyStates) {
        if (state.saving || policySignature(form) !== state.baseline) continue;
        const current = saved.get(policyKey(form));
        if (!current) continue;
        const mode = namedValue(current, "mode");
        for (const input of form.querySelectorAll('[name="mode"]')) input.checked = input.value === mode;
        state.baseline = policySignature(form);
        state.syncRisk();
        const source = policyRow(form).querySelector('.policy-source, .advanced-policy-name small');
        const nextSource = policyRow(current).querySelector('.policy-source, .advanced-policy-name small');
        if (source && nextSource) source.textContent = nextSource.textContent;
      }
      updatePolicyBar();
    } catch {
      // The confirmed save stands; a failed read never discards pending edits.
    }
  }

  function showPolicyStatus(state, message, failed = false) {
    if (!state.status) return;
    state.status.hidden = !message;
    state.status.textContent = message;
    state.status.classList.toggle("policy-save-error", failed);
    state.status.setAttribute("role", failed ? "alert" : "status");
  }

  async function savePolicy(form, { reset = false } = {}) {
    const state = policyStates.get(form);
    if (!state || state.saving) return false;
    if (!reset && !form.reportValidity()) return false;
    const body = new URLSearchParams(new FormData(form));
    if (reset) body.set("operation", "reset");
    const controls = [...form.elements].filter((control) => "disabled" in control);
    const disabled = controls.map((control) => control.disabled);
    const row = policyRow(form);
    const resetButtons = [...row.querySelectorAll('[data-policy-reset] button')];
    state.saving = true;
    controls.forEach((control) => { control.disabled = true; });
    resetButtons.forEach((button) => { button.disabled = true; });
    form.setAttribute("aria-busy", "true");
    showPolicyStatus(state, "Saving…");
    updatePolicyBar();
    try {
      const response = await window.fetch(form.getAttribute("action"), {
        method: "POST", credentials: "same-origin", redirect: "error",
        headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
        body,
      });
      const result = await response.json();
      if (!response.ok || result.ok !== true || !["allow", "ask", "block"].includes(result.setting?.mode)) {
        throw new Error(result.message || "Could not save. Your changes are still here; try again.");
      }
      for (const [peer, peerState] of policyStates) {
        if (policyKey(peer) !== policyKey(form) || (peer !== form && policySignature(peer) !== peerState.baseline)) continue;
        for (const input of peer.querySelectorAll('[name="mode"]')) input.checked = input.value === result.setting.mode;
        peerState.baseline = policySignature(peer);
        peerState.syncRisk();
        const peerRow = policyRow(peer);
        const source = peerRow.querySelector('.policy-source, .advanced-policy-name small');
        if (source) source.textContent = result.sourceLabel;
        if (!result.setting.exactOverride) {
          peerRow.querySelectorAll('[data-policy-reset], button[name="operation"][value="reset"]').forEach((node) => node.remove());
        } else if (!peerRow.querySelector('[data-policy-reset], button[name="operation"][value="reset"]')) {
          const resetButton = document.createElement("button");
          resetButton.type = "submit"; resetButton.name = "operation"; resetButton.value = "reset";
          resetButton.formNoValidate = true; resetButton.className = "text-button";
          resetButton.textContent = "Use inherited";
          peer.querySelector('.policy-save, .advanced-policy-actions')?.append(resetButton);
        }
        showPolicyStatus(peerState, "Saved");
      }
      const server = form.closest('.server-policy-row');
      const count = server?.querySelector('.server-policy-summary .policy-count');
      if (count && Number.isInteger(result.overrideCount)) count.textContent = result.overrideCount ? `${result.overrideCount} overrides` : "Uses defaults";
      return true;
    } catch (error) {
      showPolicyStatus(state, error instanceof Error ? error.message : "Could not save. Your changes are still here; try again.", true);
      return false;
    } finally {
      state.saving = false;
      controls.forEach((control, index) => { control.disabled = disabled[index]; });
      resetButtons.forEach((button) => { button.disabled = false; });
      form.removeAttribute("aria-busy");
      updatePolicyBar();
    }
  }

  function setupPolicySaving() {
    if (typeof window.fetch !== "function" || policyStates.size === 0) return;
    const panel = document.querySelector('[data-panel="permissions"]');
    if (!panel) return;
    const bar = document.createElement("div");
    bar.className = "policy-save-bar"; bar.hidden = true;
    const pending = document.createElement("span");
    pending.setAttribute("role", "status");
    const button = document.createElement("button");
    button.type = "button"; button.className = "button button-small"; button.textContent = "Save changes";
    bar.append(pending, button); panel.prepend(bar);
    updatePolicyBar = () => {
      const count = dirtyPolicies().length;
      bar.hidden = count === 0 && !savingPolicies;
      pending.textContent = savingPolicies ? "Saving changes…" : `${count} unsaved ${count === 1 ? "change" : "changes"}`;
      button.disabled = savingPolicies || [...policyStates.values()].some((state) => state.saving);
    };
    button.addEventListener("click", async () => {
      const forms = dirtyPolicies().map(([form]) => form);
      const invalid = forms.find((form) => !form.checkValidity());
      if (invalid) {
        for (let parent = invalid.parentElement; parent; parent = parent.parentElement) if (parent.tagName === "DETAILS") parent.open = true;
        invalid.reportValidity();
        return;
      }
      savingPolicies = true; updatePolicyBar();
      for (const form of forms) if (!await savePolicy(form)) break;
      savingPolicies = false; updatePolicyBar();
      void refreshPolicyState();
    });
    document.querySelectorAll('[data-policy-reset]').forEach((resetForm) => {
      resetForm.addEventListener("submit", (event) => {
        event.preventDefault();
        if (savingPolicies) return;
        const form = policyRow(resetForm).querySelector('[data-policy-form]');
        if (form) void savePolicy(form, { reset: true }).then((saved) => { if (saved && !savingPolicies) void refreshPolicyState(); });
      });
    });
    window.addEventListener("beforeunload", (event) => {
      if (dirtyPolicies().length === 0) return;
      event.preventDefault(); event.returnValue = "";
    });
  }

  function setupPolicyForm(form) {
    const risk = form.querySelector("[data-ssh-risk]");
    const acknowledgement = form.elements.namedItem("acknowledgeSshRisk");
    const unsaved = form.querySelector("[data-unsaved]");
    const clearPreviousSuccess = () => document.querySelectorAll("[data-policy-saved]").forEach((message) => { message.hidden = true; });

    const syncRisk = () => {
      if (!risk || !(acknowledgement instanceof HTMLInputElement)) return;
      const needsAcknowledgement =
        sshTools.has(namedValue(form, "tool")) && namedValue(form, "mode") === "allow";
      risk.hidden = !needsAcknowledgement;
      risk.setAttribute("aria-hidden", String(!needsAcknowledgement));
      acknowledgement.required = needsAcknowledgement;
      if (!needsAcknowledgement) acknowledgement.checked = false;
    };

    syncRisk();
    const state = { baseline: policySignature(form), saving: false, status: unsaved, syncRisk };
    policyStates.set(form, state);
    const changed = () => {
      syncRisk();
      clearPreviousSuccess();
      showPolicyStatus(state, policySignature(form) !== state.baseline ? "Unsaved changes" : "");
      updatePolicyBar();
    };
    form.addEventListener("change", changed);
    form.addEventListener("input", changed);
    form.addEventListener("invalid", clearPreviousSuccess, true);
    form.addEventListener("submit", (event) => {
      clearPreviousSuccess();
      if (typeof window.fetch === "function") {
        event.preventDefault();
        if (savingPolicies) return;
        void savePolicy(form, { reset: event.submitter?.name === "operation" && event.submitter.value === "reset" }).then((saved) => { if (saved && !savingPolicies) void refreshPolicyState(); });
      } else showPolicyStatus(state, "Saving…");
    });
  }

  // A link such as /chatgpt#claude opens that app's steps.
  function setupLinkedDetails() {
    const open = () => {
      const target = document.getElementById(window.location.hash.slice(1));
      if (target instanceof window.HTMLDetailsElement) {
        target.open = true;
        target.scrollIntoView();
      }
    };
    window.addEventListener("hashchange", open);
    open();
  }

  const serverStates = {
    online: ["badge-active", "Online"],
    offline: ["badge-down", "Offline"],
    panel_down: ["badge-down", "Panel not responding"],
    certificate: ["badge-down", "Certificate problem"],
    reauthorize: ["badge-reauthorize", "Reconnect required"],
    disconnected: ["badge-disconnected", "Disconnected"],
  };

  function setupServerStatus(badge) {
    if (typeof window.fetch !== "function") return;
    const label = badge.querySelector("[data-status-text]");
    const card = badge.closest(".server-card");
    const note = card?.querySelector("[data-server-note]");
    const version = card?.querySelector("[data-server-version]");
    const show = (tone, text) => { badge.className = `badge ${tone}`; label.textContent = text; };
    let checked = false;
    const check = async () => {
      if (!checked || !document.hidden) {
        checked = true;
        try {
          const response = await window.fetch(badge.dataset.serverStatus, { credentials: "same-origin", cache: "no-store", redirect: "error", headers: { Accept: "application/json" } });
          const result = await response.json();
          const known = response.ok && serverStates[result.state];
          if (!known) throw new Error("No status");
          show(...known);
          if (note) note.hidden = !["offline", "panel_down", "certificate"].includes(result.state);
          if (version && result.state === "online" && result.version) version.textContent = result.version;
        } catch {
          show("badge-unknown", "Could not check");
        }
      }
      window.setTimeout(check, 60_000);
    };
    show("badge-unknown", "Checking");
    void check();
  }

  const toBytes = (value) => Uint8Array.from(window.atob(value.replaceAll("-", "+").replaceAll("_", "/")), (character) => character.charCodeAt(0));
  const toText = (buffer) => window.btoa(String.fromCharCode(...new Uint8Array(buffer))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");

  async function passkeyRequest(path, body) {
    const response = await window.fetch(path, { method: "POST", credentials: "same-origin", redirect: "error", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(body) });
    const result = await response.json().catch(() => null);
    if (!response.ok || !result) throw new Error(result?.message || "Panelavo could not finish this. Try again.");
    return result;
  }

  async function usePasskey(path, extra) {
    const options = await passkeyRequest(path, { ...extra, step: "options" });
    const credential = await navigator.credentials.get({ publicKey: {
      ...options,
      challenge: toBytes(options.challenge),
      allowCredentials: options.allowCredentials.map((item) => ({ ...item, id: toBytes(item.id) })),
    } });
    const { clientDataJSON, authenticatorData, signature } = credential.response;
    return passkeyRequest(path, { ...extra, step: "finish", response: { id: toText(credential.rawId), clientDataJSON: toText(clientDataJSON), authenticatorData: toText(authenticatorData), signature: toText(signature) } });
  }

  async function addPasskey(form) {
    const csrf = form.dataset.csrf;
    const options = await passkeyRequest("/account/passkeys/add", { csrf, step: "options", currentPassword: form.elements.currentPassword?.value });
    const credential = await navigator.credentials.create({ publicKey: {
      ...options,
      challenge: toBytes(options.challenge),
      user: { ...options.user, id: toBytes(options.user.id) },
      excludeCredentials: options.excludeCredentials.map((item) => ({ ...item, id: toBytes(item.id) })),
    } });
    const response = credential.response;
    const publicKey = response.getPublicKey?.();
    if (!publicKey) throw new Error("This browser cannot save the passkey. Update it and try again.");
    return passkeyRequest("/account/passkeys/add", { csrf, step: "finish", name: form.elements.name.value, response: {
      id: toText(credential.rawId),
      clientDataJSON: toText(response.clientDataJSON),
      authenticatorData: toText(response.getAuthenticatorData()),
      publicKey: toText(publicKey),
      algorithm: response.getPublicKeyAlgorithm(),
      transports: response.getTransports?.() ?? [],
    } });
  }

  function setupPasskey(root) {
    if (!window.PublicKeyCredential || !navigator.credentials) return;
    const kind = root.dataset.passkey;
    const button = root.querySelector("button");
    const message = root.querySelector(".passkey-message");
    const unsupported = root.querySelector("[data-passkey-unsupported]");
    if (unsupported) unsupported.hidden = true;
    root.hidden = false;
    button.disabled = false;
    const run = async (event) => {
      event.preventDefault();
      button.disabled = true;
      message.hidden = true;
      try {
        if (kind === "add") {
          const result = await addPasskey(root);
          const recovery = result.recoveryCodes && document.querySelector("[data-recovery]");
          if (!recovery) { window.location.assign(root.dataset.next || "/account?passkey=added"); return; }
          // Adding a passkey renews the session, so the other forms on this page are out of date.
          for (const item of document.querySelectorAll(".account-grid, .account-intro, .account-page > .alert")) item.hidden = true;
          recovery.querySelector("pre").textContent = result.recoveryCodes.join("\n");
          recovery.hidden = false;
          recovery.querySelector("a").focus();
          return;
        }
        const result = kind === "signin"
          ? await usePasskey("/login/passkey", { next: root.dataset.next })
          : await usePasskey("/account/passkeys/confirm", { csrf: root.dataset.csrf });
        window.location.assign(result.next || root.dataset.next || "/account?reauth=done");
      } catch (error) {
        message.textContent = error?.name === "NotAllowedError" ? "The passkey request was cancelled or took too long. Try again."
          : error?.name === "InvalidStateError" ? "This device already has a passkey for your account."
            : error?.message || "Panelavo could not finish this. Try again.";
        message.hidden = false;
        button.disabled = false;
      }
    };
    if (kind === "add") root.addEventListener("submit", run);
    else button.addEventListener("click", run);
  }

  function setup() {
    document.querySelectorAll("[data-tabs]").forEach((root) => safely(() => setupTabs(root)));
    document.querySelectorAll("[data-filter-scope]").forEach((scope) => safely(() => setupFilter(scope)));
    document.querySelectorAll("[data-passkey]").forEach((root) => safely(() => setupPasskey(root)));
    document.querySelectorAll("[data-server-status]").forEach((badge) => safely(() => setupServerStatus(badge)));
    document.querySelectorAll("[data-copy]").forEach((button) => safely(() => setupCopyButton(button)));
    document.querySelectorAll("[data-policy-form]").forEach((form) => safely(() => setupPolicyForm(form)));
    document.querySelectorAll("form[data-confirm]").forEach((form) => safely(() => form.addEventListener("submit", (event) => {
      if (!window.confirm(form.dataset.confirm)) event.preventDefault();
    })));
    safely(setupPolicySaving);
    safely(setupLinkedDetails);
    if (document.querySelector("[data-policy-saved]") && window.location.pathname === "/chatgpt") {
      safely(() => {
        const url = new URL(window.location.href);
        url.searchParams.delete("saved");
        window.history.replaceState(null, "", `${url.pathname}${url.search}${url.hash}`);
      });
    }
    if (window.location.pathname === "/chatgpt" && window.location.hash === "#permissions") {
      safely(() => {
        const id = new URL(window.location.href).searchParams.get("focus");
        const control = id && document.getElementById(id);
        if (!control?.matches("[data-policy-focus]")) return;
        for (let ancestor = control.parentElement; ancestor; ancestor = ancestor.parentElement) {
          if (ancestor.tagName === "DETAILS") ancestor.open = true;
        }
        control.classList.add("policy-focused");
        const reveal = () => {
          control.focus?.({ preventScroll: true });
          control.scrollIntoView?.({ block: "center" });
        };
        const afterNavigation = () => {
          if (typeof window.requestAnimationFrame === "function") window.requestAnimationFrame(reveal);
          else reveal();
        };
        if (document.readyState === "complete") afterNavigation();
        else window.addEventListener("load", afterNavigation, { once: true });
      });
    }
    document.documentElement.classList.add("js-ready");
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", setup, { once: true });
  } else {
    setup();
  }
})();
