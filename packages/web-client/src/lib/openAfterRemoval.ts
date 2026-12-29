/** 12.7.1: a mail leaves the list through the reading pane (accepted invitation) — the next one opens, as after deleting it in the list. */

/** The rows left after `gone` is removed: the next one, else the one before. */
export function neighbourOf(ids: readonly string[], id: string, gone: ReadonlySet<string>): string | null {
  const idx = ids.indexOf(id);
  return ids.slice(idx + 1).find((o) => !gone.has(o)) ?? ids.slice(0, Math.max(idx, 0)).reverse().find((o) => !gone.has(o)) ?? null;
}

/**
 * Set by the mounted message list: finds the neighbour of a row now, the returned function opens it.
 * Asked before the request, because a live update may drop the row before the answer arrives.
 * null: no list on screen (phones), the reading pane goes back to it.
 */
export const listNeighbour: { current: ((id: string) => () => void) | null } = { current: null };
