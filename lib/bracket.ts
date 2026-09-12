// Single-elimination bracket generator.
// Input:  an array of player ids (order determines seeding; caller shuffles for randomness).
// Output: matchup rows for every round, ready to insert into `matchups`.
//
// Round 0 uses "top-vs-bottom" pairing so byes are spread across the bracket instead of
// clumping into a single double-bye matchup. Byes come out CLOSED with winner_id set and
// decided_by='BYE'. Bye winners are pre-seeded into their round-1 slot.

export type BracketMatchupRow = {
  round_index: number;
  slot_index: number;
  player_a_id: string | null;
  player_b_id: string | null;
  winner_id: string | null;
  status: "PENDING" | "CLOSED";
  decided_by: "BYE" | null;
};

export function generateBracket(singerIds: string[]): BracketMatchupRow[] {
  const n = singerIds.length;
  if (n < 2) throw new Error("Need at least 2 singers to generate a bracket");

  const nextPow2 = 1 << Math.ceil(Math.log2(n));
  const totalRounds = Math.log2(nextPow2);

  const positions: (string | null)[] = new Array(nextPow2).fill(null);
  for (let i = 0; i < n; i += 1) positions[i] = singerIds[i];

  const rows: BracketMatchupRow[] = [];

  const round0Count = nextPow2 / 2;
  const round0Winners: (string | null)[] = new Array(round0Count).fill(null);

  for (let slot = 0; slot < round0Count; slot += 1) {
    const a = positions[slot];
    const b = positions[nextPow2 - 1 - slot];
    // When only one side is a real player, keep them on side A for consistent UI.
    const [pa, pb] = a === null && b !== null ? [b, a] : [a, b];
    const isBye = pa !== null && pb === null;
    const winner = isBye ? pa : null;
    rows.push({
      round_index: 0,
      slot_index: slot,
      player_a_id: pa,
      player_b_id: pb,
      winner_id: winner,
      status: isBye ? "CLOSED" : "PENDING",
      decided_by: isBye ? "BYE" : null,
    });
    round0Winners[slot] = winner;
  }

  // Later rounds: empty shells, but seed in known winners (from byes) so the
  // BRACKET_REVEAL tree already shows who advances without waiting.
  // If two byes converge (rare, e.g. N=5), both players are seeded and they still
  // play the matchup for real — we don't auto-advance beyond one round.
  let prevWinners = round0Winners;
  for (let r = 1; r < totalRounds; r += 1) {
    const count = nextPow2 / (1 << (r + 1));
    const nextWinners: (string | null)[] = new Array(count).fill(null);
    for (let slot = 0; slot < count; slot += 1) {
      const aFrom = prevWinners[slot * 2];
      const bFrom = prevWinners[slot * 2 + 1];
      rows.push({
        round_index: r,
        slot_index: slot,
        player_a_id: aFrom,
        player_b_id: bFrom,
        winner_id: null,
        status: "PENDING",
        decided_by: null,
      });
    }
    prevWinners = nextWinners;
  }

  return rows;
}

export function shuffleInPlace<T>(arr: T[]): T[] {
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}
