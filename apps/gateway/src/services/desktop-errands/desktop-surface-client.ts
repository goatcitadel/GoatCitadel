import { createConnection, type Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { ComputerAction } from "@goatcitadel/policy-engine";

const MAX_REPLY_BYTES = 8192;
const MAX_PNG_BYTES = 4 * 1024 * 1024;
const GUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
const PNG_HEADER = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

export interface DesktopNativeReply {
  status: string;
  frameId?: string;
  width?: number;
  height?: number;
  dpi?: number;
  png?: Buffer;
  inspectionId?: string;
  binding?: string;
  role?: string;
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

type Frame = { id: string; width: number; height: number; dpi: number; png: Buffer };

function parseFrame(reply: DesktopNativeReply): Frame {
  const { frameId, width, height, dpi, png } = reply;
  if (
    reply.status !== "captured" ||
    typeof frameId !== "string" ||
    !GUID.test(frameId) ||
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
    !Buffer.isBuffer(png) ||
    png.length < 33 ||
    png.length > MAX_PNG_BYTES ||
    !png.subarray(0, PNG_HEADER.length).equals(PNG_HEADER) ||
    png.readUInt32BE(16) !== width ||
    png.readUInt32BE(20) !== height
  )
    throw new Error("The desktop host did not provide a valid frame.");
  return { id: frameId, width, height, dpi, png };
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
    case "keypress":
      if (action.keys.length === 1) return { kind: action.type, key: action.keys[0] };
      break;
  }
  throw new Error("This input is unavailable on the desktop.");
}

export class DesktopSurfaceClient {
  readonly geometry;
  private displayed = false;
  private frame: Frame | undefined;
  private inspected: { frame: Frame; id: string; action: ComputerAction } | undefined;
  private closed = false;

  private constructor(
    private readonly port: DesktopNativePort,
    first: Frame,
  ) {
    this.frame = first;
    this.geometry = { width: first.width, height: first.height, dpi: first.dpi, monitorId: null };
  }

  static async open(port: DesktopNativePort): Promise<DesktopSurfaceClient> {
    try {
      return new DesktopSurfaceClient(port, parseFrame(await port.request("capture")));
    } catch (error) {
      port.close();
      throw error;
    }
  }

  async captureForModel(): Promise<Buffer> {
    if (!this.displayed && this.frame) {
      this.displayed = true;
      return this.frame.png;
    }
    return (await this.capture()).png;
  }

  async captureForPeople(): Promise<Buffer> {
    // A before screenshot is evidence of the inspected frame. Taking another invalidates inspection in Windows.
    return (this.frame ?? (await this.capture())).png;
  }

  async inspect(action: ComputerAction): Promise<DesktopNativeReply> {
    this.inspected = undefined;
    const frame = this.frame;
    if (!frame || this.closed) throw new Error("A fresh desktop frame is required.");
    const result = await this.port.request("inspect", { frameId: frame.id, action: encodeAction(action) });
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
      this.inspected = { frame, id: result.inspectionId, action: structuredClone(action) };
    }
    return result;
  }

  async runActions(
    actions: ComputerAction[],
    before: (action: ComputerAction, index: number) => Promise<"proceed" | "halt">,
  ) {
    const action = actions[0];
    if (this.closed || actions.length !== 1 || !action || (await before(action, 0)) === "halt")
      return { ran: 0, halted: true };
    if (action.type === "wait") await delay(1_000);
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
      if (result.status === "sent") return { ran: 1, halted: false };
      if (result.status !== "outcome_unknown")
        return { ran: 0, halted: true, error: "Windows refused the desktop input." };
    } catch {
      // Fall through to the terminal result because a disconnect after the write is ambiguous.
    }
    this.close();
    return { ran: 0, halted: true, error: "The desktop input outcome is unknown. It was not retried." };
  }

  async waitForHandBack(signal: AbortSignal): Promise<"resumed" | "stopped"> {
    this.frame = undefined;
    this.inspected = undefined;
    if (this.closed || signal.aborted) return "stopped";
    const handover = await this.port.request("handover");
    if (handover.status !== "human_has_control") return "stopped";
    while (!this.closed && !signal.aborted) {
      const status = await this.port.request("status");
      if (status.status === "active") return "resumed";
      if (status.status !== "human_has_control") break;
      await delay(500, undefined, { signal });
    }
    return "stopped";
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.frame = undefined;
    this.inspected = undefined;
    this.port.close();
  }

  private async capture(): Promise<Frame> {
    this.inspected = undefined;
    this.frame = undefined;
    if (this.closed) throw new Error("The desktop surface has closed.");
    const frame = parseFrame(await this.port.request("capture"));
    const { width, height, dpi } = this.geometry;
    if (frame.width !== width || frame.height !== height || frame.dpi !== dpi) {
      this.close();
      throw new Error("Desktop geometry changed. Start a new errand.");
    }
    this.frame = frame;
    return frame;
  }
}
