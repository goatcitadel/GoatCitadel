import { useEffect, useRef, useState } from "react";

export interface VoiceSample {
  /** Which sample this is, for a page with several. */
  id: string;
  phase: "preparing" | "playing" | "failed";
}

/** Plays one sample at a time. Starting another, or leaving the page, stops it. */
export function useVoiceSample() {
  const [sample, setSample] = useState<VoiceSample>();
  const release = useRef<() => void>(() => undefined);
  useEffect(() => () => release.current(), []);

  function stop() {
    release.current();
    setSample(undefined);
  }

  /** `load` gives the audio's address. One made with `URL.createObjectURL` is freed afterwards. */
  async function play(id: string, load: (signal: AbortSignal) => string | Promise<string>) {
    release.current();
    const stopped = new AbortController();
    let audio: HTMLAudioElement | undefined;
    release.current = () => {
      stopped.abort();
      if (!audio) return;
      audio.onended = null;
      audio.onerror = null;
      audio.pause();
      if (audio.src.startsWith("blob:")) URL.revokeObjectURL(audio.src);
      audio = undefined;
    };
    const finish = (next?: VoiceSample) => {
      if (stopped.signal.aborted) return;
      release.current();
      setSample(next);
    };
    setSample({ id, phase: "preparing" });
    try {
      const url = await load(stopped.signal);
      audio = new Audio(url);
      if (stopped.signal.aborted) {
        if (url.startsWith("blob:")) URL.revokeObjectURL(url);
        return;
      }
      audio.onended = () => finish();
      audio.onerror = () => finish({ id, phase: "failed" });
      await audio.play();
      if (!stopped.signal.aborted) setSample({ id, phase: "playing" });
    } catch {
      finish({ id, phase: "failed" });
    }
  }

  return { sample, play, stop };
}
