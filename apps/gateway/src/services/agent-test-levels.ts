import {
  TOOL_GROUPS,
  TOOLS_EVERY_AGENT_KEEPS,
  type AgentTestLevel,
  type AgentToolCeiling,
  type AgentToolCeilingLayer,
  type ChatSessionPrefsPatch,
} from "@goatcitadel/contracts";
import { ceilingOf } from "./agent-access-runtime.js";

/** Only tools that look things up. Connected services are left out, because nothing here knows what they change. */
const READ_TOOLS: readonly string[] = [
  "fs.read",
  "fs.list",
  "fs.stat",
  "project.files.list",
  "project.files.read",
  "file.read_range",
  "file.find",
  "code.search",
  "code.search_files",
  "git.status",
  "git.diff",
  "browser.search",
  "browser.navigate",
  "browser.extract",
  "http.get",
  "local_business.research",
  "citations.build",
  "memory.read",
  "memory.search",
  "session.search",
  "session.history",
  "docs.search",
  "docs.extract_text",
  "docs.read_bytes",
  "embeddings.query",
  "obsidian.search",
  "obsidian.read",
  "gmail.read",
  "gmail.get_message",
  "gmail.get_thread",
  "calendar.list",
  "calendar.list_calendars",
  "calendar.get_event",
  "calendar.free_busy",
];

/** Nobody answers a question in a test. */
const ASKS_THE_USER = "user_input.request";

/** Work that would leave the test: another agent's, later work, and messages to people. */
const LEAVES_THE_TEST: readonly string[] = [
  "agent.fanout",
  "schedule.manage",
  "chat.reminder.preview",
  ASKS_THE_USER,
  "webhook.send",
  "smtp.send",
  "gmail.send",
  "gmail.send_draft",
  "gmail.reply",
  "gmail.forward",
  "calendar.respond_event",
  ...TOOL_GROUPS.filter((group) => group.id === "messaging").flatMap((group) => group.toolNames),
];

const LIMITS: Record<AgentTestLevel, Omit<AgentToolCeilingLayer, "source">> = {
  answer_only: { allow: [], memory: "read_only" },
  read_only: {
    allow: [...TOOLS_EVERY_AGENT_KEEPS.filter((name) => name !== ASKS_THE_USER), ...READ_TOOLS],
    approvals: "refuse",
    memory: "read_only",
  },
  real_tools: { deny: [...LEAVES_THE_TEST], memory: "read_only" },
};

/** What a test may use at most. The Gateway joins it with the agent's own limits, so it never adds anything. */
export function agentTestCeiling(level: AgentTestLevel): AgentToolCeiling {
  return ceilingOf({ source: `test:${level}`, ...LIMITS[level] })!;
}

/** The hidden chat's settings: one agent, one model, and nothing that goes on after the answer. */
export function agentTestChatSettings(level: AgentTestLevel): ChatSessionPrefsPatch {
  return {
    ...(level === "answer_only" ? { webMode: "off" } : {}),
    subagentPolicy: "off",
    orchestrationEnabled: false,
    planningMode: "off",
    proactiveMode: "off",
    reflectionMode: "off",
    // A backup model would answer in place of the one under test.
    providerFallbacks: [],
  };
}
