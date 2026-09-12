import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-server";
import { broadcastScene } from "@/lib/broadcast";
import { loadRoomState } from "@/lib/room-state";
import { generateBracket, shuffleInPlace } from "@/lib/bracket";

// POST /api/rooms/:code/start
// Host-only. Validates ≥3 singers + genre set + scene=LOBBY, generates the bracket,
// transitions to BRACKET_REVEAL, and picks the first non-bye round-0 matchup as current.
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

  const { data: room, error: roomErr } = await supabaseAdmin
    .from("rooms")
    .select("code, scene, host_token, selected_genre")
    .eq("code", code)
    .maybeSingle();
  if (roomErr) return NextResponse.json({ error: roomErr.message }, { status: 500 });
  if (!room) return NextResponse.json({ error: "Room not found" }, { status: 404 });
  if (room.host_token !== hostToken) {
    return NextResponse.json({ error: "Bad host token" }, { status: 403 });
  }
  if (room.scene !== "LOBBY") {
    return NextResponse.json({ error: "Game already started" }, { status: 409 });
  }
  if (!room.selected_genre) {
    return NextResponse.json({ error: "Pick a genre first" }, { status: 409 });
  }

  const { data: singersRaw, error: sErr } = await supabaseAdmin
    .from("players")
    .select("id")
    .eq("room_code", code)
    .eq("role", "SINGER")
    .eq("left", false);
  if (sErr) return NextResponse.json({ error: sErr.message }, { status: 500 });
  const singerIds = (singersRaw ?? []).map((r) => r.id);
  if (singerIds.length < 3) {
    return NextResponse.json({ error: "Need at least 3 singers" }, { status: 409 });
  }

  const shuffled = shuffleInPlace([...singerIds]);
  const rows = generateBracket(shuffled).map((r) => ({ ...r, room_code: code }));

  const { data: inserted, error: insErr } = await supabaseAdmin
    .from("matchups")
    .insert(rows)
    .select("id, round_index, slot_index, status");
  if (insErr) return NextResponse.json({ error: insErr.message }, { status: 500 });

  // First non-bye matchup in round 0 becomes current. If somehow every round-0 slot
  // is a bye (impossible with N≥3), fall back to the first slot of the next round.
  const round0 = (inserted ?? []).filter((m) => m.round_index === 0);
  const firstLive =
    round0.find((m) => m.status === "PENDING") ??
    (inserted ?? []).sort(
      (a, b) => a.round_index - b.round_index || a.slot_index - b.slot_index,
    )[0];

  const { error: updErr } = await supabaseAdmin
    .from("rooms")
    .update({
      scene: "BRACKET_REVEAL",
      previous_scene: "LOBBY",
      current_matchup_id: firstLive?.id ?? null,
    })
    .eq("code", code);
  if (updErr) return NextResponse.json({ error: updErr.message }, { status: 500 });

  const state = await loadRoomState(code);
  if (state) await broadcastScene(code, state);
  return NextResponse.json({ ok: true, state });
}
