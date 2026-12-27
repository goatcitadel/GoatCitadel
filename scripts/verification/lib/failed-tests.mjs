import fs from "node:fs/promises";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { verificationErrorDiagnostic } from "./shared.mjs";

const MAX_NAMED_TESTS = 40;
const MAX_NAME_LENGTH = 300;
/** How far below its "not ok" line Node's TAP output says where a test is and how it failed. */
const TAP_DETAIL_LINES = 6;

/**
 * What a failed run can say in the job log: the names of the tests that failed, so nobody has to download the evidence
 * to learn which test to look at. Failure messages stay in the evidence, which is scanned before it is published.
 */
export async function describeFailedScenarios(artifactRoot, scenarios, { redact = verificationErrorDiagnostic } = {}) {
  const lines = [];
  for (const scenario of scenarios.filter((candidate) => candidate.status === "failed")) {
    const logs = scenario.artifacts?.logs ?? [];
    const outputs = await Promise.all(logs.map((log) => readLog(path.resolve(artifactRoot, log))));
    const failed = [...new Set(outputs.flatMap(listFailedTests))];
    if (failed.length === 0) {
      const why = logs.length > 0 ? `its log names no test: ${logs.join(", ")}` : "it left no log";
      lines.push(`Failed: ${scenario.id} (${why})`);
      continue;
    }
    lines.push(`Failed: ${scenario.id}`);
    // Shortened last: the redactor only knows a secret that it sees whole.
    for (const name of failed.slice(0, MAX_NAMED_TESTS)) lines.push(`  ${shorten(await redact(name))}`);
    if (failed.length > MAX_NAMED_TESTS) {
      lines.push(`  … and ${failed.length - MAX_NAMED_TESTS} more in ${logs.join(", ")}`);
    }
  }
  return lines;
}

/** The failed tests that the output of Vitest or of Node's own test runner names, each once and in its order. */
export function listFailedTests(output) {
  const lines = stripVTControlCharacters(output).split(/\r?\n/u);
  const names = lines.flatMap((line, index) => {
    const name = readVitestFailure(line, lines[index + 1] ?? "") ?? readNodeFailure(line, lines, index);
    return name ? [name] : [];
  });
  return [...new Set(names)];
}

function shorten(name) {
  return name.length > MAX_NAME_LENGTH ? `${name.slice(0, MAX_NAME_LENGTH)}…` : name;
}

function readVitestFailure(line, nextLine) {
  const failed = /(?:^|: ) *FAIL {2}(\S.*)$/u.exec(line);
  if (failed) {
    const limit = /(?:Test|Hook) timed out in \d+ms\./u.exec(nextLine);
    return `${failed[1].replace(/ +\[ .* \]$/u, "")}${limit ? ` (${limit[0]})` : ""}`;
  }
  const outside = /This error originated in "([^"]+)" test file/u.exec(line);
  if (outside) return `${outside[1]} (an error outside its tests)`;
  return /ERROR: (Coverage for .* threshold .*)$/u.exec(line)?.[1];
}

function readNodeFailure(line, lines, index) {
  const tap = /^ *not ok \d+ - (.*)$/u.exec(line);
  if (tap) {
    const details = lines.slice(index + 1, index + 1 + TAP_DETAIL_LINES).join("\n");
    const kind = /failureType: '([^']+)'/u.exec(details)?.[1];
    if (/ # (?:TODO|SKIP)\b/u.test(tap[1]) || kind === "subtestsFailed") return undefined;
    const place = /location: '([^']+)'/u
      .exec(details)?.[1]
      .split(/[\\/]+/u)
      .at(-1);
    const notes = [place, kind === "testCodeFailure" ? undefined : kind].filter(Boolean);
    return `${tap[1]}${notes.length > 0 ? ` (${notes.join(", ")})` : ""}`;
  }
  const spec = /^ *✖ (.*?)(?: \([\d.]+ms\))?$/u.exec(line);
  return spec && spec[1] !== "failing tests:" ? spec[1] : undefined;
}

async function readLog(file) {
  // A log that is gone or can't be read must not hide the failure itself: the caller then says that no test is named.
  return fs.readFile(file, "utf8").catch(() => "");
}
