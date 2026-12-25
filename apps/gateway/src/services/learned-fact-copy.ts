import type { PersonalDetail } from "./learned-fact-checks.js";

export const LEARNED_FACT_SAVED_COPY = "From what you said in this chat.";
export const LEARNED_FACT_UNDONE_COPY = "Chat won’t use it or save it by itself again.";
export const LEARNED_FACT_DECLINED_COPY = "Chat won’t save it by itself.";

export const LEARNED_FACT_PERSONAL_COPY: Readonly<Record<PersonalDetail, string>> = {
  health: "Health details are saved only when you say so.",
  money: "Money details are saved only when you say so.",
  contact: "Where you live, your contact details and your dates are saved only when you say so.",
  people: "Details about other people are saved only when you say so.",
  belief: "Beliefs, politics, identity and legal matters are saved only when you say so.",
};

export const LEARNED_FACT_SECRET_COPY = "This looks like a password or code. Chat doesn’t save those.";
export const LEARNED_FACT_DECLINED_BEFORE_COPY = "You removed or turned down something like this before.";
export const LEARNED_FACT_NOT_ABOUT_YOU_COPY = "It isn’t clearly about you, so it didn’t save by itself.";
export const LEARNED_FACT_CHOOSE_COPY =
  "It may correct something already saved. Choose what it replaces in Library › Memory.";
export const learnedFactReplacesCopy = (saved: string) => `Saving it replaces “${saved}”`;
export const learnedFactConflictCopy = (saved: string) => `You already saved “${saved}” Saving this keeps both.`;
