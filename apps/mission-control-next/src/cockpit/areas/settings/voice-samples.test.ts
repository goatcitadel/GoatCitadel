import { readdirSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";
import type { VoiceKokoroVoice } from "@goatcitadel/contracts";
import { voiceSampleUrl } from "./voice-samples";

// This dynamic boundary loads the Gateway's own list for the test without expanding the production app graph.
const catalog = import.meta.glob<{ KOKORO_VOICES: readonly VoiceKokoroVoice[] }>(
  "../../../../../gateway/src/voice-runtime/kokoro-catalog.ts",
);

it("has a sample of every voice the Gateway offers, and no others", async () => {
  const { KOKORO_VOICES } = await Object.values(catalog)[0]!();
  const samples = readdirSync(path.resolve(process.cwd(), "src/cockpit/areas/settings/voice-samples"));
  expect(samples.sort()).toEqual(KOKORO_VOICES.map(({ id }) => `${id}.mp3`).sort());
  expect(voiceSampleUrl("af_heart")).toMatch(/voice-samples\/af_heart\.mp3$/);
});
