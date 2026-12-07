/** The pattern is a literal operator search, with LIKE metacharacters escaped. */
export function triggerListSearchPattern(search?: string): string | undefined {
  const query = search?.trim().slice(0, 120);
  return query ? `%${query.replace(/[!%_]/gu, "!$&")}%` : undefined;
}
