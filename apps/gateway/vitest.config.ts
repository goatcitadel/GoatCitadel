import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { resolveLocalTestMaxWorkers, restoredTestExclude } from "../../vitest.shared";

const configDir = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      {
        find: "@goatcitadel/contracts/approval-target",
        replacement: path.resolve(configDir, "../../packages/contracts/src/approval-target.ts"),
      },
      {
        find: "@goatcitadel/contracts/chat-continue-message",
        replacement: path.resolve(configDir, "../../packages/contracts/src/chat-continue-message.ts"),
      },
      {
        find: "@goatcitadel/contracts/startup-reads",
        replacement: path.resolve(configDir, "../../packages/contracts/src/gateway-startup-reads.ts"),
      },
      {
        find: "@goatcitadel/contracts/remote-worker-runtime-node",
        replacement: path.resolve(configDir, "../../packages/contracts/src/remote-worker-runtime-node.ts"),
      },
      {
        find: "@goatcitadel/contracts/mesh-schema-node",
        replacement: path.resolve(configDir, "../../packages/contracts/src/mesh-schema-node.ts"),
      },
      {
        find: "@goatcitadel/contracts/citadel-vault-node",
        replacement: path.resolve(configDir, "../../packages/contracts/src/citadel-vault-node.ts"),
      },
      {
        find: "@goatcitadel/contracts/voice-reply-tags",
        replacement: path.resolve(configDir, "../../packages/contracts/src/voice-reply-tags.ts"),
      },
      {
        find: "@goatcitadel/contracts/spawn-env",
        replacement: path.resolve(configDir, "../../packages/contracts/src/spawn-env.ts"),
      },
      {
        find: "@goatcitadel/contracts/external-source-chat",
        replacement: path.resolve(configDir, "../../packages/contracts/src/external-source-chat.ts"),
      },
      {
        find: "@goatcitadel/contracts",
        replacement: path.resolve(configDir, "../../packages/contracts/src/index.ts"),
      },
      {
        find: "@goatcitadel/session-control-client/http",
        replacement: path.resolve(configDir, "../../packages/session-control-client/src/http-internal.ts"),
      },
      {
        find: "@goatcitadel/session-control-client",
        replacement: path.resolve(configDir, "../../packages/session-control-client/src/index.ts"),
      },
      {
        find: "@goatcitadel/skills",
        replacement: path.resolve(configDir, "../../packages/skills/src/index.ts"),
      },
      {
        find: "@goatcitadel/extensions-sdk",
        replacement: path.resolve(configDir, "../../packages/extensions-sdk/src/index.ts"),
      },
      {
        find: "@goatcitadel/gateway-core",
        replacement: path.resolve(configDir, "../../packages/gateway-core/src/index.ts"),
      },
      {
        find: "@goatcitadel/storage",
        replacement: path.resolve(configDir, "../../packages/storage/src/index.ts"),
      },
      {
        find: "@goatcitadel/mesh-core",
        replacement: path.resolve(configDir, "../../packages/mesh-core/src/index.ts"),
      },
      {
        find: "@goatcitadel/memory-core",
        replacement: path.resolve(configDir, "../../packages/memory-core/src/index.ts"),
      },
      {
        find: "@goatcitadel/orchestration",
        replacement: path.resolve(configDir, "../../packages/orchestration/src/index.ts"),
      },
      {
        find: "@goatcitadel/policy-engine",
        replacement: path.resolve(configDir, "../../packages/policy-engine/src/index.ts"),
      },
    ],
  },
  test: {
    maxWorkers: resolveLocalTestMaxWorkers(),
    testTimeout: 15_000,
    hookTimeout: 15_000,
    exclude: [
      ...restoredTestExclude,
      "src/**/*.node.test.ts",
      "src/services/chat-generated-artifact-service.test.ts",
      "src/services/chat-thread-knowledge-service.test.ts",
    ],
  },
});
