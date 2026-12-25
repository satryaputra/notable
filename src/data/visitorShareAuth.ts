/** Minimal query snapshot used to decide whether a visitor payload may render. */
export interface VisitorShareQuerySnapshot<T> {
  data: T | undefined;
  dataUpdatedAt: number;
  isFetching: boolean;
  isError: boolean;
}

/**
 * Visitor share payloads may render only after a successful authorization
 * check from this mount, and never while a revalidation (including tab-focus
 * refetch) is still in flight. Cached data from a previous success stays
 * hidden until the new check finishes so a revoked link cannot remain visible.
 */
export function authorizedVisitorPayload<T>(
  query: VisitorShareQuerySnapshot<T>,
  mountedAt: number,
): T | null {
  if (query.isFetching || query.isError) return null;
  if (!query.data) return null;
  if (query.dataUpdatedAt < mountedAt) return null;
  return query.data;
}
