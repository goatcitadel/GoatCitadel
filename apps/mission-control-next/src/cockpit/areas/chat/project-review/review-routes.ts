export function projectHref(projectId: string): string {
  return `/chat/projects/${encodeURIComponent(projectId)}`;
}

export function reviewHref(projectId: string, reviewRunId: string): string {
  return `${projectHref(projectId)}/reviews/${encodeURIComponent(reviewRunId)}`;
}
