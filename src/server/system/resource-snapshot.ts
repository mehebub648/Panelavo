import type { CloudPanelSession, ServerResources } from "@/types/cloudpanel";
import { getCloudPanelClient } from "@/server/cloudpanel";

// The privileged collector reads proportional memory for every process from
// /proc, which is costly. The page polls once a minute; a 55-second cache
// collapses concurrent viewers and reloads into one scan per poll interval.
const CACHE_MS = 55_000;

type SnapshotState = {
  value?: ServerResources;
  expiresAt: number;
  pending?: Promise<ServerResources>;
};

const globalState = globalThis as typeof globalThis & {
  __panelResourceSnapshot?: SnapshotState;
};

const state = (globalState.__panelResourceSnapshot ??= { expiresAt: 0 });

export async function getServerResourceSnapshot(session: CloudPanelSession) {
  if (state.value && state.expiresAt > Date.now()) return state.value;
  if (state.pending) return state.pending;

  state.pending = getCloudPanelClient()
    .getServerResources(session)
    .then((value) => {
      state.value = value;
      state.expiresAt = Date.now() + CACHE_MS;
      return value;
    })
    .finally(() => {
      state.pending = undefined;
    });
  return state.pending;
}
