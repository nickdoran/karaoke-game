import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-server";
import { broadcastScene } from "@/lib/broadcast";
import { loadRoomState } from "@/lib/room-state";
import { pickCategory } from "@/lib/wheel";

// POST /api/rooms/:code/spin
// Host-only. Picks a random category for the current matchup. Idempotent: if a category
// is already set, returns it unchanged. Use /respin to force a new one.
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
    .select("scene, host_token, current_matchup_id")
    .eq("code", code)
    .maybeSingle();
  if (!room) return NextResponse.json({ error: "Room not found" }, { status: 404 });
  if (room.host_token !== hostToken) {
    return NextResponse.json({ error: "Bad host token" }, { status: 403 });
  }
  if (room.scene !== "MATCHUP_INTRO") {
    return NextResponse.json({ error: "Not in MATCHUP_INTRO" }, { status: 409 });
  }
  if (!room.current_matchup_id) {
    return NextResponse.json({ error: "No current matchup" }, { status: 409 });
  }

  const { data: matchup } = await supabaseAdmin
    .from("matchups")
    .select("id, category")
    .eq("id", room.current_matchup_id)
    .maybeSingle();
  if (!matchup) return NextResponse.json({ error: "Matchup not found" }, { status: 404 });

  if (matchup.category) {
    const state = await loadRoomState(code);
    return NextResponse.json({ ok: true, category: matchup.category, state });
  }

  const category = pickCategory();
  const { error } = await supabaseAdmin
    .from("matchups")
    .update({ category })
    .eq("id", matchup.id);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  const state = await loadRoomState(code);
  if (state) void broadcastScene(code, state);
  return NextResponse.json({ ok: true, category, state });
}
