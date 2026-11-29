/* global chrome, crypto, document, location */
import { capturePage } from "./capture.js";

const capturePanel = document.querySelector("#capture");
const preview = document.querySelector("#preview");
const label = document.querySelector("#preview-label");
const limit = document.querySelector("#limit");
const share = document.querySelector("#share");
const errand = document.querySelector("#errand");
const status = document.querySelector("#status");
let capture;

async function loadPreview() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || tab.incognito || !/^https?:\/\//iu.test(tab.url ?? "")) throw new Error();
    const [result] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: capturePage });
    if (!result?.result || !result.documentId) {
      status.textContent = "No readable text found. Try selecting visible text on the page.";
      return;
    }
    const { title, source, text, selected, limited } = result.result;
    const heading = title ? `${title}\n` : "";
    const attachment = `${heading}Source: ${source}\nCaptured: ${new Date().toISOString()}\n\n${text}`;
    capture = { tabId: tab.id, url: tab.url, documentId: result.documentId, attachment, id: crypto.randomUUID() };
    label.textContent = selected ? "Selected text preview" : "Page text preview";
    preview.textContent = attachment;
    limit.hidden = !limited;
    capturePanel.hidden = false;
    status.textContent = "";
  } catch {
    status.textContent = "This tab can’t be shared. Open a regular webpage and try again.";
  }
}

share.addEventListener("click", async () => {
  if (!capture || share.disabled) return;
  share.disabled = true;
  status.textContent = "Opening GoatCitadel…";
  try {
    const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (active?.id !== capture.tabId || active.url !== capture.url) throw new Error();
    const [frame] = await chrome.scripting.executeScript({
      target: { tabId: capture.tabId, documentIds: [capture.documentId] },
      func: () => location.href,
    });
    if (frame?.documentId !== capture.documentId || frame.result !== capture.url) throw new Error();
  } catch {
    capture = undefined;
    capturePanel.hidden = true;
    preview.textContent = "";
    status.textContent = "The tab changed. Reopen the popup to preview the current page.";
    return;
  }

  try {
    const result = await chrome.runtime.sendNativeMessage("com.goatcitadel.chrome_share", {
      version: 1,
      id: capture.id,
      attachment: capture.attachment,
    });
    if (result?.status === "received") {
      capture = undefined;
      preview.textContent = "";
      capturePanel.hidden = true;
      status.textContent = "Ready to review in GoatCitadel. Open Chat and choose the conversation.";
    } else {
      status.textContent =
        result?.status === "busy"
          ? "Finish or dismiss the previous share in GoatCitadel, then retry."
          : "GoatCitadel isn’t ready. Open the Windows app and retry.";
      share.disabled = false;
    }
  } catch {
    status.textContent =
      "GoatCitadel’s Chrome connection is unavailable. Open the installed Windows app or check setup, then retry.";
    share.disabled = false;
  }
});

void loadPreview();

errand.addEventListener("click", async () => {
  if (!capture || share.disabled || errand.disabled) return;
  const { tabId, url, documentId, id } = capture;
  errand.disabled = true;
  share.disabled = true;
  status.textContent = "Waiting for GoatCitadel…";
  try {
    const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (active?.id !== tabId || active.url !== url) throw new Error();
    const result = await chrome.runtime.sendMessage({ type: "errand-handoff", tabId, url, documentId, id });
    if (result?.status !== "received") throw new Error();
    capture = undefined;
    preview.textContent = "";
    capturePanel.hidden = true;
    status.textContent = "Confirm the read in GoatCitadel Chat.";
  } catch {
    status.textContent = "Couldn’t hand off this tab. Open GoatCitadel and try again.";
    errand.disabled = false;
    share.disabled = false;
  }
});
