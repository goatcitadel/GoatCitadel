import { useEffect, useRef, useState } from "react";
import { Button } from "../../ui/Button";
import { Callout } from "../../ui/Callout";
import { ChoiceCards } from "../../ui/ChoiceCards";
import {
  AUTOMATION_STARTS,
  automationStartText,
  hasOwnAutomationText,
  type AutomationStart,
  type AutomationText,
} from "./automation-examples";

/** Offers the starting points for a recipe, and asks before one replaces the operator's own words. */
export function WorkAutomationStart({
  start,
  text,
  disabled,
  onStart,
}: {
  start: AutomationStart | "";
  text: AutomationText;
  disabled: boolean;
  onStart: (start: AutomationStart, text: AutomationText) => void;
}) {
  const [asked, setAsked] = useState<AutomationStart>();
  const region = useRef<HTMLDivElement>(null);
  const keep = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (asked) keep.current?.focus();
  }, [asked]);
  function take(next: AutomationStart) {
    setAsked(undefined);
    onStart(next, automationStartText(next));
  }
  function answer(replace: boolean) {
    // The question goes away with the button that answered it, so focus returns to the starting points.
    const chosen = AUTOMATION_STARTS.findIndex((item) => item.id === (replace ? asked : start));
    region.current?.querySelectorAll<HTMLElement>("[aria-pressed]")[chosen]?.focus();
    if (replace && asked) take(asked);
    else setAsked(undefined);
  }
  const question = asked === "blank" ? "Clear your text and start blank?" : "Replace your text with the example?";
  return (
    <div ref={region} className="grid gap-3">
      <ChoiceCards
        label="Starting points"
        choices={AUTOMATION_STARTS}
        selected={start}
        disabled={disabled}
        onChoose={(next) => (hasOwnAutomationText(start, text) ? setAsked(next) : take(next))}
        className="sm:grid-cols-2 lg:grid-cols-4"
      />
      {asked ? (
        <div
          role="group"
          aria-label={question}
          onKeyDown={(event) => {
            if (event.key === "Escape") answer(false);
          }}
        >
          <Callout announce={false} tone="warning">
            <div className="flex flex-wrap items-center gap-2">
              <p className="min-w-0 flex-1 basis-56">You changed this recipe. {question}</p>
              <Button disabled={disabled} onClick={() => answer(true)}>
                Replace my text
              </Button>
              <Button ref={keep} onClick={() => answer(false)}>
                Keep my text
              </Button>
            </div>
          </Callout>
        </div>
      ) : null}
    </div>
  );
}
