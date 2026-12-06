import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { expect, it } from "vitest";
import assert from "node:assert/strict";
import { createWindowsDesktopErrandHost } from "./windows-desktop-consent.js";

const scope = { sessionId: "chat", turnId: "turn", toolRunId: "tool", workspaceId: "work", actorId: "operator" };

it.each(["valid", "wrong host", "declined", "cancelled"] as const)("handles %s local consent", async (scenario) => {
  const id = "goat-errand-test-" + randomUUID();
  const path = process.platform === "win32" ? "\\\\.\\pipe\\" + id : join(tmpdir(), id + ".sock");
  const key = randomBytes(32);
  const nonce = randomBytes(32);
  const secret = randomBytes(32);
  const session = randomUUID();
  const sign = (direction: number, credential = key) =>
    createHmac("sha256", credential).update(nonce).update(Buffer.of(direction)).digest();
  const controller = new AbortController();
  const server = createServer((socket) => {
    socket.write(nonce);
    socket.once("data", (clientProof) => {
      assert.deepEqual(clientProof, sign(0));
      if (scenario === "cancelled") {
        controller.abort();
        return;
      }
      const response = scenario === "declined" ? {} : { session, windowsSession: 1, secret: secret.toString("hex") };
      const data = Buffer.from(JSON.stringify(response));
      const size = Buffer.alloc(2);
      size.writeUInt16BE(data.length);
      socket.write(Buffer.concat([sign(1, scenario === "wrong host" ? randomBytes(32) : key), size, data]));
    });
  });
  try {
    server.listen(path);
    await once(server, "listening");
    const result = await createWindowsDesktopErrandHost(path, key).requestConsent(scope, controller.signal);
    if (scenario === "valid") expect(result).toEqual({ scope, ticket: { session, windowsSession: 1, secret } });
    else expect(result).toBeUndefined();
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
