// 4-letter room codes, A-Z excluding I and O (visually confusable).
// 24^4 = 331,776 combos — plenty for concurrent short-lived rooms.
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ";

export function generateRoomCode(): string {
  let code = "";
  for (let i = 0; i < 4; i += 1) {
    code += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
  }
  return code;
}
