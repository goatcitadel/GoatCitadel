import { useCallback, useEffect } from "react";
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";

/** What a panel remembers while it is closed: closing it, or showing it larger, mounts its parts anew. */
export function useKeptState<T extends object>(
  key: string,
  empty: T,
): [now: T, change: (next: (now: T) => Partial<T>) => void, read: () => T] {
  const client = useQueryClient();
  const { data = empty } = useQuery<T>({
    queryKey: ["panel-state", key],
    queryFn: skipToken,
    initialData: empty,
    staleTime: Infinity,
    gcTime: Infinity,
  });
  const change = useCallback(
    (next: (now: T) => Partial<T>) => {
      client.setQueryData<T>(["panel-state", key], (now = empty) => ({ ...now, ...next(now) }));
    },
    [client, empty, key],
  );
  // For a step that began before this was drawn.
  const read = useCallback(() => client.getQueryData<T>(["panel-state", key]) ?? empty, [client, empty, key]);
  return [data, change, read];
}

/** Forgets a problem along with the part that showed it: when the panel is opened again it may be long fixed. */
export function usePassingProblem<P>(
  problem: P | undefined,
  keep: (change: (now: { problem?: P }) => { problem?: P }) => void,
) {
  useEffect(() => {
    if (!problem) return undefined;
    return () => keep((now) => (now.problem === problem ? { problem: undefined } : {}));
  }, [keep, problem]);
}
