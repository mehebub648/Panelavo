import type { MoveInventory } from "./inventory";

/** What the new server knows about itself. `null` means it could not be read. */
export type MoveTarget = {
  origin: string;
  arch: string;
  addressesReady: boolean;
  phpVersions: string[];
  nodeVersions: string[];
  pythonVersions: string[];
  reservedPorts: number[];
  domains: string[];
  siteIds: number[];
  systemUsers: string[] | null;
  databaseNames: string[] | null;
  databaseUsers: string[] | null;
  dockerInstalled: boolean | null;
  availableBytes: number | null;
};

export type MoveFinding = {
  level: "blocker" | "warning" | "info";
  title: string;
  detail: string;
};

export type MoveCheck = {
  ready: boolean;
  findings: MoveFinding[];
  moves: string[];
  setUpAgain: string[];
  /** The most the copy can need on the new server; null when unknown. */
  requiredBytes: number | null;
};

const list = (values: string[]) => values.join(", ");
const plural = (count: number, one: string) =>
  `${count} ${one}${count === 1 ? "" : "s"}`;
const version = (value: string | undefined) =>
  (value ?? "").replace(/^[^\d]*/, "");

/** Decides whether a website can move here. Pure: it reads and changes nothing. */
export function checkMove(
  source: MoveInventory,
  sourceOrigin: string,
  target: MoveTarget,
): MoveCheck {
  const findings: MoveFinding[] = [];
  const add = (level: MoveFinding["level"], title: string, detail: string) =>
    findings.push({ level, title, detail });

  if (sourceOrigin === target.origin)
    add(
      "blocker",
      "Same server",
      "The website is already on this server. Create the code on the server that should receive it.",
    );
  if (!target.addressesReady)
    add(
      "blocker",
      "Website addresses are not ready",
      "This server cannot create websites yet. Finish its address setup first.",
    );

  const taken = [source.domain, ...source.aliases].filter((name) =>
    target.domains.includes(name),
  );
  if (taken.length)
    add(
      "blocker",
      "Domain already used here",
      `Another website on this server uses ${list(taken)}.`,
    );

  if (source.endpoints)
    add(
      "blocker",
      "Project endpoints",
      `The website has ${plural(source.endpoints, "project endpoint")}. Moving those is not supported yet.`,
    );

  const wanted = version(source.runtimeVersion);
  const runtimes: Record<string, [string, string[]] | undefined> = {
    php: ["PHP", target.phpVersions],
    nodejs: ["Node.js", target.nodeVersions],
    python: ["Python", target.pythonVersions],
  };
  const runtime = runtimes[source.type];
  if (runtime && !wanted)
    add(
      "warning",
      "Runtime version unknown",
      `The old server did not report which ${runtime[0]} version the website uses.`,
    );
  else if (runtime && !runtime[1].includes(wanted))
    add(
      "blocker",
      `${runtime[0]} ${wanted} is not available`,
      `This server offers ${list(runtime[1]) || "no version"}. Change the version on the old server, or make ${wanted} available here.`,
    );

  if (source.arch !== target.arch) {
    const detail = `The old server is ${source.arch} and this one is ${target.arch}.`;
    if (source.type === "docker")
      add(
        "blocker",
        "Different processor type",
        `${detail} Container data, such as database files, may not work here.`,
      );
    else if (source.type !== "static")
      add(
        "warning",
        "Different processor type",
        `${detail} Reinstall the app's dependencies after the copy.`,
      );
  }

  const databaseBytes = source.databases.reduce(
    (sum, database) => sum + (database.bytes ?? 0),
    0,
  );
  const unknownSize =
    source.homeBytes === undefined ||
    source.databases.some((database) => database.bytes === undefined);
  // Databases need room twice: the dump and the imported tables.
  const known = (source.homeBytes ?? 0) + databaseBytes * 2;
  if (target.availableBytes === null)
    add(
      "warning",
      "Free space unknown",
      "This server's free disk space could not be read.",
    );
  else if (known > target.availableBytes)
    add(
      "blocker",
      "Not enough disk space",
      "The website and its databases are larger than this server's free space.",
    );
  else if (known * 2 > target.availableBytes)
    add(
      "warning",
      "Little disk space left",
      "The website fits, but would use more than half of this server's free space.",
    );
  if (unknownSize)
    add(
      "warning",
      "Size not fully known",
      "The old server could not measure all files or databases. Check the free space yourself.",
    );

  if (source.databases.length) {
    if (target.databaseNames === null || target.databaseUsers === null)
      add(
        "warning",
        "Database names not checked",
        "This server's databases could not all be read. Check that none has the same name or user.",
      );
    const names = target.databaseNames ?? [];
    const users = target.databaseUsers ?? [];
    const nameClash = source.databases
      .map((database) => database.name)
      .filter((name) => names.includes(name));
    const userClash = [
      ...new Set(source.databases.flatMap((database) => database.users)),
    ].filter((name) => users.includes(name));
    if (nameClash.length)
      add(
        "blocker",
        "Database name already used here",
        `This server already has ${list(nameClash)}.`,
      );
    if (userClash.length)
      add(
        "blocker",
        "Database user already used here",
        `This server already has ${list(userClash)}.`,
      );
  }

  if (target.systemUsers === null)
    add(
      "warning",
      "Site user not checked",
      `This server's users could not be read, so ${source.siteUser} may be taken.`,
    );
  else if (target.systemUsers.includes(source.siteUser))
    add(
      "warning",
      "The site user will change",
      `${source.siteUser} exists here, so the home folder will change. Settings and scripts that contain /home/${source.siteUser} must be updated.`,
    );

  if (source.siteId !== undefined) {
    if (target.siteIds.includes(source.siteId))
      add(
        "info",
        "New website number",
        `Number ${source.siteId} is used here, so the website gets another one.`,
      );
    add(
      "info",
      "The generated address will change",
      `${source.domain} contains the old server's address. Update any setting that uses it. Your own domains stay the same.`,
    );
  }
  if (source.appPort && target.reservedPorts.includes(source.appPort))
    add(
      "warning",
      "The app port will change",
      `Port ${source.appPort} is used here, so the app must listen on another port.`,
    );

  if (source.type === "docker") {
    if (target.dockerInstalled === false)
      add(
        "blocker",
        "Docker is not installed",
        "Install Docker on this server first.",
      );
    if (target.dockerInstalled === null)
      add(
        "warning",
        "Docker not checked",
        "This server's software list could not be read.",
      );
    if (source.docker?.legacyRootful)
      add(
        "blocker",
        "Containers run in the shared Docker service",
        "Finish the rootless migration on the old server first.",
      );
    else if (source.docker?.project === "ambiguous")
      add(
        "blocker",
        "Compose project not clear",
        "The old server found more than one possible project. Resolve that in Operations there first.",
      );
    else if (!source.docker?.ready || source.docker.project === "unavailable")
      add(
        "blocker",
        "Docker is not ready on the old server",
        "Its containers and data cannot be read. Check Operations there first.",
      );
  }
  if (source.type === "reverse-proxy")
    add(
      "warning",
      "The app behind this address is not included",
      `The website only forwards traffic to ${source.reverseProxyUrl ?? "another address"}. Move that app separately.`,
    );
  if (source.aliases.length || source.siteId === undefined)
    add(
      "info",
      "DNS must be changed",
      `Point ${list(source.aliases.length ? source.aliases : [source.domain])} to this server at the end of the move.`,
    );

  const order = { blocker: 0, warning: 1, info: 2 };
  findings.sort((a, b) => order[a.level] - order[b.level]);

  return {
    ready: !findings.some((finding) => finding.level === "blocker"),
    findings,
    moves: [
      "Files, including .env",
      ...(source.databases.length
        ? [plural(source.databases.length, "database")]
        : []),
      ...(source.type === "docker" ? ["Docker volumes"] : []),
      ...(source.aliases.length
        ? [plural(source.aliases.length, "domain")]
        : []),
      ...(source.certificate && source.certificate !== "self-signed"
        ? ["SSL certificate"]
        : []),
      ...(source.cronJobs ? [plural(source.cronJobs, "cron job")] : []),
      ...(source.deployHooks ? ["Deployment steps"] : []),
      ...(source.backupSchedule ? ["Backup schedule"] : []),
      ...(source.offsiteBackup ? ["Off-site backup settings"] : []),
      ...(source.uptimeCheck ? ["Uptime check"] : []),
    ],
    setUpAgain: [
      "Panel users' access to the website",
      "Deployment tokens and SSH login keys",
      ...(source.extraUsers
        ? [plural(source.extraUsers, "extra SSH or FTP user")]
        : []),
      ...(source.databases.some((database) => database.remote)
        ? ["Remote database access"]
        : []),
      ...(source.docker?.socketAccess ? ["Docker socket permission"] : []),
      "Old backups, which stay on the old server",
    ],
    requiredBytes: unknownSize ? null : known,
  };
}
