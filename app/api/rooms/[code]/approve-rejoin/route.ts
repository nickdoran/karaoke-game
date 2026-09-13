import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-server";
import { broadcastPlayers, broadcastRejoinApproved } from "@/lib/broadcast";
import { loadPlayerRoster } from "@/lib/room-state";

// POST /api/rooms/:code/approve-rejoin
// Header: x-host-token
// Body:   { player_id }
//
// Host approved a pending rejoin request. Flip pending_rejoin_approved = true and
// broadcast rejoin_approved with the request_id (no token). The requesting phone
// matches the request_id and then POSTs /rejoin-claim over HTTPS to get its new
// session_token privately.
export async function POST(
  req: Request,
  { params }: { params: Promise<{ code: string }> },
) {
  const { code: raw } = await params;
  const code = raw.toUpperCase();
  const hostToken = req.headers.get("x-host-token");
  if (!hostToken) {
    return NextResponse.json({ error: "Missing host token" }, { status: 401 });
  }

  const { data: room } = await supabaseAdmin
    .from("rooms")
    .select("host_token")
    .eq("code", code)
    .maybeSingle();
  if (!room || room.host_token !== hostToken) {
    return NextResponse.json(
      { error: "Room not found or wrong host token" },
      { status: 404 },
    );
  }

  const body = (await req.json().catch(() => ({}))) as { player_id?: string };
  const playerId = body.player_id;
  if (!playerId) {
    return NextResponse.json({ error: "player_id required" }, { status: 400 });
  }

  const { data: player } = await supabaseAdmin
    .from("players")
    .select("id, pending_rejoin_request_id")
    .eq("room_code", code)
    .eq("id", playerId)
    .maybeSingle();
  if (!player) {
    return NextResponse.json({ error: "Player not found" }, { status: 404 });
  }
  if (!player.pending_rejoin_request_id) {
    return NextResponse.json(
      { error: "No pending rejoin request for that player" },
      { status: 409 },
    );
  }

  const { error: uErr } = await supabaseAdmin
    .from("players")
    .update({ pending_rejoin_approved: true })
    .eq("id", player.id);
  if (uErr) return NextResponse.json({ error: uErr.message }, { status: 500 });

  const roster = await loadPlayerRoster(code);
  void broadcastPlayers(code, roster.players, roster.pending_rejoins);
  void broadcastRejoinApproved(code, player.id, player.pending_rejoin_request_id);

  return NextResponse.json({ ok: true });
}
