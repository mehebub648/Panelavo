// What the root service reports about moving websites between two servers
// (scripts/site-move/actions.php). All times are Unix seconds.

export type RootMoveState =
  | "prepared"
  | "connecting"
  | "review"
  | "copying"
  | "ready"
  | "switching"
  | "starting"
  | "moved"
  | "returning"
  | "cancelling"
  | "cancelled"
  | "closed";

export interface MoveNotice {
  code: string;
  message: string;
  /** The Super Admin must agree before the copy starts. */
  ask?: boolean;
}

/** A move as the server that receives the website sees it. */
export interface IncomingRootMove {
  id: string;
  state: RootMoveState;
  busy: boolean;
  finishing: boolean;
  cancelling: boolean;
  error: string | null;
  createdAt: number;
  updatedAt: number | null;
  progress: {
    label?: string;
    since?: number;
    at?: number;
    done?: number | null;
    total?: number | null;
  } | null;
  review: {
    blockers: MoveNotice[];
    notices: MoveNotice[];
    digest: string;
    at: number;
  } | null;
  summary: {
    domain: string;
    names: string[];
    endpoints: string[];
    files: number;
    bytes: number;
    databases: { name: string; bytes: number; tables: number }[];
    containers: number;
    cronJobs: number;
    panelUsers: { userName: string; email: string }[];
    redis: Record<string, number> | number[];
  } | null;
  websites: {
    oldDomain: string;
    domain: string;
    user: string;
    oldUser: string;
    ports: [number, number][];
    siteId: string | null;
  }[];
  copied: boolean;
  /** Expected seconds without the website during the switch. */
  estimate: number | null;
  readyAt: number | null;
  switchedOff: number | null;
  movedAt: number | null;
  returnedAt: number | null;
  /** It is stopping here because it goes back to the old server. */
  leaving: boolean;
  /** Seconds the website was really offline. */
  offline: number | null;
  closedAt: number | null;
  report: {
    problems?: string[];
    again?: string[];
    unchangedFiles?: unknown[];
  } | null;
  imported: boolean;
  panelReady: boolean;
  oldAddress: string | null;
  address: string | null;
}

/** A move as the server that gives the website away sees it. */
export interface OutgoingRootMove {
  id: string;
  state:
    | "granted"
    | "freezing"
    | "frozen"
    | "thawing"
    | "returning"
    | "moved"
    | "closed";
  domain: string;
  domains: string[];
  /** Whether the new server may still connect. */
  access: boolean;
  settled: boolean;
  names: string[];
  redis: number[];
  createdAt: number;
  expiresAt: number;
  updatedAt: number | null;
  frozenAt: number | null;
  movedAt: number | null;
  closedAt: number | null;
  newAddress: string | null;
  error: string | null;
}

export type SiteMoveOperation =
  | { operation: "identity" }
  | {
      operation: "grant";
      id: string;
      members: { domain: string; applicationRoot?: string }[];
      redis: number[];
      publicKey: string;
      panel: unknown;
    }
  | { operation: "source-close" | "source-return"; id: string }
  | {
      operation: "begin";
      id: string;
      source: { address: string; port: number; hostKey: string };
      address: string;
      websites: { oldDomain: string; domain: string; number?: number }[];
    }
  | { operation: "copy"; id: string; digest: string; agreed: boolean }
  | {
      operation:
        | "prepare"
        | "discard"
        | "check"
        | "switch"
        | "return"
        | "cancel"
        | "close"
        | "log";
      id: string;
    };

/** How this server is reached over SSH, and its shared Redis databases. */
export interface MoveIdentity {
  port: number;
  hostKey: string;
  redis: { number: number; keys: number }[];
}

export type SiteMoveBackgroundOperation =
  | { operation: "list" }
  | { operation: "panel"; id: string }
  | {
      operation: "panel-imported";
      id: string;
      problems: string[];
      again: string[];
    }
  | { operation: "panel-refresh"; id: string; panel: unknown }
  | { operation: "panel-settled"; id: string };
