// Who is watching which transcode. Sessions on the worker are shared (same file + audio track + ladder), and the worker
// has a small limit, so a session is stopped as soon as its last viewer leaves instead of holding a slot until it idles
// out. A viewer that vanishes without saying goodbye (crash, lost network) is covered by that idle timeout.

type Viewers = Map<string, Map<string, number>>; // session -> viewer -> joined at
const g = globalThis as unknown as { __riftHlsViewers?: Viewers };
const sessions: Viewers = (g.__riftHlsViewers ??= new Map());

export function joinSession(session: string, viewer: string, at = Date.now()) {
  let v = sessions.get(session);
  if (!v) sessions.set(session, (v = new Map()));
  v.set(viewer, at);
}

/** The worker had to create the session anew: whoever joined before `since` belonged to an older one that is gone. */
export function sessionRestarted(session: string, since: number) {
  const v = sessions.get(session);
  if (v) for (const [id, at] of v) if (at < since) v.delete(id);
}

/** True when `viewer` was watching and nobody is left: the session can be stopped. */
export function leaveSession(session: string, viewer: string): boolean {
  const v = sessions.get(session);
  if (!v?.delete(viewer) || v.size) return false;
  sessions.delete(session);
  return true;
}
