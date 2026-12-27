import { useMemo } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { SkillTestsResponse } from "@goatcitadel/contracts";
import { fetchSkillTests } from "@goatcitadel/mission-control-shared/api/capability-skill-tests";
import { queryKeys } from "../../../../data/query-keys";

const CHECK_EVERY_MS = 2_000;

/**
 * A skill's tests as they are saved, read again by themselves while a run is going. `identity` is who is asking, so
 * that a late answer never reaches someone who signed in since.
 */
export function useSkillTests(workspaceId: string, skillId: string, identity: string) {
  const client = useQueryClient();
  // Under the skill's own details: when the skill changes, a result has to say that it is about the older version.
  const queryKey = useMemo(
    () => [...queryKeys.capabilitySkillDetail(workspaceId, skillId), "tests", identity],
    [workspaceId, skillId, identity],
  );
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => fetchSkillTests({ workspaceId, skillId }, { signal }),
    refetchInterval: ({ state }) => (state.data?.run?.status === "running" ? CHECK_EVERY_MS : false),
    refetchOnMount: "always",
  });
  const { mutateAsync } = useMutation({
    // One after the other: each save has to know the version that the one before it made.
    scope: { id: JSON.stringify(queryKey) },
    mutationFn: async (ask: (shown: SkillTestsResponse) => Promise<SkillTestsResponse>) => {
      const shown = client.getQueryData<SkillTestsResponse>(queryKey);
      if (!shown) throw new Error("This skill's tests aren't here yet. Try again.");
      const answer = await ask(shown);
      // A read that began before this would bring back what was there earlier.
      await client.cancelQueries({ queryKey, exact: true });
      client.setQueryData(queryKey, answer);
    },
    // A refusal can mean that another window was faster, and a lost answer that it was saved after all.
    onError: () => client.invalidateQueries({ queryKey, exact: true }),
  });
  return { query, change: mutateAsync };
}
