/** 10.14.0: a delete whose target is already gone (404) counts as done — the user wanted it gone. */
export function deleteAlreadyDone(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { status?: unknown }).status === 404;
}
