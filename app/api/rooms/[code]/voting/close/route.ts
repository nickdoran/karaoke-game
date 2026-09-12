import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-server";
import { closeVotingAndDecide } from "@/lib/voting";

// POST /api/rooms/:code/voting/close
// Host-only. Delegates the actual tally + winner + propagation + broadcast to the shared
// closeVotingAndDecide helper (also called from /vote on quorum auto-close).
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
  if (!room) return NextResponse.json({ error: "Room not found" }, { status: 404 });
  if (room.host_token !== hostToken) {
    return NextResponse.json({ error: "Bad host token" }, { status: 403 });
  }

  const result = await closeVotingAndDecide(code);
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: result.status });
  }
  return NextResponse.json({ ok: true, state: result.state });
}
