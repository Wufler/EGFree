import { normalizeEpicCheckoutLink } from "@/lib/builder/shared";

import { InvalidLinkError, resolveCheckoutOffer } from "@/lib/checkoutResolver";

export {
  InvalidLinkError,
  LookupConfigurationError,
  verifyMysteryGames,
} from "@/lib/checkoutResolver";

export function formatCheckoutLink(link: string) {
  return ["```", link, "```"].join("\n");
}

export async function buildCheckoutLink(input: string) {
  const ids = [...new Set(input.split(",").map((id) => id.trim()))];
  if (ids.some((id) => !/^[\w-]+$/.test(id)))
    throw new InvalidLinkError(
      "Provide one or more valid offer IDs separated by commas.",
    );

  const url = "https://store.epicgames.com/purchase?";
  // Check the minimum possible length before making any requests.
  if (
    url.length +
      ids.reduce((sum, id) => sum + id.length + "&offers=1-x---".length, 0) >
    512
  )
    throw new InvalidLinkError(
      "Too many offers for Discord's 512-character button limit.",
    );

  const offers = await Promise.all(ids.map(resolveCheckoutOffer));
  const params = new Set(
    offers.map(({ namespace, id }) => `offers=1-${namespace}-${id}--`),
  );
  return parseCheckoutLink(url + [...params].join("&"));
}

export function parseCheckoutLink(input: string): string {
  const value = input
    .trim()
    .replace(/^<(.+)>$/, "$1")
    .replaceAll("&amp;", "&");
  const base = "https://store.epicgames.com";
  const href = value.startsWith("store.epicgames.com/")
    ? `https://${value}`
    : value;
  const invalid = new InvalidLinkError(
    "Paste an Epic checkout URL like https://store.epicgames.com/purchase?offers=1-namespace-offerId--",
  );
  if (/[\s<>\p{Cc}\\]/u.test(href) || !URL.canParse(href, base)) throw invalid;
  const url = new URL(href, base);
  if (
    url.origin !== base ||
    url.username ||
    url.password ||
    !/^\/purchase\/?$/.test(url.pathname)
  )
    throw invalid;
  const offers = url.searchParams.getAll("offers");
  if (
    !offers.length ||
    offers.some((offer) => !/^\d+-[\w]+-[\w-]+$/.test(offer))
  ) {
    throw new InvalidLinkError(
      "Missing or malformed Epic offer. Copy the full checkout URL with an offers= parameter for each game.",
    );
  }
  const normalized = normalizeEpicCheckoutLink(url.href);
  if (normalized.length > 512)
    throw new InvalidLinkError(
      "The checkout URL exceeds Discord’s 512-character button limit. Use fewer offers.",
    );
  return normalized;
}

export function validateButtonUrls(components: unknown): void {
  if (!Array.isArray(components)) return;
  for (const component of components) {
    if (component?.type === 2 && component.style === 5) {
      const { url, label } = component;
      if (
        typeof url !== "string" ||
        url.length > 512 ||
        /[\s<>\\]/.test(url) ||
        !URL.canParse(url) ||
        new URL(url).protocol !== "https:"
      ) {
        throw new InvalidLinkError(
          `The “${label || "Link"}” button needs a valid HTTPS URL of at most 512 characters. Check the checkout link or clear it.`,
        );
      }
    }
    validateButtonUrls(component?.components);
    if (component?.accessory) validateButtonUrls([component.accessory]);
  }
}
