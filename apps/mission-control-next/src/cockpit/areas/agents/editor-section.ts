import type { Dispatch, SetStateAction } from "react";
import type { AgentDraft, DraftProblem } from "./agent-draft";

export interface EditorSectionProps {
  draft: AgentDraft;
  onChange: Dispatch<SetStateAction<AgentDraft>>;
  disabled: boolean;
  /** Empty until the review was asked for, so a new form doesn't start out red. */
  problems: readonly DraftProblem[];
  workspaceId: string;
}

export const fieldError = (problems: readonly DraftProblem[], field: string) =>
  problems.find((problem) => problem.field === field)?.message;

/** Changes some fields, from the newest value. */
export const patchDraft = (onChange: EditorSectionProps["onChange"], change: Partial<AgentDraft>) =>
  onChange((current) => ({ ...current, ...change }));

export const EDITOR_TEXTAREA =
  "block max-h-96 w-full min-w-0 resize-y rounded-md border border-line-control bg-canvas px-3 py-2 text-md text-fg sm:text-sm disabled:opacity-60 [field-sizing:content]";
