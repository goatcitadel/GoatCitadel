// Read-only GitHub Actions evidence. Never extract an artifact to the checkout or run its contents.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";
import { readZipDirectory, resolveZipEntryDataStart } from "./verify-artifact-redaction.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MB = 1024 * 1024;
export const DEFAULT_MAX_ARTIFACT_MB = 25;

function gh(args, maxBuffer = 16 * MB) {
  return execFileSync("gh", ["api", "--method", "GET", ...args], {
    cwd: root,
    maxBuffer,
    timeout: 60_000,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export function actions(endpoint) {
  return JSON.parse(gh([`repos/{owner}/{repo}/actions/${endpoint}`]).toString("utf8"));
}

// Job logs can outlive their artifacts. Keep the read bounded and never publish raw lines.
export function jobLog(job) {
  try {
    return gh([`repos/{owner}/{repo}/actions/jobs/${job.id}/logs`], 4 * MB).toString("utf8");
  } catch {
    return "";
  }
}

export function resolveCompletedRun(id) {
  if (!/^[1-9]\d*$/u.test(id) || !Number.isSafeInteger(Number(id))) throw new Error("Expected a numeric run ID.");
  const run = actions(`runs/${id}`);
  if (run.status !== "completed" || run.id !== Number(id)) throw new Error("Expected a completed workflow run.");
  return run;
}

function pages(endpoint, field) {
  const data = gh(["--paginate", "--slurp", `repos/{owner}/{repo}/actions/${endpoint}`]);
  return JSON.parse(data.toString("utf8")).flatMap((page) => page[field]);
}

export function failedAttempts(run, jobs) {
  const attempts = jobs
    .filter((job) => job.head_sha === run.head_sha && job.run_id === run.id)
    .sort((a, b) => a.run_attempt - b.run_attempt);
  return attempts
    .filter((job) => ["failure", "timed_out"].includes(job.conclusion))
    .map((job) => {
      const matching = attempts.filter((other) => other.name === job.name);
      const recovered = matching.find((other) => other.run_attempt > job.run_attempt && other.conclusion === "success");
      const unique = (attempt) => matching.filter((other) => other.run_attempt === attempt).length === 1;
      return {
        job,
        recovered: recovered && unique(job.run_attempt) && unique(recovered.run_attempt) ? recovered : undefined,
      };
    });
}

export function loadAttempts(run) {
  const jobs = pages(`runs/${run.id}/jobs?filter=all&per_page=100`, "jobs");
  const failures = failedAttempts(run, jobs);
  const missing = Array.from({ length: run.run_attempt }, (_, i) => i + 1).filter(
    (attempt) =>
      !jobs.some((job) => job.run_attempt === attempt && job.head_sha === run.head_sha && job.run_id === run.id),
  );
  let artifacts = [];
  if (failures.length) {
    try {
      artifacts = pages(`runs/${run.id}/artifacts?per_page=100`, "artifacts");
    } catch {
      // Keep job evidence even if artifact access or retention is unavailable.
    }
  }
  return { failures, artifacts, missing };
}

// GitHub can retain several artifacts with the same name after a rerun. Associate by the
// upload window inside the exact job, never by array order or the final run conclusion.
export function matchArtifact(job, artifacts, name) {
  const candidates = artifacts.filter(
    (artifact) =>
      artifact.name === name &&
      artifact.workflow_run?.id === job.run_id &&
      artifact.workflow_run?.head_sha === job.head_sha &&
      Date.parse(artifact.created_at) >= Date.parse(job.started_at) &&
      Date.parse(artifact.created_at) <= Date.parse(job.completed_at),
  );
  return candidates.length === 1 ? candidates[0] : undefined;
}

export async function readEvidenceZip(bytes, digest) {
  if (!digest || `sha256:${createHash("sha256").update(bytes).digest("hex")}` !== digest) {
    throw new Error("Artifact digest missing or mismatched");
  }
  // Reuse the redaction gate's archive boundary checks with an in-memory read handle.
  const handle = {
    read: (target, offset, length, position) => ({
      bytesRead: bytes.copy(target, offset, position, position + length),
    }),
  };
  const { entries, centralOffset } = await readZipDirectory(handle, bytes.length);
  const files = new Map();
  let remaining = 16 * MB;
  for (const entry of entries) {
    const name = entry.name.toString("utf8");
    if (
      !/(?:^|\/)(?:manifest\.json|review\.json|diagnostics\/(?:visual-baseline-coverage\.json|[\w.-]+\.(?:log|txt)))$/u.test(
        name,
      )
    )
      continue;
    if (files.has(name) || entry.uncompressedSize > Math.min(4 * MB, remaining) || files.size >= 256) {
      throw new Error("Ambiguous or oversized evidence");
    }
    remaining -= entry.uncompressedSize;
    const start = await resolveZipEntryDataStart(handle, entry, centralOffset);
    const packed = bytes.subarray(start, start + entry.compressedSize);
    const data =
      entry.compressionMethod === 8
        ? inflateRawSync(packed, { maxOutputLength: Math.max(1, entry.uncompressedSize) })
        : packed;
    if (data.length !== entry.uncompressedSize) throw new Error("Incomplete evidence");
    files.set(name, data.toString("utf8"));
  }
  return files;
}

export async function readEvidence(job, artifacts, name, maxMb = DEFAULT_MAX_ARTIFACT_MB) {
  const artifact = matchArtifact(job, artifacts, name);
  if (!artifact) return { gap: "missing or ambiguous artifact" };
  const artifactId = artifact.id;
  if (artifact.expired) return { artifactId, gap: "expired artifact" };
  if (artifact.size_in_bytes > maxMb * MB)
    return { artifactId, gap: "oversized artifact", sizeMb: Math.ceil(artifact.size_in_bytes / MB) };
  try {
    const data = gh([`repos/{owner}/{repo}/actions/artifacts/${artifactId}/zip`], maxMb * MB);
    return { artifactId, files: await readEvidenceZip(data, artifact.digest) };
  } catch {
    return { artifactId, gap: "unavailable or invalid artifact" };
  }
}
