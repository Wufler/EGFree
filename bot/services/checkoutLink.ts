import { normalizeEpicCheckoutLink } from "@/lib/builder/shared";

export class InvalidLinkError extends Error {}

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
    "Paste an Epic checkout URL like https://store.epicgames.com/purchase?offers=1-namespace-offerId-",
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
