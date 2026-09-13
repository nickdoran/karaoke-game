import { supabaseAdmin } from "./supabase-server";
import type { PendingRejoin, PlayerPublic, RoomStatePayload } from "./types";

// Server-side helpers that publish to the `room:{CODE}` channel via Supabase Realtime Broadcast.
// Broadcast is best-effort; DB is authoritative and clients recover via GET /state on resync.

function channelName(code: string) {
  return `room:${code}`;
}

async function send(code: string, event: string, payload: unknown) {
  const ch = supabaseAdmin.channel(channelName(code));
  try {
    await ch.send({ type: "broadcast", event, payload });
  } finally {
    // Fire-and-forget cleanup — nothing waits on this and it saves a round-trip.
    void supabaseAdmin.removeChannel(ch);
  }
}

// The players event carries both the roster and pending rejoin requests so the host
// TV rejoin panel updates in lockstep with the player list.
export function broadcastPlayers(
  code: string,
  players: PlayerPublic[],
  pendingRejoins: PendingRejoin[] = [],
) {
  return send(code, "players", { players, pending_rejoins: pendingRejoins });
}

// Fires when the host approves a pending rejoin. Payload is intentionally token-free
// — the requesting phone recognises its own request_id and then POSTs /rejoin-claim
// over HTTPS to receive the actual session_token privately.
export function broadcastRejoinApproved(
  code: string,
  playerId: string,
  requestId: string,
) {
  return send(code, "rejoin_approved", {
    player_id: playerId,
    request_id: requestId,
  });
}

export function broadcastScene(code: string, state: RoomStatePayload) {
  return send(code, "scene", state);
}

// Fires when a competitor submits their song during SONG_PICK. Payload deliberately excludes
// the song text — that's revealed at the SINGING scene transition to preserve the reveal moment.
export function broadcastSongSubmitted(
  code: string,
  matchupId: string,
  playerId: string,
) {
  return send(code, "song_submitted", { matchup_id: matchupId, player_id: playerId });
}

// Fires on each vote upsert. Payload is intentionally count-only — no per-side breakdown,
// no voter identity — so the host TV can show a live "N cast" tick without leaking who's
// winning. Host handler refetches state to get the fresh total.
export function broadcastVoteCast(code: string, matchupId: string) {
  return send(code, "vote_cast", { matchup_id: matchupId });
}
