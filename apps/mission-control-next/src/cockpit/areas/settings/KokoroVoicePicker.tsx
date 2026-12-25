import { useState } from "react";
import { Check, Play, Square } from "lucide-react";
import type { VoiceKokoroStatus, VoiceKokoroVoice, VoiceTtsStatus } from "@goatcitadel/contracts";
import { Button } from "../../ui/Button";
import { PROGRESS_BAR_CLASS } from "../../ui/progress-bar";
import { formatMegabytes } from "./memory-search-state";
import { currentVoiceSample, useBasicVoiceInstall, type useKokoroChoice } from "./spoken-reply-voice-queries";
import { useVoiceSample } from "./useVoiceSample";
import { voiceSampleUrl } from "./voice-samples";
import { VoiceStatusRow } from "./VoiceStatusRow";

const GROUPS = [
  { id: "women", label: "Women" },
  { id: "men", label: "Men" },
] as const;
/** Names the sample of the voice in use, among the samples of Kokoro's voices. */
const CURRENT_VOICE = "current";

const nameOf = ({ voices }: VoiceKokoroStatus, voiceId?: string) => voices.find(({ id }) => id === voiceId)?.name;

/** Kokoro's voices to hear and choose from, with its download, and the basic voice behind it. */
export function KokoroVoicePicker({
  voice,
  choice,
}: {
  voice: VoiceTtsStatus;
  choice: ReturnType<typeof useKokoroChoice>;
}) {
  const { kokoro } = voice;
  const { selected } = choice;
  const basicInstall = useBasicVoiceInstall();
  const { sample, play, stop } = useVoiceSample();
  const [all, setAll] = useState(() => !kokoro.voices.find((entry) => entry.id === selected)?.featured && !!selected);
  /** Stays in the short list after "Show fewer voices", so the chosen voice never disappears. */
  const [kept, setKept] = useState<string>();
  const shown = kokoro.voices.filter(({ id, featured }) => all || featured || id === kept || id === selected);
  const hiddenCount = kokoro.voices.filter((entry) => !entry.featured).length;

  return (
    <>
      <VoiceStatusRow
        action={
          kokoro.state === "downloading" ? (
            <Button size="sm" loading={choice.starting || choice.cancelling} onClick={choice.cancel}>
              Cancel download
            </Button>
          ) : kokoro.state === "installed" || !selected ? null : (
            <Button size="sm" variant="primary" loading={choice.starting} onClick={() => choice.download(selected)}>
              {`Download ${kokoro.state === "broken" ? "again " : ""}and use ${nameOf(kokoro, selected)}`}
            </Button>
          )
        }
      >
        <KokoroState voice={voice} />
        {choice.failed ? (
          <p className="text-status-failed">The voice couldn&apos;t be changed. Try again.</p>
        ) : sample?.phase === "failed" ? (
          <p className="text-status-failed">The sample couldn&apos;t be played. Try again.</p>
        ) : null}
      </VoiceStatusRow>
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
                  onPick={() => choice.choose(entry.id)}
                  onPlay={() => void play(entry.id, () => voiceSampleUrl(entry.id))}
                  onStop={stop}
                />
              ))}
          </fieldset>
        ))}
      </div>
      <div className="border-t border-line-subtle pt-3">
        <VoiceStatusRow
          note={
            <p>
              If Kokoro can&apos;t speak, GoatCitadel uses the basic Piper voice if it is installed, then your
              browser&apos;s voice.
            </p>
          }
          action={
            <div className="flex flex-wrap gap-2">
              <BasicVoiceAction
                voice={voice}
                install={basicInstall}
                busy={choice.choosingBasic}
                sampling={sample?.id === CURRENT_VOICE && sample.phase !== "failed"}
                onUse={choice.chooseBasic}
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
          }
        >
          {voice.readiness !== "ready" && basicInstall.failed && !basicInstall.installing ? (
            <p className="text-status-failed">The basic voice couldn&apos;t be installed. Try again.</p>
          ) : null}
        </VoiceStatusRow>
      </div>
    </>
  );
}

/** What the Gateway has saved. A choice still on its way shows in the list only. */
function KokoroState({ voice }: { voice: VoiceTtsStatus }) {
  const { kokoro } = voice;
  const name = nameOf(kokoro, kokoro.voiceId);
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
    return (
      <p>Downloading and checking Kokoro. You can leave this page{name ? `; ${name} is used once it is ready` : ""}.</p>
    );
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
  install,
  busy,
  sampling,
  onUse,
  onPlay,
  onStop,
}: {
  voice: VoiceTtsStatus;
  install: ReturnType<typeof useBasicVoiceInstall>;
  busy: boolean;
  sampling: boolean;
  onUse: () => void;
  onPlay: () => void;
  onStop: () => void;
}) {
  if (voice.readiness !== "ready" || install.installing) {
    return (
      <Button size="sm" loading={install.installing} loadingLabel="Installing…" onClick={install.start}>
        {voice.readiness === "broken" ? "Install the basic voice again" : "Install the basic voice"} (
        {voice.starterVoice.approxSizeLabel})
      </Button>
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
