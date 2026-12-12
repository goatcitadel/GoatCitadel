import { expect, it } from "vitest";
import type { ChatCompletionResponse } from "@goatcitadel/contracts";
import { runErrandLoop, type ErrandLoopDeps } from "./errand-loop.js";

it("changes direction on a frozen listing with a scripted model", async () => {
  for (let trial = 0; trial < 5; trial++) {
    let actions = 0;
    const deps: ErrandLoopDeps = {
      browser: {
        captureForModel: async () => Buffer.from("listing"),
        captureForPeople: async () => Buffer.from("listing"),
        currentUrl: () => (actions ? "https://store.example/box" : "about:blank"),
        describeTarget: async () => null,
        describeFocused: async () => null,
        overlay: {} as never,
        runActions: async (batch, before) => {
          await before(batch[0]!, 0);
          actions++;
          return { ran: 1, halted: false };
        },
      },
      now: () => actions * 100,
      signal: new AbortController().signal,
      onProgress: () => {},
      requestApproval: async () => "denied",
      waitForHandBack: async () => "stopped",
      callModel: async (req): Promise<ChatCompletionResponse> => {
        const pivot = JSON.stringify(req.messages.at(-1)).includes("change strategy");
        const done = actions >= 10 || pivot;
        const action = actions
          ? { type: "scroll", x: 200, y: 200, scroll_y: 300, scroll_x: 0 }
          : { type: "navigate", url: "https://store.example/box" };
        return {
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: done ? "Box $99 at Store" : "",
                ...(!done
                  ? {
                      tool_calls: [
                        {
                          id: "c" + actions,
                          type: "function",
                          function: {
                            name: "computer",
                            arguments: JSON.stringify({ actions: [action], about_to: "Compare stock" }),
                          },
                        },
                      ],
                    }
                  : {}),
              },
            },
          ],
        };
      },
    };
    const result = await runErrandLoop(deps, { goal: "compare booster box prices" });
    expect(result.answer).toContain("$99");
    expect(result.modelRequests).toBe(4);
    expect(actions).toBe(3);
  }
});
