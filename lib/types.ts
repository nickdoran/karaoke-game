export type Scene =
  | "LOBBY"
  | "BRACKET_REVEAL"
  | "MATCHUP_INTRO"
  | "SONG_PICK"
  | "SINGING"
  | "VOTING"
  | "REVEAL"
  | "CHAMPION"
  | "RECAP"
  | "HOST_DISCONNECTED"
  | "ENDED";

export type PlayerRole = "SINGER" | "SPECTATOR";

export type PlayerPublic = {
  id: string;
  nickname: string;
  role: PlayerRole;
  connected: boolean;
  left: boolean;
};

export type MatchupStatus = "PENDING" | "VOTING" | "CLOSED";
export type DecidedBy = "VOTE" | "COIN_FLIP" | "FORFEIT" | "BYE";

export type PlayerRef = { id: string; nickname: string };

// A phone that submitted /join-request to reclaim a nickname whose token they lost.
// Shown in the host TV rejoin panel until approved. Request_id is intentionally
// omitted from the public payload — it's the phone-side secret used to claim the
// approved seat over HTTPS.
export type PendingRejoin = { player_id: string; nickname: string };

export type BracketMatchup = {
  id: string;
  slot_index: number;
  player_a: PlayerRef | null;
  player_b: PlayerRef | null;
  winner_id: string | null;
  decided_by: DecidedBy | null;
  status: MatchupStatus;
};

export type BracketRound = {
  round_index: number;
  matchups: BracketMatchup[];
};

export type BracketSummary = {
  rounds: BracketRound[];
};

// Detailed view of the current matchup. Only populated when scene is one of the matchup scenes
// (MATCHUP_INTRO through REVEAL). Song text is included even during VOTING because there's no
// reveal moment for song titles — the reveal is at SINGING. Vote counts are hidden until REVEAL
// (see ARCHITECTURE.md §3 "Deliberate omission").
export type CurrentMatchupDetail = {
  id: string;
  round_index: number;
  slot_index: number;
  player_a: PlayerRef | null;
  player_b: PlayerRef | null;
  category: string | null;
  // Song text is null until scene ≥ SINGING — gated server-side. Use *_submitted to render
  // "waiting for opponent" UI without leaking the actual text.
  player_a_song: string | null;
  player_b_song: string | null;
  player_a_submitted: boolean;
  player_b_submitted: boolean;
  song_pick_deadline: string | null;
  status: MatchupStatus;
  winner_id: string | null;
  decided_by: DecidedBy | null;
  // Only populated on scene = REVEAL. Null during VOTING to prevent bandwagon voting.
  vote_counts: { a: number; b: number } | null;
  // Total votes cast for this matchup. Populated on VOTING (running count, no per-side
  // breakdown) and REVEAL (final total). Null on other scenes.
  votes_cast: number | null;
};

// Per-matchup detail used to render the RECAP screen. Contains everything a spectator
// needs to relive the tournament: who competed, what they sang, who won, and by how much.
export type RecapMatchup = {
  id: string;
  round_index: number;
  slot_index: number;
  player_a: PlayerRef | null;
  player_b: PlayerRef | null;
  player_a_song: string | null;
  player_b_song: string | null;
  category: string | null;
  winner_id: string | null;
  decided_by: DecidedBy | null;
  vote_counts: { a: number; b: number };
};

export type RecapPayload = {
  matchups: RecapMatchup[];
  spectators: PlayerRef[];
};

export type RoomStatePayload = {
  code: string;
  scene: Scene;
  selected_genre: string | null;
  status: "ACTIVE" | "ENDED";
  players: PlayerPublic[];
  bracket: BracketSummary | null;
  current_matchup_id: string | null;
  current_matchup: CurrentMatchupDetail | null;
  champion_player_id: string | null;
  // Which competitor is currently at the mic during SINGING. Server-authoritative so
  // phones can render role-aware "you're up" vs "wait your turn". Null outside SINGING.
  singing_active_side: "A" | "B" | null;
  // Only populated when scene = RECAP. Kept off other scenes to keep the payload lean.
  recap: RecapPayload | null;
  // Phones that submitted /join-request and haven't yet been approved or denied.
  // Host TV renders this as the rejoin panel. Empty array when no requests are pending.
  pending_rejoins: PendingRejoin[];
};
