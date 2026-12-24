import React, { act } from "react";
import type { ChatThreadResponse } from "@goatcitadel/contracts";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useSupersededTurnError } from "./useSupersededTurnError";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ERROR = "This answer stopped at your plan's usage limit. Retry once the limit resets.";
const setUiError = vi.fn();
let renderer: ReactTestRenderer | undefined;
beforeEach(() => setUiError.mockReset());
afterEach(async () => {
  await act(async () => renderer?.unmount());
  renderer = undefined;
});

const thread = (turnId: string, status: string, content: string) =>
  ({ turns: [{ turnId, trace: { status }, assistantMessage: { content } }] }) as unknown as ChatThreadResponse;
function Harness(props: { error: string | null; thread: ChatThreadResponse | null }) {
  useSupersededTurnError({ ...props, setUiError });
  return null;
}
async function show(error: string | null, value: ChatThreadResponse | null) {
  await act(async () => {
    if (renderer) renderer.update(<Harness error={error} thread={value} />);
    else renderer = create(<Harness error={error} thread={value} />);
  });
}

it("clears the error when a newer answer replaces the failed one that explained it", async () => {
  await show(ERROR, thread("t1", "failed", ERROR));
  expect(setUiError).not.toHaveBeenCalled();
  await show(ERROR, thread("t2", "completed", "Here is the plan."));
  expect(setUiError).toHaveBeenCalledExactlyOnceWith(null);
});

it("keeps an error no answer explained, and one the newer answer repeats", async () => {
  await show("The connection dropped", thread("t1", "completed", "Hello"));
  await show("The connection dropped", thread("t2", "completed", "Hello again"));
  await show(ERROR, thread("t3", "failed", ERROR));
  await show(ERROR, thread("t4", "failed", ERROR));
  expect(setUiError).not.toHaveBeenCalled();
});

it("keeps the same error when it comes back before the newer answer explains it", async () => {
  await show(ERROR, thread("t1", "failed", ERROR));
  await show(null, thread("t1", "failed", ERROR));
  await show(ERROR, thread("t2", "running", ""));
  expect(setUiError).not.toHaveBeenCalled();
});

it("keeps a different error that arrives with the newer answer", async () => {
  await show(ERROR, thread("t1", "failed", ERROR));
  await show("The connection dropped", thread("t2", "completed", "Hello"));
  expect(setUiError).not.toHaveBeenCalled();
});
