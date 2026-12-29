import { chatUrl, expired, invite, LinkResult, retry, Tickets } from './DiscordAccess';
import { DiscordOAuth } from './DiscordOAuth';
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

import TelegramBot from 'node-telegram-bot-api';
import { DiscordRepository } from '../repositories/DiscordRepository';
import { UserRepository } from '../repositories/UserRepository';
import { DiscordRoleSyncResult } from '../types';
import { log } from '../utils/logger';
import { config } from '../config';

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
export class DiscordService {
  private client: Client;
  private discordRepo: DiscordRepository;
  private userRepo: UserRepository;
  private isConnected: boolean = false;
  private bot: TelegramBot | null = null;
  private lastVoiceNotification: number = 0;
  private lastMontanaNotification: number = 0;
  private voiceChannelCache: Map<string, number> = new Map();
  private pendingDiscord = new Tickets<DiscordUserIdentity>();
  private confirmation = new Tickets<{ uid: number; discord: DiscordUserIdentity }>();
  private busy = new Set<number>();
  private claiming = new Set<string>();
  private absent = new Map<string, number>();
  private oauth?: DiscordOAuth;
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
    this.client.on('clientReady', () => {
      log.info('Discord bot connected', { tag: this.client.user?.tag });
      this.isConnected = true;
      void this.registerVerificationCommand();
    });

    this.client.on('error', (error) => {
      log.error('Discord client error', error);
    });

    this.client.on('disconnect', () => {
      log.warn('Discord bot disconnected');
      this.isConnected = false;
    });

    this.client.on('guildMemberAdd', (member) => {
      if (member.guild.id === config.discord.guildId) this.absent.delete(member.id);
    });

    this.client.on('interactionCreate', (interaction: Interaction) => {
      void this.handleInteraction(interaction).catch(() => log.warn('Discord interaction failed'));
    });

    this.client.on('messageCreate', (message: Message) => {
      void this.handleVerificationMessage(message).catch(() => log.warn('Discord DM failed'));
    });

    // Track voice state changes
    this.client.on('voiceStateUpdate', (oldState, newState) => {
      void this.handleVoiceStateUpdate(oldState, newState);
    });
  }

  /**
   * Register /verify guild slash command so users can confirm ownership ephemerally
   */
  private async registerVerificationCommand(): Promise<void> {
    try {
      if (!config.discord.guildId) return;
      const guild = await this.getGuild(config.discord.guildId);
      if (!guild?.commands?.create) return;
      await guild.commands.create({
        name: 'verify',
        description: 'Открыть доступ в Montanium через Telegram',
        options: [
          {
            name: 'code',
            description: 'Если уже получил код в Telegram, вставь его сюда',
            type: 3, // ApplicationCommandOptionType.String
            required: false,
          },
        ],
      });
      log.info('Registered Discord /verify slash command');
    } catch (error) {
      log.warn(
        'Could not register Discord /verify slash command (DM verification remains active)',
        {
          error,
        }
      );
    }
  }

  private async handleInteraction(interaction: Interaction): Promise<void> {
    if (interaction.guildId !== config.discord.guildId || interaction.user.bot) return;
    if (
      !(interaction.isButton() && interaction.customId === 'montanium:connect') &&
      !(interaction.isChatInputCommand() && interaction.commandName === 'verify')
    )
      return;
    try {
      await interaction.deferReply({ ephemeral: true });
      const { id, username, discriminator, avatar } = interaction.user;
      const user = { id, username, discriminator, avatar };
      const code = interaction.isChatInputCommand() ? interaction.options.getString('code') : null;
      if (!code) {
        const ticket = this.pendingDiscord.issue(user);
        await interaction.editReply({
          content:
            'Подтверди в Telegram, что это твой аккаунт Discord. Ссылка личная и действует 10 минут.',
          components: [
            {
              type: 1,
              components: [
                {
                  type: 2,
                  style: 5,
                  label: 'Подтвердить в Telegram',
                  url: 'https://t.me/montana_helper_bot?start=ds_' + ticket,
                },
              ],
            },
          ],
        });
        return;
      }
      const result = await this.completeVerification(code, user);
      await interaction.editReply({ content: result.message, allowedMentions: { parse: [] } });
    } catch {
      log.warn('Discord interaction could not be completed');
      if (interaction.deferred) await interaction.editReply(retry.message).catch(() => undefined);
    }
  }

  private async handleVerificationMessage(message: Message): Promise<void> {
    try {
      if (!message?.author || message.author.bot) return;
      // Never accept credentials from public channels.
      if (message.guildId) return;
      const rawText = (message.content || '').replace(/<@!?\d+>/g, '').trim();
      const match = rawText.match(/^(?:\/?verify\s+)?(?:code:\s*)?([a-f0-9]{8})$/i);
      if (!match) {
        if (rawText.length > 0) {
          await message.reply(
            'Открой https://t.me/montana_helper_bot?start=discord и выбери «Войти по коду». Пришли сюда только 8 символов кода.'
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
      log.warn('Discord direct verification failed');
      await message.reply(retry.message).catch(() => undefined);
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

  async membership(uid: number): Promise<boolean | null> {
    if (!this.bot) return null;
    try {
      const m = await this.bot.getChatMember(config.telegram.mainGroupId, uid);
      return ['member', 'administrator', 'creator'].includes(m.status);
    } catch {
      log.warn('Telegram membership unavailable during Discord verification');
      return null;
    }
  }

  async startOAuth() {
    if (!config.discord.oauthEnabled) return;
    try {
      if (this.client.user && this.client.user.id !== config.discord.clientId)
        throw new Error('Discord application mismatch');
      const oauth = new DiscordOAuth(config.discord, (uid, user, join, portal) =>
        this.bind(uid, user, join, undefined, portal)
      );
      await oauth.listen(config.discord.oauthPort);
      this.oauth = oauth;
      log.info('Discord OAuth ready');
    } catch {
      log.warn('Discord OAuth unavailable, using Discord confirmation or code');
    }
  }

  oauthLink(uid: number, portal = false) {
    return this.oauth?.link(uid, portal);
  }

  prepareConfirmation(uid: number, ticket: string) {
    const discord = this.pendingDiscord.take(ticket);
    if (!discord) return;
    return { username: discord.username, key: this.confirmation.issue({ uid, discord }) };
  }

  async confirm(uid: number, key: string): Promise<LinkResult> {
    const item = this.confirmation.get(key);
    if (!item || item.uid !== uid) return expired;
    this.confirmation.take(key);
    return this.bind(uid, item.discord);
  }

  private clearAccess(uid: number) {
    this.oauth?.revoke(uid);
    this.confirmation.revoke((x) => x.uid === uid);
    for (const [code, item] of this.pendingVerifications)
      if (item.telegramId === uid) this.pendingVerifications.delete(code);
  }

  async restore(uid: number, id: string) {
    if (this.busy.has(uid)) return false;
    this.busy.add(uid);
    try {
      const link = await this.discordRepo.findByTelegramId(uid);
      if (link?.discord_id !== id || !(await this.membership(uid))) return false;
      return await this.addRole(id, config.discord.memberRoleId);
    } finally {
      this.busy.delete(uid);
    }
  }

  async unlink(uid: number, expectedId: string) {
    if (this.busy.has(uid)) return false;
    this.busy.add(uid);
    try {
      const link = await this.discordRepo.findByTelegramId(uid);
      if (!link || link.discord_id !== expectedId) return false;
      const state = await this.accessState(link.discord_id);
      if (state === 'unknown' || (state === 'ready' && !(await this.deactivateOldLink(uid))))
        return false;
      this.clearAccess(uid);
      return await this.discordRepo.deleteByTelegramId(uid);
    } finally {
      this.busy.delete(uid);
    }
  }

  /**
   * Issue a short-lived single-use verification code to prove Discord account ownership
   */
  issueVerificationCode(
    telegramId: number,
    chatId: number,
    expectedDiscordUsername?: string,
    renew = false
  ): { code: string; expiresInMinutes: number; reused: boolean } {
    const now = Date.now();
    this.cleanupExpiredVerifications(now);

    const cleanExpected = expectedDiscordUsername?.trim().replace(/^@/, '') || undefined;
    // Keep an active code on repeated taps. Only a deliberate change replaces it.
    for (const [existingCode, entry] of this.pendingVerifications.entries()) {
      if (entry.telegramId === telegramId) {
        if (!renew && entry.expectedUsername === cleanExpected) {
          return {
            code: existingCode,
            reused: true,
            expiresInMinutes: Math.ceil((entry.expiresAt - now) / 60000),
          };
        }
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
      reused: false,
    };
  }

  /**
   * Complete Discord linking after verifying ownership from the Discord user session
   */
  async completeVerification(
    rawCode: string,
    discordUser: DiscordUserIdentity
  ): Promise<LinkResult> {
    const now = Date.now();
    this.cleanupExpiredVerifications(now);

    if (this.isRateLimitedForVerification(discordUser.id, now)) {
      return {
        ok: false,
        message:
          '❌ Слишком много неверных попыток. Подождите 15 минут и запросите новый код в Telegram.',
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
        message: '❌ Неверный формат кода. Вставь 8 символов из Telegram, включая буквы.',
      };
    }

    const challenge = this.pendingVerifications.get(normalized);
    if (!challenge || challenge.expiresAt <= now) {
      this.pendingVerifications.delete(normalized);
      this.recordFailedAttempt(discordUser.id, now);
      return {
        ok: false,
        message:
          '❌ Код устарел или уже использован. Открой /discord в Telegram и выбери «Войти по коду».',
      };
    }

    if (
      challenge.expectedUsername &&
      discordUser.username.toLowerCase() !== challenge.expectedUsername.toLowerCase()
    ) {
      this.recordFailedAttempt(discordUser.id, now);
      log.warn('Discord verification username mismatch');
      return {
        ok: false,
        message:
          'Этот код привязан к другому имени. Проверь аккаунт в Discord или запроси новый код без ника.',
      };
    }
    // Reserve synchronously before any asynchronous I/O. Failed writes leave the code usable.
    const result = await this.bind(challenge.telegramId, discordUser, undefined, challenge);
    if (result.ok) this.failedVerificationAttempts.delete(discordUser.id);
    return result;
  }

  private async bind(
    uid: number,
    user: DiscordUserIdentity,
    join?: () => Promise<boolean>,
    challenge?: PendingDiscordVerification,
    portal = false
  ): Promise<LinkResult> {
    if (this.busy.has(uid) || this.claiming.has(user.id))
      return {
        ok: false,
        message: 'Подключение уже идёт. Проверь статус в Telegram через несколько секунд.',
      };
    this.busy.add(uid);
    this.claiming.add(user.id);
    const method = join ? 'oauth' : challenge ? 'code' : 'discord';
    let stage = 'membership';
    try {
      const eligible = await this.membership(uid);
      if (eligible === null) return retry;
      if (!eligible)
        return {
          ok: false,
          message:
            'Вступи в закрытый Telegram-канал Montanium с аккаунта, с которого оплачивал клуб, и повтори вход.',
        };
      stage = 'ownership';
      const [existing, owner] = await Promise.all([
        this.discordRepo.findByTelegramId(uid),
        this.discordRepo.findByDiscordId(user.id),
      ]);
      if (owner && Number(owner.telegram_id) !== uid)
        return {
          ok: false,
          message:
            'Этот Discord уже привязан к другому Telegram. Сначала отвяжи его в том аккаунте.',
        };
      if (existing && existing.discord_id !== user.id)
        return {
          ok: false,
          message:
            'У тебя уже подключён другой Discord. Открой /discord в Telegram и выбери «Сменить или отвязать аккаунт».',
        };
      stage = 'profile';
      await this.userRepo.ensureDiscordUser(uid);
      stage = 'join';
      if (join && !(await join()))
        return {
          ok: false,
          message:
            'Discord не добавил тебя на сервер. Вернись в Telegram, выбери «Войти по коду» и открой приглашение на сервер.',
        };
      stage = 'member';
      const member = await this.getMember(user.id);
      if (!member)
        return {
          ok: false,
          message: 'Сначала войди на сервер Montanium ' + invite() + ' и повтори подтверждение.',
        };
      if (
        challenge &&
        (this.pendingVerifications.get(challenge.code) !== challenge ||
          challenge.expiresAt <= Date.now())
      )
        return expired;
      stage = 'save';
      await this.discordRepo.upsert({
        telegram_id: uid,
        discord_id: user.id,
        discord_username: user.username,
        discord_discriminator: user.discriminator || '0',
        discord_avatar: user.avatar || undefined,
        guild_id: config.discord.guildId,
        last_discord_change: new Date(),
      });
      this.clearAccess(uid);
      this.pendingDiscord.revoke((x) => x.id === user.id);
      this.confirmation.revoke((x) => x.discord.id === user.id);
      stage = 'role';
      const roleAdded =
        !!config.discord.memberRoleId &&
        (member.roles.cache?.has(config.discord.memberRoleId) ||
          (await this.addRole(user.id, config.discord.memberRoleId)));
      log.info('Discord account linked with ownership proof', {
        telegramId: uid,
        discordId: user.id,
        roleAdded,
        method,
      });
      const message = roleAdded
        ? 'Готово! Открой #гигачат в Montanium и поздоровайся с ребятами.'
        : portal
          ? 'Аккаунт привязан. Обнови статус Discord в кабинете через минуту.'
          : 'Discord привязан, но доступ пока не выдан. Через минуту нажми «Проверить доступ» в Telegram.';
      if (this.bot && !portal)
        await this.bot
          .sendMessage(uid, message, {
            reply_markup: {
              inline_keyboard: [
                [
                  roleAdded
                    ? { text: 'Открыть #гигачат', url: chatUrl() }
                    : { text: 'Проверить доступ', callback_data: 'discord_link' },
                ],
              ],
            },
          })
          .catch(() => log.warn('Discord confirmation delivery failed'));
      return { ok: true, message, roleAdded };
    } catch {
      log.warn('Discord link could not be completed', { telegramId: uid, method, stage });
      return retry;
    } finally {
      this.busy.delete(uid);
      this.claiming.delete(user.id);
    }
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
        link_preview_options: { is_disabled: true },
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
          link_preview_options: { is_disabled: true },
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

  // Discord login can finish before the initial guild cache is ready.
  whenReady(callback: () => void): () => void {
    if (this.isReady()) {
      callback();
      return () => undefined;
    }
    this.client.once('clientReady', callback);
    return () => {
      this.client.off('clientReady', callback);
    };
  }

  /**
   * Disconnect from Discord
   */
  async disconnect(): Promise<void> {
    this.oauth?.close();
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
  async accessState(id: string): Promise<'ready' | 'missing' | 'absent' | 'unknown'> {
    try {
      const member = await this.getMember(id);
      if (!member) return 'absent';
      return member.roles.cache.has(config.discord.memberRoleId) ? 'ready' : 'missing';
    } catch {
      return 'unknown';
    }
  }

  async hasRole(id: string, role: string): Promise<boolean | null> {
    if ((this.absent.get(id) ?? 0) > Date.now()) return null;
    const member = await this.getMember(id);
    return member ? member.roles.cache.has(role) : null;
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
          const uid = Number(link.telegram_id);
          if (this.busy.has(uid) || (this.absent.get(link.discord_id) ?? 0) > Date.now()) continue;
          const isInMainGroup = this.bot
            ? await this.membership(uid)
            : await this.userRepo.isUserInGroup(uid, config.telegram.mainGroupId);
          if (isInMainGroup === null) {
            result.errors++;
            continue;
          }
          const hasRole = await this.hasRole(link.discord_id, roleId);
          if (hasRole === null || hasRole === isInMainGroup || this.busy.has(uid)) continue;
          this.busy.add(uid);
          try {
            // A user could have switched accounts since the initial batch was read.
            if (
              this.bot &&
              (await this.discordRepo.findByTelegramId(uid))?.discord_id !== link.discord_id
            )
              continue;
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
          } finally {
            this.busy.delete(uid);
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
    const guild = await this.getGuild(config.discord.guildId);
    if (!guild) throw new Error('Guild unavailable');
    try {
      const member = await guild.members.fetch({ user: discordUserId, force: true });
      this.absent.delete(discordUserId);
      return member;
    } catch (error) {
      if ((error as { code?: number }).code === 10007) {
        this.absent.set(discordUserId, Date.now() + 60 * 60 * 1000);
        return null;
      }
      throw error;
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
