export interface PromptPackPlace {
  packId?: string;
  testId?: string;
}

/** The address of the pack list, one pack or one prompt. Anything else already in the address stays. */
export function promptPackHref(place: PromptPackPlace, search: string): string {
  const query = new URLSearchParams(search);
  for (const key of ["view", "testId", "runId", "sessionId", "scoring"]) query.delete(key);
  if (place.packId) query.set("view", `pack:${place.packId}`);
  if (place.packId && place.testId) query.set("testId", place.testId);
  query.set("shell", "cockpit");
  return `/library/prompt-packs?${query}`;
}
