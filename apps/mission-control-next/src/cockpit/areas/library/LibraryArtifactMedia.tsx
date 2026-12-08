import type {
  ChatGeneratedArtifactKind,
  ChatGeneratedArtifactMediaFilter,
  ChatGeneratedMediaReference,
} from "@goatcitadel/contracts";
import { Film, Image as ImageIcon } from "lucide-react";
import { GeneratedMediaPreview } from "../chat/ChatGeneratedMedia";

export const MEDIA_FILTERS = {
  media: "Media",
  image: "Images",
  video: "Videos",
  other: "Other artifacts",
} satisfies Record<ChatGeneratedArtifactMediaFilter, string>;

export function LibraryMediaThumbnail({
  kind,
  media,
}: {
  kind: ChatGeneratedArtifactKind;
  media: ChatGeneratedMediaReference;
}) {
  return (
    <div className="relative grid size-12 shrink-0 place-items-center rounded-md border border-line-subtle bg-raised text-fg-secondary">
      {kind === "video" ? (
        <Film aria-hidden="true" size={18} />
      ) : (
        <>
          <ImageIcon aria-hidden="true" size={18} />
          <div className="absolute inset-0 [&_.mc-next-attachment-image-trigger]:size-full [&_.mc-next-attachment-inline-image]:size-full [&_.mc-next-attachment-inline-image]:rounded-md [&_.mc-next-attachment-inline-image]:object-cover">
            <GeneratedMediaPreview kind="image" media={media} thumbnail />
          </div>
        </>
      )}
    </div>
  );
}
