import { type ChatInputCommandInteraction, MessageFlags } from "discord.js";
import { COMPONENT_TYPES, IS_COMPONENTS_V2 } from "@/lib/builder/shared";
import { logger } from "../logger";
import {
  buildCheckoutLink,
  formatCheckoutLink,
  InvalidLinkError,
  parseCheckoutLink,
} from "../services/checkoutLink";
import { canManageSettings } from "../services/discordService";
import {
  fetchCurrentOffers,
  getCandidateGames,
} from "../services/offerService";
import type { OfferSchedulerService } from "../services/schedulerService";
import type { BotCredentials, PostedMessageRef } from "../state";
import {
  getGuildLastCheckoutLink,
  getGuildPostedMessages,
  getGuildPostedOfferIds,
  getGuildSeenUpcomingOfferIds,
  getGuildSettings,
  recordGuildPostedOffers,
} from "../state";
import { sendConfirmationPrompt } from "../ui/confirmationPrompt";

export async function handleOffersCommand(
  interaction: ChatInputCommandInteraction,
  scheduler: OfferSchedulerService,
  credentials: BotCredentials,
): Promise<void> {
  const subcommand = interaction.options.getSubcommand();
  const guildId = interaction.guildId;

  if (subcommand === "check") {
    if (!canManageSettings(interaction)) {
      await interaction.reply({
        content:
          "You need permission to manage bot settings to run this check.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    await interaction.deferReply();
    try {
      const s = getGuildSettings(guildId);
      const offers = await scheduler.runOfferCheck(guildId);
      if (!offers) {
        await interaction.editReply(
          s.enabled === false
            ? "Offer checks are disabled for this server."
            : "Could not retrieve offers for this server.",
        );
        return;
      }

      const count =
        offers.effectiveGames.currentGames.length +
        offers.activeMobileGames.length +
        offers.effectiveGames.nextGames.length;

      if (count === 0) {
        await interaction.editReply("No free offers currently detected.");
        return;
      }

      const titleList = offers.titles.join("\n");
      const channelDetails = [
        `Desktop: ${s.announcementChannelId ? `<#${s.announcementChannelId}>` : "*Not configured*"}`,
      ];
      if (s.mobileAnnouncementChannelId) {
        channelDetails.push(`Mobile: <#${s.mobileAnnouncementChannelId}>`);
      }

      if (s.useComponentsV2) {
        const token = credentials.discordToken;
        const url = `https://discord.com/api/v10/webhooks/${credentials.clientId}/${interaction.token}/messages/@original`;
        const v2Payload = {
          flags: IS_COMPONENTS_V2,
          components: [
            {
              type: COMPONENT_TYPES.CONTAINER,
              components: [
                {
                  type: COMPONENT_TYPES.TEXT_DISPLAY,
                  content: `# Current Offers (${count})\n${titleList}\n\n${channelDetails.join("\n")}`,
                },
              ],
            },
          ],
        };
        await fetch(url, {
          method: "PATCH",
          headers: {
            Authorization: `Bot ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(v2Payload),
        });
      } else {
        const embedColorHex =
          Number.parseInt(s.embedColor.replace("#", ""), 16) || 0x5865f2;
        const checkEmbed = {
          color: embedColorHex,
          title: `Current Offers (${count})`,
          description: "Offers currently detected on Epic Games Store.",
          fields: [
            {
              name: "Detected Offers",
              value: titleList,
              inline: false,
            },
            {
              name: "Target Channels",
              value: channelDetails.join("\n"),
              inline: false,
            },
          ],
        };
        await interaction.editReply({ embeds: [checkEmbed] });
      }
    } catch (error) {
      logger.error("Error in /offers check:", error);
      await interaction.editReply("Failed to run the offer check.");
    }
  } else if (subcommand === "post") {
    if (!canManageSettings(interaction)) {
      await interaction.reply({
        content:
          "Access Denied: You need Administrator or Manage Server permissions (or the configured Review Role) to post offers.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    await interaction.deferReply();
    try {
      const guildId = interaction.guildId;
      const force = interaction.options.getBoolean("force") || false;
      const includeUpcoming =
        interaction.options.getBoolean("upcoming") ??
        interaction.options.getBoolean("include_upcoming") ??
        false;
      const guildSettings = getGuildSettings(guildId);
      const includeAddOns =
        interaction.options.getBoolean("addons") ??
        interaction.options.getBoolean("include_addons") ??
        guildSettings.includeAddOns;
      const reqConfirm =
        interaction.options.getBoolean("confirm") ??
        interaction.options.getBoolean("require_confirmation") ??
        guildSettings.requireConfirmation;
      const specificGame = interaction.options.getString("game")?.trim();
      const rawCheckoutLink = interaction.options
        .getString("checkout_link")
        ?.trim();
      const checkoutLink = rawCheckoutLink
        ? parseCheckoutLink(rawCheckoutLink)
        : "";

      const prevOfferIds = getGuildPostedOfferIds(guildId);
      const prevUpcomingIds = getGuildSeenUpcomingOfferIds(guildId);

      const offers = await fetchCurrentOffers(prevOfferIds, {
        includeUpcoming,
        previousUpcomingOfferIds: prevUpcomingIds,
        includeAddOns,
        includeMobile: guildSettings.includeMobile !== false,
        resolveCheckouts: !checkoutLink,
      });

      if (!offers.hasNewOffers && !force && !specificGame) {
        await interaction.editReply(
          "No new offers found. Use `/offers post force:True` to post anyway, or select a specific game.",
        );
        return;
      }

      const candidateGames = getCandidateGames(offers, {
        includeUpcoming,
        previousOfferIds: prevOfferIds,
        previousUpcomingOfferIds: prevUpcomingIds,
      });

      let selectedIndices: number[] | undefined;
      let selectedGameIds: string[] | undefined;

      if (specificGame) {
        const matched = candidateGames.find(
          (c) =>
            c.id === specificGame ||
            c.title.toLowerCase().includes(specificGame.toLowerCase()),
        );
        if (matched) {
          selectedIndices = [matched.index];
          selectedGameIds = [matched.id];
        } else {
          await interaction.editReply(
            `Could not find an offer matching \`${specificGame}\`.`,
          );
          return;
        }
      }

      if (reqConfirm) {
        await sendConfirmationPrompt(
          interaction.client,
          credentials.discordToken,
          credentials.clientId,
          interaction,
          offers,
          {
            includeUpcoming,
            guildId,
            includeAddOns,
            selectedIndices,
            checkoutLink: checkoutLink || undefined,
          },
        );
      } else {
        const result = await scheduler.broadcastOffers(offers, {
          includeUpcoming,
          guildId,
          includeAddOns,
          selectedGameIds,
          checkoutLink,
        });
        if (result.success) {
          const postedCurrentIds = (
            selectedGameIds || offers.currentOfferIds
          ).filter((id) => offers.currentOfferIds.includes(id));
          const postedUpcomingIds = (
            selectedGameIds || offers.upcomingOfferIds
          ).filter((id) => offers.upcomingOfferIds.includes(id));

          recordGuildPostedOffers(guildId, postedCurrentIds, postedUpcomingIds);
          await interaction.editReply(
            `Offers posted successfully to the announcement channel.${checkoutLink ? `\nCheckout link:\n${formatCheckoutLink(checkoutLink)}` : ""}`,
          );
        } else {
          await interaction.editReply(`Failed to post offers: ${result.error}`);
        }
      }
    } catch (error) {
      logger.error("Error in /offers post:", error);
      await interaction.editReply(
        `Failed to process post request: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  } else if (
    ["edit-link", "checkout", "view-link", "clear-link"].includes(subcommand)
  ) {
    const generate = subcommand === "checkout";
    const apply = !generate || interaction.options.getBoolean("apply");
    if (apply && !canManageSettings(interaction)) {
      await interaction.reply({
        content:
          "Access Denied: You need Administrator or Manage Server permissions (or the configured Review Role) to edit checkout links.",
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    await interaction.deferReply(
      generate ? { flags: MessageFlags.Ephemeral } : {},
    );
    try {
      if (subcommand === "view-link") {
        const currentLink = getGuildLastCheckoutLink(guildId);
        const postedRefs = getGuildPostedMessages(guildId);
        await interaction.editReply(
          `ℹ️ **Current Broadcasted Checkout Link:** ${currentLink ? `\`${currentLink}\`` : "*None (default)*"}\n**Tracked announcement messages:** ${postedRefs.length}\n\nTo update the link on the announcement message(s), run \`/offers edit-link link:<new_url>\` or \`/offers clear-link\`.`,
        );
        return;
      }

      const checkoutLink = generate
        ? await buildCheckoutLink(
            interaction.options.getString("offer-id", true),
          )
        : subcommand === "clear-link"
          ? ""
          : parseCheckoutLink(interaction.options.getString("link", true));
      if (!apply) {
        await interaction.editReply(
          `Copy this checkout link (no announcements changed):\n${formatCheckoutLink(checkoutLink)}`,
        );
        return;
      }

      const messageId = interaction.options.getString("message-id");
      const channel = interaction.options.getChannel("channel");
      let targets: PostedMessageRef[] | undefined;
      if (messageId || channel) {
        const guild = interaction.guild;
        if (!guild || (messageId && !/^\d{17,20}$/.test(messageId))) {
          await interaction.editReply(
            "Use a valid Discord message ID in this server.",
          );
          return;
        }
        const tracked = getGuildPostedMessages(guildId);
        if (messageId) {
          const known = tracked.find((ref) => ref.messageId === messageId);
          const settings = getGuildSettings(guildId);
          const channelId =
            channel?.id ??
            known?.channelId ??
            settings.announcementChannelId ??
            interaction.channelId;
          targets = [
            {
              messageId,
              channelId,
              isMobile:
                known?.isMobile ??
                channelId === settings.mobileAnnouncementChannelId,
            },
          ];
        } else {
          targets = tracked.filter((ref) => ref.channelId === channel?.id);
        }
        if (
          !targets.length ||
          !(await guild.channels.fetch(targets[0].channelId))
        ) {
          await interaction.editReply(
            "No matching announcement channel found in this server.",
          );
          return;
        }
      }

      const prevOfferIds = getGuildPostedOfferIds(guildId);
      const s = getGuildSettings(guildId);

      const offers = await fetchCurrentOffers(prevOfferIds, {
        includeUpcoming: false,
        includeAddOns: s.includeAddOns,
        resolveCheckouts: !checkoutLink,
      });

      const result = await scheduler.editBroadcastedOffers(
        offers,
        checkoutLink,
        guildId,
        targets,
      );

      if (result.success) {
        await interaction.editReply(
          `✅ Successfully updated **${result.updatedCount}** announcement message(s)${checkoutLink ? ` with checkout link:\n${formatCheckoutLink(checkoutLink)}` : " to remove custom checkout link"}`,
        );
      } else {
        await interaction.editReply(
          `❌ Failed to update announcement message(s): ${result.error}`,
        );
      }
    } catch (error) {
      if (!(error instanceof InvalidLinkError))
        logger.error("Error in /offers edit-link:", error);
      await interaction.editReply(
        `Failed to edit checkout link: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
