// Read-only verifier for the live Notepad procedure in docs/DESKTOP_AUTOMATION_SAFETY.md.
// Use a throwaway desktop and Gateway profile. The operator starts Chat, selects Notepad, and decides.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const args = process.argv.slice(2);
function option(name, fallback) {
  const index = args.indexOf(name);
  return index === -1 ? fallback : args[index + 1];
}

async function verify() {
  const gateway = new URL(option("--gateway", process.env.GOATCITADEL_GATEWAY_URL ?? "http://127.0.0.1:8787"));
  assert(
    gateway.protocol === "http:" &&
      ["127.0.0.1", "[::1]"].includes(gateway.hostname) &&
      !gateway.username &&
      !gateway.password &&
      gateway.href === gateway.origin + "/",
    "Use the local scratch Gateway's HTTP loopback origin.",
  );
  const token = process.env.GOATCITADEL_AUTH_TOKEN;
  async function read(path) {
    const response = await fetch(new URL(path, gateway), {
      headers: token ? { authorization: "Bearer " + token } : {},
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error("Gateway returned HTTP " + response.status + " for " + path);
    return response;
  }

  async function checkImage(sessionId, attachment) {
    const { screenshotAttachmentId, screenshotSha256 } = attachment;
    assert(
      typeof screenshotAttachmentId === "string" && /^[\w-]+$/u.test(screenshotAttachmentId),
      "Missing attachment ID.",
    );
    assert(/^[a-f0-9]{64}$/u.test(screenshotSha256), "Missing SHA-256.");
    const path = "/api/v1/chat/attachments/" + encodeURIComponent(screenshotAttachmentId);
    const record = await (await read(path)).json();
    assert.equal(record.sessionId, sessionId, "Screenshot belongs to a different Chat session.");
    assert.equal(record.sha256, screenshotSha256, "Attachment metadata hash differs from approval replay.");
    assert.equal(record.mimeType, "image/png", "Attachment metadata must identify a PNG screenshot.");
    const response = await read(path + "/content");
    // The attachment route can serve private images as downloads.
    const mediaType = response.headers.get("content-type")?.split(";")[0].trim();
    assert(
      mediaType === "image/png" || mediaType === "application/octet-stream",
      "Unexpected screenshot download type.",
    );
    const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");
    const signature = Buffer.alloc(pngSignature.length);
    const digest = createHash("sha256");
    let length = 0;
    for await (const chunk of response.body) {
      if (length < signature.length) {
        signature.set(chunk.subarray(0, signature.length - length), length);
      }
      length += chunk.length;
      assert(length <= 4 * 1024 * 1024, "Screenshot exceeded the proof size limit.");
      digest.update(chunk);
    }
    assert(signature.equals(pngSignature), "Screenshot bytes do not start with a PNG signature.");
    assert.equal(digest.digest("hex"), screenshotSha256, "Screenshot bytes do not match approval replay.");
  }

  const catalog = await (await read("/api/v1/tools/catalog")).json();
  assert(
    catalog.items?.some((item) => item.toolName === "desktop.errand"),
    "desktop.errand is unavailable. Check the local Windows consent host, deployment profile, and Settings opt-in.",
  );
  console.log("Desktop errand catalog preflight passed.");
  if (!args.includes("--approval")) return;

  const approvalId = option("--approval");
  const expected = option("--expect");
  assert(/^[a-f0-9-]{36}$/iu.test(approvalId), "Supply the live approval ID.");
  assert(["sent", "denied", "refused", "unknown", "missing"].includes(expected), "Supply a supported --expect value.");
  const { approval, events } = await (
    await read("/api/v1/approvals/" + encodeURIComponent(approvalId) + "/replay")
  ).json();
  assert.equal(approval.approvalId, approvalId);
  assert.equal(approval.kind, "desktop.errand.action");
  assert.equal(approval.linkage.toolName, "desktop.errand");
  assert(approval.linkage.workspaceId && approval.linkage.sessionId && approval.linkage.turnId, "Missing Chat scope.");
  assert.equal(approval.payload.app, "notepad");
  assert.equal(approval.payload.category, "delete");
  assert(approval.resolvedAt && approval.resolvedBy?.trim(), "Operator decision and timestamp are required.");
  assert(!/^system(?::|$)/iu.test(approval.resolvedBy.trim()), "A system actor cannot prove operator consent.");
  assert.equal(approval.resolutionOutcome, expected === "denied" ? "denied" : "approved");
  assert.equal(approval.status, expected === "denied" ? "rejected" : "approved");
  const before = approval.payload.frame;
  assert(
    before.frameId && before.monitorId && Number.isSafeInteger(before.leaseEpoch) && before.dpi > 0,
    "Missing before frame identity.",
  );
  await checkImage(approval.linkage.sessionId, approval.preview);
  const receipts = events.filter(({ eventType }) => eventType === "errand_desktop_dispatch");
  if (expected === "denied") {
    assert.equal(receipts.length, 0, "A declined approval has a dispatch receipt.");
  } else {
    assert.equal(receipts.length, 1, "A resolved approval should have exactly one dispatch receipt.");
    const after = receipts[0].payload;
    assert.equal(after.dispatch, expected === "missing" ? "sent" : expected);
    if (expected === "sent") {
      assert.equal(after.frame.monitorId, before.monitorId);
      assert.equal(after.frame.leaseEpoch, before.leaseEpoch);
      assert.equal(after.frame.dpi, before.dpi);
      assert.notEqual(after.frame.frameId, before.frameId);
      assert.notEqual(after.screenshotAttachmentId, approval.preview.screenshotAttachmentId);
      await checkImage(approval.linkage.sessionId, after);
    } else {
      assert.equal(after.afterImage, expected === "refused" ? "not_applicable" : "missing");
      assert.equal(after.screenshotAttachmentId, undefined);
    }
  }
  console.log("Notepad approval replay and attachment proof passed (" + expected + ").");
}

try {
  await verify();
} catch (error) {
  // Avoid printing operator records, attachment contents, or bearer credentials.
  console.error(error instanceof Error ? error.message : "Desktop proof failed.");
  process.exitCode = 1;
}
