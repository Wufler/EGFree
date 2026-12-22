import type { Client, TextChannel } from "discord.js";
import { isMysteryGame } from "@/lib/builder/shared";
import { getMobileGameKey } from "@/lib/utils";
import { logger } from "../logger";
import type { BotCredentials, PostedMessageRef } from "../state";
import {
  getGuildPostedMessages,
  getGuildPostedOfferIds,
  getGuildSeenUpcomingOfferIds,
  getGuildSettings,
  loadBotState,
  recordGuildPostedMessages,
  recordGuildPostedOffers,
  saveBotState,
} from "../state";
import {
  reviewDestination,
  sendConfirmationPrompt,
} from "../ui/confirmationPrompt";
import {
  InvalidLinkError,
  LookupConfigurationError,
  verifyMysteryGames,
} from "./checkoutLink";
import { dispatchDiscordPayload, editDiscordPayload } from "./discordService";
import {
  type FetchedOffers,
  fetchCurrentOffers,
  generateOfferPayloads,
  toMobileGame,
} from "./offerService";

const DROP_HOUR_UTC = 16;

export function dailyCheckDue(now: Date, lastCheckMs: number): boolean {
  const checkTime = new Date(now);
  checkTime.setUTCHours(DROP_HOUR_UTC, 0, 0, 0);
  return (
    now >= checkTime &&
    (lastCheckMs < checkTime.getTime() ||
      now.getTime() - checkTime.getTime() <= 600_000)
  );
}

export function getDropWindow(now: Date = new Date()): {
  inWindow: boolean;
  nextDropDate: Date;
  description: string;
} {
  const dayOfWeek = now.getUTCDay();
  const currentHour = now.getUTCHours();
  const currentMinute = now.getUTCMinutes();
  const currentMinutes = currentHour * 60 + currentMinute;
  const isThursday = dayOfWeek === 4;

  // Thursday from 14:58 UTC to 17:20 UTC covers the one-off DST-transition
  // and the one-off drops at 15:00 UTC (desktop) and approximately 16:01 UTC (mobile)
  // the regular drops at 16:00 UTC (desktop) and approximately 17:01 UTC (mobile)
  const dailyWindow = dailyCheckDue(now, now.getTime());
  const inWindow =
    dailyWindow ||
    (isThursday &&
      currentMinutes >= 14 * 60 + 58 &&
      currentMinutes <= 17 * 60 + 20);

  const nextDrop = new Date(now);
  nextDrop.setUTCHours(DROP_HOUR_UTC, 0, 0, 0);
  if (nextDrop <= now) nextDrop.setUTCDate(nextDrop.getUTCDate() + 1);

  const description = dailyWindow
    ? "**Daily reveal window** (Checking every 30 seconds)"
    : inWindow
      ? "**Active Offer Window** (Checking every minute for new offers)"
      : `**Idle** (Next daily check: <t:${Math.floor(nextDrop.getTime() / 1000)}:F>)`;

  return { inWindow, nextDropDate: nextDrop, description };
}

export class MysteryRetryWindow {
  private deadlines = new Map<string | null, number>();

  get pending() {
    return this.deadlines.size > 0;
  }

  prune(guilds: (string | null)[]) {
    for (const id of this.deadlines.keys())
      if (!guilds.includes(id)) this.clear(id);
  }

  clear(guild: string | null) {
    this.deadlines.delete(guild);
  }

  async check(guild: string | null, games: GameItem[]) {
    const deadline = this.deadlines.get(guild) ?? Date.now() + 600_000;
    try {
      await verifyMysteryGames(games);
      this.clear(guild);
      return "ready";
    } catch (error) {
      if (error instanceof LookupConfigurationError || Date.now() >= deadline) {
        this.clear(guild);
        logger.warn(
          `[Guild ${guild}] Continuing without a claim link for unresolved mystery games: ${error}`,
        );
        return "without-link";
      }
      logger.warn(
        `[Guild ${guild}] Mystery lookup failed, retrying in 30s: ${error}`,
      );
      this.deadlines.set(guild, deadline);
      return "retry";
    }
  }
}

export class OfferSchedulerService {
  private readonly mystery = new MysteryRetryWindow();
  private readonly prompted = new Map<string | null, string>();
  private checking = false;
  private pollIntervalHandle: NodeJS.Timeout | null = null;

  constructor(
    private client: Client,
    private credentials: BotCredentials,
  ) {}

  public start(): void {
    if (this.pollIntervalHandle) {
      clearInterval(this.pollIntervalHandle);
    }

    logger.info(
      `Offer scheduler started. Active on Thursdays 14:58-17:20 UTC (1m checks) + daily checks every 30s at 16:00-16:10 UTC.`,
    );

    setTimeout(() => this.runOfferCheck(), 5000);

    this.pollIntervalHandle = setInterval(() => {
      const now = new Date();
      const { inWindow } = getDropWindow(now);
      const state = loadBotState();
      const lastCheckMs = state.lastCheckTimestamp
        ? new Date(state.lastCheckTimestamp).getTime()
        : 0;
      if (
        this.mystery.pending ||
        dailyCheckDue(now, lastCheckMs) ||
        (inWindow && now.getTime() - lastCheckMs >= 60_000)
      ) {
        void this.runOfferCheck();
      }
    }, 30_000);
  }

  public async broadcastOffers(
    offers: FetchedOffers,
    options: {
      includeUpcoming?: boolean;
      onlyNew?: boolean;
      guildId?: string | null;
      includeAddOns?: boolean;
      selectedGameIds?: string[];
      checkoutLink?: string;
    } = {},
  ): Promise<{
    success: boolean;
    error?: string;
    postedMessages?: PostedMessageRef[];
  }> {
    const s = getGuildSettings(options.guildId);
    if (s.enabled === false) {
      return {
        success: false,
        error: "Currently disabled in bot settings.",
      };
    }
    const mainChannelId =
      s.announcementChannelId || s.mobileAnnouncementChannelId;
    if (!mainChannelId) {
      return {
        success: false,
        error:
          "Announcement channel is not configured. Run `/settings` in Discord first.",
      };
    }

    try {
      const shouldSplit =
        s.splitDesktopMobile || Boolean(s.mobileAnnouncementChannelId);
      const { desktopPayload, mobilePayload, combinedPayload } =
        generateOfferPayloads(
          offers,
          { ...s, splitDesktopMobile: shouldSplit },
          options,
        );

      let sentCount = 0;
      const postedRefs: PostedMessageRef[] = [];

      if (shouldSplit) {
        let shouldSendDesktop = options.onlyNew
          ? offers.hasNewDesktopOffers
          : true;
        let shouldSendMobile = options.onlyNew
          ? offers.hasNewMobileOffers
          : true;

        if (options.selectedGameIds && options.selectedGameIds.length > 0) {
          shouldSendDesktop = offers.effectiveGames.currentGames.some((g) =>
            options.selectedGameIds?.includes(g.id),
          );
          shouldSendMobile = offers.activeMobileGames.some((m) =>
            options.selectedGameIds?.includes(
              getMobileGameKey(toMobileGame(m)),
            ),
          );
        }

        if (
          shouldSendDesktop &&
          desktopPayload &&
          s.announcementChannelId &&
          offers.effectiveGames.currentGames.length > 0
        ) {
          const desktopChannel = await this.client.channels.fetch(
            s.announcementChannelId,
          );
          if (desktopChannel?.isTextBased()) {
            const msg = await dispatchDiscordPayload(
              this.credentials.discordToken,
              desktopChannel as TextChannel,
              desktopPayload,
            );
            if (msg?.id) {
              postedRefs.push({
                channelId: desktopChannel.id,
                messageId: msg.id,
                isMobile: false,
              });
            }
            sentCount++;
          }
        }

        const mobileTargetId =
          s.mobileAnnouncementChannelId || s.announcementChannelId;
        if (
          shouldSendMobile &&
          mobilePayload &&
          mobileTargetId &&
          offers.activeMobileGames.length > 0
        ) {
          const mobileChannel =
            await this.client.channels.fetch(mobileTargetId);
          if (mobileChannel?.isTextBased()) {
            const msg = await dispatchDiscordPayload(
              this.credentials.discordToken,
              mobileChannel as TextChannel,
              mobilePayload,
            );
            if (msg?.id) {
              postedRefs.push({
                channelId: mobileChannel.id,
                messageId: msg.id,
                isMobile: true,
              });
            }
            sentCount++;
          }
        }
      } else if (combinedPayload && mainChannelId) {
        const targetChannel = await this.client.channels.fetch(mainChannelId);
        if (targetChannel?.isTextBased()) {
          const msg = await dispatchDiscordPayload(
            this.credentials.discordToken,
            targetChannel as TextChannel,
            combinedPayload,
          );
          if (msg?.id) {
            postedRefs.push({
              channelId: targetChannel.id,
              messageId: msg.id,
            });
          }
          sentCount++;
        }
      }

      if (sentCount === 0) {
        return {
          success: false,
          error: "No channels reached or no matching offers to post.",
        };
      }

      if (postedRefs.length > 0) {
        recordGuildPostedMessages(
          options.guildId,
          postedRefs,
          options.checkoutLink || "",
        );
      }

      return { success: true, postedMessages: postedRefs };
    } catch (error) {
      logger.error("Posting failed:", error);
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  public async editBroadcastedOffers(
    offers: FetchedOffers,
    checkoutLink: string,
    guildId?: string | null,
    targets?: PostedMessageRef[],
  ): Promise<{ success: boolean; updatedCount: number; error?: string }> {
    const s = getGuildSettings(guildId);
    const postedRefs = targets ?? getGuildPostedMessages(guildId);

    if (postedRefs.length === 0) {
      return {
        success: false,
        updatedCount: 0,
        error:
          "No recently posted announcement messages found to edit. Broadcast offers first or check channel settings.",
      };
    }

    try {
      const shouldSplit =
        s.splitDesktopMobile || Boolean(s.mobileAnnouncementChannelId);
      const { desktopPayload, mobilePayload, combinedPayload } =
        generateOfferPayloads(
          offers,
          { ...s, splitDesktopMobile: shouldSplit },
          { checkoutLink, editingCheckout: true },
        );

      let linkError: string | undefined;
      let updatedCount = 0;
      const validRefs: PostedMessageRef[] = [];

      for (const ref of postedRefs) {
        let payloadToUse: Record<string, unknown> | undefined;
        if (shouldSplit) {
          payloadToUse = ref.isMobile ? mobilePayload : desktopPayload;
        } else {
          payloadToUse = combinedPayload;
        }

        if (payloadToUse) {
          try {
            await editDiscordPayload(
              this.credentials.discordToken,
              ref.channelId,
              ref.messageId,
              payloadToUse,
            );
            updatedCount++;
            validRefs.push(ref);
          } catch (err) {
            if (err instanceof InvalidLinkError) linkError = err.message;
            logger.warn(
              `Failed to edit message ${ref.messageId} in channel ${ref.channelId}:`,
              err,
            );
          }
        }
      }

      if (linkError)
        return {
          success: false,
          updatedCount,
          error: updatedCount
            ? `Updated ${updatedCount} of ${postedRefs.length} messages. ${linkError}`
            : linkError,
        };
      if (updatedCount === 0) {
        return {
          success: false,
          updatedCount: 0,
          error:
            "Failed to edit announcement messages (messages may have been deleted or bot lacks permission).",
        };
      }

      if (!targets) recordGuildPostedMessages(guildId, validRefs, checkoutLink);
      return { success: true, updatedCount };
    } catch (error) {
      logger.error("Failed to edit broadcasted offers:", error);
      return {
        success: false,
        updatedCount: 0,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  public async runOfferCheck(
    reportGuildId?: string | null,
  ): Promise<FetchedOffers | undefined> {
    if (this.checking) return;
    this.checking = true;
    let report: FetchedOffers | undefined;
    try {
      const now = new Date();
      const { inWindow } = getDropWindow(now);
      logger.info(
        `Checking for Epic free games... (Window: ${inWindow ? "Thursday Active" : "Idle"})`,
      );

      const state = loadBotState();
      state.lastCheckTimestamp = new Date().toISOString();
      saveBotState(state);

      const guilds = await this.client.guilds.fetch();
      const guildList: (string | null)[] =
        guilds.size === 0 ? [null] : Array.from(guilds.keys());

      this.mystery.prune(guildList);
      for (const guildId of guildList) {
        try {
          const s = getGuildSettings(guildId);
          if (s.enabled === false) {
            this.mystery.clear(guildId);
            continue;
          }

          const prevOfferIds = getGuildPostedOfferIds(guildId);
          const prevUpcomingIds = getGuildSeenUpcomingOfferIds(guildId);

          const offers = await fetchCurrentOffers(prevOfferIds, {
            includeUpcoming: guildId === reportGuildId,
            previousUpcomingOfferIds: prevUpcomingIds,
            includeAddOns: s.includeAddOns,
            includeMobile: s.includeMobile !== false,
          });

          if (guildId === reportGuildId) report = offers;
          if (!offers.hasNewOffers) {
            this.mystery.clear(guildId);
            this.prompted.delete(guildId);
            continue;
          }

          logger.info(
            `${guildId ? `[Guild ${guildId}] ` : ""}New offers found: ${offers.titles.join(", ")}`,
          );

          const key = [...offers.newDesktopIds, ...offers.newMobileIds]
            .sort()
            .join(",");
          if (this.prompted.get(guildId) === key) {
            this.mystery.clear(guildId);
            continue;
          }
          const games = offers.effectiveGames.currentGames.filter(
            (game) =>
              offers.newDesktopIds.includes(game.id) && isMysteryGame(game),
          );
          const decision = await this.mystery.check(guildId, games);
          if (decision === "retry") continue;
          if (
            games.length &&
            (getGuildSettings(guildId).enabled === false ||
              games.some((game) =>
                getGuildPostedOfferIds(guildId).includes(game.id),
              ))
          )
            continue;

          if (s.requireConfirmation) {
            if (!reviewDestination(s)) {
              logger.warn(
                `[Guild ${guildId}] Approval skipped. Configure a separate review channel in /settings. No announcement was sent.`,
              );
              continue;
            }
            await sendConfirmationPrompt(
              this.client,
              this.credentials.discordToken,
              this.credentials.clientId,
              null,
              offers,
              { guildId },
            );
            this.prompted.set(guildId, key);
          } else {
            logger.info(
              `${guildId ? `[Guild ${guildId}] ` : ""}Requirement confirmation disabled. Posting directly to announcement channel...`,
            );
            const res = await this.broadcastOffers(offers, {
              onlyNew: true,
              guildId,
              includeAddOns: s.includeAddOns,
            });
            if (res.success) {
              recordGuildPostedOffers(
                guildId,
                [
                  ...new Set([
                    ...offers.currentOfferIds,
                    ...games.flatMap((game) =>
                      game.verifiedCheckout ? [game.verifiedCheckout.id] : [],
                    ),
                  ]),
                ],
                offers.upcomingOfferIds,
              );
            } else {
              logger.warn(
                `${guildId ? `[Guild ${guildId}] ` : ""}Failed to broadcast offers: ${res.error || "Unknown error"}`,
              );
            }
          }
        } catch (guildBroadcastErr) {
          logger.error(
            `Error processing guild ${guildId || "default"}:`,
            guildBroadcastErr,
          );
        }
      }
    } catch (error) {
      logger.error("Error during scheduled offer check:", error);
    } finally {
      this.checking = false;
    }
    return report;
  }
}
