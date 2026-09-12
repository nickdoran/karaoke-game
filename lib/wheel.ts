// Hardcoded wheel categories. Per-room customization is a post-v1 feature (see PROJECT.md §7).
// Categories are eras/moods/vibes — combined with the room's genre they form the song constraint
// (e.g. "Pop / 80s"). Free-text on the player side; we don't curate or reference music content.
export const WHEEL_CATEGORIES = [
  "80s",
  "90s",
  "2000s",
  "Chill",
  "Guilty pleasure",
  "Party bangers",
  "Sad boy hours",
  "One-hit wonders",
] as const;

export type WheelCategory = (typeof WHEEL_CATEGORIES)[number];

// Picks a category uniformly at random. Kept as a helper so /respin can exclude the current one.
export function pickCategory(exclude?: string | null): WheelCategory {
  const pool = exclude
    ? WHEEL_CATEGORIES.filter((c) => c !== exclude)
    : WHEEL_CATEGORIES;
  return pool[Math.floor(Math.random() * pool.length)];
}
