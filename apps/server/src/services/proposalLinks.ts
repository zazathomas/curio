/**
 * Canonical artifact-page path to one staged proposal, relative to the server origin.
 * Callers prefix `baseUrl` when they return an absolute URL.
 */
export function proposalReviewPath(slug: string, proposalId: string): string {
  return `/a/${slug}?proposals=1&proposal=${encodeURIComponent(proposalId)}`;
}
