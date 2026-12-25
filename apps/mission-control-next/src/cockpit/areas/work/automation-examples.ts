/** The text an automation recipe is drafted from. Success criteria and constraints hold one entry per line. */
export type AutomationText = {
  taskDescription: string;
  trigger: string;
  frequency: string;
  successCriteria: string;
  constraints: string;
};
export type AutomationStart = "morning" | "folder" | "weekly" | "blank";

const BLANK: AutomationText = {
  taskDescription: "",
  trigger: "",
  frequency: "",
  successCriteria: "",
  constraints: "",
};

/** The starting points, in the order they are offered. An example only fills the form with text to edit. */
export const AUTOMATION_STARTS: readonly {
  id: AutomationStart;
  title: string;
  description: string;
  text: AutomationText;
}[] = [
  {
    id: "morning",
    title: "Morning summary",
    description: "What needs you today, every weekday at 8:00.",
    text: {
      taskDescription:
        "Write a short morning summary: decisions waiting for me, work that failed overnight, and today’s calendar.",
      trigger: "A time of day",
      frequency: "Weekdays at 8:00, my time zone",
      successCriteria: "Fits on one screen\nEvery item links to where I can act on it",
      constraints: "Read only\nDo not send it to anyone else",
    },
  },
  {
    id: "folder",
    title: "Watch a folder",
    description: "Checks one folder every hour in the daytime and tells you what is new.",
    text: {
      taskDescription: "Look in the Invoices folder and tell me about new or changed files, with one line on each.",
      trigger: "A regular check. It does not react the moment a file changes.",
      frequency: "Every hour from 8:00 to 18:00, my time zone",
      successCriteria: "Each new file is reported once\nNothing is said when nothing changed",
      constraints: "Read only\nOnly look in this folder",
    },
  },
  {
    id: "weekly",
    title: "Weekly review",
    description: "What got done and what is stuck, on Friday afternoon.",
    text: {
      taskDescription:
        "Review this week’s work: what finished, what is blocked and why, and what to start with on Monday.",
      trigger: "A time of day",
      frequency: "Fridays at 16:00, my time zone",
      successCriteria: "Finished, blocked and next are separate lists\nEach blocked item says what it waits for",
      constraints: "Read only\nDo not change any task",
    },
  },
  { id: "blank", title: "Start blank", description: "Write your own from nothing.", text: BLANK },
];

const FIELDS = Object.keys(BLANK) as (keyof AutomationText)[];
const sameText = (a: AutomationText, b: AutomationText) => FIELDS.every((field) => a[field] === b[field]);
export const automationStartText = (start: AutomationStart | ""): AutomationText =>
  AUTOMATION_STARTS.find((item) => item.id === start)?.text ?? BLANK;

/** Whether the form holds the operator's own words: something other than the starting point it came from, or nothing. */
export const hasOwnAutomationText = (start: AutomationStart | "", text: AutomationText): boolean =>
  !sameText(text, BLANK) && !sameText(text, automationStartText(start));
