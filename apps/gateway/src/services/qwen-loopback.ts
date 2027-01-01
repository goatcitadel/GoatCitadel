import { once } from "node:events";
import { createServer, request } from "node:http";
import { createServer as createSocket } from "node:net";

// Slot management is privileged. The model listens on a private loopback port
// with a fresh key. Only exact inference paths pass through the configured port.
const reads = new Set(["/health", "/v1/health", "/models", "/v1/models"]);
const writes = new Set([
  "/v1/chat/completions",
  "/v1/completions",
  "/v1/responses",
  "/chat/completions",
  "/completion",
  "/tokenize",
  "/detokenize",
  "/apply-template",
]);
const host = "127.0.0.1";

export async function reserveBackendPort(signal?: AbortSignal) {
  const socket = createSocket();
  signal?.throwIfAborted();
  socket.listen(0, host);
  try {
    await once(socket, "listening", { signal });
    const addr = socket.address();
    if (!addr || typeof addr === "string") throw new Error("No local Qwen port");
    return addr.port;
  } finally {
    await new Promise<void>((resolve) => socket.close(() => resolve()));
  }
}

export async function qwenBridge(port: number, backend: number, key: string, signal?: AbortSignal) {
  let ready = false;
  const server = createServer((req, res) => {
    const route = req.url ?? "";
    if (!ready) {
      res.writeHead(503).end();
      return;
    }
    if (
      req.headers.host !== host + ":" + port ||
      (req.headers.origin && req.headers.origin !== "http://" + host + ":" + port) ||
      !(req.method === "GET" ? reads.has(route) : req.method === "POST" && writes.has(route))
    ) {
      res.writeHead(404).end();
      return;
    }
    const upstream = request(
      {
        hostname: host,
        port: backend,
        path: route,
        method: req.method,
        headers: { "content-type": "application/json", authorization: "Bearer " + key },
        timeout: 300_000,
      },
      (reply) => {
        res.writeHead(reply.statusCode ?? 502, {
          "content-type": reply.headers["content-type"] ?? "application/json",
          "cache-control": "no-store",
        });
        reply.on("error", () => res.destroy());
        reply.pipe(res);
      },
    );
    upstream.on("timeout", () => upstream.destroy());
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502).end();
      else res.destroy();
    });
    req.on("error", () => upstream.destroy());
    res.on("close", () => upstream.destroy());
    req.pipe(upstream);
  });
  signal?.throwIfAborted();
  server.listen(port, host);
  try {
    await once(server, "listening", { signal });
  } catch (error) {
    server.close();
    throw error;
  }
  return {
    open() {
      ready = true;
    },
    close() {
      ready = false;
      server.close();
      server.closeAllConnections();
    },
  };
}
