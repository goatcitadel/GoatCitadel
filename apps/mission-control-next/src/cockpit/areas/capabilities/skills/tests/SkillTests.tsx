import type { CapabilitySkillItem, SkillTestsResponse } from "@goatcitadel/contracts";
import { describeApiError } from "@goatcitadel/mission-control-shared/api/describe-api-error";
import { useProjectAccess } from "@goatcitadel/mission-control-shared/hooks/use-current-access";
import { useUiPreferences } from "@goatcitadel/mission-control-shared/state/ui-preferences";
import type { UseQueryResult } from "@tanstack/react-query";
import { CHECKING_FOR_CHANGES, recordView } from "../../../../data/record-view";
import { Button } from "../../../../ui/Button";
import { Section } from "../../../../ui/Section";
import { OpenSkillTests } from "./OpenSkillTests";
import { SkillTestProblem } from "./SkillTestProblem";
import { useKeptFocus } from "./use-kept-focus";
import { useSkillTests } from "./use-skill-tests";

const INTRO =
  "Write what you'd ask and what a good answer must mention. The model then follows this skill, and GoatCitadel checks each answer. Tests run without GoatCitadel's tools, so nothing is opened, changed or sent. A model with a web search of its own may still search.";

/** A person's own tests for a skill: what they'd ask, what a good answer must mention, and how the model did. */
export function SkillTests({ item }: { item: CapabilitySkillItem }) {
  const { activeWorkspaceId } = useUiPreferences();
  const { identity } = useProjectAccess(activeWorkspaceId);
  return (
    <Section title="Test this skill" headingLevel={3} description={INTRO}>
      <Tests
        key={JSON.stringify([identity, item.skillId])}
        item={item}
        workspaceId={activeWorkspaceId}
        identity={identity}
      />
    </Section>
  );
}

function Tests({ item, workspaceId, identity }: { item: CapabilitySkillItem; workspaceId: string; identity: string }) {
  const { query, change } = useSkillTests(workspaceId, item.skillId, identity);
  const { record: tests, phase } = recordView(query);
  // Asking again clears the error while the read runs, and the button has to stay with its focus until it answers.
  const failed = phase === "error" || (!tests && query.isFetching && query.errorUpdateCount > 0);
  // `relative`: names for screen readers are placed absolutely, and would stretch the page behind the panel otherwise.
  return (
    <div {...useKeptFocus()} className="relative space-y-4">
      {failed ? <NotRead query={query} /> : null}
      {tests ? (
        <OpenSkillTests item={item} workspaceId={workspaceId} identity={identity} tests={tests} change={change} />
      ) : failed ? null : (
        <p className="text-sm text-fg-muted">{CHECKING_FOR_CHANGES}</p>
      )}
    </div>
  );
}

/** The tests couldn't be read, or not again: what is still on the page is then from before. */
function NotRead({ query }: { query: UseQueryResult<SkillTestsResponse> }) {
  const { data, error, isFetching, refetch } = query;
  const words = [
    data ? "What you see here may be out of date." : "This skill's tests couldn't load.",
    ...(error ? [describeApiError(error).summary] : []),
  ];
  return (
    <div className="space-y-2">
      <SkillTestProblem words={words.join(" ")} />
      <Button size="sm" loading={isFetching} loadingLabel="Checking…" onClick={() => void refetch()}>
        {data ? "Check again" : "Retry"}
      </Button>
    </div>
  );
}
