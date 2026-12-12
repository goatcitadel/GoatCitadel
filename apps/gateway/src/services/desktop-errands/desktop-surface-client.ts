import type { DesktopEvidenceCapture } from "../browser-errands/errand-desktop-action.js";
import { createConnection, type Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { ComputerAction, ErrandActionDecision } from "@goatcitadel/policy-engine";
import { desktopInputKey } from "./desktop-action-classifier.js";

const DESKTOP_SURFACE_CLOSED_MESSAGE = "The desktop surface has closed.";
const MAX_REPLY_BYTES = 8192;
const MAX_PNG_BYTES = 4 * 1024 * 1024;
const GUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
const PNG_HEADER = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

export interface DesktopNativeReply {
  status: string;
  frameId?: string;
  monitorId?: string;
  width?: number;
  height?: number;
  dpi?: number;
  leaseEpoch?: number;
  png?: Buffer;
  inspectionId?: string;
  binding?: string;
  role?: string;
  app?: string;
  effect?: string;
  processId?: number;
  elevated?: boolean;
  isPassword?: boolean;
}

export interface DesktopNativePort {
  request(operation: string, payload?: Record<string, unknown>): Promise<DesktopNativeReply>;
  close(): void;
}

/** Obtained from the trusted native host after local consent. Never decoded from tool arguments. */
export interface DesktopHostTicket {
  session: string;
  windowsSession: number;
  secret: Buffer;
}

export async function connectDesktopErrand(
  ticket: DesktopHostTicket,
  stopping: AbortSignal,
): Promise<DesktopNativePort> {
  const { session, windowsSession, secret } = ticket;
  try {
    stopping.throwIfAborted();
    if (
      !GUID.test(session) ||
      !Number.isInteger(windowsSession) ||
      windowsSession <= 0 ||
      windowsSession > 0xffffffff ||
      secret.byteLength !== 32
    )
      throw new Error("Invalid native desktop consent.");
    const pipe = createConnection(
      "\\\\.\\pipe\\GoatCitadel.DesktopErrand.1." + `${windowsSession}.${session.replaceAll("-", "").toLowerCase()}`,
    );
    const port = openDesktopPipe(pipe, session, stopping);
    try {
      const hello = await port.request("hello", { secret: secret.toString("base64") });
      if (hello.status !== "active") throw new Error("The native desktop host did not accept consent.");
      return port;
    } catch (error) {
      port.close();
      throw error;
    }
  } finally {
    secret.fill(0);
  }
}

function openDesktopPipe(pipe: Socket, session: string, stopping: AbortSignal): DesktopNativePort {
  const stream = pipe.iterator({ destroyOnReturn: true });
  let buffer: Buffer = Buffer.alloc(0);
  let sequence = 0;
  let busy = false;
  const close = () => {
    buffer.fill(0);
    pipe.destroy();
  };
  // The iterator owns read errors, including a disconnect before the first read.
  pipe.on("error", close);
  pipe.once("close", () => stopping.removeEventListener("abort", close));
  stopping.addEventListener("abort", close, { once: true });
  if (stopping.aborted) close();

  async function read(length: number): Promise<Buffer> {
    const output = Buffer.alloc(length);
    for (let offset = 0; offset < length; ) {
      if (!buffer.length) {
        const next = await stream.next();
        if (next.done || !Buffer.isBuffer(next.value)) throw new Error("The native desktop pipe closed.");
        buffer = next.value;
      }
      const count = Math.min(buffer.length, length - offset);
      buffer.copy(output, offset, 0, count);
      buffer.fill(0, 0, count);
      buffer = buffer.subarray(count);
      offset += count;
    }
    return output;
  }

  return {
    close,
    async request(operation, payload) {
      if (busy || pipe.destroyed) throw new Error("The native desktop pipe is unavailable.");
      busy = true;
      const deadline = setTimeout(close, 12_000);
      let message: Buffer | undefined;
      let encoded: Buffer | undefined;
      try {
        const counter = operation === "hello" ? 0 : ++sequence;
        encoded = Buffer.from(JSON.stringify({ ...payload, session, sequence: counter, operation }));
        if (encoded.length > MAX_REPLY_BYTES) throw new Error("Native desktop request is too large.");
        message = Buffer.alloc(4 + encoded.length);
        message.writeUInt32LE(encoded.length);
        encoded.copy(message, 4);
        await new Promise<void>((resolve, reject) =>
          pipe.write(message!, (error) => (error ? reject(error) : resolve())),
        );
        const length = (await read(4)).readUInt32LE();
        if (length < 1 || length > MAX_REPLY_BYTES) throw new Error("Invalid native desktop reply length.");
        const json = await read(length);
        let value: DesktopNativeReply & { pngBytes?: number };
        try {
          value = JSON.parse(json.toString("utf8"));
        } finally {
          json.fill(0);
        }
        if (!value || typeof value.status !== "string") throw new Error("Invalid native desktop reply.");
        if (value.status === "captured") {
          if (
            operation !== "capture" ||
            !Number.isInteger(value.pngBytes) ||
            value.pngBytes! < 33 ||
            value.pngBytes! > MAX_PNG_BYTES
          )
            throw new Error("Invalid native desktop PNG length.");
          return { ...value, png: await read(value.pngBytes!) };
        }
        if (value.pngBytes) throw new Error("Unexpected body on native desktop reply.");
        return value;
      } catch (error) {
        close();
        throw error;
      } finally {
        clearTimeout(deadline);
        message?.fill(0);
        encoded?.fill(0);
        busy = false;
      }
    },
  };
}

type Frame = {
  id: string;
  monitorId: string;
  width: number;
  height: number;
  dpi: number;
  leaseEpoch: number;
  png: Buffer;
};

function requiresHandBack(status: string): boolean {
  return status === "protected_surface" || status === "human_has_control";
}

async function waitUnlessCancelled(ms: number, signal: AbortSignal): Promise<boolean> {
  try {
    await delay(ms, undefined, { signal });
    return !signal.aborted;
  } catch (error) {
    if (signal.aborted && error instanceof Error && error.name === "AbortError") return false;
    throw error;
  }
}

async function waitForLocalControl(port: DesktopNativePort, signal: AbortSignal): Promise<boolean> {
  while (!signal.aborted) {
    const { status } = await port.request("status");
    if (signal.aborted) return false;
    if (status === "active") return true;
    if (!requiresHandBack(status) || !(await waitUnlessCancelled(500, signal))) return false;
  }
  return false;
}

async function captureModelFrame(port: DesktopNativePort, signal: AbortSignal, retained?: Frame): Promise<Frame> {
  for (;;) {
    signal.throwIfAborted();
    const reply = await port.request("capture", retained && { frameId: retained.id });
    signal.throwIfAborted();
    if (reply.status === "unchanged") {
      if (
        !retained ||
        reply.frameId !== retained.id ||
        reply.monitorId !== retained.monitorId ||
        reply.width !== retained.width ||
        reply.height !== retained.height ||
        reply.dpi !== retained.dpi ||
        reply.leaseEpoch !== retained.leaseEpoch ||
        reply.png !== undefined
      )
        throw new Error("The native desktop returned an invalid retained frame.");
      return retained;
    }
    if (!requiresHandBack(reply.status)) {
      const frame = parseFrame(reply);
      if (frame.id === retained?.id) throw new Error("The native desktop reused a frame ID for new pixels.");
      return frame;
    }
    retained = undefined;
    if (!(await waitForLocalControl(port, signal))) throw new Error("The desktop handover ended.");
  }
}

function parseFrame(reply: DesktopNativeReply): Frame {
  const { frameId, monitorId, width, height, dpi, leaseEpoch, png } = reply;
  if (
    reply.status !== "captured" ||
    typeof frameId !== "string" ||
    !GUID.test(frameId) ||
    typeof monitorId !== "string" ||
    !GUID.test(monitorId) ||
    typeof width !== "number" ||
    typeof height !== "number" ||
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < 1 ||
    height < 1 ||
    width > 1280 ||
    height > 1280 ||
    typeof dpi !== "number" ||
    !Number.isInteger(dpi) ||
    dpi < 1 ||
    dpi > 1000 ||
    typeof leaseEpoch !== "number" ||
    !Number.isSafeInteger(leaseEpoch) ||
    leaseEpoch < 0 ||
    !Buffer.isBuffer(png) ||
    png.length < 33 ||
    png.length > MAX_PNG_BYTES ||
    !png.subarray(0, PNG_HEADER.length).equals(PNG_HEADER) ||
    png.readUInt32BE(16) !== width ||
    png.readUInt32BE(20) !== height
  )
    throw new Error("The desktop host did not provide a valid frame.");
  return { id: frameId, monitorId, width, height, dpi, leaseEpoch, png };
}

function encodeAction(action: ComputerAction): Record<string, unknown> {
  switch (action.type) {
    case "click":
      return { kind: action.type, x: action.x, y: action.y, button: action.button };
    case "double_click":
    case "move":
      return { kind: action.type, x: action.x, y: action.y };
    case "scroll":
      if (action.scrollX !== 0) throw new Error("The native desktop supports vertical scrolling only.");
      return { kind: action.type, x: action.x, y: action.y, wheel: action.scrollY };
    case "type":
      return { kind: action.type, text: action.text };
    case "keypress": {
      const key = desktopInputKey(action.keys);
      if (key) return { kind: action.type, key };
      break;
    }
  }
  throw new Error("This input is unavailable on the desktop.");
}

export class DesktopSurfaceClient {
  readonly geometry;
  private modelFrameId?: string;
  private frame: Frame | undefined;
  private inspected: { frame: Frame; id: string; action: ComputerAction } | undefined;
  private nativeHandover = false;
  private closed = false;
  private readonly closeController = new AbortController();
  private readonly signal: AbortSignal;

  private constructor(
    private readonly port: DesktopNativePort,
    first: Frame,
    signal: AbortSignal,
  ) {
    this.signal = AbortSignal.any([signal, this.closeController.signal]);
    this.frame = first;
    this.geometry = { width: first.width, height: first.height, dpi: first.dpi, monitorId: first.monitorId };
  }

  static async open(
    port: DesktopNativePort,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<DesktopSurfaceClient> {
    try {
      return new DesktopSurfaceClient(port, await captureModelFrame(port, signal), signal);
    } catch (error) {
      port.close();
      throw error;
    }
  }

  async captureObservation(): Promise<{ id: string; png?: Buffer }> {
    this.assertOpen();
    const previous = this.frame;
    const needsDelivery = previous && previous.id !== this.modelFrameId;
    const frame = needsDelivery ? previous : await this.capture(true);
    this.assertOpen();
    const alreadyDelivered = frame === previous && frame.id === this.modelFrameId;
    this.modelFrameId = frame.id;
    return alreadyDelivered ? { id: frame.id } : { id: frame.id, png: frame.png };
  }

  async captureForPeople(): Promise<Buffer> {
    // A before screenshot is evidence of the inspected frame. Taking another invalidates inspection in Windows.
    return (await this.captureEvidence()).png;
  }

  async captureEvidence(): Promise<DesktopEvidenceCapture> {
    this.assertOpen();
    const { id: frameId, monitorId, leaseEpoch, dpi, png } = this.frame ?? (await this.capture());
    this.assertOpen();
    return { frame: { frameId, monitorId, leaseEpoch, dpi }, png };
  }

  async inspect(action: ComputerAction, frameId: string): Promise<DesktopNativeReply> {
    this.inspected = undefined;
    const frame = this.frame;
    if (!frame || this.signal.aborted || frame.id !== frameId || this.modelFrameId !== frameId)
      return { status: "unavailable" };
    const inspectedAction = structuredClone(action);
    const result = await this.port.request("inspect", { frameId, action: encodeAction(inspectedAction) });
    if (this.signal.aborted || this.frame !== frame) return { status: "unavailable" };
    this.nativeHandover = requiresHandBack(result.status);
    if (this.nativeHandover) this.frame = undefined;
    if (
      result.status === "inspected" &&
      result.inspectionId &&
      GUID.test(result.inspectionId) &&
      result.binding &&
      GUID.test(result.binding) &&
      result.elevated === false &&
      result.isPassword === false &&
      Number.isInteger(result.processId) &&
      result.processId! > 0
    ) {
      this.inspected = { frame, id: result.inspectionId, action: inspectedAction };
    }
    return result;
  }

  async runActions(
    actions: ComputerAction[],
    before: (action: ComputerAction, index: number) => Promise<ErrandActionDecision>,
  ) {
    const action = actions[0];
    if (this.signal.aborted || actions.length !== 1 || !action) return { ran: 0, halted: true };
    const decision = await before(action, 0);
    const canDispatch = () =>
      !this.signal.aborted &&
      decision !== "halt" &&
      (typeof decision !== "object" || decision.canDispatch?.() !== false);
    if (!canDispatch()) return { ran: 0, halted: true };
    if (action.type === "wait" && (!(await waitUnlessCancelled(1_000, this.signal)) || !canDispatch())) {
      return { ran: 0, halted: true };
    }
    if (action.type === "wait" || action.type === "screenshot") return { ran: 1, halted: false };
    const inspected = this.inspected;
    this.inspected = undefined;
    if (!inspected || inspected.frame !== this.frame || !isDeepStrictEqual(inspected.action, action))
      return { ran: 0, halted: true, error: "A fresh desktop inspection is required." };

    this.frame = undefined;
    try {
      const result = await this.port.request("input", {
        frameId: inspected.frame.id,
        inspectionId: inspected.id,
        action: encodeAction(action),
      });
      if (result.status === "sent") return { ran: 1, halted: false, dispatch: "sent" as const };
      if (requiresHandBack(result.status))
        return {
          ran: 0,
          halted: true,
          error: "Windows paused input. Continue only after the operator hands back control.",
        };
      if (result.status !== "outcome_unknown")
        return { ran: 0, halted: true, error: "Windows refused the desktop input." };
    } catch {
      // Fall through to the terminal result because a disconnect after the write is ambiguous.
    }
    this.close();
    return {
      ran: 0,
      halted: true,
      dispatch: "unknown" as const,
      error: "The desktop input outcome is unknown. It was not retried.",
    };
  }

  async waitForHandBack(signal: AbortSignal): Promise<"resumed" | "stopped"> {
    this.frame = undefined;
    this.inspected = undefined;
    const handBackSignal = AbortSignal.any([signal, this.signal]);
    if (handBackSignal.aborted) return "stopped";
    let stop!: () => void;
    const stopped = new Promise<"stopped">((resolve) => {
      stop = () => {
        resolve("stopped");
        // A cancelled request may leave an unread reply. Retire the pipe instead of reusing its sequence.
        this.close();
      };
    });
    handBackSignal.addEventListener("abort", stop, { once: true });
    const wait = async (): Promise<"resumed" | "stopped"> => {
      if (!this.nativeHandover && !requiresHandBack((await this.port.request("handover")).status)) return "stopped";
      this.nativeHandover = false;
      return (await waitForLocalControl(this.port, handBackSignal)) ? "resumed" : "stopped";
    };
    try {
      return await Promise.race([stopped, wait()]);
    } catch (error) {
      if (handBackSignal.aborted) return "stopped";
      throw error;
    } finally {
      handBackSignal.removeEventListener("abort", stop);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.closeController.abort(new Error(DESKTOP_SURFACE_CLOSED_MESSAGE));
    this.frame = undefined;
    this.inspected = undefined;
    this.port.close();
  }

  private assertOpen(): void {
    if (this.closed) throw new Error(DESKTOP_SURFACE_CLOSED_MESSAGE);
    this.signal.throwIfAborted();
  }

  private async capture(forModel = false): Promise<Frame> {
    this.assertOpen();
    const retained = this.frame?.id === this.modelFrameId ? this.frame : undefined;
    this.inspected = undefined;
    this.frame = undefined;
    const frame = forModel
      ? await captureModelFrame(this.port, this.signal, retained)
      : parseFrame(await this.port.request("capture"));
    this.assertOpen();
    if (frame.id === this.modelFrameId && frame !== retained) {
      this.close();
      throw new Error("The native desktop recycled an invalidated frame ID.");
    }
    const { width, height, dpi, monitorId } = this.geometry;
    if (frame.width !== width || frame.height !== height || frame.dpi !== dpi || frame.monitorId !== monitorId) {
      this.close();
      throw new Error("Desktop geometry changed. Start a new errand.");
    }
    this.frame = frame;
    return frame;
  }
}
