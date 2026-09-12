import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-server";
import { broadcastScene } from "@/lib/broadcast";
import { loadRoomState } from "@/lib/room-state";

// POST /api/rooms/:code/genre
// Header: x-host-token
// Body: { genre: string }
// Host-only. Only allowed while scene = LOBBY.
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

  let body: { genre?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const genre = (body.genre ?? "").trim();
  if (!genre) {
    return NextResponse.json({ error: "genre required" }, { status: 400 });
  }

  const { data: room } = await supabaseAdmin
    .from("rooms")
    .select("code, scene, host_token")
    .eq("code", code)
    .maybeSingle();
  if (!room) return NextResponse.json({ error: "Room not found" }, { status: 404 });
  if (room.host_token !== hostToken) {
    return NextResponse.json({ error: "Bad host token" }, { status: 403 });
  }
  if (room.scene !== "LOBBY") {
    return NextResponse.json(
      { error: "Genre can only be set in the lobby" },
      { status: 409 },
    );
  }

  const { error: updErr } = await supabaseAdmin
    .from("rooms")
    .update({ selected_genre: genre })
    .eq("code", code);
  if (updErr) return NextResponse.json({ error: updErr.message }, { status: 500 });

  const state = await loadRoomState(code);
  if (state) void broadcastScene(code, state);
  return NextResponse.json({ ok: true, genre, state });
}
