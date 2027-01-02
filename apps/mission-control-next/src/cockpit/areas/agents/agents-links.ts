/** Addresses in the Agents area. Kept free of anything else, because the command palette and Library read it too. */
export const AGENTS_HREF = "/agents";
export const IMPORTED_AGENTS_HREF = `${AGENTS_HREF}?view=catalog`;
export const NEW_AGENT_HREF = `${AGENTS_HREF}?view=create`;
export const IMPORT_AGENT_HREF = `${NEW_AGENT_HREF}&start=import`;
export const TEMPLATES_HREF = `${AGENTS_HREF}?view=templates`;
export const TESTING_HREF = `${AGENTS_HREF}?view=testing`;
export const ACTIVITY_HREF = `${AGENTS_HREF}?view=activity`;

export const AGENTS_TABS = [
  { id: "mine", label: "My Agents", href: AGENTS_HREF },
  { id: "templates", label: "Templates", href: TEMPLATES_HREF },
  { id: "testing", label: "Testing", href: TESTING_HREF },
  { id: "activity", label: "Activity", href: ACTIVITY_HREF },
  { id: "imported", label: "Imported", href: IMPORTED_AGENTS_HREF },
] as const;

export const agentHref = (agentId: string) => `${AGENTS_HREF}?${new URLSearchParams({ agentId })}`;
export const agentHistoryHref = (agentId: string) =>
  `${AGENTS_HREF}?${new URLSearchParams({ agentId, view: "history" })}`;
export const testRunHref = (testId: string) => `${AGENTS_HREF}?${new URLSearchParams({ view: "testing", testId })}`;
export const importedAgentHref = (entryId: string) =>
  `${AGENTS_HREF}?${new URLSearchParams({ view: "catalog", entryId })}`;
