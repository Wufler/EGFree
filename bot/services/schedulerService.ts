import type { Client, TextChannel } from "discord.js";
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
import { sendConfirmationPrompt } from "../ui/confirmationPrompt";
import { InvalidLinkError } from "./checkoutLink";
import { dispatchDiscordPayload, editDiscordPayload } from "./discordService";
import {
  type FetchedOffers,
  fetchCurrentOffers,
  generateOfferPayloads,
  toMobileGame,
} from "./offerService";

const DROP_HOUR_UTC = 16;

function dailyCheckDue(now: Date, lastCheckMs: number): boolean {
  const checkTime = new Date(now);
  checkTime.setUTCHours(DROP_HOUR_UTC, 1, 0, 0);
  return now >= checkTime && lastCheckMs < checkTime.getTime();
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
  const inWindow =
    isThursday &&
    currentMinutes >= 14 * 60 + 58 &&
    currentMinutes <= 17 * 60 + 20;

  const nextDrop = new Date(now);
  let daysUntilThursday = (4 - dayOfWeek + 7) % 7;
  if (daysUntilThursday === 0 && currentMinutes > 17 * 60 + 20) {
    daysUntilThursday = 7;
  }
  nextDrop.setUTCDate(now.getUTCDate() + daysUntilThursday);
  nextDrop.setUTCHours(DROP_HOUR_UTC, 0, 0, 0);

  const description = inWindow
    ? "**Active Offer Window** (Checking every minute for new offers)"
    : `**Idle** (Next offer: <t:${Math.floor(nextDrop.getTime() / 1000)}:F>)`;

  return { inWindow, nextDropDate: nextDrop, description };
}

export class OfferSchedulerService {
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
      `Offer scheduler started. Active on Thursdays 14:58-17:20 UTC (1m checks) + daily checks at 16:01 UTC.`,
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
        inWindow
          ? now.getTime() - lastCheckMs >= 60_000
          : dailyCheckDue(now, lastCheckMs)
      ) {
        this.runOfferCheck();
      }
    }, 60 * 1000);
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

      for (const guildId of guildList) {
        try {
          const s = getGuildSettings(guildId);
          if (s.enabled === false) {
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
            continue;
          }

          logger.info(
            `${guildId ? `[Guild ${guildId}] ` : ""}New offers found: ${offers.titles.join(", ")}`,
          );

          if (s.requireConfirmation) {
            logger.info(
              `${guildId ? `[Guild ${guildId}] ` : ""}Requirement confirmation enabled. Sending prompt to review channel...`,
            );
            await sendConfirmationPrompt(
              this.client,
              this.credentials.discordToken,
              this.credentials.clientId,
              null,
              offers,
              { guildId },
            );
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
                offers.currentOfferIds,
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
    }
    return report;
  }
}
