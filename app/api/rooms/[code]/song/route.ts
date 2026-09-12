import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-server";
import { broadcastScene, broadcastSongSubmitted } from "@/lib/broadcast";
import { loadRoomState } from "@/lib/room-state";

const MAX_SONG_LEN = 120;

// POST /api/rooms/:code/song
// Player-only. Body: { song }. Uses the current matchup (no matchup_id needed — server
// derives it). Rejects if the caller isn't a competitor in this matchup, or if we're not
// in SONG_PICK. Broadcasts song_submitted WITHOUT the text — that's revealed at SINGING.
export async function POST(
  req: Request,
  { params }: { params: Promise<{ code: string }> },
) {
  const { code: raw } = await params;
  const code = raw.toUpperCase();
  const sessionToken = req.headers.get("x-session-token");
  if (!sessionToken) {
    return NextResponse.json({ error: "Missing session token" }, { status: 401 });
  }

  let body: { song?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const song = (body.song ?? "").trim();
  if (!song) {
    return NextResponse.json({ error: "Song required" }, { status: 400 });
  }
  if (song.length > MAX_SONG_LEN) {
    return NextResponse.json(
      { error: `Song too long (max ${MAX_SONG_LEN})` },
      { status: 400 },
    );
  }

  const { data: room } = await supabaseAdmin
    .from("rooms")
    .select("scene, current_matchup_id")
    .eq("code", code)
    .maybeSingle();
  if (!room) return NextResponse.json({ error: "Room not found" }, { status: 404 });
  if (room.scene !== "SONG_PICK") {
    return NextResponse.json({ error: "Not in SONG_PICK" }, { status: 409 });
  }
  if (!room.current_matchup_id) {
    return NextResponse.json({ error: "No current matchup" }, { status: 409 });
  }

  const { data: player } = await supabaseAdmin
    .from("players")
    .select("id, left")
    .eq("room_code", code)
    .eq("session_token", sessionToken)
    .maybeSingle();
  if (!player) return NextResponse.json({ error: "Bad session token" }, { status: 403 });
  if (player.left) {
    return NextResponse.json({ error: "You left the room" }, { status: 403 });
  }

  const { data: matchup } = await supabaseAdmin
    .from("matchups")
    .select("id, player_a_id, player_b_id")
    .eq("id", room.current_matchup_id)
    .maybeSingle();
  if (!matchup) return NextResponse.json({ error: "Matchup not found" }, { status: 404 });

  const side: "A" | "B" | null =
    matchup.player_a_id === player.id
      ? "A"
      : matchup.player_b_id === player.id
        ? "B"
        : null;
  if (!side) {
    return NextResponse.json(
      { error: "You're not a competitor in this matchup" },
      { status: 403 },
    );
  }

  const column = side === "A" ? "player_a_song" : "player_b_song";
  const { error } = await supabaseAdmin
    .from("matchups")
    .update({ [column]: song })
    .eq("id", matchup.id);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  void broadcastSongSubmitted(code, matchup.id, player.id);

  // Auto-advance to SINGING when both songs are in — save the host a click. Re-read
  // after the write (not the pre-write row) so concurrent submits can't both see nulls
  // and each skip the transition.
  const { data: fresh } = await supabaseAdmin
    .from("matchups")
    .select("player_a_song, player_b_song")
    .eq("id", matchup.id)
    .maybeSingle();
  if (fresh?.player_a_song && fresh?.player_b_song) {
    const { error: sErr } = await supabaseAdmin
      .from("rooms")
      .update({
        scene: "SINGING",
        previous_scene: "SONG_PICK",
        singing_active_side: "A",
      })
      .eq("code", code)
      .eq("scene", "SONG_PICK");
    if (sErr) return NextResponse.json({ error: sErr.message }, { status: 500 });
    const state = await loadRoomState(code);
    if (state) void broadcastScene(code, state);
  }

  return NextResponse.json({ ok: true });
}
