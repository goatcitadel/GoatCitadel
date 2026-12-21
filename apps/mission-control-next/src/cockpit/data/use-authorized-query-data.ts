import { useLayoutEffect } from "react";
import { useQueryClient, type QueryKey, type UseQueryResult } from "@tanstack/react-query";
import { isApiRequestError } from "@goatcitadel/mission-control-shared/api/http-internal";

/** Keep the last successful read on temporary failures. A denied read revokes that fallback. */
export function useAuthorizedQueryData<T>(key: QueryKey, { data, error }: Pick<UseQueryResult<T>, "data" | "error">) {
  const client = useQueryClient();
  const denied = isApiRequestError(error) && (error.status === 401 || error.status === 403);
  useLayoutEffect(() => {
    if (!denied || data === undefined) return;
    // Preserve the denial without triggering another read. Otherwise a subsequent offline retry
    // could expose the cached response again. A newer successful read must never be withdrawn.
    const cached = client.getQueryCache().find({ queryKey: key, exact: true });
    if (cached && cached.state.error === error && cached.state.data === data) {
      cached.setState({ data: undefined, dataUpdatedAt: 0 });
    }
  }, [client, data, denied, error, key]);
  return denied ? undefined : data;
}
