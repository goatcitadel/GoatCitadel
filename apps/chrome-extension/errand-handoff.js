/* global chrome, clearTimeout, setTimeout */
import { capturePage } from "./capture.js";

let current;

chrome.runtime.onMessage.addListener((offer, sender, reply) => {
  if (sender.url !== chrome.runtime.getURL("share.html") || offer?.type !== "errand-handoff") return;
  if (current) {
    reply({ status: "busy" });
    return;
  }
  const port = chrome.runtime.connectNative("com.goatcitadel.chrome_share");
  current = port;
  let accepted = false;
  let replied = false;
  let reading = false;
  function finish() {
    clearTimeout(timeout);
    if (current === port) current = undefined;
    if (!replied) {
      replied = true;
      reply({ status: "unavailable" });
    }
  }
  function disconnect() {
    finish();
    port.disconnect();
  }
  const timeout = setTimeout(disconnect, 75_000);
  port.onDisconnect.addListener(finish);
  port.onMessage.addListener(async ({ status }) => {
    if (!replied) {
      replied = true;
      accepted = status === "received";
      reply({ status });
      if (!accepted) disconnect();
      return;
    }
    if (!accepted || current !== port || status !== "read" || reading) return;
    reading = true;
    let attachment;
    try {
      const [frame] = await chrome.scripting.executeScript({
        target: { tabId: offer.tabId, documentIds: [offer.documentId] },
        func: capturePage,
        args: [offer.url],
      });
      if (frame?.documentId === offer.documentId && frame.result) {
        const { title, source, text } = frame.result;
        attachment = `${title ? `${title}\n` : ""}Source: ${source}\nCaptured: ${new Date().toISOString()}\n\n${text}`;
      }
    } catch {
      // A revoked Chrome grant, removed tab, or replaced document ends the handoff.
    }
    try {
      port.postMessage({ version: 1, id: offer.id, attachment: attachment ?? null, purpose: "errand-result" });
    } catch {
      // The desktop ended the handoff while the document read was pending.
    }
  });
  port.postMessage({ version: 1, id: offer.id, purpose: "errand-read" });
  return true;
});
