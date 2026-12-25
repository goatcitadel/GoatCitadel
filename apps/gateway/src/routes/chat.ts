import type { FastifyPluginAsync } from "fastify";
import { registerChatProjectRoutes } from "./chat.projects.js";
import { registerChatSessionRoutes } from "./chat.sessions.js";
import { registerChatMessagingRoutes } from "./chat.messaging.js";
import { registerChatAttachmentRoutes } from "./chat.attachments.js";
import { registerChatArtifactRenderRoutes } from "./chat.artifact-render.js";
import { registerCanvasRoutes } from "./canvas.js";
import { hasOperatorControlPlaneAccess } from "../plugins/auth.js";
import { registerChatMessageRoutes } from "./chat.messages.js";
import { registerSessionControlRoutes } from "./session-control.js";
import { registerChatDelegateRoutes } from "./chat.delegate.js";
import { registerChatFanoutRoutes } from "./chat.fanout.js";
import { registerChatToolRoutes } from "./chat.tools.js";
import { registerChatMiscRoutes } from "./chat.misc.js";
import { registerChatCompactionBreakerActionRoutes } from "./chat.compaction-breaker-actions.js";
import { registerChatChangePlanRoutes } from "./chat.change-plans.js";
import { registerWorkflowSkillCaptureRoutes } from "./chat.skill-capture.js";
import { registerChatAssistantReadinessRoutes } from "./chat.assistant-readiness.js";
import { registerChatFollowThroughRoutes } from "./chat.follow-through.js";
import { registerChatGoalRunRoutes } from "./chat.goal-runs.js";
import { registerChatLearnedFactRoutes } from "./chat.learned-facts.js";
import { registerChatLearnedSkillRoutes } from "./chat.learned-skills.js";
import { registerChatLearningReceiptRoutes } from "./chat.learning-receipt.js";
import { registerChatContinuationRoutes } from "./chat.continuations.js";
import { registerChatFollowThroughSetupRoutes } from "./chat.follow-through-setup.js";

export const chatRoutes: FastifyPluginAsync = async (fastify) => {
  registerChatContinuationRoutes(fastify);
  registerChatFollowThroughSetupRoutes(fastify);
  registerChatProjectRoutes(fastify);
  registerChatSessionRoutes(fastify);
  registerChatMessagingRoutes(fastify);
  registerChatMessageRoutes(fastify);
  registerSessionControlRoutes(fastify);
  registerChatDelegateRoutes(fastify);
  registerChatFanoutRoutes(fastify);
  registerChatChangePlanRoutes(fastify);
  registerWorkflowSkillCaptureRoutes(fastify);
  registerChatAssistantReadinessRoutes(fastify);
  registerChatFollowThroughRoutes(fastify);
  registerChatLearningReceiptRoutes(fastify);
  registerChatLearnedSkillRoutes(fastify);
  registerChatGoalRunRoutes(fastify);
  registerChatLearnedFactRoutes(fastify);
  registerChatMiscRoutes(fastify);
  await registerChatCompactionBreakerActionRoutes(fastify);
  registerChatToolRoutes(fastify);
  registerChatAttachmentRoutes(fastify);
  registerChatArtifactRenderRoutes(fastify);
  if (fastify.services.canvasWidgets) {
    await fastify.register(async (canvas) => {
      canvas.addHook("preHandler", async (request, reply) => {
        if (!hasOperatorControlPlaneAccess(canvas, request.authActorSource)) {
          return reply.code(403).send({ error: "Canvas is available to operators." });
        }
      });
      registerCanvasRoutes(canvas, fastify.services.canvasWidgets!);
    });
  }
};
