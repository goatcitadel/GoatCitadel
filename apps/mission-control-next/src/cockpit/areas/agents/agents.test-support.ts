import type { AgentProfileRecord } from "@goatcitadel/contracts";

export const agentRecord = (change: Partial<AgentProfileRecord> = {}): AgentProfileRecord => ({
  revision: 6,
  agentId: "release",
  roleId: "release-reviewer",
  name: "Release reviewer",
  title: "Release checks",
  summary: "Checks a release before it goes out.",
  specialties: ["releases"],
  aliases: [],
  defaultTools: [],
  isBuiltin: false,
  editable: true,
  lifecycleStatus: "active",
  status: "idle",
  sessionCount: 0,
  activeSessions: 0,
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-30T10:00:00.000Z",
  ...change,
});
