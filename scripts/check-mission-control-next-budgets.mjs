import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distRoot = path.join(repoRoot, "apps", "mission-control-next", "dist");
const assetsRoot = path.join(distRoot, "assets");
const monacoRoot = path.join(distRoot, "vendor", "monaco", "vs");

const budgets = {
  initialCssBytes: 100 * 1024,
  initialJsBytes: 450 * 1024,
  cockpitStartupJsBytes: 1_200_000,
  lazyJsBytes: 900 * 1024,
};

function fail(message) {
  console.error(`[perf-check:next] ${message}`);
  process.exit(1);
}

function readIndexHtml() {
  const indexHtmlPath = path.join(distRoot, "index.html");
  if (!fs.existsSync(indexHtmlPath)) {
    fail("Mission Control Next dist output is missing index.html. Run the build first.");
  }
  return fs.readFileSync(indexHtmlPath, "utf8");
}

function listAssetFiles() {
  if (!fs.existsSync(assetsRoot)) {
    fail("Mission Control Next dist assets are missing. Run the build first.");
  }
  return fs.readdirSync(assetsRoot);
}

function extractAssetPaths(indexHtml, pattern) {
  return [...indexHtml.matchAll(pattern)].map((match) => match[1]);
}

function normalizeAssetName(assetPath) {
  return assetPath.replace(/^\/+/, "").replace(/^assets\//, "");
}

function requireMatchingAsset(assetFiles, label, matcher) {
  const match = assetFiles.find((name) => matcher.test(name));
  if (!match) {
    fail(`Expected ${label} asset was not produced.`);
  }
  return match;
}

function cockpitStartupAssets() {
  const manifestPath = path.join(distRoot, ".vite", "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    fail("Mission Control Next dist output is missing its Vite manifest. Run the build first.");
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const cockpitEntry = manifest["index.html"]?.dynamicImports?.find((key) => manifest[key]?.name === "cockpit-entry");
  if (!cockpitEntry) fail("Expected the page entry to load Cockpit in the Vite manifest.");
  const pending = ["index.html", cockpitEntry];
  const files = new Set();
  while (pending.length > 0) {
    const key = pending.pop();
    const chunk = manifest[key];
    if (!chunk?.file?.endsWith(".js") || !fs.existsSync(path.join(distRoot, chunk.file))) {
      fail(`Expected Cockpit startup chunk ${key} from the Vite manifest.`);
    }
    if (files.has(chunk.file)) continue;
    files.add(chunk.file);
    // Static imports include the runtime and shared vendors. Deferred routes have their own per-chunk budget.
    pending.push(...(chunk.imports ?? []));
  }
  return [...files];
}

const indexHtml = readIndexHtml();
const assetFiles = listAssetFiles();

// The bundle entry is the one module script. A classic script is allowed only from this explicit pre-paint list: it
// must be a root-level public file (never a bundle chunk) and stay within its own hard cap.
const PRE_PAINT_SCRIPTS = new Map([["theme-boot.js", 1024]]);
const scriptAssets = extractAssetPaths(indexHtml, /<script[^>]+type="module"[^>]+src="([^"]+)"/g).map(normalizeAssetName);
const classicScripts = [...indexHtml.matchAll(/<script(?![^>]*type="module")[^>]*src="([^"]+)"/g)].map((match) => match[1]);
for (const scriptPath of classicScripts) {
  const name = scriptPath.replace(/^\/+/, "");
  const cap = PRE_PAINT_SCRIPTS.get(name);
  if (cap === undefined || name.includes("/")) {
    fail(`Unexpected classic script ${scriptPath} in index.html; only the listed pre-paint scripts may load before the entry.`);
  }
  const scriptFile = path.join(distRoot, name);
  if (!fs.existsSync(scriptFile)) fail(`Pre-paint script ${name} referenced by index.html was not found.`);
  const size = fs.statSync(scriptFile).size;
  if (size > cap) fail(`Pre-paint script ${name} is ${size} bytes; cap is ${cap} bytes.`);
}
const modulePreloads = extractAssetPaths(indexHtml, /<link rel="modulepreload"[^>]+href="([^"]+)"/g).map(normalizeAssetName);
const stylesheetAssets = extractAssetPaths(indexHtml, /<link rel="stylesheet"[^>]+href="([^"]+)"/g).map(normalizeAssetName);
const eagerAssets = new Set([...scriptAssets, ...modulePreloads, ...stylesheetAssets]);

if (scriptAssets.length !== 1) {
  fail(`Expected exactly one entry script in index.html, found ${scriptAssets.length}.`);
}

const entryScript = scriptAssets[0];
const initialJsAssets = new Set([entryScript, ...modulePreloads.filter((asset) => asset.endsWith(".js"))]);
const initialJsSize = [...initialJsAssets].reduce((total, asset) => {
  const file = path.join(assetsRoot, asset);
  if (!fs.existsSync(file)) {
    fail(`Initial JS asset ${asset} referenced by index.html was not found.`);
  }
  return total + fs.statSync(file).size;
}, 0);
if (initialJsSize > budgets.initialJsBytes) {
  fail(
    `Initial shell JS is ${initialJsSize} bytes; budget is ${budgets.initialJsBytes} bytes (${[...initialJsAssets].join(", ")}).`,
  );
}

const cockpitStartupFiles = cockpitStartupAssets();
const cockpitStartupSize = cockpitStartupFiles.reduce(
  (sum, file) => sum + fs.statSync(path.join(distRoot, file)).size,
  0,
);
const cockpitStartupBudget = `Cockpit startup JS: ${cockpitStartupSize} bytes / ${budgets.cockpitStartupJsBytes} bytes (${cockpitStartupFiles.map(normalizeAssetName).join(", ")})`;
if (cockpitStartupSize > budgets.cockpitStartupJsBytes) {
  fail(`${cockpitStartupBudget}; budget exceeded.`);
}

const initialCssSize = stylesheetAssets.reduce((sum, assetName) => {
  const assetPath = path.join(assetsRoot, assetName);
  if (!fs.existsSync(assetPath)) {
    fail(`Stylesheet ${assetName} referenced by index.html was not found.`);
  }
  return sum + fs.statSync(assetPath).size;
}, 0);
if (stylesheetAssets.some((assetName) => assetName.includes("webawesome"))) {
  fail("Mission Control Next must not eagerly load the unused WebAwesome stylesheet.");
}
if (initialCssSize > budgets.initialCssBytes) {
  fail(`Initial shell CSS is ${initialCssSize} bytes; budget is ${budgets.initialCssBytes} bytes.`);
}

requireMatchingAsset(assetFiles, "threaded surface route chunk", /^ThreadedSurface.*\.js$/);
const nativeRouteChunk = requireMatchingAsset(assetFiles, "native route chunk", /^NativeRoutePages-.*\.js$/);
// native-routes.css is shared by the native route pages and primitives, so Rollup names its chunk after the source
// file (native-routes-*) rather than NativeRoutePages-*. Either way it must ship lazily with the native route chunk.
const nativeRouteStylesheet = requireMatchingAsset(
  assetFiles,
  "native route stylesheet",
  /^(?:NativeRoutePages|native-routes)-.*\.css$/,
);

// The files Vite preloads for one lazy import: `import("./<chunk>"),__vite__mapDeps([indices])` indexes the loader's
// `m.f=[...]` file list. Per-import, so a stylesheet another lazy import needs does not count for this chunk.
function lazyImportDependencies(source, chunkName) {
  const fileList = source.match(/m\.f=(\[[^\]]*\])/);
  const escaped = chunkName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const call = source.match(new RegExp(`import\\("\\./${escaped}"\\),__vite__mapDeps\\((\\[[^\\]]*\\])\\)`));
  if (!fileList || !call) return [];
  const files = JSON.parse(fileList[1]);
  return JSON.parse(call[1]).map((index) => files[index]);
}

const nativeRouteLoaders = assetFiles.filter((name) => {
  if (!name.endsWith(".js")) return false;
  const source = fs.readFileSync(path.join(assetsRoot, name), "utf8");
  return lazyImportDependencies(source, nativeRouteChunk).includes(`assets/${nativeRouteStylesheet}`);
});
if (nativeRouteLoaders.length === 0) {
  fail(`Native route stylesheet ${nativeRouteStylesheet} is not loaded with ${nativeRouteChunk}.`);
}
if (indexHtml.includes(nativeRouteStylesheet)) {
  fail(`index.html eagerly references the native route stylesheet ${nativeRouteStylesheet}.`);
}
requireMatchingAsset(assetFiles, "threaded surface stylesheet", /^ThreadedSurfaceRoute-.*\.css$/);
requireMatchingAsset(assetFiles, "prompt packs chunk", /^PromptPacksWorkbenchPage-.*\.js$/);

if (assetFiles.some((name) => /^styles-.*\.css$/.test(name))) {
  fail("Mission Control Next is still emitting the legacy aggregate stylesheet chunk.");
}

if (!fs.existsSync(path.join(monacoRoot, "editor", "editor.main.js"))) {
  fail("Expected Monaco AMD editor assets were not copied into dist/vendor/monaco/vs.");
}

if (indexHtml.includes("ThreadedSurface") || indexHtml.includes("NativeRoutePages-")) {
  fail("index.html eagerly references lazy route chunks.");
}
if (indexHtml.includes("PromptPacksWorkbenchPage-")) {
  fail("index.html eagerly references the prompt packs chunk.");
}
if (indexHtml.includes("/vendor/monaco/vs/")) {
  fail("index.html eagerly references Monaco AMD assets.");
}
if (assetFiles.some((name) => name.startsWith("vendor-monaco-"))) {
  fail("Bundled Monaco vendor chunks are still present in dist/assets.");
}

const jsAssets = assetFiles.filter((name) => name.endsWith(".js"));
const lazyJsAssets = jsAssets.filter((name) => !eagerAssets.has(name));
const oversizedLazyAsset = lazyJsAssets.find((name) => fs.statSync(path.join(assetsRoot, name)).size > budgets.lazyJsBytes);
if (oversizedLazyAsset) {
  const size = fs.statSync(path.join(assetsRoot, oversizedLazyAsset)).size;
  fail(`Lazy chunk ${oversizedLazyAsset} is ${size} bytes; budget is ${budgets.lazyJsBytes} bytes.`);
}

console.log("[perf-check:next] Mission Control Next budgets passed.");
console.log(`[perf-check:next] initial JS: ${initialJsSize} bytes (${[...initialJsAssets].join(", ")})`);
console.log(`[perf-check:next] ${cockpitStartupBudget}`);
console.log(`[perf-check:next] initial CSS: ${initialCssSize} bytes (${stylesheetAssets.join(", ")})`);
console.log(`[perf-check:next] lazy JS chunks checked: ${lazyJsAssets.length}`);
