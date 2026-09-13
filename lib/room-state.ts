import { supabaseAdmin } from "./supabase-server";
import type {
  BracketMatchup,
  BracketRound,
  BracketSummary,
  CurrentMatchupDetail,
  PendingRejoin,
  PlayerPublic,
  PlayerRef,
  RecapMatchup,
  RecapPayload,
  RoomStatePayload,
} from "./types";

export async function loadRoomState(code: string): Promise<RoomStatePayload | null> {
  const { data: room, error: roomErr } = await supabaseAdmin
    .from("rooms")
    .select(
      "code, scene, selected_genre, status, current_matchup_id, champion_player_id, singing_active_side",
    )
    .eq("code", code)
    .maybeSingle();

  if (roomErr) throw roomErr;
  if (!room) return null;

  const { data: playersRaw, error: playersErr } = await supabaseAdmin
    .from("players")
    .select(
      "id, nickname, role, connected, left, pending_rejoin_request_id, pending_rejoin_approved",
    )
    .eq("room_code", code)
    .order("joined_at", { ascending: true });
  if (playersErr) throw playersErr;
  const playerRows = (playersRaw ?? []) as PlayerRowWithPending[];
  const players: PlayerPublic[] = playerRows.map(publicOf);
  const pendingRejoins: PendingRejoin[] = playerRows
    .filter((p) => p.pending_rejoin_request_id && !p.pending_rejoin_approved)
    .map((p) => ({ player_id: p.id, nickname: p.nickname }));

  const { data: matchupsRaw, error: mErr } = await supabaseAdmin
    .from("matchups")
    .select(
      "id, round_index, slot_index, player_a_id, player_b_id, winner_id, decided_by, status, category, player_a_song, player_b_song, song_pick_deadline",
    )
    .eq("room_code", code)
    .order("round_index", { ascending: true })
    .order("slot_index", { ascending: true });
  if (mErr) throw mErr;
  const matchupRows = (matchupsRaw ?? []) as RawMatchup[];

  const bracket = buildBracket(matchupRows, players);

  const currentMatchup = await loadCurrentMatchup(
    room.current_matchup_id,
    matchupRows,
    players,
    room.scene,
  );

  const recap =
    room.scene === "RECAP" ? await loadRecap(matchupRows, players) : null;

  return {
    code: room.code,
    scene: room.scene,
    selected_genre: room.selected_genre,
    status: room.status,
    players,
    bracket,
    current_matchup_id: room.current_matchup_id,
    current_matchup: currentMatchup,
    champion_player_id: room.champion_player_id,
    singing_active_side: (room.singing_active_side ?? null) as "A" | "B" | null,
    recap,
    pending_rejoins: pendingRejoins,
  };
}

type PlayerRowWithPending = PlayerPublic & {
  pending_rejoin_request_id: string | null;
  pending_rejoin_approved: boolean;
};

function publicOf(row: PlayerRowWithPending): PlayerPublic {
  return {
    id: row.id,
    nickname: row.nickname,
    role: row.role,
    connected: row.connected,
    left: row.left,
  };
}

// Builds the RECAP payload: full per-matchup detail + spectator sidebar. One vote query
// covers every matchup in the room and gets reduced in-memory to per-matchup counts,
// avoiding N+1 round-trips.
async function loadRecap(
  matchupRows: RawMatchup[],
  players: PlayerPublic[],
): Promise<RecapPayload> {
  const refById = new Map<string, PlayerRef>();
  for (const p of players) refById.set(p.id, { id: p.id, nickname: p.nickname });

  const matchupIds = matchupRows.map((r) => r.id);
  const countsById = new Map<string, { a: number; b: number }>();
  for (const id of matchupIds) countsById.set(id, { a: 0, b: 0 });

  if (matchupIds.length > 0) {
    const { data: votes, error } = await supabaseAdmin
      .from("votes")
      .select("matchup_id, choice")
      .in("matchup_id", matchupIds);
    if (error) throw error;
    for (const v of votes ?? []) {
      const row = v as { matchup_id: string; choice: string };
      const bucket = countsById.get(row.matchup_id);
      if (!bucket) continue;
      if (row.choice === "A") bucket.a += 1;
      else bucket.b += 1;
    }
  }

  const matchups: RecapMatchup[] = matchupRows.map((row) => ({
    id: row.id,
    round_index: row.round_index,
    slot_index: row.slot_index,
    player_a: row.player_a_id ? refById.get(row.player_a_id) ?? null : null,
    player_b: row.player_b_id ? refById.get(row.player_b_id) ?? null : null,
    player_a_song: row.player_a_song,
    player_b_song: row.player_b_song,
    category: row.category,
    winner_id: row.winner_id,
    decided_by: row.decided_by,
    vote_counts: countsById.get(row.id) ?? { a: 0, b: 0 },
  }));

  const spectators: PlayerRef[] = players
    .filter((p) => p.role === "SPECTATOR" && !p.left)
    .map((p) => ({ id: p.id, nickname: p.nickname }));

  return { matchups, spectators };
}

// Assembles the CurrentMatchupDetail block. Only tallies votes when scene = REVEAL — during
// VOTING the counts are deliberately hidden client-side to prevent bandwagon voting.
async function loadCurrentMatchup(
  currentMatchupId: string | null,
  matchupRows: RawMatchup[],
  players: PlayerPublic[],
  scene: string,
): Promise<CurrentMatchupDetail | null> {
  if (!currentMatchupId) return null;
  const row = matchupRows.find((r) => r.id === currentMatchupId);
  if (!row) return null;

  const refById = new Map<string, PlayerRef>();
  for (const p of players) refById.set(p.id, { id: p.id, nickname: p.nickname });

  let voteCounts: { a: number; b: number } | null = null;
  let votesCast: number | null = null;
  if (scene === "REVEAL") {
    const { data: votes, error } = await supabaseAdmin
      .from("votes")
      .select("choice")
      .eq("matchup_id", currentMatchupId);
    if (error) throw error;
    let a = 0;
    let b = 0;
    for (const v of votes ?? []) {
      if ((v as { choice: string }).choice === "A") a += 1;
      else b += 1;
    }
    voteCounts = { a, b };
    votesCast = a + b;
  } else if (scene === "VOTING") {
    // Running total only — no per-side breakdown until REVEAL.
    const { count, error } = await supabaseAdmin
      .from("votes")
      .select("*", { count: "exact", head: true })
      .eq("matchup_id", currentMatchupId);
    if (error) throw error;
    votesCast = count ?? 0;
  }

  // Song text is only exposed once the scene reaches SINGING — the reveal is at that
  // transition. During SONG_PICK we still need to show *whether* each side has submitted,
  // so we surface that as booleans instead of leaking the text.
  const songsRevealed =
    scene === "SINGING" || scene === "VOTING" || scene === "REVEAL";

  return {
    id: row.id,
    round_index: row.round_index,
    slot_index: row.slot_index,
    player_a: row.player_a_id ? refById.get(row.player_a_id) ?? null : null,
    player_b: row.player_b_id ? refById.get(row.player_b_id) ?? null : null,
    category: row.category,
    player_a_song: songsRevealed ? row.player_a_song : null,
    player_b_song: songsRevealed ? row.player_b_song : null,
    player_a_submitted: !!row.player_a_song,
    player_b_submitted: !!row.player_b_song,
    song_pick_deadline: row.song_pick_deadline,
    status: row.status,
    winner_id: row.winner_id,
    decided_by: row.decided_by,
    vote_counts: voteCounts,
    votes_cast: votesCast,
  };
}

export async function loadPlayers(code: string): Promise<PlayerPublic[]> {
  const { data, error } = await supabaseAdmin
    .from("players")
    .select("id, nickname, role, connected, left")
    .eq("room_code", code)
    .order("joined_at", { ascending: true });
  if (error) throw error;
  return (data ?? []) as PlayerPublic[];
}

// Combined players + pending rejoin requests. Used by the players broadcast so host
// TV rejoin panel updates the moment a join-request comes in, without needing a
// separate broadcast event.
export type PlayerRoster = {
  players: PlayerPublic[];
  pending_rejoins: PendingRejoin[];
};

export async function loadPlayerRoster(code: string): Promise<PlayerRoster> {
  const { data, error } = await supabaseAdmin
    .from("players")
    .select(
      "id, nickname, role, connected, left, pending_rejoin_request_id, pending_rejoin_approved",
    )
    .eq("room_code", code)
    .order("joined_at", { ascending: true });
  if (error) throw error;
  const rows = (data ?? []) as PlayerRowWithPending[];
  return {
    players: rows.map(publicOf),
    pending_rejoins: rows
      .filter((r) => r.pending_rejoin_request_id && !r.pending_rejoin_approved)
      .map((r) => ({ player_id: r.id, nickname: r.nickname })),
  };
}

type RawMatchup = {
  id: string;
  round_index: number;
  slot_index: number;
  player_a_id: string | null;
  player_b_id: string | null;
  winner_id: string | null;
  decided_by: BracketMatchup["decided_by"];
  status: BracketMatchup["status"];
  category: string | null;
  player_a_song: string | null;
  player_b_song: string | null;
  song_pick_deadline: string | null;
};

function buildBracket(rows: RawMatchup[], players: PlayerPublic[]): BracketSummary | null {
  if (rows.length === 0) return null;
  const refById = new Map<string, PlayerRef>();
  for (const p of players) refById.set(p.id, { id: p.id, nickname: p.nickname });

  const rounds = new Map<number, BracketRound>();
  for (const row of rows) {
    let round = rounds.get(row.round_index);
    if (!round) {
      round = { round_index: row.round_index, matchups: [] };
      rounds.set(row.round_index, round);
    }
    round.matchups.push({
      id: row.id,
      slot_index: row.slot_index,
      player_a: row.player_a_id ? refById.get(row.player_a_id) ?? null : null,
      player_b: row.player_b_id ? refById.get(row.player_b_id) ?? null : null,
      winner_id: row.winner_id,
      decided_by: row.decided_by,
      status: row.status,
    });
  }
  return {
    rounds: [...rounds.values()].sort((a, b) => a.round_index - b.round_index),
  };
}
