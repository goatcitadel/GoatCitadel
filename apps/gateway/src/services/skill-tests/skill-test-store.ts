import { createHash } from "node:crypto";
import {
  ConflictError,
  type SkillTest,
  type SkillTestResult,
  type SkillTestRun,
  type SkillTestTarget,
} from "@goatcitadel/contracts";
import type { AsyncStorage } from "@goatcitadel/storage";

const WRITE_ATTEMPTS = 20;

export interface SavedSkillTestResult extends Omit<SkillTestResult, "changedSince" | "skillUnchecked"> {
  /** What was tested, so that a later change shows. */
  tested: { request: string; mustMention: string[]; treeSha256?: string };
}

export interface SavedSkillTestRun extends SkillTestRun {
  /** Only while it runs: it counts as cut off when this passes without being moved on. */
  aliveUntil?: string;
}

export interface SkillTestRecord {
  schemaVersion: 1;
  version: number;
  tests: SkillTest[];
  results: SavedSkillTestResult[];
  run?: SavedSkillTestRun;
}

const NOTHING_YET: SkillTestRecord = { schemaVersion: 1, version: 0, tests: [], results: [] };

/** A skill's tests, their latest results and its latest run: one record for each workspace and skill. */
export class SkillTestStore {
  public constructor(private readonly settings: Pick<AsyncStorage["systemSettings"], "get" | "compareAndSet">) {}

  public async read(target: SkillTestTarget): Promise<SkillTestRecord> {
    return (await this.load(keyFor(target))).record;
  }

  /** Applies a change to the record as it is now, and again to the newer one when another write came first. */
  public async change(
    target: SkillTestTarget,
    update: (record: SkillTestRecord) => SkillTestRecord,
  ): Promise<SkillTestRecord> {
    const key = keyFor(target);
    for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt += 1) {
      const { saved, record } = await this.load(key);
      const next = update(record);
      if (next === record || (await this.settings.compareAndSet(key, saved, next))) return next;
    }
    throw new ConflictError({
      code: "WRITE_CONFLICT",
      message: "This skill's tests are being changed elsewhere. Try again.",
    });
  }

  private async load(key: string) {
    const saved = await this.settings.get<SkillTestRecord>(key);
    return { saved, record: saved?.value ?? NOTHING_YET };
  }
}

function keyFor({ workspaceId, skillId }: SkillTestTarget): string {
  const hash = createHash("sha256").update(JSON.stringify([workspaceId, skillId]));
  return `skill-tests-v1:${hash.digest("hex")}`;
}
