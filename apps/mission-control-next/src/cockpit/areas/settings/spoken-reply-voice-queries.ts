import { useState } from "react";
import { useIsMutating, useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
import type { VoiceKokoroStatus } from "@goatcitadel/contracts";
import {
  cancelKokoroInstall,
  chooseSpokenReplyVoice,
  fetchVoiceTtsStatus,
  installKokoroVoice,
  installVoiceTts,
  synthesizeVoice,
} from "@goatcitadel/mission-control-shared/api/voice";

const STATUS_KEY = ["settings", "voice-tts"] as const;
const INSTALL_KEY = ["settings", "voice-tts", "install"] as const;
const CHANGE_KEY = ["settings", "voice-tts", "change"] as const;
const DOWNLOAD_POLL_MS = 1_000;
const SAMPLE_TEXT = "Hi, this is how spoken replies will sound.";

/** The saved voice, read again every second while Kokoro downloads. */
export function useSpokenVoiceStatus() {
  return useQuery({
    queryKey: STATUS_KEY,
    queryFn: fetchVoiceTtsStatus,
    refetchInterval: (query) => (query.state.data?.kokoro.state === "downloading" ? DOWNLOAD_POLL_MS : false),
  });
}

/**
 * Reads the status again after a change, and only then calls the change done or failed. The change's own answer, or a
 * read already under way, could be older than what another change has saved since. And a change whose answer got lost
 * may have been made all the same.
 */
function useReadAgain() {
  const client = useQueryClient();
  return () => client.invalidateQueries({ queryKey: STATUS_KEY, exact: true });
}

/** Installs the basic voice. An install keeps running when the operator leaves this page, and still shows on return. */
export function useBasicVoiceInstall() {
  const install = useMutation({ mutationKey: INSTALL_KEY, mutationFn: installVoiceTts, onSettled: useReadAgain() });
  const installing = useIsMutating({ mutationKey: INSTALL_KEY }) > 0;
  const last = useMutationState({ filters: { mutationKey: INSTALL_KEY }, select: (m) => m.state.status }).at(-1);
  return {
    start: () => install.mutate(),
    installing,
    failedHere: install.isError,
    failed: install.isError || (!install.isPending && !install.isSuccess && last === "error"),
  };
}

type VoiceChange =
  | { kind: "download"; voiceId: string }
  | { kind: "cancel" }
  /** Null goes back to the basic voice. */
  | { kind: "choose"; voiceId: string | null };

/**
 * Which of Kokoro's voices is chosen, and the ways to change that. Changes are saved one after another, so the last one
 * made is the one that stays. The saved voice, the changes on their way and the last click are all read here, in one
 * render: read apart, one could be older than another, and the list would jump back to the old voice for a moment.
 */
export function useKokoroChoice(kokoro: VoiceKokoroStatus | undefined) {
  const change = useMutation({
    mutationKey: CHANGE_KEY,
    scope: { id: "spoken-reply-voice" },
    mutationFn: (next: VoiceChange) => {
      if (next.kind === "download") return installKokoroVoice(next.voiceId);
      if (next.kind === "cancel") return cancelKokoroInstall();
      return chooseSpokenReplyVoice(next.voiceId);
    },
    onSettled: useReadAgain(),
  });
  const pending = useMutationState({
    filters: { mutationKey: CHANGE_KEY, status: "pending" },
    select: (mutation) => mutation.state.variables as VoiceChange,
  });
  /**
   * The last voice clicked. It counts while the Gateway can't keep a choice: before a download, or once it is cancelled.
   * A new object each time, so that clicking the same voice again still shows at once.
   */
  const [clicked, setClicked] = useState<{ voiceId?: string }>({});
  const installed = kokoro?.state === "installed";
  const downloading = kokoro?.state === "downloading";
  const starting = pending.some(({ kind }) => kind === "download");
  const cancelling = pending.some(({ kind }) => kind === "cancel");
  const canKeep = (installed || downloading) && !cancelling;
  /** The basic voice speaks, or is to stay after the download. */
  const basicChosen = installed ? !kokoro.inUse : downloading && !kokoro.voiceId;
  const saved = basicChosen ? undefined : (kokoro?.voiceId ?? kokoro?.voices[0]?.id);
  const onItsWay = pending.filter((next) => next.kind !== "cancel").at(-1);
  const selected = onItsWay ? (onItsWay.voiceId ?? undefined) : canKeep ? saved : (clicked.voiceId ?? saved);
  return {
    /** None when the basic voice is chosen. */
    selected,
    starting,
    cancelling,
    choosingBasic: onItsWay?.voiceId === null,
    failed: change.isError,
    choose: (voiceId: string) => {
      setClicked({ voiceId });
      if (canKeep || starting) change.mutate({ kind: "choose", voiceId });
    },
    chooseBasic: () => change.mutate({ kind: "choose", voiceId: null }),
    download: (voiceId: string) => change.mutate({ kind: "download", voiceId }),
    cancel: () => {
      setClicked({ voiceId: selected });
      change.mutate({ kind: "cancel" });
    },
  };
}

/** Has the Gateway say one sentence with whichever voice is in use. */
export async function currentVoiceSample(signal: AbortSignal): Promise<string> {
  const { bytesBase64, mimeType } = await synthesizeVoice({ text: SAMPLE_TEXT }, signal);
  const bytes = Uint8Array.from(atob(bytesBase64), (character) => character.charCodeAt(0));
  return URL.createObjectURL(new Blob([bytes], { type: mimeType }));
}
