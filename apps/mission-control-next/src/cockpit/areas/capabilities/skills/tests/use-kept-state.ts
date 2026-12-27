import { useCallback } from "react";
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";

/** What a panel remembers while it is closed: closing it, or showing it larger, mounts its parts anew. */
export function useKeptState<T extends object>(key: string, empty: T): [T, (change: (now: T) => Partial<T>) => void] {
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
  return [data, change];
}
