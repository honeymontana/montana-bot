import crypto from 'crypto';
import {
  Client,
  GatewayIntentBits,
  Guild,
  GuildMember,
  Interaction,
  Message,
  Partials,
  VoiceState,
} from 'discord.js';

export interface PendingDiscordVerification {
  code: string;
  telegramId: number;
  chatId: number;
  expectedUsername?: string;
  expiresAt: number;
}

export interface DiscordUserIdentity {
  id: string;
  username: string;
  discriminator?: string;
  avatar?: string | null;
}
import TelegramBot from 'node-telegram-bot-api';
import { DiscordRepository } from '../repositories/DiscordRepository';
import { UserRepository } from '../repositories/UserRepository';
import { DiscordRoleSyncResult } from '../types';
import { log } from '../utils/logger';
import { config } from '../config';

export class DiscordService {
  private client: Client;
  private discordRepo: DiscordRepository;
  private userRepo: UserRepository;
  private isConnected: boolean = false;
  private bot: TelegramBot | null = null;
  private lastVoiceNotification: number = 0;
  private lastMontanaNotification: number = 0;
  private voiceChannelCache: Map<string, number> = new Map();
  private pendingVerifications: Map<string, PendingDiscordVerification> = new Map();
  private failedVerificationAttempts: Map<string, number[]> = new Map();
  private static readonly VERIFICATION_TTL_MS = 15 * 60 * 1000;
  private static readonly MAX_PENDING_VERIFICATIONS = 5000;
  private static readonly MAX_FAILED_ATTEMPTS = 5;

  constructor(bot?: TelegramBot) {
    const intents = [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMembers,
      GatewayIntentBits.GuildVoiceStates,
      GatewayIntentBits.DirectMessages,
    ].filter((intent): intent is GatewayIntentBits => typeof intent === 'number');
    const partials = Partials?.Channel !== undefined ? [Partials.Channel] : [];

    this.client = new Client({
      intents,
      ...(partials.length > 0 ? { partials } : {}),
    });

    this.discordRepo = new DiscordRepository();
    this.userRepo = new UserRepository();
    this.bot = bot || null;

    this.setupEventHandlers();
  }

  /**
   * Set Telegram bot instance
   */
  setTelegramBot(bot: TelegramBot): void {
    this.bot = bot;
  }

  /**
   * Setup Discord bot event handlers
   */
  private setupEventHandlers(): void {
    this.client.on('clientReady', async () => {
      log.info('Discord bot connected', { tag: this.client.user?.tag });
      this.isConnected = true;
      await this.registerVerificationCommand();
    });

    this.client.on('error', (error) => {
      log.error('Discord client error', error);
    });

    this.client.on('disconnect', () => {
      log.warn('Discord bot disconnected');
      this.isConnected = false;
    });

    this.client.on('interactionCreate', async (interaction: Interaction) => {
      await this.handleInteraction(interaction);
    });

    this.client.on('messageCreate', async (message: Message) => {
      await this.handleVerificationMessage(message);
    });

    // Track voice state changes
    this.client.on('voiceStateUpdate', async (oldState, newState) => {
      await this.handleVoiceStateUpdate(oldState, newState);
    });
  }

  /**
   * Register /verify guild slash command so users can confirm ownership ephemerally
   */
  private async registerVerificationCommand(): Promise<void> {
    try {
      if (!config.discord.guildId) return;
      const guild = await this.getGuild(config.discord.guildId);
      if (!guild || !(guild as any).commands?.create) return;
      await guild.commands.create({
        name: 'verify',
        description: 'Подтвердить привязку Discord аккаунта к Telegram боту Montana',
        options: [
          {
            name: 'code',
            description: 'Одноразовый код из Telegram бота (/discord)',
            type: 3, // ApplicationCommandOptionType.String
            required: true,
          },
        ],
      });
      log.info('Registered Discord /verify slash command');
    } catch (error) {
      log.warn('Could not register Discord /verify slash command (DM verification remains active)', {
        error,
      });
    }
  }

  private async handleInteraction(interaction: Interaction): Promise<void> {
    try {
      if (!interaction.isChatInputCommand?.() || interaction.commandName !== 'verify') {
        return;
      }
      const code = interaction.options.getString('code', true);
      const outcome = await this.completeVerification(code, {
        id: interaction.user.id,
        username: interaction.user.username,
        discriminator: interaction.user.discriminator,
        avatar: interaction.user.avatar,
      });
      await interaction.reply({
        content: outcome.message,
        ephemeral: true,
      });
    } catch (error) {
      log.error('Failed to handle Discord verification interaction', error);
    }
  }

  private async handleVerificationMessage(message: Message): Promise<void> {
    try {
      if (!message?.author || message.author.bot) return;
      const isDirectMessage = !message.guildId;
      const botId = this.client.user?.id;
      const isBotMentioned = Boolean(
        botId && message.mentions?.users?.has?.(botId)
      );
      if (!isDirectMessage && !isBotMentioned) {
        return;
      }

      const rawText = (message.content || '')
        .replace(/<@!?\d+>/g, '')
        .trim();
      const match = rawText.match(/^(?:\/?verify\s+)?(?:code:\s*)?([a-f0-9]{8})$/i);
      if (!match) {
        if (isDirectMessage && rawText.length > 0) {
          await message.reply(
            'Чтобы привязать Discord к Telegram, запросите код командой `/discord` в Telegram-боте и отправьте сюда 8-значный код.'
          );
        }
        return;
      }

      const outcome = await this.completeVerification(match[1], {
        id: message.author.id,
        username: message.author.username,
        discriminator: message.author.discriminator,
        avatar: message.author.avatar,
      });
      await message.reply(outcome.message);
    } catch (error) {
      log.error('Failed to handle Discord verification message', error);
    }
  }

  private cleanupExpiredVerifications(now: number = Date.now()): void {
    for (const [code, entry] of this.pendingVerifications.entries()) {
      if (entry.expiresAt <= now) {
        this.pendingVerifications.delete(code);
      }
    }
    for (const [discordId, stamps] of this.failedVerificationAttempts.entries()) {
      const recent = stamps.filter((ts) => now - ts < DiscordService.VERIFICATION_TTL_MS);
      if (recent.length === 0) {
        this.failedVerificationAttempts.delete(discordId);
      } else {
        this.failedVerificationAttempts.set(discordId, recent);
      }
    }
  }

  private recordFailedAttempt(discordUserId: string, now: number = Date.now()): void {
    const stamps = (this.failedVerificationAttempts.get(discordUserId) || []).filter(
      (ts) => now - ts < DiscordService.VERIFICATION_TTL_MS
    );
    stamps.push(now);
    this.failedVerificationAttempts.set(discordUserId, stamps);
  }

  private isRateLimitedForVerification(discordUserId: string, now: number = Date.now()): boolean {
    const stamps = (this.failedVerificationAttempts.get(discordUserId) || []).filter(
      (ts) => now - ts < DiscordService.VERIFICATION_TTL_MS
    );
    return stamps.length >= DiscordService.MAX_FAILED_ATTEMPTS;
  }

  private async isTelegramUserInMainGroup(telegramId: number): Promise<boolean> {
    if (this.bot) {
      try {
        const member = await this.bot.getChatMember(config.telegram.mainGroupId, telegramId);
        return ['member', 'administrator', 'creator'].includes(member.status);
      } catch (apiError) {
        log.warn('Telegram API check failed, falling back to DB', {
          telegramId,
          error: apiError,
        });
      }
    }
    return this.userRepo.isUserInGroup(telegramId, config.telegram.mainGroupId);
  }

  /**
   * Issue a short-lived single-use verification code to prove Discord account ownership
   */
  issueVerificationCode(
    telegramId: number,
    chatId: number,
    expectedDiscordUsername?: string
  ): { code: string; expiresInMinutes: number } {
    const now = Date.now();
    this.cleanupExpiredVerifications(now);

    // Replace any previous pending code for this Telegram user
    for (const [existingCode, entry] of this.pendingVerifications.entries()) {
      if (entry.telegramId === telegramId) {
        this.pendingVerifications.delete(existingCode);
      }
    }

    if (this.pendingVerifications.size >= DiscordService.MAX_PENDING_VERIFICATIONS) {
      const oldestKey = this.pendingVerifications.keys().next().value;
      if (oldestKey) {
        this.pendingVerifications.delete(oldestKey);
      }
    }

    let code = crypto.randomBytes(4).toString('hex').toUpperCase();
    while (this.pendingVerifications.has(code)) {
      code = crypto.randomBytes(4).toString('hex').toUpperCase();
    }

    const cleanExpected = expectedDiscordUsername?.trim().replace(/^@/, '') || undefined;
    this.pendingVerifications.set(code, {
      code,
      telegramId,
      chatId,
      expectedUsername: cleanExpected,
      expiresAt: now + DiscordService.VERIFICATION_TTL_MS,
    });

    return {
      code,
      expiresInMinutes: Math.round(DiscordService.VERIFICATION_TTL_MS / 60000),
    };
  }

  /**
   * Complete Discord linking after verifying ownership from the Discord user session
   */
  async completeVerification(
    rawCode: string,
    discordUser: DiscordUserIdentity
  ): Promise<{ ok: boolean; message: string }> {
    const now = Date.now();
    this.cleanupExpiredVerifications(now);

    if (this.isRateLimitedForVerification(discordUser.id, now)) {
      return {
        ok: false,
        message: '❌ Слишком много неверных попыток. Подождите 15 минут и запросите новый код в Telegram.',
      };
    }

    const normalized = (rawCode || '')
      .trim()
      .replace(/^\/?verify\s+/i, '')
      .replace(/^code:\s*/i, '')
      .trim()
      .toUpperCase();

    if (!/^[A-F0-9]{8}$/.test(normalized)) {
      this.recordFailedAttempt(discordUser.id, now);
      return {
        ok: false,
        message: '❌ Неверный формат кода. Введите 8-значный код из Telegram бота.',
      };
    }

    const challenge = this.pendingVerifications.get(normalized);
    if (!challenge || challenge.expiresAt <= now) {
      this.pendingVerifications.delete(normalized);
      this.recordFailedAttempt(discordUser.id, now);
      return {
        ok: false,
        message: '❌ Код не найден или истёк. Запросите новый код командой `/discord` в Telegram.',
      };
    }

    if (
      challenge.expectedUsername &&
      discordUser.username.toLowerCase() !== challenge.expectedUsername.toLowerCase()
    ) {
      this.recordFailedAttempt(discordUser.id, now);
      log.warn('Discord verification username mismatch', {
        telegramId: challenge.telegramId,
        expectedUsername: challenge.expectedUsername,
        actualDiscordId: discordUser.id,
        actualUsername: discordUser.username,
      });
      return {
        ok: false,
        message: `❌ Этот код был запрошен для Discord пользователя ${challenge.expectedUsername}.`,
      };
    }

    const existingDiscordLink = await this.discordRepo.findByDiscordId(discordUser.id);
    if (existingDiscordLink && Number(existingDiscordLink.telegram_id) !== challenge.telegramId) {
      return {
        ok: false,
        message: '❌ Этот Discord аккаунт уже привязан к другому Telegram аккаунту.',
      };
    }

    const member = await this.getMember(discordUser.id);
    if (!member) {
      return {
        ok: false,
        message: '❌ Сначала вступите на Discord сервер Montana, затем повторите подтверждение.',
      };
    }

    const isInMainGroup = await this.isTelegramUserInMainGroup(challenge.telegramId);
    if (!isInMainGroup) {
      this.pendingVerifications.delete(normalized);
      return {
        ok: false,
        message: '❌ Для привязки Discord необходимо быть участником основной Telegram группы Montana.',
      };
    }

    // Consume single-use challenge before mutating links/roles
    this.pendingVerifications.delete(normalized);
    this.failedVerificationAttempts.delete(discordUser.id);

    const existingTelegramLink = await this.discordRepo.findByTelegramId(challenge.telegramId);
    if (existingTelegramLink && existingTelegramLink.discord_id !== discordUser.id) {
      await this.deactivateOldLink(challenge.telegramId);
      log.info('Replacing old Discord link after ownership verification', {
        telegramId: challenge.telegramId,
        oldDiscordId: existingTelegramLink.discord_id,
        newDiscordId: discordUser.id,
      });
    }

    await this.discordRepo.upsert({
      telegram_id: challenge.telegramId,
      discord_id: discordUser.id,
      discord_username: discordUser.username,
      discord_discriminator: discordUser.discriminator || '0',
      discord_avatar: discordUser.avatar || undefined,
      guild_id: config.discord.guildId,
      last_discord_change: new Date(),
    });

    const roleAdded = config.discord.memberRoleId
      ? await this.addRole(discordUser.id, config.discord.memberRoleId)
      : false;

    if (this.bot) {
      try {
        await this.bot.sendMessage(
          challenge.chatId,
          `✅ Discord аккаунт подтверждён и привязан!

` +
            `Discord: ${discordUser.username}
` +
            `${roleAdded ? 'Роль с доступом автоматически назначена.' : 'Привязка сохранена.'}`
        );
      } catch (notifyError) {
        log.warn('Could not send Discord link confirmation to Telegram chat', {
          telegramId: challenge.telegramId,
          error: notifyError,
        });
      }
    }

    log.info('Discord account linked with ownership proof', {
      telegramId: challenge.telegramId,
      discordId: discordUser.id,
      discordUsername: discordUser.username,
      roleAdded,
    });

    return {
      ok: true,
      message: `✅ Discord аккаунт ${discordUser.username} успешно привязан к Telegram!${
        roleAdded ? ' Роль выдана.' : ''
      }`,
    };
  }

  /**
   * Handle voice state updates
   */
  private async handleVoiceStateUpdate(oldState: VoiceState, newState: VoiceState): Promise<void> {
    try {
      if (!this.bot) {
        return; // No Telegram bot configured
      }

      const guildId = config.discord.guildId;
      if (newState.guild.id !== guildId) {
        return; // Not our guild
      }

      // Check if someone joined a voice channel
      if (!oldState.channel && newState.channel) {
        const member = newState.member;
        if (!member) return;

        // Check if Montana (honeymontana) joined voice
        if (member.user.username.toLowerCase() === 'honeymontana') {
          await this.notifyMontanaJoinedVoice();
        }

        // Count people in all voice channels
        await this.checkVoiceChannelCount();
      }

      // Check if someone left a voice channel
      if (oldState.channel && !newState.channel) {
        // Update voice channel count
        await this.checkVoiceChannelCount();
      }

      // Check if someone moved between channels
      if (oldState.channel && newState.channel && oldState.channel.id !== newState.channel.id) {
        await this.checkVoiceChannelCount();
      }
    } catch (error) {
      log.error('Failed to handle voice state update', error);
    }
  }

  /**
   * Notify in Telegram when Montana joins voice
   */
  private async notifyMontanaJoinedVoice(): Promise<void> {
    try {
      if (!this.bot) return;

      // Debounce: не спамить если недавно отправляли
      const now = Date.now();
      if (now - this.lastMontanaNotification < 60000) {
        // 1 минута cooldown
        return;
      }

      this.lastMontanaNotification = now;

      const message =
        '🎙️ Montana подключился в войс [Discord](https://t.me/montana_helper_bot?start=discord), намечается что-то интересное!';

      await this.bot.sendMessage(config.telegram.mainGroupId, message, {
        parse_mode: 'Markdown',
        disable_web_page_preview: true,
      });

      log.info('Sent Montana voice join notification to Telegram');
    } catch (error) {
      log.error('Failed to send Montana voice notification', error);
    }
  }

  /**
   * Check voice channel count and notify if > 5 people
   */
  private async checkVoiceChannelCount(): Promise<void> {
    try {
      if (!this.bot) return;

      const guild = await this.getGuild(config.discord.guildId);
      if (!guild) return;

      // Count total people in all voice channels
      let totalPeople = 0;
      for (const [, channel] of guild.channels.cache) {
        if (channel.isVoiceBased()) {
          const voiceChannel = channel as any;
          totalPeople += voiceChannel.members?.size || 0;
        }
      }

      // Store in cache
      const cacheKey = 'total_voice';
      const lastCount = this.voiceChannelCache.get(cacheKey) || 0;
      this.voiceChannelCache.set(cacheKey, totalPeople);

      // Notify if crossed threshold (5+ people) and wasn't already above threshold
      if (totalPeople >= 5 && lastCount < 5) {
        const now = Date.now();

        // Debounce: не спамить если недавно отправляли (10 минут cooldown)
        if (now - this.lastVoiceNotification < 600000) {
          return;
        }

        this.lastVoiceNotification = now;

        const message = `🎉 В войсе [Discord](https://t.me/montana_helper_bot?start=discord) собралось уже ${totalPeople} человек, намечается что-то интересное!`;

        await this.bot.sendMessage(config.telegram.mainGroupId, message, {
          parse_mode: 'Markdown',
          disable_web_page_preview: true,
        });

        log.info('Sent voice count notification to Telegram', { count: totalPeople });
      }
    } catch (error) {
      log.error('Failed to check voice channel count', error);
    }
  }

  /**
   * Connect to Discord
   */
  async connect(): Promise<boolean> {
    try {
      if (!config.discord.enabled) {
        log.info('Discord integration is disabled');
        return false;
      }

      if (!config.discord.botToken) {
        log.error('Discord bot token not configured');
        return false;
      }

      await this.client.login(config.discord.botToken);
      return true;
    } catch (error) {
      log.error('Failed to connect Discord bot', error);
      return false;
    }
  }

  /**
   * Disconnect from Discord
   */
  async disconnect(): Promise<void> {
    if (this.client) {
      await this.client.destroy();
      this.isConnected = false;
      log.info('Discord bot disconnected');
    }
  }

  /**
   * Get guild by ID
   */
  async getGuild(guildId: string): Promise<Guild | null> {
    try {
      const guild = await this.client.guilds.fetch(guildId);
      return guild;
    } catch (error) {
      log.error('Failed to fetch Discord guild', { guildId, error });
      return null;
    }
  }

  /**
   * Add role to Discord user
   */
  async addRole(discordUserId: string, roleId: string): Promise<boolean> {
    try {
      const guildId = config.discord.guildId;
      const guild = await this.getGuild(guildId);

      if (!guild) {
        log.error('Discord guild not found', { guildId });
        return false;
      }

      const member = await guild.members.fetch(discordUserId);
      if (!member) {
        log.error('Discord member not found', { discordUserId, guildId });
        return false;
      }

      await member.roles.add(roleId);
      log.info('Added Discord role to user', { discordUserId, roleId });
      return true;
    } catch (error) {
      log.error('Failed to add Discord role', { discordUserId, roleId, error });
      return false;
    }
  }

  /**
   * Remove role from Discord user
   */
  async removeRole(discordUserId: string, roleId: string): Promise<boolean> {
    try {
      const guildId = config.discord.guildId;
      const guild = await this.getGuild(guildId);

      if (!guild) {
        log.error('Discord guild not found', { guildId });
        return false;
      }

      const member = await guild.members.fetch(discordUserId);
      if (!member) {
        log.error('Discord member not found', { discordUserId, guildId });
        return false;
      }

      await member.roles.remove(roleId);
      log.info('Removed Discord role from user', { discordUserId, roleId });
      return true;
    } catch (error) {
      log.error('Failed to remove Discord role', { discordUserId, roleId, error });
      return false;
    }
  }

  /**
   * Check if user has role
   */
  async hasRole(discordUserId: string, roleId: string): Promise<boolean> {
    try {
      const guildId = config.discord.guildId;
      const guild = await this.getGuild(guildId);

      if (!guild) {
        return false;
      }

      const member = await guild.members.fetch(discordUserId);
      if (!member) {
        return false;
      }

      return member.roles.cache.has(roleId);
    } catch (error) {
      log.error('Failed to check Discord role', { discordUserId, roleId, error });
      return false;
    }
  }

  /**
   * Sync Discord roles based on Montana membership
   */
  async syncRoles(): Promise<DiscordRoleSyncResult> {
    const result: DiscordRoleSyncResult = {
      success: true,
      added: 0,
      removed: 0,
      errors: 0,
    };

    try {
      if (!this.isConnected) {
        log.warn('Discord bot not connected, skipping role sync');
        result.success = false;
        return result;
      }

      const roleId = config.discord.memberRoleId;
      if (!roleId) {
        log.error('Discord member role ID not configured');
        result.success = false;
        return result;
      }

      // Get all Discord links
      const links = await this.discordRepo.findByGuildId(config.discord.guildId);

      log.info(`Syncing Discord roles for ${links.length} linked accounts...`);

      for (const link of links) {
        try {
          // Check if user is still in Montana main group using REAL Telegram API check
          let isInMainGroup = false;
          if (this.bot) {
            try {
              const member = await this.bot.getChatMember(
                config.telegram.mainGroupId,
                link.telegram_id
              );
              isInMainGroup = ['member', 'administrator', 'creator'].includes(member.status);
            } catch (apiError) {
              // If Telegram API fails, fallback to DB check (but log warning)
              log.warn('Telegram API check failed, falling back to DB', {
                telegramId: link.telegram_id,
                error: apiError,
              });
              isInMainGroup = await this.userRepo.isUserInGroup(
                link.telegram_id,
                config.telegram.mainGroupId
              );
            }
          } else {
            // No Telegram bot available, use DB check
            isInMainGroup = await this.userRepo.isUserInGroup(
              link.telegram_id,
              config.telegram.mainGroupId
            );
          }

          const hasRole = await this.hasRole(link.discord_id, roleId);

          if (isInMainGroup && !hasRole) {
            // Add role
            const added = await this.addRole(link.discord_id, roleId);
            if (added) {
              result.added++;
              log.info('Added Discord role during sync', {
                telegramId: link.telegram_id,
                discordId: link.discord_id,
              });
            } else {
              result.errors++;
            }
          } else if (!isInMainGroup && hasRole) {
            // Remove role - but ONLY if we're confident user is not in main group
            log.warn('User not in main group, removing Discord role', {
              telegramId: link.telegram_id,
              discordId: link.discord_id,
              discordUsername: link.discord_username,
            });
            const removed = await this.removeRole(link.discord_id, roleId);
            if (removed) {
              result.removed++;
            } else {
              result.errors++;
            }
          }
        } catch (error) {
          log.error('Failed to sync Discord role for user', {
            telegramId: link.telegram_id,
            discordId: link.discord_id,
            error,
          });
          result.errors++;
        }
      }

      log.info('Discord role sync completed', {
        added: result.added,
        removed: result.removed,
        errors: result.errors,
      });
    } catch (error) {
      log.error('Failed to sync Discord roles', error);
      result.success = false;
      result.errors++;
    }

    return result;
  }

  /**
   * Get member info
   */
  async getMember(discordUserId: string): Promise<GuildMember | null> {
    try {
      const guildId = config.discord.guildId;
      const guild = await this.getGuild(guildId);

      if (!guild) {
        return null;
      }

      const member = await guild.members.fetch(discordUserId);
      return member;
    } catch (error) {
      log.error('Failed to fetch Discord member', { discordUserId, error });
      return null;
    }
  }

  /**
   * Create public invite link for announcements (valid for 24h, unlimited uses)
   */
  async createPublicInvite(): Promise<string | null> {
    try {
      const guildId = config.discord.guildId;
      const guild = await this.getGuild(guildId);

      if (!guild) {
        log.error('Discord guild not found for public invite', { guildId });
        return null;
      }

      // Get first available text channel for invite creation
      const channels = await guild.channels.fetch();
      const textChannel = channels.find((channel) => channel?.isTextBased() && channel.type === 0);

      if (!textChannel) {
        log.error('No text channel found for public invite creation');
        return null;
      }

      // Create invite with no usage limit, valid for 24 hours
      const invite = await (textChannel as any).createInvite({
        maxUses: 0, // No limit
        maxAge: 86400, // 24 hours in seconds
        unique: false, // Re-use existing if available
        reason: 'Public invite for voice activity notification',
      });

      log.info('Created public Discord invite', {
        inviteCode: invite.code,
        expiresAt: new Date(Date.now() + 86400 * 1000).toISOString(),
      });

      return invite.url;
    } catch (error) {
      log.error('Failed to create public Discord invite', { error });
      return null;
    }
  }

  /**
   * Deactivate old Discord link (for re-linking)
   */
  async deactivateOldLink(telegramId: number): Promise<boolean> {
    try {
      const link = await this.discordRepo.findByTelegramId(telegramId);

      if (!link) {
        return true; // No link to deactivate
      }

      // Remove role from old Discord account
      const removed = await this.removeRole(link.discord_id, config.discord.memberRoleId);

      if (removed) {
        log.info('Deactivated old Discord link', {
          telegramId,
          discordId: link.discord_id,
        });
      }

      return removed;
    } catch (error) {
      log.error('Failed to deactivate old Discord link', { telegramId, error });
      return false;
    }
  }

  /**
   * Find guild member by Discord username
   */
  async findMemberByUsername(username: string): Promise<GuildMember | null> {
    try {
      const guild = await this.getGuild(config.discord.guildId);
      if (!guild) {
        log.error('Guild not found', { guildId: config.discord.guildId });
        return null;
      }

      log.info('🔍 DEBUG: Starting search for Discord member', { username });

      // Approach 1: Try query parameter search first
      try {
        const queryResult = await guild.members.fetch({ query: username, limit: 10 });

        log.info('🔍 DEBUG: Query search result', {
          searchUsername: username,
          fetchedCount: queryResult.size,
          fetchedUsernames: queryResult.map((m) => m.user.username),
        });

        const exactMatch = queryResult.find(
          (m) => m.user.username.toLowerCase() === username.toLowerCase()
        );

        if (exactMatch) {
          log.info('✅ Found member via query search', {
            username,
            discordId: exactMatch.id,
            foundUsername: exactMatch.user.username,
          });
          return exactMatch;
        }
      } catch (queryError) {
        log.warn('Query search failed, trying alternative method', { error: queryError });
      }

      // Approach 2: Fetch limited members and search manually
      try {
        log.info('🔍 DEBUG: Trying manual search with limit 100');
        const allMembers = await guild.members.fetch({ limit: 100 });

        log.info('🔍 DEBUG: Manual search fetched members', {
          totalFetched: allMembers.size,
          sampleUsernames: allMembers.map((m) => m.user.username).slice(0, 10),
        });

        const manualMatch = allMembers.find(
          (m) => m.user.username.toLowerCase() === username.toLowerCase()
        );

        if (manualMatch) {
          log.info('✅ Found member via manual search', {
            username,
            discordId: manualMatch.id,
            foundUsername: manualMatch.user.username,
          });
          return manualMatch;
        }
      } catch (manualError) {
        log.error('Manual search also failed', { error: manualError });
      }

      log.warn('❌ Member not found after trying all methods', { username });
      return null;
    } catch (error) {
      log.error('Error finding member by username', { username, error });
      return null;
    }
  }

  /**
   * Check if bot is connected
   */
  isReady(): boolean {
    return this.isConnected && this.client.isReady();
  }
}
