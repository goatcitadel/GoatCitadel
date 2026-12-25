/** One recording of each Kokoro voice, so it can be heard before anything is downloaded. */
export function voiceSampleUrl(voiceId: string): string {
  return new URL(`./voice-samples/${voiceId}.mp3`, import.meta.url).href;
}
