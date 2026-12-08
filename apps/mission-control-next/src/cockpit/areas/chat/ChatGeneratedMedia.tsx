import { useEffect, useRef, useState } from "react";
import type { ChatGeneratedArtifactReference, ChatGeneratedMediaReference } from "@goatcitadel/contracts";
import { ChatAttachmentActions } from "@goatcitadel/mission-control-shared/components/chat/ChatAttachmentActions";
import { ChatAttachmentInlineMedia } from "@goatcitadel/mission-control-shared/components/chat/ChatAttachmentPreviewStack";
import { formatBytes } from "@goatcitadel/mission-control-shared/content/format";

/** Fetch attachment bytes only as the reader approaches a result in the transcript. */
export function GeneratedMediaPreview({
  kind,
  media,
  thumbnail = false,
}: {
  kind: "image" | "video";
  media: ChatGeneratedMediaReference;
  thumbnail?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    const target = ref.current;
    if (!target) return;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        setVisible(true);
        observer.disconnect();
      },
      { rootMargin: "200px" },
    );
    observer.observe(target);
    return () => observer.disconnect();
  }, []);
  return (
    <div ref={ref} className={thumbnail ? "h-full" : undefined}>
      <ChatAttachmentInlineMedia
        kind={kind}
        attachmentId={media.attachmentId}
        fileName={media.fileName}
        sizeBytes={media.sizeBytes}
        shouldLoad={visible}
        mimeType={media.mimeType}
        quiet={thumbnail}
      />
    </div>
  );
}

export function getGeneratedMedia(artifacts?: readonly ChatGeneratedArtifactReference[]) {
  return artifacts?.filter((artifact) => artifact.media && (artifact.kind === "image" || artifact.kind === "video"));
}

export function ChatGeneratedMedia({ artifacts }: { artifacts: readonly ChatGeneratedArtifactReference[] }) {
  return (
    <ul aria-label="Generated media" className="mt-3 grid max-w-lg gap-3">
      {artifacts.map(({ artifactId, kind, media }) => {
        if (!media || (kind !== "image" && kind !== "video")) return null;
        return (
          <li key={artifactId} className="min-w-0 rounded-lg border border-line-subtle bg-raised p-3">
            <GeneratedMediaPreview kind={kind} media={media} />
            <div className="flex flex-wrap items-center justify-between gap-2 pt-2">
              <div className="min-w-0">
                <p className="break-words text-sm font-medium text-fg">{media.fileName}</p>
                <p className="text-xs text-fg-muted">
                  {kind === "video" ? "Generated video" : "Generated image"} · {formatBytes(media.sizeBytes)}
                  {media.durationSeconds ? ` · ${media.durationSeconds}s` : ""}
                </p>
              </div>
              <ChatAttachmentActions attachmentId={media.attachmentId} fileName={media.fileName} showOpen={false} />
            </div>
          </li>
        );
      })}
    </ul>
  );
}
