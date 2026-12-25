import { useIsMutating, useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
import type { VoiceTtsStatus } from "@goatcitadel/contracts";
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

/** A status read that started before a change finished must not replace the change's outcome. */
function useShowOutcome() {
  const client = useQueryClient();
  return async (next: VoiceTtsStatus) => {
    await client.cancelQueries({ queryKey: STATUS_KEY, exact: true });
    client.setQueryData(STATUS_KEY, next);
  };
}

/** Installs the basic voice. An install keeps running when the operator leaves this page, and still shows on return. */
export function useBasicVoiceInstall() {
  const install = useMutation({ mutationKey: INSTALL_KEY, mutationFn: installVoiceTts, onSuccess: useShowOutcome() });
  const installing = useIsMutating({ mutationKey: INSTALL_KEY }) > 0;
  const last = useMutationState({ filters: { mutationKey: INSTALL_KEY }, select: (m) => m.state.status }).at(-1);
  return {
    start: () => install.mutate(),
    installing,
    failedHere: install.isError,
    failed: install.isError || (!install.isPending && !install.isSuccess && last === "error"),
  };
}

export type VoiceChange =
  | { kind: "download"; voiceId: string }
  | { kind: "cancel" }
  /** Null goes back to the basic voice. */
  | { kind: "choose"; voiceId: string | null };

/** Saves changes one after another, so the last one made is the one that stays. */
export function useVoiceChange() {
  return useMutation({
    scope: { id: "spoken-reply-voice" },
    mutationFn: (change: VoiceChange) => {
      if (change.kind === "download") return installKokoroVoice(change.voiceId);
      if (change.kind === "cancel") return cancelKokoroInstall();
      return chooseSpokenReplyVoice(change.voiceId);
    },
    onSuccess: useShowOutcome(),
  });
}

/** Has the Gateway say one sentence with whichever voice is in use. */
export async function currentVoiceSample(signal: AbortSignal): Promise<string> {
  const { bytesBase64, mimeType } = await synthesizeVoice({ text: SAMPLE_TEXT }, signal);
  const bytes = Uint8Array.from(atob(bytesBase64), (character) => character.charCodeAt(0));
  return URL.createObjectURL(new Blob([bytes], { type: mimeType }));
}
