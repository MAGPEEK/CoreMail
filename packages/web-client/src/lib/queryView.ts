/**
 * 10.12: the three states every data list shows (components/QueryState.tsx):
 * loading (skeleton), error (sentence + retry), empty (sentence + primary action),
 * else the data. Data on screen wins: a failed refetch keeps showing what is cached.
 * Pure — unit-tested with `node --test`.
 */
export type QueryView = 'loading' | 'error' | 'empty' | 'data';

export interface QueryLike {
  isLoading?: boolean | undefined;
  isError?: boolean | undefined;
}

export function queryView(q: QueryLike, count: number): QueryView {
  if (count > 0) return 'data';
  if (q.isError) return 'error';
  if (q.isLoading) return 'loading';
  return 'empty';
}
