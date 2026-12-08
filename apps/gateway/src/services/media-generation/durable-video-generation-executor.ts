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
      await host.assertVideoAuthority(run);
      const result = await executeVideoGeneration(
        run,
        {
          ...host.videoPorts(run),
          readCheckpoint: async (runId, kind) =>
            (await host.storage.durableRuns.getLatestCheckpointByKind(runId, kind))?.state,
          checkpoint: async (runId, checkpointKind, state) => {
            context?.signal?.throwIfAborted();
            await host.assertVideoAuthority(run, checkpointKind === "video_operation_submitted");
            await runDurableCompletionTransaction(host, async () => {
              if (!(await lockExpectedFreshExecutionLease(host, run))) {
                throw new Error("Durable video worker no longer owns this job.");
              }
              await host.storage.durableRuns.createCheckpoint({ runId, checkpointKind, state });
            });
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
