import { describe, expect, it } from "vitest";
import type { RawOperationsData } from "@/types/operations";
import { normalizeOperationsData } from "./site-operations";

const base: RawOperationsData = {
  type: "nodejs",
  path: "/home/site/htdocs/app.example.com",
  checkedAt: "2026-07-12T00:00:00.000Z",
  permissions: { manage: true, docker: false },
  tools: {
    node: { id: "node", label: "Node.js", available: true },
    npm: { id: "npm", label: "npm", available: true },
    pm2: { id: "pm2", label: "PM2", available: true },
    php: { id: "php", label: "PHP", available: true },
    composer: { id: "composer", label: "Composer", available: true },
    python: { id: "python", label: "Python", available: true },
    curl: { id: "curl", label: "curl", available: true },
  },
};

const rootlessReady = {
  mode: "rootless" as const,
  ready: true,
  uidmapAvailable: true,
  rootlessExtrasAvailable: true,
  buildxAvailable: true,
  buildxHostReady: true,
  hostRootlessReady: true,
  networkHelperAvailable: true,
  subuidReady: true,
  subgidReady: true,
  lingerEnabled: true,
  runtimeDirectoryReady: true,
  userBusReady: true,
  socketReady: true,
  daemonAvailable: true,
  securityRootless: true,
  storageReady: true,
  cgroupReady: true,
  storageDriver: "overlay2",
};

describe("normalizeOperationsData", () => {
  it("suggests a nested application folder without making an absent root manifest runnable", () => {
    const data = normalizeOperationsData({
      ...base,
      structure: {
        manifests: [],
        candidates: [
          { path: "apps/web", kinds: ["Node.js"], evidence: ["package.json"] },
        ],
        scannedDirectories: 3,
        truncated: false,
      },
    });
    expect(
      data.guidance?.recommendations.find(
        (item) => item.id === "application-folder",
      )?.detail,
    ).toContain("apps/web");
    expect(data.preflight.status).toBe("blocked");
    expect(data.plan).toBeUndefined();
    expect(data.path).toBe(base.path);
  });

  it("explains workspace selection and preserves the explicit start-script requirement", () => {
    const data = normalizeOperationsData({
      ...base,
      hasPackageJson: true,
      hasWorkspace: true,
      packageManager: { id: "npm", label: "npm", available: true },
    });
    expect(
      data.guidance?.recommendations.find((item) => item.id === "workspace")
        ?.detail,
    ).toContain("frontend, API, or worker");
    expect(data.plan?.status).toBe("blocked");
  });

  it("distinguishes the site ID assignment from a preserved existing upstream", () => {
    const data = normalizeOperationsData({
      ...base,
      hasPackageJson: true,
      hasStartScript: true,
      assignedPort: 21001,
      expectedPort: 31001,
    });
    const advice = data.guidance?.recommendations.find(
      (item) => item.id === "application-port",
    )?.detail;
    expect(advice).toContain("assigns port 21001");
    expect(advice).toContain("127.0.0.1:31001");
    expect(advice).toContain("existing custom or legacy upstream is preserved");
    expect(data.expectedPort).toBe(31001);
  });

  it("suggests the public output folder for frontend builds and PHP public roots", () => {
    const staticData = normalizeOperationsData({
      ...base,
      type: "static",
      hasPackageJson: true,
      hasBuildScript: true,
    });
    expect(
      staticData.guidance?.recommendations.some(
        (item) => item.id === "static-output",
      ),
    ).toBe(true);
    const phpData = normalizeOperationsData({
      ...base,
      type: "php",
      hasComposer: true,
      hasArtisan: true,
      hasPackageJson: true,
    });
    expect(
      phpData.guidance?.recommendations.some(
        (item) => item.id === "laravel-public",
      ),
    ).toBe(true);
    expect(
      phpData.guidance?.recommendations.some(
        (item) => item.id === "php-assets",
      ),
    ).toBe(true);
  });

  it("does not reinterpret a Compose manifest as permission to change the serving runtime", () => {
    const data = normalizeOperationsData({ ...base, hasCompose: true });
    expect(
      data.guidance?.recommendations.find(
        (item) => item.id === "compose-site-type",
      )?.detail,
    ).toContain("Detection does not change");
    expect(data.type).toBe("nodejs");
    expect(data.plan).toBeUndefined();
  });

  it("explains the container host mapping without suggesting an internal port change", () => {
    const data = normalizeOperationsData({
      ...base,
      type: "docker",
      hasCompose: true,
      expectedPort: 24001,
      compose: {
        cliAvailable: true,
        pluginAvailable: true,
        daemonAvailable: true,
        entryService: "web",
        containerPort: 3000,
      },
    });
    expect(
      data.guidance?.recommendations.find(
        (item) => item.id === "container-port",
      )?.detail,
    ).toContain("127.0.0.1:24001:3000");
  });

  it("suggests applying environment changes without revealing their values", () => {
    const data = normalizeOperationsData({
      ...base,
      runtime: { env: [{ key: "API_KEY", status: "differs" }] },
    });
    expect(
      data.guidance?.recommendations.some(
        (item) => item.id === "environment-restart",
      ),
    ).toBe(true);
    expect(JSON.stringify(data.guidance)).not.toContain("API_KEY");
  });
  it("keeps a detected Compose project visible but blocks deployment when Docker is missing", () => {
    const data = normalizeOperationsData(
      {
        ...base,
        type: "reverse-proxy",
        permissions: { manage: true, docker: true, hostAdmin: true },
        hasCompose: true,
        hasPackageJson: true,
        packageManager: { id: "npm", label: "npm", available: true },
        framework: "Docker Compose",
        compose: {
          file: "compose.yaml",
          cliAvailable: false,
          pluginAvailable: false,
          daemonAvailable: false,
        },
      },
      { typeOverride: "docker" },
    );

    expect(data.architecture.primary.id).toBe("compose");
    expect(data.preflight.status).toBe("blocked");
    expect(
      data.preflight.checks.find((item) => item.id === "docker-cli"),
    ).toMatchObject({
      status: "blocked",
      blocker: true,
    });
    expect(data.plan).toMatchObject({ id: "compose", status: "blocked" });
    expect(
      data.groups
        .flatMap((group) => group.actions)
        .some((action) => action.id === "compose-up"),
    ).toBe(true);
    expect(
      data.groups
        .flatMap((group) => group.actions)
        .find((action) => action.id === "compose-up"),
    ).toMatchObject({ status: "blocked" });
    expect(
      data.groups
        .flatMap((group) => group.actions)
        .find((action) => action.id === "compose-deploy"),
    ).toMatchObject({ status: "blocked" });
    expect(
      data.groups
        .flatMap((group) => group.actions)
        .some((action) => action.id === "node-install"),
    ).toBe(false);
  });

  it("allows a site-write user to manage a healthy private rootless project", () => {
    const data = normalizeOperationsData(
      {
        ...base,
        permissions: { manage: true, docker: false },
        hasCompose: true,
        compose: {
          file: "docker-compose.yml",
          cliAvailable: true,
          pluginAvailable: true,
          daemonAvailable: true,
          rootless: rootlessReady,
          configValid: true,
          safe: true,
          services: ["web", "worker"],
          projectIdentity: {
            status: "existing",
            name: "legacy-existing-project",
            source: "container-labels",
            candidates: ["legacy-existing-project"],
            detail: "Using the verified existing project legacy-existing-project.",
          },
          expectedPort: 24001,
          entryService: "web",
          containerPort: 3000,
          publishedPort: 24001,
          portMatches: true,
          canAutoRemap: false,
          portDetail:
            'Entry service "web" maps container port 3000 to 127.0.0.1:24001, matching CloudPanel.',
        },
      },
      { typeOverride: "docker" },
    );

    expect(data.preflight.status).toBe("ready");
    expect(data.compose?.projectIdentity?.name).toBe("legacy-existing-project");
    expect(
      data.preflight.checks.find((item) => item.id === "compose-project"),
    ).toMatchObject({ status: "ready", blocker: false });
    expect(data.plan).toMatchObject({
      id: "compose",
      status: "ready",
      scope: "site-user",
    });
    expect(data.plan?.steps.map((step) => step.command)).toEqual([
      "compose-validate",
      "compose-deploy",
      "compose-ps",
      "compose-port-verify",
    ]);
    expect(
      data.groups
        .flatMap((group) => group.actions)
        .find((action) => action.id === "compose-deploy"),
    ).toMatchObject({
      label: "Build & start services",
      commandPreview: "docker compose up -d --build --remove-orphans",
      status: "ready",
    });
  });

  it("keeps migration preparation and cutover Super Admin-only", () => {
    const raw: RawOperationsData = {
      ...base,
      permissions: { manage: true, docker: false },
      hasCompose: true,
      compose: {
        file: "compose.yaml",
        cliAvailable: true,
        pluginAvailable: true,
        daemonAvailable: true,
        rootless: rootlessReady,
        configValid: true,
        safe: true,
        services: ["web", "worker"],
      },
      migration: {
        legacyRootfulDetected: true,
        preparedServices: ["web"],
        allServicesPrepared: false,
      },
    };
    const regularAdmin = normalizeOperationsData(raw, {
      typeOverride: "docker",
    });
    expect(
      regularAdmin.groups
        .flatMap((group) => group.actions)
        .find(
          (action) =>
            action.id === "prepare-rootless-migration" &&
            action.input?.name === "worker",
        ),
    ).toMatchObject({ status: "unauthorized", scope: "host-root" });

    const superAdmin = normalizeOperationsData(
      {
        ...raw,
        permissions: { manage: true, docker: false, hostAdmin: true },
        migration: { ...raw.migration, allServicesPrepared: true },
      },
      { typeOverride: "docker" },
    );
    expect(
      superAdmin.groups
        .flatMap((group) => group.actions)
        .find((action) => action.id === "cutover-rootless-migration"),
    ).toMatchObject({ status: "ready", scope: "host-root" });
  });

  it("keeps host-safety review pending when Compose validation fails", () => {
    const data = normalizeOperationsData(
      {
        ...base,
        permissions: { manage: true, docker: true, hostAdmin: true },
        hasCompose: true,
        compose: {
          file: "compose.yaml",
          cliAvailable: true,
          pluginAvailable: true,
          daemonAvailable: true,
          rootless: rootlessReady,
          configValid: false,
          detail: "HEALTHCHECK_RETRIES is not set: invalid syntax",
        },
      },
      { typeOverride: "docker" },
    );

    expect(
      data.preflight.checks.find((item) => item.id === "compose-config"),
    ).toMatchObject({
      status: "blocked",
      blocker: true,
      detail: "HEALTHCHECK_RETRIES is not set: invalid syntax",
    });
    expect(
      data.preflight.checks.find((item) => item.id === "compose-safety"),
    ).toMatchObject({
      status: "warning",
      blocker: false,
      detail:
        "Host-safety checks will run after the Compose configuration can be resolved.",
    });
  });

  it("explains missing Compose environment values without exposing Docker logs", () => {
    const data = normalizeOperationsData(
      {
        ...base,
        permissions: { manage: true, docker: true, hostAdmin: true },
        hasCompose: true,
        compose: {
          file: "compose.yaml",
          cliAvailable: true,
          pluginAvailable: true,
          daemonAvailable: true,
          configValid: false,
          detail:
            'time="2026-07-12T05:30:18Z" level=warning msg="The \\"HOST_DATA_DIR\\" variable is not set. Defaulting to a blank string." time="2026-07-12T05:30:18Z" level=warning msg="The \\"BACKEND_DATA_DIR\\" variable is not set. Defaulting to a blank string."',
        },
      },
      { typeOverride: "docker", panelAdmin: true },
    );

    const validation = data.preflight.checks.find(
      (item) => item.id === "compose-config",
    );
    expect(validation?.detail).toBe(
      "Compose cannot validate because 2 environment variables are missing: `HOST_DATA_DIR`, `BACKEND_DATA_DIR`.",
    );
    expect(validation?.detail).not.toContain("level=warning");
    expect(validation?.remediation).toContain("website's Environment section");
  });

  it("keeps deployment ready while planning an unambiguous Compose entry-port remap", () => {
    const data = normalizeOperationsData(
      {
        ...base,
        permissions: { manage: true, docker: true, hostAdmin: true },
        hasCompose: true,
        compose: {
          file: "compose.yaml",
          cliAvailable: true,
          pluginAvailable: true,
          daemonAvailable: true,
          rootless: rootlessReady,
          configValid: true,
          safe: true,
          services: ["backend", "frontend"],
          expectedPort: 24001,
          entryService: "frontend",
          containerPort: 3000,
          publishedPort: 3000,
          portMatches: false,
          canAutoRemap: true,
          portDetail:
            'Entry service "frontend" currently uses host port 3000; deployment will map container port 3000 to 127.0.0.1:24001 for CloudPanel.',
          additionalPorts: [
            {
              service: "backend",
              containerPort: 4000,
              publishedPort: 4000,
              hostIp: "127.0.0.1",
            },
          ],
        },
        portRepair: {
          canApply: true,
          kind: "compose",
          expectedPort: 24001,
          detectedPort: 3000,
          containerPort: 3000,
          file: "compose.yaml",
          detail:
            'Panelavo can update compose.yaml to publish entry service "frontend" as 127.0.0.1:24001:3000.',
        },
      },
      { typeOverride: "docker", panelAdmin: true },
    );

    expect(data.preflight.status).toBe("warning");
    expect(
      data.preflight.checks.find((item) => item.id === "entry-port"),
    ).toMatchObject({
      status: "warning",
      blocker: false,
      fix: { id: "align-application-port", scope: "site", status: "ready" },
    });
    expect(data.plan).toMatchObject({ id: "compose", status: "ready" });
    expect(data.plan?.warnings.join(" ")).toContain("127.0.0.1:24001");
  });

  it("blocks deployment when another site owns the configured port", () => {
    const data = normalizeOperationsData(
      {
        ...base,
        hasCompose: true,
        expectedPort: 30000,
        port: {
          expected: 30000,
          listening: false,
          occupied: true,
          owned: false,
          conflict: true,
          detected: [],
          detail:
            "CloudPanel expects port 30000, but another website or system process already owns it.",
        },
        compose: {
          file: "compose.yaml",
          cliAvailable: true,
          pluginAvailable: true,
          daemonAvailable: true,
          rootless: rootlessReady,
          configValid: true,
          safe: true,
          services: ["app"],
          expectedPort: 30000,
          entryService: "app",
          containerPort: 3000,
          publishedPort: 30000,
          portMatches: true,
          canAutoRemap: false,
        },
        runtime: {
          containers: [
            {
              name: "project-app-1",
              service: "app",
              state: "created",
              status: "Created",
            },
          ],
        },
      },
      { typeOverride: "docker" },
    );

    expect(data.preflight.status).toBe("blocked");
    expect(
      data.preflight.checks.find((item) => item.id === "entry-port"),
    ).toMatchObject({ status: "blocked", blocker: true });
    expect(
      data.preflight.checks.find((item) => item.id === "entry-runtime"),
    ).toMatchObject({ status: "warning", blocker: false });
    expect(data.plan).toMatchObject({ status: "blocked" });
    expect(
      data.groups
        .flatMap((group) => group.actions)
        .find((action) => action.id === "compose-deploy"),
    ).toMatchObject({ status: "blocked" });
  });

  it("reports listener inspection as unavailable without claiming the app is stopped", () => {
    const data = normalizeOperationsData({
      ...base,
      type: "nodejs",
      expectedPort: 30004,
      port: {
        expected: 30004,
        listening: false,
        conflict: false,
        detected: [],
        inspectionAvailable: false,
        detail: "Panelavo could not inspect the server listener table.",
      },
    });

    expect(
      data.preflight.checks.find((item) => item.id === "runtime-port"),
    ).toMatchObject({
      status: "warning",
      blocker: false,
      detail: "Panelavo could not inspect the server listener table.",
      remediation: expect.stringContaining(
        "restore the listener-inspection tool",
      ),
    });
  });

  it("uses the detected Node package manager and includes deterministic build and PM2 steps", () => {
    const data = normalizeOperationsData({
      ...base,
      hasPackageJson: true,
      hasPackageLock: true,
      hasBuildScript: true,
      hasStartScript: true,
      packageManager: {
        id: "pnpm",
        label: "pnpm",
        available: true,
        lockfile: "pnpm-lock.yaml",
      },
      scripts: [
        { name: "build", command: "next build" },
        { name: "start", command: "next start" },
      ],
    });

    expect(data.preflight.status).toBe("ready");
    expect(data.plan?.id).toBe("node");
    expect(data.plan?.steps.map((step) => step.command)).toEqual([
      "node-install",
      "node-run:build",
      "pm2-start",
      "pm2-save",
    ]);
    expect(
      data.groups
        .flatMap((group) => group.actions)
        .find((action) => action.id === "node-install")?.label,
    ).toContain("pnpm");
  });

  it("warns about a Node port mismatch and verifies the configured port after deployment", () => {
    const data = normalizeOperationsData({
      ...base,
      expectedPort: 24001,
      port: {
        expected: 24001,
        listening: false,
        detected: [3000],
        detail:
          "CloudPanel expects port 24001, but site-owned processes currently listen on 3000.",
      },
      portRepair: {
        canApply: true,
        kind: "dotenv",
        expectedPort: 24001,
        detectedPort: 3000,
        file: ".env",
        detail: "Panelavo can update the unique .env PORT assignment.",
      },
      hasPackageJson: true,
      hasStartScript: true,
      packageManager: {
        id: "npm",
        label: "npm",
        available: true,
        lockfile: "package-lock.json",
      },
    });

    expect(
      data.preflight.checks.find((item) => item.id === "runtime-port"),
    ).toMatchObject({
      status: "warning",
      blocker: false,
      fix: { id: "align-application-port", scope: "site", status: "ready" },
    });
    expect(data.plan).toMatchObject({ id: "node", status: "ready" });
    expect(data.plan?.steps.at(-1)?.command).toBe("runtime-port-verify");
    expect(data.plan?.warnings.join(" ")).toContain("listen on 3000");
  });

  it("blocks a reverse-proxy site when its configured local upstream is not listening", () => {
    const data = normalizeOperationsData({
      ...base,
      type: "reverse-proxy",
      reverseProxyUrl: "http://127.0.0.1:24001",
      expectedPort: 24001,
      port: {
        expected: 24001,
        listening: false,
        detected: [3000],
        detail:
          "CloudPanel expects port 24001, but site-owned processes currently listen on 3000.",
      },
    });

    expect(
      data.preflight.checks.find((item) => item.id === "upstream-port"),
    ).toMatchObject({ status: "blocked", blocker: true });
    expect(data.preflight.status).toBe("blocked");
  });

  it("does not call a reverse-proxy upstream stopped when listener inspection is unavailable", () => {
    const data = normalizeOperationsData({
      ...base,
      type: "reverse-proxy",
      reverseProxyUrl: "http://127.0.0.1:24001",
      expectedPort: 24001,
      port: {
        expected: 24001,
        listening: false,
        detected: [],
        inspectionAvailable: false,
        detail: "Panelavo could not inspect the server listener table.",
      },
    });

    expect(
      data.preflight.checks.find((item) => item.id === "upstream-port"),
    ).toMatchObject({ status: "warning", blocker: false });
  });

  it("blocks an ambiguous Node lockfile selection instead of guessing", () => {
    const data = normalizeOperationsData({
      ...base,
      hasPackageJson: true,
      hasStartScript: true,
      packageManager: {
        id: "unknown",
        label: "Package manager",
        available: false,
        ambiguous: true,
        detail: "Multiple lockfiles disagree.",
      },
    });

    expect(data.preflight.status).toBe("blocked");
    expect(data.plan?.blockedBy).toContain("Multiple lockfiles disagree.");
    expect(
      data.groups
        .flatMap((group) => group.actions)
        .find((action) => action.id === "node-install"),
    ).toMatchObject({ status: "blocked" });
  });

  it("builds a Laravel plus frontend plan without automatically running migrations", () => {
    const data = normalizeOperationsData({
      ...base,
      type: "php",
      hasComposer: true,
      hasComposerLock: true,
      hasArtisan: true,
      hasEnvFile: true,
      hasPackageJson: true,
      hasBuildScript: true,
      packageManager: {
        id: "npm",
        label: "npm",
        available: true,
        lockfile: "package-lock.json",
      },
      scripts: [{ name: "build", command: "vite build" }],
    });

    expect(data.plan?.steps.map((step) => step.command)).toEqual([
      "node-install",
      "node-run:build",
      "composer-install-production",
      "artisan-optimize",
    ]);
    expect(
      data.plan?.steps.some((step) => step.command.includes("migrate")),
    ).toBe(false);
    expect(
      data.groups
        .flatMap((group) => group.actions)
        .find((action) => action.id === "artisan-migrate"),
    ).toMatchObject({ risk: "destructive" });
  });

  it("offers Super Admins a click-to-fix for missing host software", () => {
    const data = normalizeOperationsData(
      {
        ...base,
        type: "reverse-proxy",
        permissions: { manage: true, docker: true, hostAdmin: true },
        hasCompose: true,
        compose: {
          file: "compose.yaml",
          cliAvailable: false,
          pluginAvailable: false,
          daemonAvailable: false,
        },
      },
      { typeOverride: "docker" },
    );

    const cli = data.preflight.checks.find((item) => item.id === "docker-cli");
    expect(cli?.fix).toMatchObject({
      id: "install-docker",
      status: "ready",
      scope: "host-root",
    });
    // Without the CLI, the plugin check routes to the full engine install.
    expect(
      data.preflight.checks.find((item) => item.id === "compose-plugin")?.fix,
    ).toMatchObject({ id: "install-docker" });
    expect(
      data.preflight.checks.find((item) => item.id === "docker-daemon")?.fix,
    ).toMatchObject({ id: "initialize-rootless-docker", status: "ready" });
  });

  it("blocks fixes for admins who are not Super Admins", () => {
    const data = normalizeOperationsData(
      {
        ...base,
        type: "reverse-proxy",
        permissions: { manage: true, docker: false },
        hasCompose: true,
        compose: {
          file: "compose.yaml",
          cliAvailable: true,
          pluginAvailable: true,
          daemonAvailable: false,
        },
      },
      { typeOverride: "docker" },
    );

    const daemon = data.preflight.checks.find(
      (item) => item.id === "docker-daemon",
    );
    expect(daemon?.fix).toMatchObject({
      id: "initialize-rootless-docker",
      status: "unauthorized",
    });
    expect(daemon?.fix?.blockedBy[0]).toContain("Super Admin");
  });

  it("lets a site-write user self-init the runtime once the host is provisioned", () => {
    const data = normalizeOperationsData(
      {
        ...base,
        type: "reverse-proxy",
        // Site-write, but NOT a Super Admin (no panelAdmin, no docker).
        permissions: { manage: true, docker: false },
        hasCompose: true,
        compose: {
          file: "compose.yaml",
          cliAvailable: true,
          pluginAvailable: true,
          daemonAvailable: false,
          rootless: {
            mode: "rootless",
            hostRootlessReady: true,
            uidmapAvailable: true,
            rootlessExtrasAvailable: true,
            buildxHostReady: true,
            networkHelperAvailable: true,
            subuidReady: true,
            subgidReady: true,
            lingerEnabled: false,
            runtimeDirectoryReady: false,
            userBusReady: false,
            daemonAvailable: false,
          },
        },
      },
      { typeOverride: "docker" },
    );

    // Host prerequisites are provisioned, so that check is green.
    expect(
      data.preflight.checks.find(
        (item) => item.id === "rootless-prerequisites",
      ),
    ).toMatchObject({ status: "ready" });
    // The per-user daemon is down, and a site-write user can start it
    // themselves — the fix is the site-scoped runtime self-init, authorized.
    const daemon = data.preflight.checks.find(
      (item) => item.id === "docker-daemon",
    );
    expect(daemon?.fix).toMatchObject({
      id: "initialize-rootless-runtime",
      scope: "site",
      status: "ready",
    });
    expect(daemon?.fix?.blockedBy).toEqual([]);
  });

  it.each(["ambiguous", "unavailable"] as const)(
    "blocks deployment when Compose project identity is %s",
    (status) => {
      const detail = "The existing project could not be selected safely.";
      const data = normalizeOperationsData({
        ...base,
        type: "docker",
        hasCompose: true,
        compose: {
          file: "compose.yaml",
          cliAvailable: true,
          pluginAvailable: true,
          daemonAvailable: true,
          rootless: rootlessReady,
          configValid: true,
          safe: true,
          services: ["web"],
          expectedPort: 24001,
          entryService: "web",
          containerPort: 3000,
          publishedPort: 24001,
          portMatches: true,
          projectIdentity: {
            status,
            name: null,
            source: "container-labels",
            candidates: ["legacy-one", "legacy-two"],
            detail,
          },
        },
      });
      expect(
        data.preflight.checks.find((item) => item.id === "compose-project"),
      ).toMatchObject({ status: "blocked", blocker: true, detail });
      expect(data.preflight.status).toBe("blocked");
      expect(data.plan).toMatchObject({ id: "compose", status: "blocked" });
    },
  );

  it("blocks an unapproved site-owned socket request and binds its authorization fix", () => {
    const requestDigest = "b".repeat(64);
    const data = normalizeOperationsData(
      {
        ...base,
        type: "docker",
        hasCompose: true,
        compose: {
          file: "compose.yaml",
          cliAvailable: true,
          pluginAvailable: true,
          daemonAvailable: true,
          configValid: true,
          safe: false,
          rootless: rootlessReady,
          socketAccess: {
            requested: true,
            authorized: false,
            canAuthorize: true,
            hasAuthorization: true,
            socket: "/run/user/1009/docker.sock",
            user: "site-25000",
            uid: 1009,
            services: ["manager"],
            requestDigest,
            detail: "The Compose file requests this site's rootless Docker socket.",
          },
        },
      },
      { typeOverride: "docker" },
    );

    const socket = data.preflight.checks.find(
      (item) => item.id === "rootless-socket-access",
    );
    expect(socket).toMatchObject({ status: "blocked", blocker: true });
    expect(socket?.fix).toMatchObject({
      id: "authorize-rootless-socket",
      status: "ready",
      socketRequest: requestDigest,
    });
    expect(socket?.fix?.confirmation?.message).toContain("manager");
    expect(socket?.fix?.confirmation?.message).toContain(
      "/run/user/1009/docker.sock",
    );
    expect(socket?.fix?.confirmation?.message).toContain("UID 1009");
    expect(socket?.fix?.confirmation?.message).toContain(
      "entire private Docker daemon",
    );
    expect(
      data.preflight.checks.find(
        (item) => item.id === "rootless-socket-saved-authorization",
      )?.fix,
    ).toMatchObject({ id: "revoke-rootless-socket", status: "ready" });
  });

  it("keeps authorized socket access visible as a warning with explicit revocation", () => {
    const data = normalizeOperationsData(
      {
        ...base,
        type: "docker",
        hasCompose: true,
        compose: {
          file: "compose.yaml",
          cliAvailable: true,
          pluginAvailable: true,
          daemonAvailable: true,
          configValid: true,
          safe: true,
          rootless: rootlessReady,
          socketAccess: {
            requested: true,
            authorized: true,
            canAuthorize: false,
            hasAuthorization: true,
            socket: "/run/user/1009/docker.sock",
            user: "site-25000",
            uid: 1009,
            services: ["manager"],
            detail: "The exact site-owned socket request is authorized.",
          },
        },
      },
      { typeOverride: "docker" },
    );

    const socket = data.preflight.checks.find(
      (item) => item.id === "rootless-socket-access",
    );
    expect(socket).toMatchObject({
      status: "warning",
      blocker: false,
      fix: { id: "revoke-rootless-socket", status: "ready" },
    });
    expect(socket?.fix?.confirmation?.message).toContain(
      "does not stop or remove existing containers",
    );
    expect(socket?.fix?.confirmation?.message).toContain(
      "will not restart the project automatically",
    );
  });

  it("keeps revocation available when the saved socket no longer passes ownership checks", () => {
    const data = normalizeOperationsData({
      ...base,
      type: "docker",
      hasCompose: true,
      compose: {
        cliAvailable: true,
        pluginAvailable: true,
        daemonAvailable: false,
        configValid: true,
        safe: false,
        socketAccess: {
          requested: true,
          authorized: false,
          canAuthorize: false,
          hasAuthorization: true,
          socket: "/run/user/1009/docker.sock",
          user: "site-25000",
          uid: 1009,
          services: ["manager"],
          detail: "Socket ownership changed.",
        },
      },
    });
    expect(data.preflight.checks.find((item) => item.id === "rootless-socket-access")?.fix).toBeUndefined();
    expect(data.preflight.checks.find((item) => item.id === "rootless-socket-saved-authorization")?.fix)
      .toMatchObject({ id: "revoke-rootless-socket", status: "ready" });
  });

  it("attaches a Composer installer fix on PHP sites missing Composer", () => {
    const data = normalizeOperationsData({
      ...base,
      type: "php",
      permissions: { manage: true, docker: true, hostAdmin: true },
      hasComposer: true,
      tools: {
        ...base.tools,
        composer: { id: "composer", label: "Composer", available: false },
      },
    });

    expect(
      data.preflight.checks.find((item) => item.id === "composer")?.fix,
    ).toMatchObject({ id: "install-composer", status: "ready" });
    // Ready checks never carry a fix.
    expect(
      data.preflight.checks.find((item) => item.id === "php-runtime")?.fix,
    ).toBeUndefined();
  });

  it("does not offer the port fix when a non-port feature also fails safety", () => {
    const data = normalizeOperationsData(
      {
        ...base,
        permissions: { manage: true, docker: true },
        hasCompose: true,
        compose: {
          file: "compose.yaml",
          cliAvailable: true,
          pluginAvailable: true,
          daemonAvailable: true,
          configValid: true,
          safe: false,
          detail: 'Service "backend" requests privileged mode.',
        },
      },
      { typeOverride: "docker" },
    );

    expect(
      data.preflight.checks.find((item) => item.id === "compose-safety")?.fix,
    ).toBeUndefined();
    expect(
      data.preflight.checks.find((item) => item.id === "entry-port")?.fix,
    ).toBeUndefined();
  });

  it("keeps assigned read-only users from running otherwise detected actions", () => {
    const data = normalizeOperationsData({
      ...base,
      permissions: { manage: false, docker: false },
      hasPackageJson: true,
      hasStartScript: true,
      packageManager: { id: "npm", label: "npm", available: true },
    });

    expect(data.preflight.status).toBe("unauthorized");
    expect(data.plan?.status).toBe("unauthorized");
    expect(
      data.groups
        .flatMap((group) => group.actions)
        .every((action) => action.status === "unauthorized"),
    ).toBe(true);
  });

  it("does not treat an assigned panel admin as a host administrator", () => {
    const data = normalizeOperationsData(
      {
        ...base,
        permissions: { manage: false, docker: false, hostAdmin: false },
      },
      { panelAdmin: true },
    );

    expect(data.permissions?.manage).toBe(true);
    expect(data.permissions?.hostAdmin).toBe(false);
  });

  it("preserves host administration only when the broker grants it", () => {
    const data = normalizeOperationsData({
      ...base,
      permissions: { manage: true, docker: true, hostAdmin: true },
    });

    expect(data.permissions?.hostAdmin).toBe(true);
  });
});

describe("delivery", () => {
  it("treats plain PHP and static files as served directly, with no add-files advice", () => {
    const php = normalizeOperationsData({ ...base, type: "php" });
    expect(php.plan).toBeUndefined();
    expect(php.delivery.mode).toBe("direct");
    expect(
      php.guidance?.recommendations.some((item) => item.id === "add-files"),
    ).toBe(false);
    const html = normalizeOperationsData({
      ...base,
      type: "static",
      hasIndexHtml: true,
    });
    expect(html.delivery.mode).toBe("direct");
  });

  it("names build, process, container and proxy delivery", () => {
    expect(
      normalizeOperationsData({
        ...base,
        type: "php",
        hasComposer: true,
        hasComposerLock: true,
      }).delivery.mode,
    ).toBe("build");
    expect(normalizeOperationsData(base).delivery.mode).toBe("process");
    expect(
      normalizeOperationsData({ ...base, type: "docker" }).delivery.mode,
    ).toBe("containers");
    const proxy = normalizeOperationsData({
      ...base,
      type: "reverse-proxy",
      reverseProxyUrl: "http://127.0.0.1:8080",
    });
    expect(proxy.delivery.mode).toBe("proxy");
    expect(proxy.delivery.detail).toContain("http://127.0.0.1:8080");
  });
});
