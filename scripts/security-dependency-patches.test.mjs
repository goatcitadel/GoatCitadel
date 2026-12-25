import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const policyEngineRequire = createRequire(path.join(root, "packages", "policy-engine", "package.json"));
const pptxgenjsPath = policyEngineRequire.resolve("pptxgenjs");
const pptxgenjsRequire = createRequire(pptxgenjsPath);
const imageSizePath = pptxgenjsRequire.resolve("image-size");
const parserDeadlineMs = 2_000;
const probeStartupDeadlineMs = 30_000;
const probeReadyMarker = "probe:ready\n";

test("CycloneDX's Cheerio selector adapter works with patched domutils", () => {
  const cdxRequire = createRequire(realpathSync(path.join(root, "node_modules/@cyclonedx/cdxgen/package.json")));
  const cheerio = cdxRequire("cheerio");
  for (const options of [{}, { xml: true }]) {
    const $ = cheerio.load("<main><ul><li>one</li><li>two</li></ul></main>", options);
    assert.equal($("main").find("li:nth-child(2)").text(), "two");
    assert.equal($("li:first-child").next().text(), "two");
    assert.equal($("main, ul").find("li").length, 2);
    assert.equal($("li").parents("main").length, 1);
  }
});

const malformedPayloads = {
  heif: [
    0x00, 0x00, 0x00, 0x10, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x24, 0x6d, 0x65, 0x74, 0x61, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x08, 0x69, 0x70, 0x72, 0x70, 0x00, 0x00,
    0x00, 0x14, 0x69, 0x70, 0x63, 0x6f, 0x00, 0x00, 0x00, 0x00, 0x69, 0x73, 0x70, 0x65, 0x00, 0x00, 0x00, 0x00, 0x00,
    0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
  ],
  icns: [0x69, 0x63, 0x6e, 0x73, 0x00, 0x00, 0x00, 0x10, 0x69, 0x73, 0x33, 0x32, 0x00, 0x00, 0x00, 0x00],
  jxl: [
    0x00, 0x00, 0x00, 0x0c, 0x4a, 0x58, 0x4c, 0x20, 0x0d, 0x0a, 0x87, 0x0a, 0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79,
    0x70, 0x6a, 0x78, 0x6c, 0x20, 0x00, 0x00, 0x00, 0x00, 0x6a, 0x78, 0x6c, 0x20, 0x00, 0x00, 0x00, 0x00, 0x6a, 0x78,
    0x6c, 0x70,
  ],
};

function runParserProbe(payload) {
  const childSource = `
    const { imageSize } = require(${JSON.stringify(imageSizePath)});
    const payload = Uint8Array.from(${JSON.stringify(payload)});
    process.stdout.write(${JSON.stringify(probeReadyMarker)}, () => {
      try {
        imageSize(payload);
        process.stdout.write("terminated:return");
      } catch {
        process.stdout.write("terminated:throw");
      }
    });
  `;
  const child = spawn(process.execPath, ["-e", childSource], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  return new Promise((resolve, reject) => {
    let stdout = "";
    let stderr = "";
    let parserTimer;
    let timeoutPhase = null;
    const clearTimers = () => {
      clearTimeout(startupTimer);
      if (parserTimer) clearTimeout(parserTimer);
    };
    const terminateForTimeout = (phase) => {
      timeoutPhase = phase;
      child.kill("SIGKILL");
    };
    const startupTimer = setTimeout(() => terminateForTimeout("startup"), probeStartupDeadlineMs);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (!parserTimer && stdout.startsWith(probeReadyMarker)) {
        clearTimeout(startupTimer);
        parserTimer = setTimeout(() => terminateForTimeout("parser"), parserDeadlineMs);
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.once("error", (error) => {
      clearTimers();
      reject(error);
    });
    child.once("close", (status, signal) => {
      clearTimers();
      resolve({ signal, status, stderr, stdout, timeoutPhase });
    });
  });
}

test("the fixed image-size dependency terminates on no-progress parser payloads", async () => {
  for (const [name, payload] of Object.entries(malformedPayloads)) {
    const result = await runParserProbe(payload);

    assert.notEqual(result.timeoutPhase, "startup", `${name} parser probe did not become ready`);
    assert.notEqual(result.timeoutPhase, "parser", `${name} payload blocked the Node.js event loop`);
    assert.equal(result.signal, null, `${name} parser probe exited via ${result.signal}`);
    assert.equal(
      result.status,
      0,
      `${name} payload failed outside the parser contract: ${result.stderr || result.stdout}`,
    );
    assert.match(result.stdout, /^probe:ready\nterminated:(return|throw)$/u);
  }
});

test("the fixed image-size dependency preserves ordinary image detection", () => {
  const { imageSize } = pptxgenjsRequire(imageSizePath);
  const onePixelPng = Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00,
    0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00,
  ]);

  assert.deepEqual(imageSize(onePixelPng), { height: 1, type: "png", width: 1 });
});

test("the resolved dependency is fixed without a Trivy exception or local patch", () => {
  let directory = path.dirname(imageSizePath);
  let imageSizeManifest;
  for (;;) {
    const manifestPath = path.join(directory, "package.json");
    if (existsSync(manifestPath)) {
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      if (manifest.name === "image-size") {
        imageSizeManifest = manifest;
        break;
      }
    }
    const parent = path.dirname(directory);
    assert.notEqual(parent, directory, `No image-size manifest found for ${imageSizePath}`);
    directory = parent;
  }
  assert.equal(imageSizeManifest.version, "2.0.3");

  const packageManifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  assert.equal(packageManifest.pnpm?.overrides?.["pptxgenjs>image-size"], "2.0.3");
  assert.equal(packageManifest.pnpm?.patchedDependencies?.["image-size@1.2.1"], undefined);
  assert.equal(existsSync(path.join(root, ".trivyignore")), false);
  assert.equal(existsSync(path.join(root, "patches", "image-size@1.2.1.patch")), false);
});
