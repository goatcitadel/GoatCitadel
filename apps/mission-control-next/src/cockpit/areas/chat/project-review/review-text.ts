import type {
  ProjectChangesState,
  ReviewFindingRecord,
  ReviewOmissionReason,
  ReviewRunRecord,
} from "@goatcitadel/contracts";
import { plural } from "@goatcitadel/mission-control-shared/content/format";
import type { StatusPresentation } from "@goatcitadel/mission-control-shared/content/status-vocabulary";
import { countFound, countLeft } from "./review-groups";
import { modelParts } from "./review-models";

/** Why a review can't start, and what the person can do about it: change the project, or look again. */
export const NOTHING_TO_REVIEW: Readonly<
  Record<Exclude<ProjectChangesState, "ready">, { text: string; next: ReadonlyArray<"edit" | "check"> }>
> = {
  no_folder: { text: "This project has no folder yet. Choose one to review the changes in it.", next: ["edit"] },
  missing: {
    text: "GoatCitadel can't find this project's folder. Create it or put it back, or choose another one.",
    next: ["edit", "check"],
  },
  outside: {
    text: "This project's folder, or the Git data it uses, is outside the folders that GoatCitadel may read. Choose a folder inside the workspace folder.",
    next: ["edit", "check"],
  },
  not_git: {
    text: "This project's folder isn't a Git repository. A review compares your files with the last commit, so set up Git in the folder and make a first commit.",
    next: ["check"],
  },
  no_commit: {
    text: "This project's repository has no commit to compare with yet. Make a first commit, then review what you change.",
    next: ["check"],
  },
  unchanged: {
    text: "Nothing changed since the last commit. Change something in the folder, then review it here.",
    next: ["check"],
  },
  too_many: {
    text: "Too many files changed to review them at once. Commit part of them, or have Git ignore generated files.",
    next: ["check"],
  },
};

export const OMISSIONS: Readonly<Record<ReviewOmissionReason, string>> = {
  binary: "not text",
  sensitive: "its name says that it may hold secrets",
  conflict: "has a merge conflict",
  not_a_file: "a link, or a folder with its own repository",
  unreadable: "couldn't be read",
  too_large: "too long to read with the rest",
};

export function modelsHint(chosen: number): string {
  return chosen > 2
    ? "The first reads the changes; each one after it checks the findings so far and adds what was missed."
    : "One reads the changes; a second checks the first one's findings and adds what it missed.";
}

/** How many files the models got to see. The rest changed too, but was left out. */
export function describeFilesRead({ changedFiles, project }: ReviewRunRecord): string {
  return plural(changedFiles.length - (project?.omittedFiles.length ?? 0), "file");
}

export function describePlace({ evidence, files }: ReviewFindingRecord): string | undefined {
  const [place] = evidence ?? [];
  if (!place?.path) return files.join(", ") || undefined;
  const { path, startLine, endLine = startLine } = place;
  if (startLine === undefined || endLine === undefined) return path;
  return `${path}, ${endLine > startLine ? `lines ${startLine} to ${endLine}` : `line ${startLine}`}`;
}

/** Files with text in them that a person would expect a review to have read. */
const EXPECTED: ReadonlySet<ReviewOmissionReason> = new Set(["too_large", "unreadable", "conflict"]);

/** What a finished review didn't cover. Without these words its row would look clean. */
function describeGaps(review: ReviewRunRecord): string[] {
  const unread = (review.project?.omittedFiles ?? []).filter(({ reason }) => EXPECTED.has(reason)).length;
  const parts = modelParts(review);
  return [
    ...(unread > 0 ? [`${plural(unread, "file")} not read`] : []),
    ...(parts.some(({ progress }) => progress === "failed")
      ? ["not checked by every model"]
      : parts.some(({ detail }) => detail)
        ? ["an answer had gaps"]
        : []),
  ];
}

/** How a review stands, in the few words that its row has room for. */
export function describeOutcome(review: ReviewRunRecord): StatusPresentation {
  const { status, findings } = review;
  const left = countLeft(findings);
  const toLookAt = left > 0 ? [`${plural(left, "finding")} to look at`] : [];
  switch (status) {
    case "queued":
    case "running":
      return { label: "Running", tone: "running" };
    case "failed":
      return { label: ["Didn't finish", ...toLookAt].join(" · "), tone: "failed" };
    case "cancelled":
      return { label: ["Stopped", ...toLookAt].join(" · "), tone: left > 0 ? "waiting" : "neutral" };
    case "completed": {
      if (left > 0) return { label: toLookAt.join(), tone: "waiting" };
      const gaps = describeGaps(review);
      return {
        label: [countFound(findings) > 0 ? "All handled" : "Nothing found", ...gaps].join(" · "),
        tone: gaps.length > 0 ? "neutral" : "done",
      };
    }
  }
}
