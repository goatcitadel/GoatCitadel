export interface PromptPackPlace {
  packId?: string;
  testId?: string;
  /** A comparison you judge, which belongs to its pack. */
  comparisonId?: string;
}

/** The address of the pack list, one pack, one prompt or one comparison. Anything else already in the address stays. */
export function promptPackHref(place: PromptPackPlace, search: string): string {
  const query = new URLSearchParams(search);
  for (const key of ["view", "testId", "runId", "sessionId", "scoring", "comparison"]) query.delete(key);
  if (place.packId) query.set("view", `pack:${place.packId}`);
  if (place.packId && place.testId) query.set("testId", place.testId);
  if (place.packId && place.comparisonId) query.set("comparison", place.comparisonId);
  query.set("shell", "cockpit");
  return `/library/prompt-packs?${query}`;
}
