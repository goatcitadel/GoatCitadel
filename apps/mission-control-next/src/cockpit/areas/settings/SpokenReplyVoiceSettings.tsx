import { useEffect, useRef } from "react";
import { Check, Play } from "lucide-react";
import type { VoiceTtsStatus } from "@goatcitadel/contracts";
import { Button } from "../../ui/Button";
import { KokoroVoicePicker } from "./KokoroVoicePicker";
import { currentVoiceSample, useBasicVoiceInstall, useSpokenVoiceStatus } from "./spoken-reply-voice-queries";
import { useVoiceSample } from "./useVoiceSample";

export function SpokenReplyVoiceSettings() {
  const status = useSpokenVoiceStatus();
  const voice = status.data;
  const section = useKeptFocus();

  return (
    <section
      ref={section}
      id="spoken-reply-voice"
      aria-labelledby="spoken-reply-voice-title"
      className="mt-4 space-y-4 border-t border-line-subtle pt-4 text-sm text-fg-secondary"
    >
      <div className="max-w-prose space-y-1">
        <h3 id="spoken-reply-voice-title" tabIndex={-1} className="text-base font-semibold text-fg outline-none">
          Voice for spoken replies
        </h3>
        <p>
          Used when Talk answers you, when Chat reads a reply aloud, and for voice notes in your messaging channels.
        </p>
      </div>
      {status.isError ? (
        <div className="flex flex-wrap items-center gap-3">
          <p role="status" className="text-status-failed">
            The voice&apos;s status couldn&apos;t be loaded.
          </p>
          <Button size="sm" loading={status.isFetching} onClick={() => void status.refetch()}>
            Try again
          </Button>
        </div>
      ) : null}
      {voice?.kokoro.supported && voice.source !== "env_override" ? (
        <KokoroVoicePicker voice={voice} />
      ) : status.isError ? null : voice ? (
        <BasicVoice voice={voice} />
      ) : (
        <p role="status">Loading…</p>
      )}
    </section>
  );
}

/** A control can go away once it has done its work. The keyboard then stays in this section, not at the page's top. */
function useKeptFocus() {
  const section = useRef<HTMLElement>(null);
  const focused = useRef<Element | null>(null);
  useEffect(() => {
    const element = section.current;
    const remember = (event: FocusEvent) => (focused.current = event.target as Element);
    element?.addEventListener("focusin", remember);
    const observer = new MutationObserver(() => {
      if (!focused.current || focused.current.isConnected) return;
      focused.current = null;
      if (document.activeElement === document.body) {
        element?.querySelector<HTMLElement>("#spoken-reply-voice-title")?.focus({ preventScroll: true });
      }
    });
    if (element) observer.observe(element, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      element?.removeEventListener("focusin", remember);
    };
  }, []);
  return section;
}

/** The only voice where Kokoro isn't offered, or the one the operator set by environment variables. */
function BasicVoice({ voice }: { voice: VoiceTtsStatus }) {
  const install = useBasicVoiceInstall();
  const { sample, play } = useVoiceSample();
  const ready = voice.readiness === "ready";
  const external = voice.source === "env_override";
  const problem = install.installing
    ? undefined
    : install.failed && !ready
      ? "The voice couldn't be installed. Check the connection and try again."
      : sample?.phase === "failed"
        ? "The sample couldn't be played. Try again."
        : undefined;

  return (
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0 max-w-prose flex-1 basis-full space-y-1 sm:basis-64">
        <div role="status" className="space-y-1">
          {install.installing ? <p>Downloading and checking the voice…</p> : <VoiceState voice={voice} />}
          {problem ? <p className="text-status-failed">{problem}</p> : null}
        </div>
        {!ready && !install.installing && !external ? (
          <p>
            {voice.starterVoice.label}. The voice is a {voice.starterVoice.approxSizeLabel} download, plus the Piper
            speech program.
          </p>
        ) : null}
      </div>
      {install.installing ? (
        <Button size="sm" loading loadingLabel="Installing…">
          Install voice
        </Button>
      ) : ready ? (
        <Button
          size="sm"
          loading={sample?.phase === "preparing" || sample?.phase === "playing"}
          loadingLabel={sample?.phase === "playing" ? "Playing…" : "Preparing…"}
          onClick={() => void play("current", currentVoiceSample)}
        >
          <Play aria-hidden="true" className="size-3.5" />
          Play a sample
        </Button>
      ) : external ? null : (
        <Button size="sm" onClick={install.start}>
          {install.failedHere ? "Try again" : voice.readiness === "broken" ? "Install again" : "Install voice"}
        </Button>
      )}
    </div>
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
