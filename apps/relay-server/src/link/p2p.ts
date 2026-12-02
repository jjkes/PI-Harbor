import type { P2pFrame } from "./frames.js";
import type { RouteOutcome, RouteSession, RouteTable } from "./routes.js";

/*
 * Assisted connection (design addendum: relay assist, then P2P). The relay only
 * carries the candidates each end reports; it never dials, never opens a socket
 * and never looks inside a payload. A pair that cannot reach each other needs
 * nothing extra: the relayed route keeps forwarding, because `p2p.failed`
 * changes no state.
 */

/** `LinkFrameSchema` already caps the list; the relay re-checks so the limit holds at this boundary too. */
const MAX_CANDIDATES = 8;
const MAX_HOST_LENGTH = 64;

export function handleP2pFrame(routes: RouteTable, sender: RouteSession, frame: P2pFrame): RouteOutcome {
  const ends = routes.ends(frame.routeId);
  if (ends === null) return { kind: "ok" };
  const senderIsEnd =
    ends.opener.accountId === sender.accountId &&
    (ends.opener.deviceId === sender.deviceId || ends.target.deviceId === sender.deviceId);
  if (!senderIsEnd) {
    // A device that names a route it is not an end of is a defect: its link goes.
    sender.close(1008, "the frame names a route this device is not an end of");
    return { kind: "ok" };
  }
  const peer = ends.opener.deviceId === sender.deviceId ? ends.target : ends.opener;

  switch (frame.type) {
    case "p2p.offer":
    case "p2p.answer": {
      // Candidates belong to an agreed channel, so the route must be open. A
      // `direct` route has already moved its bytes around the relay.
      if (ends.state !== "open") return { kind: "ok" };
      const problem = candidateProblem(frame.candidates);
      if (problem !== null) return { kind: "fatal", message: problem };
      // Verbatim, to the other end only: the sender never sees its own offer back.
      peer.send(frame);
      return { kind: "ok" };
    }
    case "p2p.connected":
      // The relay stops forwarding this route but keeps the row until `close`,
      // so the peer's late frames are dropped rather than treated as unknown.
      routes.markDirect(frame.routeId, sender.deviceId);
      return { kind: "ok" };
    case "p2p.failed":
      // No state change at all: the relayed route is still the fallback. The
      // reason is kept on the route and reaches the audit row when it closes.
      routes.recordP2pFailure(frame.routeId, sender.deviceId, frame.reason);
      return { kind: "ok" };
    default:
      return { kind: "ok" };
  }
}

/** `null` when the list is acceptable, otherwise the message the client sees before the close. */
function candidateProblem(candidates: readonly { kind: string; host: string; port: number }[]): string | null {
  if (candidates.length > MAX_CANDIDATES) {
    return `a p2p frame carries at most ${MAX_CANDIDATES} candidates`;
  }
  for (const candidate of candidates) {
    if (candidate.kind !== "tcp") return "a p2p candidate is a tcp address";
    if (candidate.host.length === 0 || candidate.host.length > MAX_HOST_LENGTH) {
      return `a p2p candidate host is 1 to ${MAX_HOST_LENGTH} characters`;
    }
    if (!Number.isInteger(candidate.port) || candidate.port < 1 || candidate.port > 65535) {
      return "a p2p candidate port is 1 to 65535";
    }
  }
  return null;
}
