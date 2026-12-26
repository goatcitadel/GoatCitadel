import type { ChatThreadTurnRecord, ChatWorkOverlap } from "@goatcitadel/contracts";
import { fetchChatWorkCoordination } from "@goatcitadel/mission-control-shared/api/chat-work-coordination";
import { useQuery } from "@tanstack/react-query";
import { Callout } from "../../ui/Callout";
import { NativeOwnerLink } from "../../ui/NativeOwnerLink";
import { chatSelectionHref } from "./chat-selection-evidence";

const POLL_MS = 2_000;
const MAX_FILE_NAMES = 3;

/** The other chats that change the same file, or look up the same thing. Shown while this chat works on its reply. */
export function ChatWorkOverlaps({ turn }: { turn: ChatThreadTurnRecord }) {
  const { sessionId } = turn.trace;
  const { data, isError } = useQuery({
    queryKey: ["chat", "work-coordination", sessionId],
    queryFn: ({ signal }) => fetchChatWorkCoordination(sessionId, signal),
    // Only a search or a file change can overlap.
    enabled: turn.toolRuns.length > 0,
    refetchInterval: POLL_MS,
    retry: false,
    // An earlier reading says nothing about what the other chat does now.
    staleTime: 0,
    gcTime: 0,
  });
  if (isError) return null;
  return groupByChat(data?.items ?? []).map((overlaps) => (
    <OverlapNotice key={`${overlaps[0].kind} ${overlaps[0].sessionId}`} overlaps={overlaps} />
  ));
}

function OverlapNotice({ overlaps }: { overlaps: Overlaps }) {
  const [{ kind, sessionId, title }] = overlaps;
  return (
    <div role="note" aria-label="Work in another chat" className="mt-3">
      <Callout announce={false} tone={kind === "file" ? "warning" : "info"}>
        <span className="mr-1">{describe(overlaps)}</span>{" "}
        <NativeOwnerLink
          href={chatSelectionHref({ sessionId })}
          scope={sessionId}
          aria-label={title ? `Open chat: ${title}` : undefined}
          className="cockpit-target"
        >
          Open chat
        </NativeOwnerLink>
      </Callout>
    </div>
  );
}

type Overlaps = [ChatWorkOverlap, ...ChatWorkOverlap[]];

/** One notice for everything of a kind that is shared with one chat. */
function groupByChat(items: ChatWorkOverlap[]): Overlaps[] {
  const groups = new Map<string, Overlaps>();
  for (const item of items) {
    const { kind, sessionId } = item;
    const key = `${kind} ${sessionId}`;
    const group = groups.get(key);
    groups.set(key, group ? [...group, item] : [item]);
  }
  return [...groups.values()];
}

function describe(overlaps: Overlaps): string {
  const [{ kind }] = overlaps;
  if (kind === "search_wait") return "Waiting for the same search in another chat";
  if (kind === "topic") return "Another chat is looking up the same topic";
  const names = [...new Set(overlaps.flatMap(({ label }) => label ?? []))].slice(0, MAX_FILE_NAMES);
  const more = names.length > 0 && names.length < overlaps.length;
  return `Another chat is editing the same ${overlaps.length > 1 ? "files" : "file"}${names.length ? `: ${names.join(", ")}` : ""}${more ? " and more" : ""}`;
}
