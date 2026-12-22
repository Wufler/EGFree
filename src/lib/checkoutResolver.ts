import { fetchEgData } from "@/lib/egDataClient";
export class InvalidLinkError extends Error {}
type CheckoutOffer = {
  id: string;
  namespace: string;
  title: string;
  seller?: { name?: string };
  offerType?: string;
  productSlug?: string;
  offerMappings?: { pageSlug?: string }[];
  customAttributes?: Record<string, string | { value?: string }>;
};

function attribute(offer: CheckoutOffer, name: string) {
  const field = offer.customAttributes?.[`com.epicgames.app.${name}`];
  return typeof field === "string" ? field : field?.value;
}

function internal(offer: CheckoutOffer) {
  return (
    offer.seller?.name === "Epic Dev Test Account" ||
    offer.namespace === "d5241c76f178492ea1540fce45616757"
  );
}

export class LookupConfigurationError extends InvalidLinkError {}

async function lookup(path: string) {
  const key = process.env.EGDATA_API_KEY?.trim();
  if (!key)
    throw new LookupConfigurationError(
      "EGDATA_API_KEY is missing. Configure the bot's EGData v1 key.",
    );
  const response = await fetchEgData(path);
  if ([401, 403, 410].includes(response.status))
    throw new LookupConfigurationError(
      `EGData v1 returned HTTP ${response.status}. Check the API key and endpoint permissions.`,
    );
  if (!response.ok)
    throw new InvalidLinkError(
      `EGData ${path.split("?")[0]} returned HTTP ${response.status}.`,
    );
  return (await response.json()).data;
}

async function fetchOffer(id: string): Promise<CheckoutOffer> {
  const data = await lookup(`offers/${id}`);
  if (
    data?.id !== id ||
    typeof data.namespace !== "string" ||
    !/^\w+$/.test(data.namespace)
  )
    throw new InvalidLinkError(
      `Could not look up offer ${id}. Check the ID or try again later.`,
    );
  return data;
}

function matchesPublicGame(
  candidate: CheckoutOffer,
  source: Pick<CheckoutOffer, "title">,
  slug: string,
) {
  return (
    !!candidate.seller?.name &&
    !internal(candidate) &&
    candidate.offerType === "BASE_GAME" &&
    candidate.title?.trim().toLowerCase() ===
      source.title.trim().toLowerCase() &&
    [
      candidate.productSlug,
      attribute(candidate, "productSlug"),
      ...(candidate.offerMappings ?? []).map((mapping) => mapping.pageSlug),
    ].some((value) => value?.replace(/\/home$/, "") === slug)
  );
}

export async function resolveCheckoutOffer(id: string) {
  const offer = await fetchOffer(id);
  if (!internal(offer)) return offer;

  const direct = attribute(offer, "offerId");
  if (direct && /^[\w-]+$/.test(direct) && direct !== id) {
    const target = await fetchOffer(direct);
    if (!internal(target) && target.seller?.name) return target;
  }

  const slug = (attribute(offer, "productSlug") || offer.productSlug)?.replace(
    /\/home$/,
    "",
  );
  if (slug && offer.title?.trim()) {
    const result = await lookup(
      `autocomplete?query=${encodeURIComponent(offer.title)}`,
    );
    const candidates: CheckoutOffer[] = Array.isArray(result)
      ? result
      : result?.elements;
    if (Array.isArray(candidates)) {
      const matches = candidates.filter((item) =>
        matchesPublicGame(item, offer, slug),
      );
      if (matches.length === 1 && /^[\w-]+$/.test(matches[0].id)) {
        const target = await fetchOffer(matches[0].id);
        if (matchesPublicGame(target, offer, slug)) return target;
      }
    }
  }
  throw new InvalidLinkError(
    `Could not identify a unique public game for internal offer ${id}. Try again after the reveal or use the public offer ID.`,
  );
}

// EGData can still be showing the regular price from before the reveal.
// Only trust Epic's live promotion for the exact public game it links to.
function matchesActiveGiveaway(
  game: GameItem,
  target: CheckoutOffer,
  updatedAt: unknown,
) {
  const promo = game.promotions?.promotionalOffers[0]?.promotionalOffers[0];
  const slug = game.productSlug?.replace(/\/home$/, "");
  if (!promo || !slug || slug === "[]" || typeof updatedAt !== "string")
    return false;
  const start = Date.parse(promo.startDate);
  const now = Date.now();
  return (
    game.seller?.name === "Epic Dev Test Account" &&
    promo.discountSetting.discountPercentage === 0 &&
    game.price.totalPrice.discountPrice === 0 &&
    Date.parse(updatedAt) < start &&
    start <= now &&
    now < Date.parse(promo.endDate) &&
    matchesPublicGame(target, game, slug)
  );
}

export async function verifyMysteryGames(games: GameItem[]) {
  const results = await Promise.allSettled(
    games.map(async (game) => {
      delete game.verifiedCheckout;
      const target = await resolveCheckoutOffer(game.id);
      const pricing = await lookup(`offers/${target.id}/price`);
      const price = pricing?.price;
      const free =
        price?.discountPrice === 0 ||
        (price?.discountPrice > 0 &&
          matchesActiveGiveaway(game, target, pricing.updatedAt));
      if (!free || !(price.originalPrice > 0))
        throw new InvalidLinkError(
          `Public offer ${target.id} is not confirmed free yet.`,
        );
      game.verifiedCheckout = { id: target.id, namespace: target.namespace };
    }),
  );
  const failure = results.find((result) => result.status === "rejected");
  if (failure) throw failure.reason;
}
