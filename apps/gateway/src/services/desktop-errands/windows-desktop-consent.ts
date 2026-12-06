import { createHmac, timingSafeEqual } from "node:crypto";
import { createConnection } from "node:net";
import type { DesktopErrandHostPort } from "./desktop-errand-service.js";

const LAUNCH_ENV = "GOATCITADEL_WINDOWS_ERRAND_BRIDGE";
const GUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const MAX_REPLY = 512;

/** Only the native launcher provisions this value. The bridge exposes no HTTP endpoint. */
export function takeWindowsDesktopErrandHost(): DesktopErrandHostPort | undefined {
  const bootstrap = process.env[LAUNCH_ENV];
  delete process.env[LAUNCH_ENV];
  if (process.platform !== "win32" || process.env.GOATCITADEL_DESKTOP_HOST !== "1" || !bootstrap) return;
  const [id, encodedKey, ...extra] = bootstrap.split(":");
  if (!id || !/^[0-9a-f]{32}$/u.test(id) || !encodedKey || !/^[0-9a-f]{64}$/u.test(encodedKey) || extra.length) return;
  return createWindowsDesktopErrandHost(
    "\\\\.\\pipe\\GoatCitadel.DesktopConsent.1." + id,
    Buffer.from(encodedKey, "hex"),
  );
}

export function createWindowsDesktopErrandHost(pipe: string, key: Buffer): DesktopErrandHostPort {
  return {
    async requestConsent(scope, stopping) {
      const signal = AbortSignal.any([stopping, AbortSignal.timeout(65_000)]);
      signal.throwIfAborted();
      const socket = createConnection(pipe);
      const close = () => socket.destroy();
      socket.on("error", close);
      signal.addEventListener("abort", close, { once: true });
      try {
        let bytes = Buffer.alloc(0);
        let nonce: Buffer | undefined;
        for await (const chunk of socket) {
          if (!Buffer.isBuffer(chunk) || bytes.length + chunk.length > MAX_REPLY) return;
          bytes = Buffer.concat([bytes, chunk]);
          if (!nonce && bytes.length >= 32) {
            if (bytes.length !== 32) return;
            nonce = bytes;
            socket.write(proof(key, nonce, 0));
            bytes = Buffer.alloc(0);
            continue;
          }
          if (!nonce || bytes.length < 34) continue;
          if (!timingSafeEqual(bytes.subarray(0, 32), proof(key, nonce, 1))) return;
          const length = bytes.readUInt16BE(32);
          if (length === 0 || length > MAX_REPLY - 34 || bytes.length > 34 + length) return;
          if (bytes.length < 34 + length) continue;
          try {
            const ticket = parseTicket(bytes.subarray(34));
            if (ticket && !signal.aborted) return { scope: { ...scope }, ticket };
            return;
          } finally {
            bytes.fill(0);
          }
        }
      } catch {
        // A closed, cancelled or unauthenticated bridge cannot authorize input.
        return;
      } finally {
        signal.removeEventListener("abort", close);
        close();
      }
    },
  };
}

function proof(key: Buffer, nonce: Buffer, direction: number): Buffer {
  return createHmac("sha256", key).update(nonce).update(Buffer.of(direction)).digest();
}

function parseTicket(bytes: Buffer) {
  const { session, windowsSession, secret } = JSON.parse(bytes.toString("utf8")) as {
    session?: string;
    windowsSession?: number;
    secret?: string;
  };
  if (
    typeof session !== "string" ||
    !GUID.test(session) ||
    typeof windowsSession !== "number" ||
    !Number.isInteger(windowsSession) ||
    windowsSession <= 0 ||
    typeof secret !== "string" ||
    !/^[0-9a-f]{64}$/u.test(secret)
  )
    return;
  return { session, windowsSession, secret: Buffer.from(secret, "hex") };
}
