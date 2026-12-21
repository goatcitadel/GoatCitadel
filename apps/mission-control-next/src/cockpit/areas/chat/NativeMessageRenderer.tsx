import { Fragment, lazy, Suspense } from "react";
import { AssistantMessageContainer } from "@goatcitadel/mission-control-shared/components/chat/AssistantMessageShell";
import { normalizeMathDelimiters } from "@goatcitadel/mission-control-shared/components/chat/math-delimiters";
import { cn } from "../../lib/cn";
const FormattedBody = lazy(async () => ({
  default: (await import("@goatcitadel/mission-control-shared/components/chat/AssistantMessageRenderer"))
    .AssistantMessageBody,
}));
type Props = Parameters<
  typeof import("@goatcitadel/mission-control-shared/components/chat/AssistantMessageRenderer").AssistantMessageRenderer
>[0];

/** Conservative fast path: anything that can affect Markdown or display normalization uses the existing owner. */
export function isPlainMessage(content: string): boolean {
  return (
    !content.includes("\0") &&
    (!content.includes("$") || (!content.includes("$$") && normalizeMathDelimiters(content) === content)) &&
    !/[\\\x60*_[\]<>~|&#=]/u.test(content) &&
    !/(?:https?:\/\/|www\.|@)/iu.test(content) &&
    !/^(?:[ \t]+|[-+]\s|[0-9]+[.)]\s|-+\s*$)/mu.test(content) &&
    !/[ \t]+(?:\r?\n|$)/u.test(content)
  );
}

function PlainMessageBody(props: Props) {
  const content = props.content.trim();
  const paragraphs = content ? content.replace(/\r\n?/gu, "\n").split(/\n[ \t]*\n+/u) : [];
  return (
    <div
      className={cn(
        "mc-assistant-markdown",
        props.role === "user" ? "mc-assistant-markdown-user" : "mc-assistant-markdown-assistant",
      )}
    >
      {paragraphs.map((paragraph, index) => (
        <Fragment key={index}>
          {index ? "\n" : null}
          <p>{paragraph}</p>
        </Fragment>
      ))}
    </div>
  );
}

export function NativeMessageRenderer(props: Props) {
  const plain = !props.running && isPlainMessage(props.content);
  return (
    <div
      className={cn(
        "mc-assistant-renderer mc-assistant-renderer-markdown",
        props.running ? "mc-assistant-renderer-running" : "",
        `mc-assistant-stream-${props.streamPresentationMode ?? "smooth"}`,
        props.className,
      )}
    >
      <AssistantMessageContainer role={props.role} content={props.content} running={props.running}>
        {plain ? (
          <PlainMessageBody {...props} />
        ) : (
          <Suspense fallback={<p role="status">Formatting response…</p>}>
            <FormattedBody {...props} />
          </Suspense>
        )}
      </AssistantMessageContainer>
    </div>
  );
}
