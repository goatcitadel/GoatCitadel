import assert from "node:assert/strict";
import { assertCitadelPresenceHeartbeat } from "./citadel-presence-provenance.mjs";

// Observe generation in each document before a presence PUT. Keep only lease IDs
// that were generated in that document, including across reloads and shell changes.
export async function observeMountedPresence(context, gatewayUrl) {
  const pairs = new Map();
  await context.exposeBinding("__recordMountedPresence", ({ page }, clientId, leaseId) => {
    if (!pairs.has(page)) pairs.set(page, new Set());
    pairs.get(page).add(JSON.stringify([clientId, leaseId]));
  });
  await context.addInitScript((gatewayOrigin) => {
    if (window.top !== window) return;
    const generated = new Set();
    const uuid = crypto.randomUUID.bind(crypto);
    crypto.randomUUID = () => {
      const id = uuid();
      generated.add(id);
      return id;
    };
    const send = window.fetch;
    window.fetch = async function (resource, init) {
      const url = new URL(resource instanceof Request ? resource.url : resource, location.href);
      if (
        (url.origin === gatewayOrigin || url.origin === location.origin) &&
        url.pathname === "/api/v1/notifications/presence" &&
        (init?.method ?? resource?.method)?.toUpperCase() === "PUT"
      ) {
        const body = init?.body ?? (resource instanceof Request ? await resource.clone().text() : null);
        const { leaseId, clientId } = JSON.parse(body);
        if (
          generated.has(leaseId) &&
          clientId !== leaseId &&
          clientId === window.sessionStorage.getItem("goatcitadel.notification-client-id")
        ) {
          await window.__recordMountedPresence(clientId, leaseId);
        }
      }
      return Reflect.apply(send, this, [resource, init]);
    };
  }, new URL(gatewayUrl).origin);
  return (page, entry, expected) => {
    const leaseId = entry.body.leaseId;
    assert.ok(
      pairs.get(page)?.has(JSON.stringify([expected.clientId, leaseId])),
      "No matching generated lease before presence request",
    );
    assertCitadelPresenceHeartbeat(entry, { ...expected, leaseId });
  };
}
