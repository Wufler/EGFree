import { buildDiscordMessagePayload } from "@/lib/builder/payload";
import { isMysteryGame } from "@/lib/builder/shared";
import { getMobileGames } from "@/lib/EGData";
import { getEpicFreeGames } from "@/lib/getGames";
import { getEffectiveGames, getMobileGameKey } from "@/lib/utils";
import { logger } from "../logger";
import type { BotPersistentSettings } from "../state";
import type { CandidateGame } from "../types";
import { verifyMysteryGames } from "./checkoutLink";

export interface FetchedOffers {
  games: Game;
  effectiveGames: Game;
  mobileGames: MobileGameData[];
  activeMobileGames: MobileGameData[];
  currentOfferIds: string[];
  upcomingOfferIds: string[];
  hasNewOffers: boolean;
  hasNewDesktopOffers: boolean;
  hasNewMobileOffers: boolean;
  newDesktopIds: string[];
  newMobileIds: string[];
  titles: string[];
}

export function toMobileGame(m: MobileGameData): MobileGame {
  return {
    id: m.id,
    title: m.title,
    namespace: m.namespace,
    imageUrl: m.imageUrl,
    originalPrice: m.originalPrice,
    currencyCode: m.currencyCode,
    promoEndDate: m.promoEndDate,
    seller: m.seller,
    iosOffer: m.iosOffer,
    androidOffer: m.androidOffer,
  };
}

function wasMobileGamePosted(
  game: MobileGameData,
  previousIds: string[],
): boolean {
  const key = getMobileGameKey(toMobileGame(game));
  // Older bot versions appended a platform when only one store was available.
  return previousIds.some(
    (id) => id === key || id === `${key}-ios` || id === `${key}-android`,
  );
}

export function getCandidateGames(
  offers: FetchedOffers,
  options: {
    includeUpcoming?: boolean;
    previousOfferIds?: string[];
    previousUpcomingOfferIds?: string[];
  } = {},
): CandidateGame[] {
  const list: CandidateGame[] = [];
  let index = 0;
  const prevIds = options.previousOfferIds || [];
  const prevUpcoming = options.previousUpcomingOfferIds || [];

  for (const g of offers.effectiveGames.currentGames) {
    const isAddon = g.offerType === "ADD_ON";
    list.push({
      index: index++,
      id: g.id,
      title: g.title,
      type: isAddon ? "pc_addon" : "pc",
      platformLabel: isAddon ? "PC Add-on" : "PC",
      emoji: isAddon ? "🎁" : "💻",
      isNew: !prevIds.includes(g.id),
      rawDesktopGame: g,
    });
  }

  for (const m of offers.activeMobileGames) {
    const key = getMobileGameKey(toMobileGame(m));
    const plat =
      m.iosOffer && m.androidOffer
        ? "iOS & Android"
        : m.iosOffer
          ? "iOS"
          : "Android";
    list.push({
      index: index++,
      id: key,
      title: m.title,
      type: "mobile",
      platformLabel: `Mobile (${plat})`,
      emoji: "📱",
      isNew: !wasMobileGamePosted(m, prevIds),
      rawMobileGame: m,
    });
  }

  if (options.includeUpcoming) {
    for (const g of offers.effectiveGames.nextGames) {
      const isAddon = g.offerType === "ADD_ON";
      list.push({
        index: index++,
        id: g.id,
        title: g.title,
        type: isAddon ? "upcoming_addon" : "upcoming",
        platformLabel: isAddon ? "Upcoming Add-on" : "Upcoming PC",
        emoji: "⏳",
        isNew: !prevUpcoming.includes(g.id),
        rawDesktopGame: g,
      });
    }
  }

  return list;
}

export async function fetchCurrentOffers(
  previousOfferIds: string[] = [],
  options: {
    includeUpcoming?: boolean;
    previousUpcomingOfferIds?: string[];
    includeAddOns?: boolean;
    includeMobile?: boolean;
    resolveCheckouts?: boolean;
  } = {},
): Promise<FetchedOffers> {
  const isMobileEnabled = options.includeMobile !== false;
  const [rawGames, rawMobile] = await Promise.all([
    getEpicFreeGames(),
    isMobileEnabled ? getMobileGames() : Promise.resolve([]),
  ]);

  let effectiveGames = getEffectiveGames(rawGames);
  if (options.includeAddOns === false) {
    effectiveGames = {
      currentGames: effectiveGames.currentGames.filter(
        (g) => g.offerType !== "ADD_ON",
      ),
      nextGames: effectiveGames.nextGames.filter(
        (g) => g.offerType !== "ADD_ON",
      ),
    };
  }
  // Interactive previews and posts get one attempt. The scheduler retries separately.
  if (options.resolveCheckouts) {
    try {
      await verifyMysteryGames(
        effectiveGames.currentGames.filter(isMysteryGame),
      );
    } catch (error) {
      logger.warn(`Mystery checkout unavailable: ${error}`);
    }
  }
  const now = new Date();

  const activeMobileGames = isMobileEnabled
    ? (rawMobile || []).filter((g) => {
        // Wait for both store links before announcing a mobile offers.
        if (!g.iosOffer || !g.androidOffer) return false;
        if (!g.promoEndDate) return true;
        const time = new Date(g.promoEndDate).getTime();
        return Number.isFinite(time) ? time > now.getTime() : true;
      })
    : [];

  const currentPCIds = effectiveGames.currentGames.map((g) => g.id);
  const currentMobileIds = activeMobileGames.map((g) =>
    getMobileGameKey(toMobileGame(g)),
  );
  const upcomingPCIds = effectiveGames.nextGames.map((g) => g.id);
  const currentOfferIds = [...currentPCIds, ...currentMobileIds];
  const upcomingOfferIds = [...upcomingPCIds];

  const newDesktopIds = currentPCIds.filter(
    (id) => !previousOfferIds.includes(id),
  );
  const newMobileIds = activeMobileGames
    .filter((g) => !wasMobileGamePosted(g, previousOfferIds))
    .map((g) => getMobileGameKey(toMobileGame(g)));

  const hasNewDesktopOffers = newDesktopIds.length > 0;
  const hasNewMobileOffers = newMobileIds.length > 0;
  const hasNewOffers = hasNewDesktopOffers || hasNewMobileOffers;

  const titles: string[] = [];

  for (const g of effectiveGames.currentGames) {
    const isNew = !previousOfferIds.includes(g.id);
    const tag = g.offerType === "ADD_ON" ? "PC Add-on" : "PC";
    titles.push(`**${g.title}** (${tag})${isNew ? " *(New)*" : ""}`);
  }

  for (const g of activeMobileGames) {
    const isNew = !wasMobileGamePosted(g, previousOfferIds);
    const plat =
      g.iosOffer && g.androidOffer
        ? "iOS & Android"
        : g.iosOffer
          ? "iOS"
          : "Android";
    titles.push(`**${g.title}** (${plat})${isNew ? " *(New)*" : ""}`);
  }

  if (options.includeUpcoming) {
    const prevUpcoming = options.previousUpcomingOfferIds || [];
    for (const g of effectiveGames.nextGames) {
      const isNew = !prevUpcoming.includes(g.id);
      const tag = g.offerType === "ADD_ON" ? "Upcoming Add-on" : "Upcoming";
      titles.push(`**${g.title}** (${tag})${isNew ? " *(New)*" : ""}`);
    }
  }

  return {
    games: rawGames,
    effectiveGames,
    mobileGames: rawMobile || [],
    activeMobileGames,
    currentOfferIds,
    upcomingOfferIds,
    hasNewOffers,
    hasNewDesktopOffers,
    hasNewMobileOffers,
    newDesktopIds,
    newMobileIds,
    titles,
  };
}

export function generateOfferPayloads(
  offers: FetchedOffers,
  settings: BotPersistentSettings,
  options: {
    includeUpcoming?: boolean;
    onlyNew?: boolean;
    selectedGameIds?: string[];
    checkoutLink?: string;
    editingCheckout?: boolean;
  } = {},
): {
  desktopPayload?: Record<string, unknown>;
  mobilePayload?: Record<string, unknown>;
  combinedPayload?: Record<string, unknown>;
} {
  const checkoutLink = options.checkoutLink || "";
  const isMobileEnabled = settings.includeMobile !== false;
  const parsedMobile = isMobileEnabled
    ? offers.activeMobileGames.map(toMobileGame)
    : [];

  const selectedGames: Record<string, boolean> = {};

  if (options.selectedGameIds && options.selectedGameIds.length > 0) {
    for (const g of offers.effectiveGames.currentGames) {
      selectedGames[g.id] = options.selectedGameIds.includes(g.id);
    }
    for (const g of offers.effectiveGames.nextGames) {
      selectedGames[g.id] = options.selectedGameIds.includes(g.id);
    }
    for (const g of parsedMobile) {
      const key = getMobileGameKey(g);
      selectedGames[key] = options.selectedGameIds.includes(key);
    }
  } else if (options.onlyNew) {
    for (const g of offers.effectiveGames.currentGames) {
      selectedGames[g.id] = offers.newDesktopIds.includes(g.id);
    }
    for (const g of offers.effectiveGames.nextGames) {
      selectedGames[g.id] =
        !!options.includeUpcoming && offers.upcomingOfferIds.includes(g.id);
    }
    for (const g of parsedMobile) {
      const key = getMobileGameKey(g);
      selectedGames[key] = offers.newMobileIds.includes(key);
    }
  } else {
    for (const g of offers.effectiveGames.currentGames) {
      selectedGames[g.id] = true;
    }
    for (const g of offers.effectiveGames.nextGames) {
      selectedGames[g.id] = !!options.includeUpcoming;
    }
    for (const g of parsedMobile) {
      selectedGames[getMobileGameKey(g)] = true;
    }
  }

  const mobileRole = settings.mobileMentionRoleId || settings.mentionRoleId;
  const shouldSplit = isMobileEnabled && settings.splitDesktopMobile;
  const baseSettings: EgFreeSettings = {
    selectedGames,
    editingCheckout: options.editingCheckout,
    embedContent: settings.mentionRoleId ? `<@&${settings.mentionRoleId}>` : "",
    embedContentMobile: mobileRole ? `<@&${mobileRole}>` : "",
    splitDesktopMobile: shouldSplit,
    sendDesktop: true,
    sendMobile: isMobileEnabled,
    useDesktopWebhookForMobile: false,
    embedColor: settings.embedColor,
    includeFooter: settings.includeFooter,
    includePrice: settings.includePrice,
    includeImage: settings.includeImage,
    includeCheckout: settings.includeCheckout,
    includeClaimGame: settings.includeClaimGame,
    componentsV2: settings.useComponentsV2,
    webhookUrl: "",
    webhookUrlMobile: "",
    showDiscordPreview: true,
  };

  if (shouldSplit) {
    const desktopSettings: EgFreeSettings = {
      ...baseSettings,
      sendDesktop: true,
      sendMobile: false,
      embedContent: settings.mentionRoleId
        ? `<@&${settings.mentionRoleId}>`
        : "",
    };
    const mobileSettings: EgFreeSettings = {
      ...baseSettings,
      sendDesktop: false,
      sendMobile: true,
      embedContent: mobileRole ? `<@&${mobileRole}>` : "",
    };

    return {
      desktopPayload: buildDiscordMessagePayload(
        offers.effectiveGames,
        desktopSettings,
        checkoutLink,
        parsedMobile,
      ) as Record<string, unknown>,
      mobilePayload: buildDiscordMessagePayload(
        offers.effectiveGames,
        mobileSettings,
        checkoutLink,
        parsedMobile,
      ) as Record<string, unknown>,
    };
  }

  return {
    combinedPayload: buildDiscordMessagePayload(
      offers.effectiveGames,
      baseSettings,
      checkoutLink,
      parsedMobile,
    ) as Record<string, unknown>,
  };
}
