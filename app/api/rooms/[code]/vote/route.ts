import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase-server";
import { broadcastVoteCast } from "@/lib/broadcast";
import { closeVotingAndDecide } from "@/lib/voting";

// POST /api/rooms/:code/vote
// Player-only. Body: { choice: "A" | "B" }. Vote is locked in — the row is inserted
// (not upserted), so a second call from the same session returns 409 with the original
// choice. When the last eligible voter casts, we auto-close voting (same code path as
// the host's manual /voting/close).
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

  let body: { choice?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const choice = body.choice === "A" || body.choice === "B" ? body.choice : null;
  if (!choice) {
    return NextResponse.json({ error: "choice must be A or B" }, { status: 400 });
  }

  const { data: room } = await supabaseAdmin
    .from("rooms")
    .select("scene, current_matchup_id")
    .eq("code", code)
    .maybeSingle();
  if (!room) return NextResponse.json({ error: "Room not found" }, { status: 404 });
  if (room.scene !== "VOTING") {
    return NextResponse.json({ error: "Voting is not open" }, { status: 409 });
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

  if (matchup.player_a_id === player.id || matchup.player_b_id === player.id) {
    return NextResponse.json(
      { error: "Competitors can't vote in their own matchup" },
      { status: 403 },
    );
  }

  // Check for a prior vote so we can echo back the locked choice (a bare 409 would leave
  // the phone unable to render "you voted for X").
  const { data: existing } = await supabaseAdmin
    .from("votes")
    .select("choice")
    .eq("matchup_id", matchup.id)
    .eq("voter_session_token", sessionToken)
    .maybeSingle();
  if (existing) {
    return NextResponse.json(
      { error: "You already voted", choice: (existing as { choice: string }).choice },
      { status: 409 },
    );
  }

  const { error } = await supabaseAdmin
    .from("votes")
    .insert({ matchup_id: matchup.id, voter_session_token: sessionToken, choice });
  if (error) {
    // Race: someone else's insert with our session token beat us (shouldn't happen —
    // one session, one browser tab — but return the locked choice cleanly if it does).
    if (error.code === "23505") {
      const { data: raced } = await supabaseAdmin
        .from("votes")
        .select("choice")
        .eq("matchup_id", matchup.id)
        .eq("voter_session_token", sessionToken)
        .maybeSingle();
      return NextResponse.json(
        {
          error: "You already voted",
          choice: raced ? (raced as { choice: string }).choice : choice,
        },
        { status: 409 },
      );
    }
    return NextResponse.json({ error: error.message }, { status: 500 });
  }

  void broadcastVoteCast(code, matchup.id);

  // Quorum check: if the vote we just inserted was the last eligible voter's, auto-close.
  const [{ count: castCount, error: cErr }, { data: playersRaw, error: pErr }] =
    await Promise.all([
      supabaseAdmin
        .from("votes")
        .select("*", { count: "exact", head: true })
        .eq("matchup_id", matchup.id),
      supabaseAdmin
        .from("players")
        .select("id, left")
        .eq("room_code", code),
    ]);
  if (cErr) return NextResponse.json({ error: cErr.message }, { status: 500 });
  if (pErr) return NextResponse.json({ error: pErr.message }, { status: 500 });

  const eligible = (playersRaw ?? []).filter((p) => {
    const row = p as { id: string; left: boolean };
    return (
      !row.left &&
      row.id !== matchup.player_a_id &&
      row.id !== matchup.player_b_id
    );
  }).length;

  if (eligible > 0 && (castCount ?? 0) >= eligible) {
    // Fire-and-forget: the tally + REVEAL broadcast happens inside the helper. If it
    // errors we still return ok to the voter — their vote landed, host can retry /close.
    void closeVotingAndDecide(code);
  }

  return NextResponse.json({ ok: true, choice });
}
