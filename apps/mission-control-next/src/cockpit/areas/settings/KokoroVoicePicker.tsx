import { useState } from "react";
import { notifyManager } from "@tanstack/react-query";
import { Check, Play, Square } from "lucide-react";
import type { VoiceKokoroVoice, VoiceTtsStatus } from "@goatcitadel/contracts";
import { Button } from "../../ui/Button";
import { PROGRESS_BAR_CLASS } from "../../ui/progress-bar";
import { formatMegabytes } from "./memory-search-state";
import {
  currentVoiceSample,
  useBasicVoiceInstall,
  useVoiceChange,
  type VoiceChange,
} from "./spoken-reply-voice-queries";
import { useVoiceSample } from "./useVoiceSample";
import { voiceSampleUrl } from "./voice-samples";

const GROUPS = [
  { id: "women", label: "Women" },
  { id: "men", label: "Men" },
] as const;
/** Names the sample of the voice in use, among the samples of Kokoro's voices. */
const CURRENT_VOICE = "current";

/** Kokoro's voices to hear and choose from, with its download, and the basic voice behind it. */
export function KokoroVoicePicker({ voice }: { voice: VoiceTtsStatus }) {
  const { kokoro } = voice;
  const change = useVoiceChange();
  const { sample, play, stop } = useVoiceSample();
  /** A choice not saved yet: still on its way, or waiting for the download to be started. */
  const [picked, setPicked] = useState<string>();
  const installed = kokoro.state === "installed";
  const downloading = kokoro.state === "downloading";
  const starting = change.isPending && change.variables.kind === "download";
  const saved = installed && !kokoro.inUse ? undefined : (kokoro.voiceId ?? kokoro.voices[0]?.id);
  const selected = picked ?? saved;
  const [all, setAll] = useState(() => !kokoro.voices.find((entry) => entry.id === selected)?.featured && !!selected);
  /** Stays in the short list after "Show fewer voices", so the chosen voice never disappears. */
  const [kept, setKept] = useState<string>();
  const shown = kokoro.voices.filter((entry) => all || entry.featured || entry.id === kept);
  const hiddenCount = kokoro.voices.filter((entry) => !entry.featured).length;

  const save = (next: VoiceChange) =>
    change.mutate(next, {
      // Only the last of several quick choices gets here, so an earlier one never flickers back.
      // Scheduled behind the new status, or the old voice would show again for a moment.
      onSuccess: () => notifyManager.schedule(() => setPicked(next.kind === "cancel" ? selected : undefined)),
      // A download that never started keeps the choice for the next try.
      onError: () => setPicked(next.kind === "choose" ? undefined : selected),
    });
  const pick = (voiceId: string) => {
    setPicked(voiceId);
    if (installed || downloading || starting) save({ kind: "choose", voiceId });
  };
  const nameOf = (voiceId?: string) => kokoro.voices.find((entry) => entry.id === voiceId)?.name ?? "";

  return (
    <>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div role="status" className="min-w-0 max-w-prose flex-1 basis-full space-y-1 sm:basis-64">
          <KokoroState voice={voice} name={nameOf(selected)} />
          {change.isError ? (
            <p className="text-status-failed">The voice couldn&apos;t be changed. Try again.</p>
          ) : sample?.phase === "failed" ? (
            <p className="text-status-failed">The sample couldn&apos;t be played. Try again.</p>
          ) : null}
        </div>
        {installed || !selected ? null : (
          <Button
            size="sm"
            variant={downloading ? "secondary" : "primary"}
            loading={starting || (change.isPending && change.variables.kind === "cancel")}
            onClick={() => save(downloading ? { kind: "cancel" } : { kind: "download", voiceId: selected })}
          >
            {downloading
              ? "Cancel download"
              : kokoro.state === "broken"
                ? `Download again and use ${nameOf(selected)}`
                : `Download and use ${nameOf(selected)}`}
          </Button>
        )}
      </div>
      {kokoro.progress ? <DownloadProgress {...kokoro.progress} /> : null}
      <div className="grid gap-x-10 gap-y-5 md:grid-cols-2">
        {GROUPS.map((group) => (
          <fieldset key={group.id} className="min-w-0">
            <legend className="pb-1.5 font-semibold text-fg">{group.label}</legend>
            {shown
              .filter((entry) => entry.group === group.id)
              .map((entry) => (
                <VoiceRow
                  key={entry.id}
                  entry={entry}
                  checked={entry.id === selected}
                  playing={sample?.id === entry.id && sample.phase !== "failed"}
                  onPick={() => pick(entry.id)}
                  onPlay={() => void play(entry.id, () => voiceSampleUrl(entry.id))}
                  onStop={stop}
                />
              ))}
          </fieldset>
        ))}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line-subtle pt-3">
        <p className="min-w-0 max-w-prose flex-1 basis-full sm:basis-64">
          If Kokoro can&apos;t speak, GoatCitadel uses the basic Piper voice if it is installed, then your
          browser&apos;s voice.
        </p>
        <div className="flex flex-wrap gap-2">
          <BasicVoiceAction
            voice={voice}
            busy={change.isPending && change.variables.kind === "choose" && change.variables.voiceId === null}
            sampling={sample?.id === CURRENT_VOICE && sample.phase !== "failed"}
            onUse={() => save({ kind: "choose", voiceId: null })}
            onPlay={() => void play(CURRENT_VOICE, currentVoiceSample)}
            onStop={stop}
          />
          <Button
            size="sm"
            variant="ghost"
            aria-expanded={all}
            onClick={() => {
              setKept(selected);
              setAll(!all);
            }}
          >
            {all ? "Show fewer voices" : `Show ${hiddenCount} more English voices`}
          </Button>
        </div>
      </div>
    </>
  );
}

function KokoroState({ voice, name }: { voice: VoiceTtsStatus; name: string }) {
  const { kokoro } = voice;
  const basicReady = voice.readiness === "ready";
  if (kokoro.inUse) {
    return (
      <>
        <p className="font-medium text-status-done">
          <Check aria-hidden="true" className="mr-1 inline size-4" />
          Ready. {name} is your voice.
        </p>
        {kokoro.couldNotSpeak ? (
          <p className="text-status-failed">
            Kokoro couldn&apos;t speak the last reply, so another voice was used. It tries again by itself.
          </p>
        ) : null}
      </>
    );
  }
  if (kokoro.state === "downloading") {
    return <p>Downloading and checking Kokoro. You can leave this page; {name} is used once it is ready.</p>;
  }
  return (
    <>
      {kokoro.installFailed ? (
        <p className="text-status-failed">
          Kokoro couldn&apos;t be downloaded. Check the connection and the free disk space, then try again.
        </p>
      ) : null}
      {basicReady ? <p>The basic voice is in use.</p> : null}
      {kokoro.state === "installed" ? (
        <p>Kokoro is ready. Choose a voice to use it.</p>
      ) : kokoro.state === "broken" ? (
        <p>Some of Kokoro&apos;s files are missing or damaged.</p>
      ) : (
        <p>
          Listen first, then download. Kokoro is free, takes about {formatMegabytes(kokoro.downloadBytes)}, and runs on
          the computer running GoatCitadel. Your replies are not sent anywhere to be spoken.
        </p>
      )}
    </>
  );
}

function DownloadProgress({ doneBytes, totalBytes }: { doneBytes: number; totalBytes: number }) {
  return (
    <label className="block max-w-md space-y-1">
      <span className="tabular-nums">
        {formatMegabytes(doneBytes)} of {formatMegabytes(totalBytes)}
      </span>
      <progress aria-label="Kokoro download" className={PROGRESS_BAR_CLASS} value={doneBytes} max={totalBytes} />
    </label>
  );
}

function VoiceRow({
  entry,
  checked,
  playing,
  onPick,
  onPlay,
  onStop,
}: {
  entry: VoiceKokoroVoice;
  checked: boolean;
  playing: boolean;
  onPick: () => void;
  onPlay: () => void;
  onStop: () => void;
}) {
  const Icon = playing ? Square : Play;
  return (
    <div className="flex items-center gap-3 border-t border-line-subtle py-1.5">
      <label className="flex min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-3">
        <input
          type="radio"
          name="kokoro-voice"
          value={entry.id}
          checked={checked}
          onChange={onPick}
          className="shrink-0 accent-accent"
        />
        <span className="min-w-0">
          <span className="block font-medium text-fg">{entry.name}</span>
          <span className="block">
            {entry.accent}
            {entry.topRated ? " · Highest rated by Kokoro’s maker" : ""}
          </span>
        </span>
      </label>
      <Button
        size="sm"
        className="min-w-20 shrink-0"
        aria-label={`${playing ? "Stop" : "Play"} ${entry.name}`}
        onClick={playing ? onStop : onPlay}
      >
        <Icon aria-hidden="true" className="size-3.5" />
        {playing ? "Stop" : "Play"}
      </Button>
    </div>
  );
}

/** The basic voice's one next step: install it, use it, or hear it. */
function BasicVoiceAction({
  voice,
  busy,
  sampling,
  onUse,
  onPlay,
  onStop,
}: {
  voice: VoiceTtsStatus;
  busy: boolean;
  sampling: boolean;
  onUse: () => void;
  onPlay: () => void;
  onStop: () => void;
}) {
  const install = useBasicVoiceInstall();
  if (voice.readiness !== "ready" || install.installing) {
    return (
      <>
        {install.failed && !install.installing ? (
          <p role="status" className="self-center text-status-failed">
            The basic voice couldn&apos;t be installed.
          </p>
        ) : null}
        <Button size="sm" loading={install.installing} loadingLabel="Installing…" onClick={install.start}>
          {voice.readiness === "broken" ? "Install the basic voice again" : "Install the basic voice"} (
          {voice.starterVoice.approxSizeLabel})
        </Button>
      </>
    );
  }
  if (voice.kokoro.inUse) {
    return (
      <Button size="sm" loading={busy} onClick={onUse}>
        Use the basic voice
      </Button>
    );
  }
  return (
    <Button size="sm" onClick={sampling ? onStop : onPlay}>
      {sampling ? "Stop the basic voice" : "Play the basic voice"}
    </Button>
  );
}
