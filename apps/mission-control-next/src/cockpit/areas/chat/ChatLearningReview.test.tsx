// @vitest-environment happy-dom
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, expect, it, vi } from "vitest";
import type { TraceMemoryCandidateRecord, TurnLearningReceipt } from "@goatcitadel/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { replaceableLessonsKey } from "../library/LessonReplacementChoice";
import { ChatLearningReview } from "./ChatLearningReview";
import { ChatLearningReceipt } from "./ChatLearningReceipt";
vi.mock("@goatcitadel/mission-control-shared/api/memory", () => ({
  fetchTrustedMemoryLearnings: async () => ({ items: [] }),
}));
let tree: ReactTestRenderer;
afterEach(async () => {
  if (tree) await act(async () => tree.unmount());
});
const candidate = {
  candidateId: "c",
  workspaceId: "A",
  reviewHash: "a".repeat(64),
  status: "proposed",
  proposedInsight: "Use reproducible checks",
  sourceText: "Completed project work",
  sourceRefs: [],
  editEligibility: { allowed: true },
} as unknown as TraceMemoryCandidateRecord;
it("offers the exact lesson and direct save/reject without a redundant confirmation or automatic submission", async () => {
  const decide = vi.fn();
  await act(async () => {
    tree = create(<ChatLearningReview candidate={candidate} onDecision={decide} />);
  });
  expect(decide).not.toHaveBeenCalled();
  expect(JSON.stringify(tree.toJSON())).toContain(candidate.proposedInsight);
  await act(async () => tree.root.findByProps({ "data-learning-save": true }).props.onClick());
  expect(decide).toHaveBeenCalledWith(candidate, "promote");
});
it("shows which saved lesson a new one replaces", async () => {
  const replacing = {
    ...candidate,
    promotionEligibility: {
      allowed: true,
      replaces: { learningId: "old", insight: "Use quick checks", sourceHash: "b".repeat(64) },
    },
  };
  await act(async () => {
    tree = create(<ChatLearningReview candidate={replacing} onDecision={vi.fn()} />);
  });
  const text = JSON.stringify(tree.toJSON());
  expect(text).toContain("Replaces the saved lesson: ");
  expect(text).toContain("Use quick checks");
  expect(tree.root.findByProps({ "data-learning-save": true }).props.disabled).toBe(false);
});
it("asks which lesson a new one replaces and passes the choice with the decision", async () => {
  const unclear = {
    ...candidate,
    promotionEligibility: { allowed: false, needsChoice: true, reason: "Which saved preference should this replace?" },
  };
  const decide = vi.fn();
  const client = new QueryClient();
  client.setQueryData(replaceableLessonsKey("A"), { items: [] });
  await act(async () => {
    tree = create(
      <QueryClientProvider client={client}>
        <ChatLearningReview candidate={unclear} onDecision={decide} />
      </QueryClientProvider>,
    );
  });
  const save = () => tree.root.findByProps({ "data-learning-save": true });
  await vi.waitFor(() => expect(save().props.children).toBe("Save new lesson"));
  expect(JSON.stringify(tree.toJSON())).not.toContain("Which saved preference should this replace?");
  await act(async () => save().props.onClick());
  expect(decide).toHaveBeenCalledWith(unclear, "promote", { kind: "new" });
  client.clear();
});
it("keeps saved, recall-ready and actually-used evidence separate", async () => {
  const receipt = {
    proposals: [],
    applied: [{ kind: "memory", ref: "saved", state: "saved_not_ready", href: "/library/memory" }],
    usedSources: [
      { kind: "skill", ref: "admitted", sourceHash: "b".repeat(64), state: "used_in_turn", href: "/capabilities" },
    ],
    jobs: [],
    warnings: [],
  } as unknown as TurnLearningReceipt;
  await act(async () => {
    tree = create(<ChatLearningReceipt receipt={receipt} onDecision={vi.fn()} />);
  });
  const text = JSON.stringify(tree.toJSON());
  expect(text).toContain("Saved. Recall is still pending");
  expect(text).toContain("Included in this turn");
  expect(text).not.toContain("Getting smarter");
});
it("shows the owner clarification before a refused save and keeps rejection available", async () => {
  const clarification = {
    ...candidate,
    promotionEligibility: {
      allowed: false,
      reason: "Which saved preference should this replace? Name the preference in Chat to prepare a fresh correction.",
    },
  };
  await act(async () => {
    tree = create(<ChatLearningReview candidate={clarification} onDecision={vi.fn()} />);
  });
  expect(JSON.stringify(tree.toJSON())).toContain("Which saved preference should this replace?");
  expect(tree.root.findByProps({ "data-learning-save": true }).props.disabled).toBe(true);
  expect(tree.root.findAllByType("button").find((button) => button.children.includes("Reject"))?.props.disabled).toBe(
    false,
  );
});
