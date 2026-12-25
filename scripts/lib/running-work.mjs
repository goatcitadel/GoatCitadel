const KINDS = new Set(["chat", "schedule", "background"]);
const STOPPED_PROCESS_STATES = new Set(["missing", "stale", "reused"]);
const MAX_ITEMS = 20;
const MAX_TITLE_LENGTH = 200;

/**
 * Asks the installed Gateway which work a stop would interrupt, for the desktop update dialog.
 * A Gateway that is known to have stopped has nothing to interrupt. Anything less certain throws, so
 * the desktop app says it could not check instead of showing that nothing is running.
 */
export async function readRunningWork({ runtime, request }) {
  if (gatewayHasStopped(runtime)) return { state: "stopped", items: [], total: 0 };
  if (runtime.readiness?.gateway !== true) throw new Error("The Gateway is not answering.");
  const response = await request(`${runtime.gatewayUrl}/api/v1/daemon/running-work`);
  if (!response.ok) throw new Error(`The Gateway could not list running work (HTTP ${response.status}).`);
  return parseRunningWork(await response.json());
}

// "Stopped" alone only says no Gateway was recognised: one with damaged process metadata can still be answering.
function gatewayHasStopped({ status, endpointOwnership }) {
  const gateway = endpointOwnership?.gateway;
  return (
    (status === "stopped" || status === "stale") &&
    gateway?.attachmentMode === "managed" &&
    gateway.endpointResponded === false &&
    STOPPED_PROCESS_STATES.has(gateway.pidState)
  );
}

function parseRunningWork(payload) {
  if (!Array.isArray(payload?.items) || !Number.isSafeInteger(payload.total) || payload.total < payload.items.length) {
    throw new Error("The Gateway returned an unreadable list of running work.");
  }
  return { state: "ready", items: payload.items.slice(0, MAX_ITEMS).map(parseItem), total: payload.total };
}

function parseItem(item) {
  if (!KINDS.has(item?.kind) || typeof item.title !== "string") {
    throw new Error("The Gateway returned an unreadable list of running work.");
  }
  return {
    kind: item.kind,
    title: item.title.slice(0, MAX_TITLE_LENGTH),
    ...(typeof item.startedAt === "string" && Number.isFinite(Date.parse(item.startedAt))
      ? { startedAt: item.startedAt }
      : {}),
    ...(item.waitingOnYou === true ? { waitingOnYou: true } : {}),
  };
}
