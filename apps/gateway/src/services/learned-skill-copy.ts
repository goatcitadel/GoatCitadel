import type { LearnedSkillFloorReason } from "@goatcitadel/contracts";

/** Why an improvement that passed the checks still waits. */
export type LearnedSkillImprovementAskReason = "yours_in_use" | "undone_before" | "not_in_use";
export type LearnedSkillAskReason =
  | LearnedSkillFloorReason
  | LearnedSkillImprovementAskReason
  | "setting_off"
  | "remote_hardened"
  | "decided"
  | "failed";
export type LearnedSkillActivation = { status: "switched_on" } | { status: "asks"; reason: LearnedSkillAskReason };

/** Says only what was checked. None of it claims the skill works. */
export const LEARNED_SKILL_SWITCHED_ON_COPY =
  "It came from this chat and passed the safety checks. It hasn't been tested on new tasks.";
/** A `/learn` skill comes from the same correction in several chats. */
export const LEARNED_CORRECTION_SWITCHED_ON_COPY =
  "It came from your corrections in 3 chats and passed the safety checks. It hasn't been tested on new tasks.";

export const LEARNED_SKILL_ASK_COPY: Readonly<Record<LearnedSkillAskReason, string>> = {
  outside_content:
    "A chat it came from used a web page, a file or other outside content, so it didn't switch on by itself.",
  unattended_source: "A scheduled or automatic run took part in a chat it came from, so it didn't switch on by itself.",
  not_private_chat: "It didn't come from an active private chat of yours, so it didn't switch on by itself.",
  sources_changed: "The work it came from has changed since, so it didn't switch on by itself.",
  scan_not_clean: "The safety scan found something to look at, so it didn't switch on by itself.",
  adds_permissions: "It asks for tools or access of its own, so it didn't switch on by itself.",
  has_program: "It includes code, so it didn't switch on by itself.",
  bundled_name: "It has the same name as a built-in skill, so it didn't switch on by itself.",
  correction_not_clean: "The correction couldn't be confirmed as yours, so it didn't switch on by itself.",
  not_governed: "Its records couldn't be checked, so it didn't switch on by itself.",
  setting_off: "Switching on learned skills automatically is off in Settings.",
  remote_hardened: "Shared remote installs always ask first.",
  decided: "You declined or switched off this skill earlier.",
  yours_in_use: "You switched this skill on yourself, so improvements wait for you.",
  undone_before: "You undid a change to this skill earlier, so improvements wait for you.",
  not_in_use: "The version it improves is no longer in use.",
  failed: "The checks couldn't finish, so it didn't switch on by itself.",
};

export const LEARNED_SKILL_CANNOT_SWITCH_ON_COPY =
  "The work it came from has changed since, so it can't be switched on.";
export const LEARNED_SKILL_ARCHIVED_COPY = "It wasn't used for 30 days.";
export const LEARNED_SKILL_SYSTEM_OFF_COPY = "GoatCitadel switched it off after a later check.";
