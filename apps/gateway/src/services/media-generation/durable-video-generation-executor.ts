import type { DurableRunRecord } from "@goatcitadel/contracts";
import {
  completeDurableWorkflowRun,
  failDurableWorkflowRun,
  lockExpectedFreshExecutionLease,
  runDurableCompletionTransaction,
  type DurableWorkflowCompletionHost,
  type DurableWorkflowExecutor,
} from "../durable-execution-service.js";
import {
  executeVideoGeneration,
  readVideoWorkflowPayload,
  type VideoWorkflowPorts,
} from "./video-generation-workflow.js";

export type DurableVideoGenerationWorkflowHost = DurableWorkflowCompletionHost & {
  videoPorts(run: DurableRunRecord): Omit<VideoWorkflowPorts, "readCheckpoint" | "checkpoint">;
  assertVideoAuthority(run: DurableRunRecord, operationSubmitted?: boolean): Promise<void>;
};

export function createDurableVideoWorkflowExecutor(host: DurableVideoGenerationWorkflowHost): DurableWorkflowExecutor {
  return {
    isRecoverable: (run) =>
      readVideoWorkflowPayload(run)
        ? { recoverable: true }
        : { recoverable: false, reason: "Durable video generation payload is invalid." },
    execute: async (run, context) => {
      context?.signal?.throwIfAborted();
      const readCheckpoint: VideoWorkflowPorts["readCheckpoint"] = async (runId, kind) =>
        (await host.storage.durableRuns.getLatestCheckpointByKind(runId, kind))?.state;
      let operationSubmitted = Boolean(await readCheckpoint(run.runId, "video_operation_submitted"));
      await host.assertVideoAuthority(run, operationSubmitted);
      const result = await executeVideoGeneration(
        run,
        {
          ...host.videoPorts(run),
          readCheckpoint,
          checkpoint: async (runId, checkpointKind, state) => {
            context?.signal?.throwIfAborted();
            const recordsSubmission = checkpointKind === "video_operation_submitted";
            await host.assertVideoAuthority(run, operationSubmitted || recordsSubmission);
            await runDurableCompletionTransaction(host, async () => {
              if (!(await lockExpectedFreshExecutionLease(host, run))) {
                throw new Error("Durable video worker no longer owns this job.");
              }
              await host.storage.durableRuns.createCheckpoint({ runId, checkpointKind, state });
            });
            operationSubmitted ||= recordsSubmission;
          },
        },
        context?.signal,
      );
      if (result.status === "completed") {
        await completeDurableWorkflowRun(host, run, { ...result });
      } else {
        await failDurableWorkflowRun(host, run, { ...result });
      }
    },
  };
}
