import { useEffect, useRef, useState } from "react";
import { useIsMutating, useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, Play } from "lucide-react";
import type { VoiceTtsStatus } from "@goatcitadel/contracts";
import { fetchVoiceTtsStatus, installVoiceTts, synthesizeVoice } from "@goatcitadel/mission-control-shared/api/voice";
import { Button } from "../../ui/Button";

const STATUS_KEY = ["settings", "voice-tts"] as const;
const INSTALL_KEY = ["settings", "voice-tts", "install"] as const;
const SAMPLE_TEXT = "Hi, this is how spoken replies will sound.";

export function SpokenReplyVoiceSettings() {
  const client = useQueryClient();
  const status = useQuery({ queryKey: STATUS_KEY, queryFn: fetchVoiceTtsStatus });
  const install = useMutation({
    mutationKey: INSTALL_KEY,
    mutationFn: installVoiceTts,
    // A status read that started before the install finished must not replace the installed voice.
    onSuccess: async (next) => {
      await client.cancelQueries({ queryKey: STATUS_KEY, exact: true });
      client.setQueryData(STATUS_KEY, next);
    },
  });
  // An install keeps running when the operator leaves this page, and its outcome must still show on return.
  const installing = useIsMutating({ mutationKey: INSTALL_KEY }) > 0;
  const lastInstall = useMutationState({ filters: { mutationKey: INSTALL_KEY }, select: (m) => m.state.status }).at(-1);
  const installFailed = install.isError || (!install.isPending && !install.isSuccess && lastInstall === "error");
  const sample = useVoiceSample();
  const voice = status.data;
  const ready = voice?.readiness === "ready";

  const problem = installing
    ? undefined
    : status.isError
      ? "The voice's status couldn't be loaded."
      : installFailed && !ready
        ? "The voice couldn't be installed. Check the connection and try again."
        : sample.state === "failed"
          ? "The sample couldn't be played. Try again."
          : undefined;

  return (
    <section
      id="spoken-reply-voice"
      aria-labelledby="spoken-reply-voice-title"
      className="mt-4 flex flex-wrap items-start justify-between gap-3 border-t border-line-subtle pt-4"
    >
      <div className="min-w-0 max-w-prose flex-1 basis-full space-y-1 sm:basis-64 text-sm text-fg-secondary">
        <h3 id="spoken-reply-voice-title" className="text-base font-semibold text-fg">
          Voice for spoken replies
        </h3>
        <div role="status" className="space-y-1">
          {installing ? (
            <p>Downloading and checking the voice…</p>
          ) : status.isError ? null : voice ? (
            <VoiceState voice={voice} />
          ) : (
            <p>Loading…</p>
          )}
          {problem ? <p className="text-status-failed">{problem}</p> : null}
        </div>
        {voice && !ready && !installing && voice.source !== "env_override" ? (
          <p>
            {voice.starterVoice.label}. The voice is a {voice.starterVoice.approxSizeLabel} download, plus the Piper
            speech program.
          </p>
        ) : null}
      </div>
      {installing ? (
        <Button size="sm" loading loadingLabel="Installing…">
          Install voice
        </Button>
      ) : status.isError ? (
        <Button size="sm" loading={status.isFetching} onClick={() => void status.refetch()}>
          Try again
        </Button>
      ) : ready ? (
        <Button
          size="sm"
          loading={sample.state === "preparing" || sample.state === "playing"}
          loadingLabel={sample.state === "playing" ? "Playing…" : "Preparing…"}
          onClick={() => void sample.play()}
        >
          <Play aria-hidden="true" className="size-3.5" />
          Play a sample
        </Button>
      ) : voice && voice.source !== "env_override" ? (
        <Button size="sm" onClick={() => install.mutate()}>
          {install.isError ? "Try again" : voice.readiness === "broken" ? "Install again" : "Install voice"}
        </Button>
      ) : null}
    </section>
  );
}

function VoiceState({ voice }: { voice: VoiceTtsStatus }) {
  const external = voice.source === "env_override";
  if (voice.readiness === "ready") {
    const { id, label } = voice.starterVoice;
    const name = voice.selectedVoiceId && voice.selectedVoiceId !== id ? voice.selectedVoiceId : label;
    return (
      <p className="wrap-anywhere">
        <Check aria-hidden="true" className="mr-1 inline size-4 text-status-done" />
        Ready. {name}.{external ? " It is set by environment variables on the computer running GoatCitadel." : ""}
      </p>
    );
  }
  if (external)
    return (
      <p>Not ready. It is set by environment variables on the computer running GoatCitadel; check the paths there.</p>
    );
  return (
    <p>
      {voice.readiness === "broken"
        ? "Some of its files are missing or damaged."
        : "Reads replies aloud on this computer. Not installed."}
    </p>
  );
}

/** Speaks one fixed sentence. Leaving the page stops it. */
function useVoiceSample() {
  const [state, setState] = useState<"idle" | "preparing" | "playing" | "failed">("idle");
  const stop = useRef<() => void>(() => undefined);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      stop.current();
    };
  }, []);

  async function play() {
    setState("preparing");
    try {
      const { bytesBase64, mimeType } = await synthesizeVoice({ text: SAMPLE_TEXT });
      if (!mounted.current) return;
      const bytes = Uint8Array.from(atob(bytesBase64), (character) => character.charCodeAt(0));
      const url = URL.createObjectURL(new Blob([bytes], { type: mimeType }));
      const audio = new Audio(url);
      const release = () => {
        stop.current = () => undefined;
        audio.onended = null;
        audio.onerror = null;
        audio.pause();
        URL.revokeObjectURL(url);
      };
      const finish = (next: "idle" | "failed") => {
        release();
        setState(next);
      };
      stop.current = release;
      audio.onended = () => finish("idle");
      audio.onerror = () => finish("failed");
      try {
        await audio.play();
      } catch {
        if (mounted.current && stop.current === release) finish("failed");
        return;
      }
      if (stop.current === release) setState("playing");
    } catch {
      if (mounted.current) setState("failed");
    }
  }
  return { state, play };
}
