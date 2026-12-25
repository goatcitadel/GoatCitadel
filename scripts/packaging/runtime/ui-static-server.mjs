#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { pipeline } from "node:stream/promises";

const host = process.env.GOATCITADEL_UI_HOST || "127.0.0.1";
const port = Number(process.env.GOATCITADEL_UI_PORT || 5173);
const distDir = process.env.GOATCITADEL_UI_DIST_DIR
  ? path.resolve(process.env.GOATCITADEL_UI_DIST_DIR)
  : path.resolve(process.cwd(), "mission-control", "dist");
const managedInstanceId = resolveManagedInstanceId(process.env, "mission-control");
const gatewayOrigin = resolveGatewayOrigin(process.env.GOATCITADEL_UI_GATEWAY_ORIGIN);

const contentTypes = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".mp3": "audio/mpeg",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

if (!fs.existsSync(path.join(distDir, "index.html"))) {
  throw new Error(`Mission Control dist directory is missing: ${distDir}`);
}

const server = http.createServer((request, response) => {
  const requestUrl = new URL(request.url || "/", `http://${host}:${port}`);

  if (requestUrl.pathname === "/health") {
    return sendJson(response, 200, {
      status: "ok",
      service: "mission-control",
      ...(managedInstanceId ? { managedInstanceId, managedProcessId: process.pid } : {}),
    });
  }

  const decodedPathname = decodeRequestPathname(requestUrl.pathname);
  if (!decodedPathname) {
    return sendJson(response, 400, { error: "Bad request" });
  }

  const requestedPath = requestUrl.pathname === "/"
    ? path.join(distDir, "index.html")
    : path.resolve(distDir, `.${decodedPathname}`);

  const safeRoot = `${distDir}${path.sep}`;
  if (!requestedPath.startsWith(safeRoot) && requestedPath !== path.join(distDir, "index.html")) {
    return sendJson(response, 403, { error: "Forbidden" });
  }

  const finalPath = resolveStaticPath(requestedPath);
  if (!finalPath) {
    return sendJson(response, 404, { error: "Not found" });
  }
  const extension = path.extname(finalPath).toLowerCase();
  if (extension === ".html" && gatewayOrigin) {
    const html = fs.readFileSync(finalPath, "utf8");
    response.writeHead(200, { "Content-Type": contentTypes[extension], "Cache-Control": "no-store" });
    response.end(html.replace(/<head(?:\s[^>]*)?>/iu, (head) =>
      `${head}<meta name="goatcitadel-gateway-origin" content="${gatewayOrigin}">`));
    return;
  }
  response.writeHead(200, {
    "Content-Type": contentTypes[extension] || "application/octet-stream",
    "Cache-Control": resolveCacheControl(finalPath, requestUrl),
  });
  void streamFile(response, finalPath);
});

server.listen(port, host, () => {
  const address = server.address();
  const listeningPort = address && typeof address !== "string" ? address.port : port;
  process.stdout.write(`[goatcitadel] Mission Control static server listening on http://${host}:${listeningPort}\n`);
});

function resolveManagedInstanceId(env, expectedService) {
  const instanceId = env.GOATCITADEL_MANAGED_INSTANCE_ID?.trim();
  if (
    env.GOATCITADEL_MANAGED_SERVICE !== expectedService ||
    !instanceId ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u.test(instanceId)
  ) {
    return undefined;
  }
  return instanceId;
}

function resolveGatewayOrigin(value) {
  if (!value) return undefined;
  const parsed = new URL(value);
  if (parsed.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)
    || parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== "/") {
    throw new Error("Packaged Mission Control requires a loopback Gateway origin.");
  }
  return parsed.origin;
}

function resolveStaticPath(candidatePath) {
  if (fs.existsSync(candidatePath) && fs.statSync(candidatePath).isFile()) {
    return candidatePath;
  }
  if (path.extname(candidatePath)) {
    return null;
  }
  return path.join(distDir, "index.html");
}

function resolveCacheControl(finalPath, requestUrl) {
  const pathname = requestUrl.pathname.toLowerCase();
  // Unhashed root files must revalidate; only content-hashed assets are immutable.
  if (
    finalPath.endsWith(".html") ||
    pathname.endsWith("/sw.js") ||
    pathname.endsWith("/manifest.webmanifest") ||
    pathname.endsWith("/theme-boot.js") ||
    pathname.endsWith("/voice-capture-worklet.js")
  ) {
    return "no-store, max-age=0, must-revalidate";
  }
  return "public, max-age=31536000, immutable";
}

function sendJson(response, statusCode, payload) {
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store, max-age=0, must-revalidate",
  });
  response.end(JSON.stringify(payload));
}

function decodeRequestPathname(pathname) {
  try {
    return decodeURIComponent(pathname);
  } catch (error) {
    if (error instanceof URIError) {
      return null;
    }
    throw error;
  }
}

async function streamFile(response, finalPath) {
  try {
    await pipeline(fs.createReadStream(finalPath), response);
  } catch (error) {
    if (response.destroyed) {
      return;
    }
    if (!response.headersSent) {
      sendJson(response, 500, { error: "Static file stream failed" });
      return;
    }
    response.destroy(error instanceof Error ? error : undefined);
  }
}
