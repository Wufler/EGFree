import { isMysteryGame } from "./builder/shared";
import { verifyMysteryGames } from "./checkoutResolver";

type Checkout = GameItem["verifiedCheckout"];
// Share concurrent page requests and retry temporary misses on the next refresh.
const cache = new Map<string, { expires: number; result: Promise<Checkout> }>();

async function resolve(game: GameItem): Promise<Checkout> {
  const copy = { ...game };
  try {
    await verifyMysteryGames([copy]);
    return copy.verifiedCheckout;
  } catch (error) {
    console.warn(
      "Website mystery checkout unavailable",
      game.id,
      error instanceof Error ? error.message : "Lookup failed",
    );
    return undefined;
  }
}

export async function resolveWebsiteCheckouts(games: Game): Promise<Game> {
  const now = Date.now();
  for (const [id, entry] of cache) if (entry.expires <= now) cache.delete(id);
  const currentGames = await Promise.all(
    games.currentGames.map(async (game) => {
      if (!isMysteryGame(game)) return game;
      if (!cache.has(game.id))
        cache.set(game.id, { expires: now + 30_000, result: resolve(game) });
      const verifiedCheckout = await cache.get(game.id)?.result;
      return { ...game, verifiedCheckout };
    }),
  );
  return { ...games, currentGames };
}
