import { FileText, Loader2, Mic, MicOff, Pause, Volume2, type LucideIcon } from "lucide-react";
import type { VoiceTalkStripState } from "@goatcitadel/threaded-surface-core";
import { Button } from "../../ui/Button";

interface StripCopy {
  icon: LucideIcon;
  tone: string;
  title: string;
  detail: string;
}

/** Every state says whether the microphone is on, because talk mode keeps it open between turns. */
const COPY: Record<VoiceTalkStripState, StripCopy> = {
  listening: {
    icon: Mic,
    tone: "text-accent",
    title: "Listening",
    detail: "Microphone on. Sends after 3 seconds of quiet.",
  },
  transcribing: {
    icon: FileText,
    tone: "text-accent",
    title: "Writing down what you said",
    detail: "Microphone on. Done on the computer running GoatCitadel.",
  },
  thinking: {
    icon: Loader2,
    tone: "text-accent motion-safe:animate-spin",
    title: "Working on it",
    detail: "Microphone on. Your words were sent as a message.",
  },
  speaking: { icon: Volume2, tone: "text-accent", title: "Speaking", detail: "Microphone on. Talk to interrupt." },
  waiting: {
    icon: Pause,
    tone: "text-status-waiting",
    title: "Waiting on you",
    detail: "Microphone off. Talking continues after you decide above.",
  },
  blocked: {
    icon: MicOff,
    tone: "text-status-failed",
    title: "Microphone blocked",
    detail: "Allow it for this site in your browser, then try again.",
  },
};

/** Hands-free talk status above the message box, with the one control that ends or restarts it. */
export function ChatTalkStrip({ state, onToggle }: { state: VoiceTalkStripState | null; onToggle: () => void }) {
  if (!state) return null;
  const copy = COPY[state];
  const Icon = copy.icon;
  const blocked = state === "blocked";
  return (
    <div className="mt-2 flex items-center gap-3 rounded-md bg-sunken px-3 py-2">
      <Icon aria-hidden="true" className={`size-5 shrink-0 ${copy.tone}`} />
      <div className="min-w-0 flex-1">
        {/* Announces each change of state; the detail line is read with it only on demand. */}
        <p role="status" className="text-sm text-fg">
          {copy.title}
        </p>
        <p className="text-xs text-fg-secondary">{copy.detail}</p>
      </div>
      <Button
        type="button"
        size="sm"
        className="shrink-0 max-sm:min-h-11"
        aria-label={blocked ? undefined : "Stop talking"}
        onClick={onToggle}
      >
        {blocked ? "Try again" : "Stop"}
      </Button>
    </div>
  );
}
