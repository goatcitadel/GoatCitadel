import { createHash } from "node:crypto";
import type { ChatAttachmentRecord } from "@goatcitadel/contracts";
import type { AsyncStorage } from "@goatcitadel/storage";

/** Index a generated result only after the Chat attachment has been stored. */
export async function recordGeneratedMediaArtifact(
  storage: Pick<AsyncStorage, "chatGeneratedArtifacts">,
  attachment: ChatAttachmentRecord,
  turnId: string,
  kind: "image" | "video",
  durationSeconds?: number,
): Promise<void> {
  const { attachmentId, sessionId, workspaceId, projectId, fileName, mimeType, sizeBytes, sha256, createdAt } =
    attachment;
  const content = JSON.stringify({ attachmentId, fileName, mimeType, sizeBytes, sha256, durationSeconds });
  await storage.chatGeneratedArtifacts.create({
    artifactId: `media-${attachmentId}`,
    sessionId,
    workspaceId,
    projectId,
    turnId,
    kind,
    title: fileName,
    content,
    contentHash: createHash("sha256").update(content).digest("hex"),
    sourceSurface: "chat",
    version: 1,
    createdAt,
    updatedAt: createdAt,
  });
}
