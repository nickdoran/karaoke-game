import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-server";
import { broadcastScene } from "@/lib/broadcast";
import { loadRoomState } from "@/lib/room-state";

// POST /api/rooms/:code/singing/next
// Host-only. Flips the on-stage competitor from A to B during the SINGING scene so phones
// can render "you're up" vs "wait your turn" from server state. B → VOTING is handled by
// the existing /voting/open endpoint.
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
    .select("scene, host_token, singing_active_side")
    .eq("code", code)
    .maybeSingle();
  if (!room) return NextResponse.json({ error: "Room not found" }, { status: 404 });
  if (room.host_token !== hostToken) {
    return NextResponse.json({ error: "Bad host token" }, { status: 403 });
  }
  if (room.scene !== "SINGING") {
    return NextResponse.json({ error: "Not in SINGING" }, { status: 409 });
  }
  if (room.singing_active_side !== "A") {
    return NextResponse.json(
      { error: "Second singer already on stage — open voting next" },
      { status: 409 },
    );
  }

  const { error } = await supabaseAdmin
    .from("rooms")
    .update({ singing_active_side: "B" })
    .eq("code", code)
    // Guard against a concurrent /voting/open racing us into VOTING.
    .eq("scene", "SINGING");
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  const state = await loadRoomState(code);
  if (state) void broadcastScene(code, state);
  return NextResponse.json({ ok: true, state });
}
