// File-level advisory. Reachability from a package entry point is intentional,
// even if no current UI route consumes an individual export.
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const app = "apps/mission-control-next";
const packages = ["packages/mission-control-shared", "packages/threaded-surface-core"];
const testSource = /\/(?:__tests__|test|test-support)\/|\.(?:test|spec|test-support|test-data)\.[jt]sx?$/;

function importsOf(file, text) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
  const imports = new Set();
  let uncertain = source.parseDiagnostics.length > 0;
  function visit(node) {
    let target;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      target = node.moduleSpecifier;
    } else if (ts.isImportTypeNode(node)) {
      target = node.argument.literal;
    } else if (ts.isExternalModuleReference(node)) {
      target = node.expression;
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === "require")) {
        target = node.arguments[0];
      } else if (
        ts.isPropertyAccessExpression(callee) &&
        callee.name.text === "glob" &&
        ts.isMetaProperty(callee.expression)
      ) {
        uncertain = true;
      }
    }
    if (target) {
      if (ts.isStringLiteralLike(target)) imports.add(target.text);
      else uncertain = true;
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return { imports, uncertain };
}

export function scanUnusedUi(root) {
  try {
    return analyzeUi(root);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return { problems: ["Missing scan input " + error.path], candidates: [] };
  }
}

function analyzeUi(root) {
  const read = (file) => readFileSync(path.join(root, file), "utf8");
  const files = new Set();
  const assets = new Set();
  for (const base of [app, ...packages]) {
    const src = base + "/src";
    for (const file of readdirSync(path.join(root, src), { recursive: true })) {
      const source = /\.[jt]sx?$/.test(file) && !file.endsWith(".d.ts");
      (source ? files : assets).add(src + "/" + file.replaceAll("\\", "/"));
    }
  }

  const roots = [];
  const problems = new Set();
  const aliases = new Map([["@next/", app + "/src/"]]);
  const exact = new Map();
  for (const base of packages) {
    const { name, exports } = JSON.parse(read(base + "/package.json"));
    if (!exports?.["."]) problems.add("Missing root export in " + base);
    for (const [key, value] of Object.entries(exports ?? {})) {
      const target = typeof value === "string" ? value : value?.default;
      const specifier = key === "." ? name : name + key.slice(1);
      if (!target) {
        problems.add("Unknown export target for " + specifier);
        continue;
      }
      const source = target.replace(/^\.\/dist\//, base + "/src/").replace(/\.js$/, "");
      // Explicit exports protect their source. Wildcards only resolve actual imports.
      if (key.endsWith("/*") && source.endsWith("/*")) {
        aliases.set(specifier.slice(0, -1), source.slice(0, -1));
      } else {
        exact.set(specifier, source);
        roots.push(source);
      }
    }
  }
  for (const html of ["index.html", "chat-demo.html", "testbench.html"]) {
    const entries = [...read(app + "/" + html).matchAll(/<script\b[^>]*\bsrc=["']\.?(\/src\/[^"']+)["']/gi)];
    if (!entries.length) problems.add("Missing source entry in " + html);
    for (const [, entry] of entries) roots.push(app + entry);
  }

  const prefixes = [...aliases.keys()].sort((a, b) => b.length - a.length);
  function resolve(file, specifier, issues) {
    let target = exact.get(specifier);
    if (!target) {
      const prefix = prefixes.find((key) => specifier.startsWith(key));
      if (prefix) target = aliases.get(prefix) + specifier.slice(prefix.length);
      else if (specifier.startsWith(".")) target = path.posix.join(path.posix.dirname(file), specifier);
      else if (specifier.startsWith("/src/")) target = app + specifier;
      else return;
    }
    const source = target.split("?")[0];
    const resolved = lookup(source);
    if (!resolved && !assets.has(source)) {
      issues?.add("Unresolved import " + specifier + " in " + file);
    }
    return resolved;
  }

  function lookup(target) {
    const stem = target.replace(/\.js$/, "");
    if (files.has(target)) return target;
    for (const extension of [".ts", ".tsx", ".js", ".jsx"]) {
      if (files.has(stem + extension)) return stem + extension;
      if (files.has(stem + "/index" + extension)) return stem + "/index" + extension;
    }
  }

  // Walk production first. The test pass only needs to visit files it adds.
  function walk(entries, { skip, issues }) {
    const seen = new Set(entries);
    for (const file of seen) {
      if (skip?.has(file)) continue;
      const { imports, uncertain } = importsOf(file, read(file));
      if (uncertain) issues?.add("Uncertain imports in " + file);
      for (const specifier of imports) {
        const target = resolve(file, specifier, issues);
        if (target) seen.add(target);
      }
    }
    return seen;
  }

  const entries = [];
  for (const rootPath of roots) {
    const file = lookup(rootPath);
    if (file) entries.push(file);
    else problems.add("Missing source entry " + rootPath);
  }
  const reachable = walk(entries, { issues: problems });
  if (problems.size) return { problems: [...problems], candidates: [] };

  // Only static test references affect classification. Computed test imports
  // cannot make a module reachable in the shipped app.
  const testOnly = walk(
    [...files].filter((file) => testSource.test(file)),
    { skip: reachable },
  );
  const candidates = [...files]
    .sort()
    .filter((file) => !reachable.has(file) && !testSource.test(file))
    .map((file) => ({ file, reason: testOnly.has(file) ? "test-only" : "unreferenced" }));
  return { problems: [], candidates };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { problems, candidates } = scanUnusedUi(process.cwd());
  if (problems.length) {
    console.warn("Mission Control unused-code advisory incomplete. Candidates withheld.", ...problems);
  } else {
    console.log("Mission Control unused-code advisory:", candidates.length, "candidate(s).");
    for (const { file, reason } of candidates) console.log("[" + reason + "]", file);
    console.log("Review computed test imports, external consumers and intentional entry points before removal.");
  }
}
