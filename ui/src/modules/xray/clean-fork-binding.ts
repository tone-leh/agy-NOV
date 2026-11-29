import type { CleanForkPackPayload } from '../../bridge.js';

export interface BoundCleanForkPack {
  /** Session ID requested when building this pack, or null for implicit latest session */
  sessionId: string | null;
  /** Monotonic load generation shared with the corresponding detail load */
  seq: number;
  pack: CleanForkPackPayload;
}

/**
 * Resolves the Clean Fork pack visible for the currently displayed session detail,
 * requiring both active detail generation (`seq`) and resolved source session ID parity.
 */
export function resolveBoundCleanForkPack(
  bound: BoundCleanForkPack | null,
  activeSessionId: string | null,
  activeDetailSeq: number,
): CleanForkPackPayload | null {
  if (!bound) return null;
  if (bound.seq !== activeDetailSeq) return null;
  const packSourceId = bound.pack.conversationId ?? bound.sessionId;
  if (activeSessionId !== null) {
    return packSourceId === activeSessionId ? bound.pack : null;
  }
  return packSourceId === null ? bound.pack : null;
}
