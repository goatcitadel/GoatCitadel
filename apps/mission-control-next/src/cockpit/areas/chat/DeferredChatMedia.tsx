import { lazy, type ComponentProps } from "react";
import type { ChatGeneratedArtifactReference } from "@goatcitadel/contracts";
import { DeferredChatLeaf } from "./DeferredChatLeaves";

const ChatGeneratedMedia = lazy(async () => ({
  default: (await import("./ChatGeneratedMedia")).ChatGeneratedMedia,
}));
const VideoFollowUpApproval = lazy(async () => ({
  default: (await import("./VideoFollowUpApproval")).VideoFollowUpApproval,
}));

export function DeferredGeneratedMedia({
  turnId,
  artifacts,
}: {
  turnId: string;
  artifacts?: readonly ChatGeneratedArtifactReference[];
}) {
  const media = artifacts?.filter(
    (artifact) => artifact.media && (artifact.kind === "image" || artifact.kind === "video"),
  );
  if (!media?.length) return null;
  return (
    <DeferredChatLeaf label="Generated media" identity={turnId}>
      <ChatGeneratedMedia artifacts={media} />
    </DeferredChatLeaf>
  );
}

export function DeferredVideoFollowUpApproval(props: ComponentProps<typeof VideoFollowUpApproval>) {
  if (props.approval.preview.videoPreapprovalOffered !== true) return null;
  return (
    <DeferredChatLeaf label="Video follow-up approval" identity={props.approval.approvalId} loadingVisible={false}>
      <VideoFollowUpApproval {...props} />
    </DeferredChatLeaf>
  );
}
