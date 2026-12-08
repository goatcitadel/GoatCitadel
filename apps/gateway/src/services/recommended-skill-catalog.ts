import { open } from "node:fs/promises";
import path from "node:path";
import { findShippedSkillPack } from "@goatcitadel/contracts";
import { z } from "zod";

const MAX_CATALOG_BYTES = 16 * 1024;
const MAX_CATALOG_ENTRIES = 128;
const INVALID_CATALOG = "Invalid recommended skill catalog.";

const entrySchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("pack"), packId: z.string().regex(/^[a-z0-9-]{1,64}$/u) }),
  z.strictObject({ kind: z.literal("connector"), catalogId: z.literal("productivity.trello") }),
]);
const catalogSchema = z.strictObject({ entries: z.array(entrySchema).min(1).max(MAX_CATALOG_ENTRIES) });

export type RecommendedSkillEntry = z.infer<typeof entrySchema>;

export function parseRecommendedSkillCatalog(value: unknown): readonly RecommendedSkillEntry[] {
  const parsed = catalogSchema.safeParse(value);
  if (!parsed.success) throw new Error(INVALID_CATALOG);
  const seen = new Set<string>();
  for (const entry of parsed.data.entries) {
    const id = entry.kind === "pack" ? `pack:${entry.packId}` : `connector:${entry.catalogId}`;
    if (seen.has(id) || (entry.kind === "pack" && !findShippedSkillPack(entry.packId))) {
      throw new Error(INVALID_CATALOG);
    }
    seen.add(id);
  }
  return parsed.data.entries;
}

export async function readRecommendedSkillCatalog(packRoot: string): Promise<readonly RecommendedSkillEntry[]> {
  const handle = await open(path.join(packRoot, "recommended.json"), "r");
  const bytes = Buffer.alloc(MAX_CATALOG_BYTES + 1);
  let offset = 0;
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error(INVALID_CATALOG);
    if (stat.size > MAX_CATALOG_BYTES) throw new Error("Recommended skill catalog is too large.");
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, null);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
  } finally {
    await handle.close();
  }
  if (offset > MAX_CATALOG_BYTES) throw new Error("Recommended skill catalog is too large.");

  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, offset)));
  } catch {
    throw new Error(INVALID_CATALOG);
  }
  return parseRecommendedSkillCatalog(value);
}
