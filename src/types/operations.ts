import type { operationFixCommands } from "@/schemas/operations";
import type { SiteType } from "@/types/cloudpanel";

export type OperationStatus =
  "ready" | "warning" | "blocked" | "unauthorized" | "unsupported";

export type OperationRisk = "safe" | "disruptive" | "destructive";
export type OperationScope = "site-user" | "site" | "service" | "host-root";

export type Pm2Process = {
  name: string;
  status: string;
  cpu: number;
  memory: number;
  restarts: number;
  pid?: number;
  uptimeSeconds?: number;
};

export type RuntimeContainer = {
  name: string;
  service: string;
  state: string;
  health?: string;
  status?: string;
  ports?: string[];
};

export type SiteListener = {
  port: number;
  address: string;
  process?: string;
};

// Sync verdict between the configured .env and the environment the running
// process actually has. Only key names and verdicts reach the browser.
export type RuntimeEnvKey = {
  key: string;
  status: "match" | "differs" | "missing" | "unknown";
};

export type RuntimeInfo = {
  containers?: RuntimeContainer[];
  listeners?: SiteListener[];
  envFile?: string | null;
  env?: RuntimeEnvKey[];
  checkedAt?: string;
};

export type OperationTool = {
  id: string;
  label: string;
  available: boolean;
  version?: string;
  detail?: string;
};

export type DependencyManager = {
  id: string;
  label: string;
  available: boolean;
  lockfile?: string;
  ambiguous?: boolean;
  detail?: string;
};

export type ComposeCapability = {
  file?: string;
  cliAvailable: boolean;
  pluginAvailable: boolean;
  daemonAvailable: boolean;
  configValid?: boolean;
  safe?: boolean;
  version?: string;
  services?: string[];
  runningServices?: number;
  totalServices?: number;
  expectedPort?: number;
  entryService?: string;
  containerPort?: number;
  publishedPort?: number;
  portMatches?: boolean;
  canAutoRemap?: boolean;
  runtimeOverride?: boolean;
  portDetail?: string;
  additionalPorts?: ServicePort[];
  detail?: string;
  missingEnvVariables?: string[];
  warnings?: string[];
  engineMode?: "rootless";
  rootless?: RootlessDockerCapability;
  socketAccess?: RootlessSocketAccess;
  projectIdentity?: {
    status: "existing" | "new" | "ambiguous" | "unavailable";
    name?: string | null;
    source: "container-labels" | "named-resources" | "generated" | null;
    detail: string;
    candidates: string[];
    evidenceDigest?: string | null;
  };
};

export type RootlessSocketAccess = {
  requested: boolean;
  authorized: boolean;
  canAuthorize: boolean;
  hasAuthorization: boolean;
  socket: string;
  user: string;
  uid: number;
  services: string[];
  requestDigest?: string;
  detail: string;
};

export type RootlessDockerCapability = {
  mode: "rootless";
  user?: string;
  uid?: number;
  socket?: string;
  dataRoot?: string;
  ready?: boolean;
  uidmapAvailable?: boolean;
  rootlessExtrasAvailable?: boolean;
  buildxAvailable?: boolean;
  buildxHostReady?: boolean;
  hostRootlessReady?: boolean;
  networkHelperAvailable?: boolean;
  subuidReady?: boolean;
  subgidReady?: boolean;
  lingerEnabled?: boolean;
  runtimeDirectoryReady?: boolean;
  userBusReady?: boolean;
  socketReady?: boolean;
  daemonAvailable?: boolean;
  securityRootless?: boolean;
  serverVersion?: string;
  storageDriver?: string;
  cgroupDriver?: string;
  cgroupVersion?: string;
  cgroupReady?: boolean;
  storageReady?: boolean;
  dockerRootDir?: string;
  diskUsage?: string;
  imageUsage?: string;
  imageReclaimable?: string;
  availableBytes?: number | null;
};

export type RootlessMigrationStatus = {
  legacyRootfulDetected?: boolean;
  preparedServices?: string[];
  allServicesPrepared?: boolean;
  preparedAt?: string | null;
  expiresAt?: string | null;
  recoveryRequired?: boolean;
};

export type ServicePort = {
  service: string;
  containerPort: number;
  publishedPort?: number;
  hostIp?: string;
};

export type SitePortCapability = {
  expected?: number;
  listening: boolean;
  occupied?: boolean;
  owned?: boolean;
  conflict?: boolean;
  detected: number[];
  inspectionAvailable?: boolean;
  detail: string;
};

export type PortRepairCapability = {
  canApply: boolean;
  kind?: "compose" | "dotenv";
  expectedPort?: number;
  detectedPort?: number;
  containerPort?: number;
  file?: string;
  detail: string;
};

export type OperationStepResult = {
  command: string;
  label: string;
  display: string;
  exitCode: number;
  timedOut?: boolean;
  output: string;
};

export type OperationRun = {
  command: string;
  display: string;
  exitCode: number;
  timedOut?: boolean;
  output: string;
  plan?: string;
  startedAt?: string;
  finishedAt?: string;
  steps?: OperationStepResult[];
};

export type RawOperationsData = {
  type?: SiteType | string;
  path?: string;
  framework?: string;
  processName?: string;
  reverseProxyUrl?: string;
  expectedPort?: number;
  assignedPort?: number;
  structure?: {
    servingRoot?: string;
    manifests: string[];
    candidates: { path: string; kinds: string[]; evidence: string[] }[];
    scannedDirectories: number;
    truncated: boolean;
  };
  port?: SitePortCapability;
  portRepair?: PortRepairCapability;
  checkedAt?: string;
  hasPackageJson?: boolean;
  hasPackageLock?: boolean;
  hasBuildScript?: boolean;
  hasStartScript?: boolean;
  scripts?: { name: string; command: string }[];
  hasComposer?: boolean;
  hasComposerLock?: boolean;
  hasArtisan?: boolean;
  hasSymfonyConsole?: boolean;
  hasWordPress?: boolean;
  hasRequirements?: boolean;
  hasPyproject?: boolean;
  hasPipfile?: boolean;
  hasPythonVenv?: boolean;
  hasManagePy?: boolean;
  hasCompose?: boolean;
  hasEcosystem?: boolean;
  hasIndexHtml?: boolean;
  hasWorkspace?: boolean;
  hasEnvFile?: boolean;
  packageManager?: DependencyManager;
  pythonManager?: DependencyManager;
  tools?: Record<string, OperationTool>;
  compose?: ComposeCapability;
  permissions?: { manage: boolean; docker: boolean; hostAdmin?: boolean };
  migration?: RootlessMigrationStatus;
  pm2Available?: boolean;
  dockerAvailable?: boolean;
  pm2?: Pm2Process[];
  listeners?: SiteListener[];
  runtime?: RuntimeInfo;
  run?: OperationRun;
};

export type ArchitectureDetection = {
  id: string;
  kind: string;
  label: string;
  framework?: string;
  confidence: "high" | "medium" | "low";
  evidence: string[];
};

// The MCP/public fix list plus the two browser-only socket grants.
export type OperationFixId =
  | (typeof operationFixCommands)[number]
  | "authorize-rootless-socket"
  | "revoke-rootless-socket";

// A server-owned remediation for a failed preflight check: one click runs an
// allow-listed site or host repair. Installs use the latest release from the
// official upstream source, never a stale distribution package.
export type OperationFix = {
  id: OperationFixId;
  label: string;
  description: string;
  risk: OperationRisk;
  scope: OperationScope;
  status: OperationStatus;
  blockedBy: string[];
  socketRequest?: string;
  confirmation?: {
    title: string;
    message: string;
    confirmText?: string;
  };
};

export type OperationCheck = {
  id: string;
  label: string;
  status: OperationStatus;
  detail: string;
  blocker: boolean;
  remediation?: string;
  fix?: OperationFix;
};

export type OperationAction = {
  id: string;
  group: string;
  label: string;
  description: string;
  iconKey:
    | "box"
    | "build"
    | "cache"
    | "check"
    | "database"
    | "logs"
    | "package"
    | "play"
    | "refresh"
    | "stop"
    | "terminal"
    | "trash";
  commandPreview?: string;
  status: OperationStatus;
  blockedBy: string[];
  risk: OperationRisk;
  scope: OperationScope;
  input?: { script?: string; name?: string };
  confirmation?: {
    title: string;
    message: string;
    confirmText?: string;
  };
};

export type OperationActionGroup = {
  id: string;
  title: string;
  description: string;
  actions: OperationAction[];
};

export type DeploymentPlan = {
  id: "compose" | "node" | "static-build" | "php" | "python";
  label: string;
  description: string;
  status: OperationStatus;
  risk: OperationRisk;
  scope: OperationScope;
  blockedBy: string[];
  warnings: string[];
  steps: { command: string; label: string; description: string }[];
  confirmation?: {
    title: string;
    message: string;
    confirmText?: string;
  };
};

export type OperationsData = RawOperationsData & {
  schemaVersion: 1;
  type: SiteType | string;
  path: string;
  architecture: {
    primary: ArchitectureDetection;
    alternatives: ArchitectureDetection[];
  };
  preflight: {
    status: OperationStatus;
    checkedAt: string;
    checks: OperationCheck[];
  };
  plan?: DeploymentPlan;
  /**
   * How this website goes live. `direct` and `proxy` websites have no build
   * plan: a deployment only takes the recovery backup, optionally pulls Git,
   * and checks the configured health path.
   */
  delivery: {
    mode: "direct" | "build" | "process" | "containers" | "proxy";
    title: string;
    detail: string;
  };
  groups: OperationActionGroup[];
  guidance?: {
    summary: string;
    recommendations: {
      id: string;
      title: string;
      detail: string;
      section?: "settings" | "file-manager" | "env" | "git";
    }[];
  };
};
