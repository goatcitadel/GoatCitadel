/** The app may bundle its opening GETs into one request. Rewrite one owner's answer in either transport. */
const BATCH_PATH = "/api/v1/startup-reads";

function batchIndexes(url, ownerPath) {
  if (url.pathname !== BATCH_PATH) return [];
  return JSON.parse(url.searchParams.get("reads") ?? "[]").flatMap((read, index) =>
    new URL(read.path, url).pathname === ownerPath ? [index] : [],
  );
}

/** True when this URL reads the owner, directly or inside a bundle. Usable as a Playwright route matcher. */
export function readsOwner(url, ownerPath) {
  return url.pathname === ownerPath || batchIndexes(url, ownerPath).length > 0;
}

/** Return a copy of the response body with only the named owner's snapshot changed. */
export function rewriteOwnerRead({ url, body, ownerPath, change }) {
  if (url.pathname === ownerPath) return change(body);
  const indexes = new Set(batchIndexes(url, ownerPath));
  return {
    ...body,
    items: body.items.map((item, index) =>
      indexes.has(index) ? { ...item, bodyText: JSON.stringify(change(JSON.parse(item.bodyText))) } : item,
    ),
  };
}
