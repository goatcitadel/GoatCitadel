import { useId, useRef, type KeyboardEvent, type Ref } from "react";
import { readsLine } from "../chat/code-mode-request-copy";
import type { InboxRowAction } from "./inbox-row-action";

const SCROLL_KEYS = ["ArrowDown", "ArrowUp", "Home", "End"];
const NO_ATTACHMENT_NAMES: ReadonlyMap<string, string> = new Map();

/** Exact text that is never cut: it wraps, then scrolls inside its own block. */
function ExactBlock({ label, children }: { label?: string; children: string }) {
  const block = useRef<HTMLPreElement>(null);
  const keepScrollKeys = (event: KeyboardEvent) => {
    // The list moves between rows on these keys; a block with more to read scrolls with them instead.
    if (SCROLL_KEYS.includes(event.key) && block.current && block.current.scrollHeight > block.current.clientHeight)
      event.stopPropagation();
  };
  return (
    <pre
      ref={block}
      role="group"
      aria-label={label}
      tabIndex={0}
      onKeyDown={keepScrollKeys}
      className="max-h-48 min-w-0 max-w-full overflow-auto whitespace-pre-wrap break-words rounded-md bg-sunken p-2 font-mono text-xs text-fg"
    >
      {children}
    </pre>
  );
}

/** The whole action of a request, shown in its Inbox row before anything can be approved there. */
export function InboxRowRequest({
  action,
  headingId,
  focusRef,
}: {
  action: InboxRowAction;
  /** The row's heading, which joins this group's name. */
  headingId?: string;
  focusRef: Ref<HTMLDivElement>;
}) {
  const id = useId();
  return (
    <div
      ref={focusRef}
      id={id}
      role="group"
      aria-labelledby={headingId ? `${id} ${headingId}` : undefined}
      aria-label="Requested action"
      tabIndex={-1}
      className="min-w-0 space-y-2 text-sm text-fg-secondary"
    >
      {action.kind === "tool" ? <ToolRequest action={action} /> : <CodeRequest action={action} />}
    </div>
  );
}

const LINE_MAX_CHARS = 300;

/** Labelled lines; one with several lines, or too long to read as one, keeps its exact text in its own block. */
function Facts({ facts }: { facts: string[] }) {
  return facts.map((fact) =>
    fact.length > LINE_MAX_CHARS || /[\r\n]/u.test(fact) ? (
      <ExactBlock key={fact} label="Request detail">
        {fact}
      </ExactBlock>
    ) : (
      <p key={fact} className="wrap-anywhere">
        {fact}
      </p>
    ),
  );
}

function ToolRequest({ action }: { action: Extract<InboxRowAction, { kind: "tool" }> }) {
  return (
    <>
      <ExactBlock label="Exact action">{action.block.join("\n")}</ExactBlock>
      <Facts facts={action.facts} />
    </>
  );
}

function CodeRequest({ action }: { action: Extract<InboxRowAction, { kind: "code" }> }) {
  return (
    <>
      <p className="wrap-anywhere">
        {action.reads.length ? `Reads ${readsLine(action.reads, NO_ATTACHMENT_NAMES)}` : "Reads no files"}
      </p>
      <Facts facts={[...(action.input ? [`Input: ${action.input}`] : []), ...action.facts]} />
      <details>
        <summary className="cursor-pointer font-medium text-accent">Show code</summary>
        <div className="mt-2 space-y-2">
          {/* The line above names files by their last part; the full paths are here. */}
          {action.reads.length ? (
            <ul aria-label="Files it reads" className="list-disc pl-5">
              {action.reads.map((entry) => (
                <li key={entry} className="wrap-anywhere">
                  {entry}
                </li>
              ))}
            </ul>
          ) : null}
          {action.language ? <p>Language: {action.language}</p> : null}
          <ExactBlock label="Code to run">{action.source}</ExactBlock>
        </div>
      </details>
    </>
  );
}
