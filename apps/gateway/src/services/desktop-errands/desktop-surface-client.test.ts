import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { connectDesktopErrand, DesktopSurfaceClient } from "./desktop-surface-client.js";

const frameId = "8b613ebd-e9bf-436d-a25b-b11088e1b815";
const inspectionId = "028fbcf1-2854-41e4-9443-ed71924dfec6";
const binding = "ff8567a7-693b-4bef-bf4b-260098eac56a";
const monitorId = "046b6185-d93c-4267-84bb-05f2ea799825";
const png = Buffer.alloc(33);
Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(png);
png.writeUInt32BE(640, 16);
png.writeUInt32BE(360, 20);

function fixture() {
  const request = vi.fn(async (operation: string) => {
    if (operation === "capture")
      return { status: "captured", frameId, monitorId, width: 640, height: 360, dpi: 144, leaseEpoch: 7, png };
    if (operation === "inspect")
      return {
        status: "inspected",
        inspectionId,
        binding,
        processId: 5,
        role: "button",
        isPassword: false,
        elevated: false,
      };
    return { status: "sent" };
  });
  const close = vi.fn();
  return { request, close };
}

describe("desktop surface client", () => {
  it("waits for local handback without capturing or sending input on the protected desktop", async () => {
    const native = fixture();
    native.request.mockResolvedValueOnce({ status: "protected_surface" }).mockResolvedValueOnce({ status: "active" });
    const surface = await DesktopSurfaceClient.open(native);
    expect(native.request.mock.calls.map(([operation]) => operation)).toEqual(["capture", "status", "capture"]);
    expect(await surface.captureObservation()).toEqual({ id: frameId, png });
    const action = { type: "click", x: 7, y: 9, button: "left" } as const;
    native.request.mockResolvedValueOnce({ status: "protected_surface" }).mockResolvedValueOnce({ status: "active" });
    expect(await surface.inspect(action, frameId)).toMatchObject({ status: "protected_surface" });
    expect(await surface.runActions([action], async () => "proceed")).toMatchObject({ ran: 0 });
    expect(await surface.waitForHandBack(new AbortController().signal)).toBe("resumed");
    expect(native.request.mock.calls.map(([operation]) => operation)).toEqual([
      "capture",
      "status",
      "capture",
      "inspect",
      "status",
    ]);
    surface.close();
  });

  it.skipIf(process.platform !== "win32")("reads length-prefixed JSON and PNG on a Windows named pipe", async () => {
    const session = randomUUID();
    const windowsSession = 1;
    const secret = Buffer.alloc(32, 19);
    const expectedSecret = secret.toString("base64");
    const commands: unknown[] = [];
    let peer: Socket | undefined;
    const server = createServer((socket) => {
      peer = socket;
      let pending = Buffer.alloc(0);
      socket.on("data", (chunk) => {
        pending = Buffer.concat([pending, chunk]);
        if (pending.length < 4 || pending.length < 4 + pending.readUInt32LE()) return;
        const request = JSON.parse(pending.subarray(4).toString("utf8"));
        commands.push(request);
        pending = Buffer.alloc(0);
        const capture = request.operation === "capture";
        const json = Buffer.from(
          JSON.stringify(
            capture
              ? {
                  status: "captured",
                  frameId,
                  monitorId,
                  width: 640,
                  height: 360,
                  dpi: 144,
                  leaseEpoch: 7,
                  pngBytes: png.length,
                }
              : { status: "active" },
          ),
        );
        const header = Buffer.alloc(4);
        header.writeUInt32LE(json.length);
        socket.write(header.subarray(0, 2));
        socket.write(Buffer.concat([header.subarray(2), json, ...(capture ? [png] : [])]));
      });
    });
    server.listen("\\\\.\\pipe\\GoatCitadel.DesktopErrand.1." + `${windowsSession}.${session.replaceAll("-", "")}`);
    await once(server, "listening");
    const controller = new AbortController();
    try {
      const surface = await DesktopSurfaceClient.open(
        await connectDesktopErrand({ session, windowsSession, secret }, controller.signal),
      );
      expect(await surface.captureObservation()).toEqual({ id: frameId, png });
      expect(commands).toEqual([
        { session, sequence: 0, operation: "hello", secret: expectedSecret },
        { session, sequence: 1, operation: "capture" },
      ]);
      expect(secret).toEqual(Buffer.alloc(32));
      surface.close();
    } finally {
      controller.abort();
      peer?.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("uses the displayed frame for approval and dispatches one inspected action", async () => {
    const native = fixture();
    const surface = await DesktopSurfaceClient.open(native);
    const action = { type: "click", x: 7, y: 9, button: "left" } as const;
    await surface.captureObservation();
    await surface.inspect(action, frameId);
    expect(await surface.captureEvidence()).toEqual({ frame: { frameId, monitorId, dpi: 144, leaseEpoch: 7 }, png });
    expect(native.request.mock.calls.filter(([operation]) => operation === "capture")).toHaveLength(1);
    expect(await surface.runActions([action], async () => "proceed")).toMatchObject({ ran: 1, dispatch: "sent" });
    expect(native.request).toHaveBeenCalledWith("input", {
      frameId,
      inspectionId,
      action: { kind: "click", x: 7, y: 9, button: "left" },
    });
    expect(await surface.runActions([action], async () => "proceed")).toMatchObject({ ran: 0, halted: true });
  });

  it.each(["close", "abort"] as const)("halts a desktop wait on %s", async (mode) => {
    const native = fixture();
    const controller = new AbortController();
    const surface = await DesktopSurfaceClient.open(native, controller.signal);
    let review!: () => void;
    const reviewed = new Promise<void>((resolve) => (review = resolve));
    const waiting = surface.runActions([{ type: "wait" }], async () => {
      review();
      return "proceed";
    });
    await reviewed;
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (mode === "close") surface.close();
    else controller.abort();
    await expect(waiting).resolves.toEqual({ ran: 0, halted: true });
    surface.close();
  });

  it("returns stopped when cancellation arrives during hand-back polling", async () => {
    const native = fixture();
    const surface = await DesktopSurfaceClient.open(native);
    const controller = new AbortController();
    let poll!: () => void;
    const polled = new Promise<void>((resolve) => (poll = resolve));
    native.request.mockResolvedValueOnce({ status: "protected_surface" }).mockImplementationOnce(async () => {
      poll();
      return { status: "human_has_control" };
    });
    const handBack = surface.waitForHandBack(controller.signal);
    await polled;
    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort();
    await expect(handBack).resolves.toBe("stopped");
    expect(native.request).toHaveBeenLastCalledWith("status");
    surface.close();
  });

  it.each(["handover", "status"] as const)(
    "returns stopped when Close interrupts a pending %s request",
    async (operation) => {
      const native = fixture();
      const surface = await DesktopSurfaceClient.open(native);
      if (operation === "status") native.request.mockResolvedValueOnce({ status: "protected_surface" });
      let rejectRequest!: (error: Error) => void;
      let requestStarted!: () => void;
      const started = new Promise<void>((resolve) => (requestStarted = resolve));
      native.request.mockImplementationOnce(() => {
        requestStarted();
        return new Promise((_, reject) => (rejectRequest = reject));
      });
      native.close.mockImplementation(() => rejectRequest(new Error("desktop pipe closed")));

      const handBack = surface.waitForHandBack(new AbortController().signal);
      await started;
      expect(native.request).toHaveBeenLastCalledWith(operation);
      surface.close();
      await expect(handBack).resolves.toBe("stopped");
    },
  );

  it.each(["handover", "status"] as const)(
    "aborts a pending %s request even if the port never settles it",
    async (operation) => {
      const native = fixture();
      const surface = await DesktopSurfaceClient.open(native);
      const controller = new AbortController();
      if (operation === "status") native.request.mockResolvedValueOnce({ status: "protected_surface" });
      let start!: () => void;
      const started = new Promise<void>((resolve) => (start = resolve));
      native.request.mockImplementationOnce(() => {
        start();
        return new Promise(() => undefined);
      });

      const handBack = surface.waitForHandBack(controller.signal);
      await started;
      expect(native.request).toHaveBeenLastCalledWith(operation);
      controller.abort();
      await expect(handBack).resolves.toBe("stopped");
      expect(native.close).toHaveBeenCalledOnce();
    },
  );

  it("propagates non-cancellation errors while polling for hand-back", async () => {
    const native = fixture();
    const surface = await DesktopSurfaceClient.open(native);
    native.request
      .mockResolvedValueOnce({ status: "protected_surface" })
      .mockRejectedValueOnce(new Error("pipe failed"));
    await expect(surface.waitForHandBack(new AbortController().signal)).rejects.toThrow("pipe failed");
    surface.close();
  });

  it.each(["original", "mutated"] as const)(
    "binds a pending inspection to the original action (%s)",
    async (candidate) => {
      const native = fixture();
      const surface = await DesktopSurfaceClient.open(native);
      try {
        const action = { type: "click", x: 7, y: 9, button: "left" } as const;
        const callerAction = { ...action, x: 7 };
        await surface.captureObservation();

        let release!: () => void;
        const blocked = new Promise<void>((resolve) => (release = resolve));
        const normalRequest = native.request.getMockImplementation()!;
        native.request.mockImplementationOnce(async (operation) => {
          await blocked;
          return await normalRequest(operation);
        });
        const inspection = surface.inspect(callerAction, frameId);
        expect(native.request).toHaveBeenLastCalledWith("inspect", {
          frameId,
          action: { kind: "click", x: 7, y: 9, button: "left" },
        });
        callerAction.x = 8;
        release();
        await expect(inspection).resolves.toMatchObject({ status: "inspected" });
        const result = await surface.runActions(
          [candidate === "original" ? action : callerAction],
          async () => "proceed",
        );
        if (candidate === "original") {
          expect(result).toMatchObject({ ran: 1, dispatch: "sent" });
          expect(native.request).toHaveBeenLastCalledWith("input", {
            frameId,
            inspectionId,
            action: { kind: "click", x: 7, y: 9, button: "left" },
          });
        } else {
          expect(result).toMatchObject({ ran: 0, halted: true });
          expect(native.request).not.toHaveBeenCalledWith("input", expect.anything());
        }
      } finally {
        surface.close();
      }
    },
  );

  it("withholds inspected input if the action dispatch guard is withdrawn", async () => {
    const native = fixture();
    const surface = await DesktopSurfaceClient.open(native);
    const action = { type: "click", x: 7, y: 9, button: "left" } as const;
    await surface.captureObservation();
    await surface.inspect(action, frameId);
    await expect(surface.runActions([action], async () => ({ canDispatch: () => false }))).resolves.toEqual({
      ran: 0,
      halted: true,
    });
    expect(native.request).not.toHaveBeenCalledWith("input", expect.anything());
    surface.close();
  });

  it("refuses unknown geometry and closes after an ambiguous dispatch without retry", async () => {
    const native = fixture();
    const surface = await DesktopSurfaceClient.open(native);
    const action = { type: "keypress", keys: ["Enter"] } as const;
    await surface.captureObservation();
    await surface.inspect({ ...action, keys: [...action.keys] }, frameId);
    native.request.mockRejectedValueOnce(new Error("connection lost"));
    const response = await surface.runActions([{ ...action, keys: [...action.keys] }], async () => "proceed");
    expect(response).toMatchObject({
      ran: 0,
      halted: true,
      dispatch: "unknown",
      error: expect.stringContaining("unknown"),
    });
    expect(native.close).toHaveBeenCalledTimes(1);
    expect(native.request.mock.calls.filter(([operation]) => operation === "input")).toHaveLength(1);

    const invalid = fixture();
    invalid.request.mockResolvedValueOnce({
      status: "captured",
      frameId,
      monitorId,
      width: 3000,
      height: 360,
      dpi: 144,
      leaseEpoch: 7,
      png,
    });
    await expect(DesktopSurfaceClient.open(invalid)).rejects.toThrow();
  });

  it("accepts metadata only for the delivered frame retained on the same monitor", async () => {
    const native = fixture();
    const surface = await DesktopSurfaceClient.open(native);
    expect(surface.geometry.monitorId).toBe(monitorId);
    expect(await surface.captureObservation()).toEqual({ id: frameId, png });
    const unchanged = { status: "unchanged", frameId, monitorId, width: 640, height: 360, dpi: 144, leaseEpoch: 7 };
    native.request.mockResolvedValueOnce(unchanged);
    expect(await surface.captureObservation()).toEqual({ id: frameId });
    expect(native.request).toHaveBeenLastCalledWith("capture", { frameId });
    expect(await surface.captureForPeople()).toEqual(png);
    native.request.mockResolvedValueOnce({ ...unchanged, leaseEpoch: 8 });
    await expect(surface.captureObservation()).rejects.toThrow();
  });

  it("rejects a previously delivered frame ID returned by fresh evidence capture after input", async () => {
    const native = fixture();
    const surface = await DesktopSurfaceClient.open(native);
    const action = { type: "click", x: 7, y: 9, button: "left" } as const;
    await surface.captureObservation();
    await surface.inspect(action, frameId);
    await expect(surface.runActions([action], async () => "proceed")).resolves.toMatchObject({ dispatch: "sent" });

    await expect(surface.captureEvidence()).rejects.toThrow(/recycled an invalidated frame ID/i);
    expect(native.request).toHaveBeenLastCalledWith("capture");
    expect(native.close).toHaveBeenCalledOnce();
    await expect(surface.captureObservation()).rejects.toThrow(/surface has closed/i);
  });

  it.each(["observation", "evidence"] as const)("does not return %s if closed during capture", async (kind) => {
    const native = fixture();
    const surface = await DesktopSurfaceClient.open(native);
    const action = { type: "click", x: 7, y: 9, button: "left" } as const;
    await surface.captureObservation();
    await surface.inspect(action, frameId);
    await expect(surface.runActions([action], async () => "proceed")).resolves.toMatchObject({ dispatch: "sent" });

    let release!: () => void;
    const pendingCapture = new Promise<void>((resolve) => (release = resolve));
    native.request.mockImplementationOnce(async () => {
      await pendingCapture;
      return {
        status: "captured",
        frameId: randomUUID(),
        monitorId,
        width: 640,
        height: 360,
        dpi: 144,
        leaseEpoch: 7,
        png,
      };
    });
    const capture = kind === "observation" ? surface.captureObservation() : surface.captureEvidence();
    surface.close();
    release();
    await expect(capture).rejects.toThrow(/surface has closed/i);
    await expect(surface.captureEvidence()).rejects.toThrow(/surface has closed/i);
    expect(native.request.mock.calls.filter(([operation]) => operation === "capture")).toHaveLength(2);
  });

  it.each([false, true])("withholds cached frames after the open signal aborts (delivered: %s)", async (delivered) => {
    const native = fixture();
    const controller = new AbortController();
    const surface = await DesktopSurfaceClient.open(native, controller.signal);
    if (delivered) await surface.captureObservation();
    controller.abort();

    await expect(surface.captureObservation()).rejects.toMatchObject({ name: "AbortError" });
    await expect(surface.captureEvidence()).rejects.toMatchObject({ name: "AbortError" });
    await expect(surface.inspect({ type: "move", x: 7, y: 9 }, frameId)).resolves.toEqual({ status: "unavailable" });
    expect(native.request.mock.calls.map(([operation]) => operation)).toEqual(["capture"]);
    surface.close();
  });

  it("refuses an undelivered frame and refuses changed DPI", async () => {
    const native = fixture();
    const surface = await DesktopSurfaceClient.open(native);
    const action = { type: "move", x: 7, y: 9 } as const;
    expect(await surface.inspect(action, frameId)).toMatchObject({ status: "unavailable" });
    await surface.captureObservation();
    expect(await surface.inspect(action, randomUUID())).toMatchObject({ status: "unavailable" });
    expect(native.request.mock.calls.map(([operation]) => operation)).toEqual(["capture"]);
    native.request.mockResolvedValueOnce({
      status: "captured",
      frameId: randomUUID(),
      monitorId,
      width: 640,
      height: 360,
      dpi: 192,
      leaseEpoch: 7,
      png,
    });
    await expect(surface.captureObservation()).rejects.toThrow(/geometry changed/i);
    expect(native.close).toHaveBeenCalledTimes(1);
  });
});
