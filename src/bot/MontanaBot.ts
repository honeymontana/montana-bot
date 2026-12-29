import { startAudienceSync } from '../services/MontaniumAudience';
import { discordMenu } from './DiscordMenu';
import { adminHelp, ask, cabinet, memberButtons, recheck, visibleCommands } from './PortalMenu';
import TelegramBot, * as BotApi from 'node-telegram-bot-api';
import { config } from '../config';
import { log } from '../utils/logger';
import { MembershipService } from '../services/MembershipService';
import { PortalBridge } from '../services/PortalBridge';
import { GroupRepository } from '../repositories/GroupRepository';
import { UserRepository } from '../repositories/UserRepository';
import { DiscordRepository } from '../repositories/DiscordRepository';
import { DiscordService } from '../services/DiscordService';
import { MinecraftRepository } from '../repositories/MinecraftRepository';
import { MinecraftService } from '../services/MinecraftService';
import { attachCrmBridge, CrmBridge, isForwardablePrivateMessage } from '../services/CrmBridge';
import { copyStore } from '../services/DynamicCopyStore';
import { StreamMaterials } from '../services/StreamMaterials';
import { MontaniumCampaign } from '../services/MontaniumCampaign';
import { offerEnd } from '../services/MontaniumCopy';
import { JoinButton } from '../services/JoinButton';
import { OldOfferService } from '../services/OldOfferService';
import { OldOfferRepository } from '../repositories/OldOfferRepository';
import { testConnection } from '../database/connection';
import { UserToRemove } from '../types';

/** How long the bot waits for a nickname after the button is pressed */
const NICKNAME_PROMPT_TTL_MS = 5 * 60 * 1000;
const QA_REFERRAL_START = 'from_qa_under18';

export class MontanaBot {
  private bot: TelegramBot;
  private membershipService: MembershipService;
  private groupRepo: GroupRepository;
  private userRepo: UserRepository;
  private discordRepo: DiscordRepository;
  private discordService: DiscordService | null = null;
  private portal: PortalBridge | null = null;
  private minecraftRepo: MinecraftRepository;
  private minecraftService: MinecraftService;
  /** userId -> deadline for sending a Minecraft nickname */
  private pendingNicknameInput = new Map<number, number>();
  private syncInterval: NodeJS.Timeout | null = null;
  private materials: StreamMaterials | null = null;
  private campaign: MontaniumCampaign | null = null;
  private crmBridge: CrmBridge | null = null;
  private join: JoinButton | null = null;
  private oldOffer: OldOfferService | null = null;
  private discordSyncInterval: NodeJS.Timeout | null = null;
  private cancelAudienceSync?: () => void;
  private cancelDiscordReady?: () => void;

  constructor() {
    this.bot = new TelegramBot(config.bot.token, {
      // Register handlers before consuming updates queued during a restart.
      polling: { ...config.bot.polling, autoStart: false },
    });

    this.materials = StreamMaterials.fromSettings(this.bot, config.materials);
    if (this.materials) log.info('Stream materials enabled');

    this.oldOffer = OldOfferService.fromSettings(
      this.bot,
      new OldOfferRepository(),
      config.oldOffer
    );
    if (this.oldOffer) {
      log.info('Old offer enabled', {
        montaniumSubscriptions: this.oldOffer.montaniumSubscriptions,
      });
    }

    // GigaCRM funnel links and buttons go to the CRM; everything else stays here.
    const crmBridge = CrmBridge.fromSettings(config.crmBridge, [QA_REFERRAL_START]);
    this.crmBridge = crmBridge;
    if (config.montaniumV10.enabled) {
      if (!crmBridge || !this.materials) throw new Error('Montanium v10 needs the CRM bridge and stream PDF');
      const { freeLessonChatId, freeLessonMessageId, courseVideoIds } = config.montaniumV10;
      if (Boolean(freeLessonChatId) !== Boolean(freeLessonMessageId)) {
        throw new Error('Montanium free lesson requires a storage chat and a message ID');
      }
      const videoIds = courseVideoIds ? courseVideoIds.split(',').map(Number) : [];
      if (videoIds.length && (!freeLessonChatId || videoIds.some(id => !Number.isSafeInteger(id) || id === freeLessonMessageId)
          || new Set(videoIds).size !== videoIds.length)) {
        throw new Error('Montanium mini-course needs distinct video posts in the shared storage chat');
      }
      this.campaign = new MontaniumCampaign(this.bot, this.materials, {
        tributeUrl: config.oldOffer.subscribersUrl,
        tributeKey: config.oldOffer.apiKey,
        links: [...config.oldOffer.montaniumLinks.split(','), config.oldOffer.oldUrl, config.oldOffer.loyalUrl, config.oldOffer.loyalRecentUrl],
        channel: config.telegram.mainGroupId,
        images: config.montaniumV10.media,
        admins: config.telegram.adminIds,
        publicChannel: config.montaniumV10.publicChannel,
        deliveryPaused: config.montaniumV10.deliveryPaused,
        workQaStatus: uid => crmBridge.workQaStatus(uid),
        promotionsStopped: uid => crmBridge.promotionsStopped(uid),
        courseMedia: videoIds.length
          ? { chatId: freeLessonChatId, ids: [videoIds[0], videoIds[1], videoIds[2], videoIds[3]] }
          : undefined,
        freeLesson: freeLessonChatId ? {
          media: { chatId: freeLessonChatId, messageId: freeLessonMessageId },
          report: receipt => crmBridge.reportLesson(receipt),
          januaryPaymentUrl: config.montaniumV10.januaryPaymentUrl,
          januaryModuleUrl: config.montaniumV10.januaryModuleUrl,
          januarySchoolUrl: config.montaniumV10.januarySchoolUrl,
        } : undefined,
      });
    }
    if (crmBridge) {
      this.join = config.join.event ? new JoinButton(this.bot, config.join) : null;
      attachCrmBridge(
        this.bot,
        crmBridge,
        (update) => this.answerCrmUpdate(update),
        this.campaign ?? undefined,
        (update) =>
          isForwardablePrivateMessage(update) &&
          !this.pendingNicknameInput.has(update.message!.from!.id)
      );
      log.info('CRM funnel bridge enabled');
    }

    this.membershipService = new MembershipService(this.bot);
    this.groupRepo = new GroupRepository();
    this.userRepo = new UserRepository();
    this.discordRepo = new DiscordRepository();
    this.minecraftRepo = new MinecraftRepository();
    this.minecraftService = new MinecraftService();
  }

  /**
   * Escape Markdown special characters to prevent parsing errors
   */
  private escapeMarkdown(text: string): string {
    return text.replace(/([_*[\]`])/g, '\\$1');
  }

  async start(): Promise<void> {
    // Test database connection
    const dbConnected = await testConnection();
    if (!dbConnected) {
      throw new Error('Failed to connect to database');
    }

    if (this.crmBridge) {
      copyStore.startPolling(this.crmBridge);
    }

    // Initialize main group
    await this.initializeMainGroup();

    // Initialize Discord integration if enabled
    await this.initializeDiscord();

    // Optional on the shared host. A portal outage must not interrupt polling or funnels.
    // The host credential opts in independently of the group-removal dry run.
    try {
      this.portal = PortalBridge.configured(
        this.membershipService,
        this.oldOffer,
        this.discordService,
        this.discordRepo
      );
      if (this.portal) {
        await this.portal.listen();
        log.info('Montanium portal ready');
      }
    } catch {
      this.portal = null;
      log.warn('Montanium portal unavailable');
    }

    // Register event handlers
    this.registerHandlers();

    // Forever grants for yearly subscribers and their renewal reminders
    this.oldOffer?.start();
    await this.campaign?.start();
    await this.bot.startPolling();
    const campaign = this.campaign;
    if (campaign && this.crmBridge && !this.cancelAudienceSync) {
      this.cancelAudienceSync = startAudienceSync(
        this.crmBridge, config.telegram.mainGroupId, () => campaign.subscriptionIds()
      );
    }

    // Start periodic sync
    this.startPeriodicSync();

    // Set bot commands
    await this.setBotCommands();

    log.info('Montana Helper Bot started successfully');
  }

  private async initializeDiscord(): Promise<void> {
    if (!config.discord.enabled) {
      log.info('Discord integration is disabled');
      return;
    }

    try {
      // Initialize Discord service with Telegram bot instance
      this.discordService = new DiscordService(this.bot);
      const connected = await this.discordService.connect();

      if (!connected) {
        log.warn('Discord bot connection failed');
        return;
      }

      await this.discordService.startOAuth();
      // Do not block Telegram or run a role sync before Discord has its guilds.
      this.cancelDiscordReady = this.discordService.whenReady(() => this.startDiscordRoleSync());
      log.info('Discord integration initialized successfully');
    } catch (error) {
      log.error('Failed to initialize Discord integration', error);
    }
  }

  private async initializeMainGroup(): Promise<void> {
    try {
      const mainGroupId = parseInt(config.telegram.mainGroupId);
      const chat = await this.bot.getChat(mainGroupId);

      await this.groupRepo.create({
        chat_id: mainGroupId,
        title: chat.title || 'Main Group',
        username: chat.username,
        description: chat.description,
        is_active: true,
        is_main_group: true,
      });

      log.info('Main group initialized', {
        chatId: mainGroupId,
        title: chat.title,
      });
    } catch (error) {
      log.error('Failed to initialize main group', error);
    }
  }

  private registerHandlers(): void {
    this.bot.onText(/^\/stop(?:@montana_helper_bot)?(?:\s|$)/i, (msg) => {
      if (msg.chat.type !== 'private' || !this.campaign) return;
      void this.campaign
        .opt(msg.chat.id, true)
        .catch(() => log.error('Montanium opt-out could not be saved'));
    });
    // Log all incoming messages for debugging
    this.bot.on('message', (msg) => {
      if (msg.text && msg.text.startsWith('/')) {
        log.info('Command received', {
          command: msg.text.split(/\s/)[0],
          userId: msg.from?.id,
          username: msg.from?.username,
          chatId: msg.chat.id,
          chatType: msg.chat.type,
        });
      }
    });

    // Free-text reply to the Minecraft nickname prompt
    this.bot.on('message', (msg) => {
      if (msg.chat.type !== 'private') return;
      if (!msg.text || msg.text.startsWith('/')) return;
      if (!msg.from || !this.pendingNicknameInput.has(msg.from.id)) return;
      void this.handleNicknameInput(msg).catch(() => log.warn('handleNicknameInput failed'));
    });

    // Command: /start with deep link support
    this.bot.onText(/^\/start(?:@montana_helper_bot)?(?:\s+(.+))?$/i, (msg, match) => {
      void this.handleStart(msg, match?.[1]?.trim()).catch(() =>
        log.warn('Start menu unavailable')
      );
    });

    if (this.oldOffer) {
      // Command: /old - personal "forever" price for Montanium
      this.bot.onText(/^\/old(?:@montana_helper_bot)?\s*$/i, (msg) => {
        void this.handleOld(msg).catch(() => log.warn('Old offer unavailable'));
      });

      // Admin command: /oldstats
      this.bot.onText(/^\/oldstats(?:@montana_helper_bot)?\s*$/i, (msg) => {
        void this.handleOldStats(msg).catch(() => log.warn('Offer statistics unavailable'));
      });
    }

    // Command: /help
    this.bot.onText(/^\/help(?:@montana_helper_bot)?\s*$/i, (msg) => {
      void this.handleHelp(msg).catch(() => log.warn('Help menu unavailable'));
    });

    this.bot.onText(/^\/app(?:@montana_helper_bot)?\s*$/i, (msg) => {
      if (this.personal(msg)) {
        void this.handleClubMenu(msg.chat.id, msg.chat.id).catch(() =>
          log.warn('Portal menu unavailable')
        );
      }
    });

    this.bot.onText(/^\/admin(?:@montana_helper_bot)?\s*$/i, (msg) => {
      if (!this.personal(msg) || !this.isAdmin(msg.chat.id)) return;
      const extra = this.oldOffer ? ['', '/oldstats — сводка по персональным предложениям'] : [];
      void this.bot
        .sendMessage(msg.chat.id, [...adminHelp, ...extra].join('\n'))
        .catch(() => log.warn('Admin menu unavailable'));
    });

    // Command: /status
    this.bot.onText(/^\/status(?:@montana_helper_bot)?\s*$/i, (msg) => {
      void this.handleStatus(msg).catch(() => log.warn('Status menu unavailable'));
    });

    // Command: /mystats
    this.bot.onText(/^\/mystats(?:@montana_helper_bot)?\s*$/i, (msg) => {
      void this.handleMyStats(msg).catch(() => log.warn('handleMyStats failed'));
    });

    // Admin command: /sync
    this.bot.onText(/^\/sync(?:@montana_helper_bot)?\s*$/i, (msg) => {
      void this.handleSync(msg).catch(() => log.warn('handleSync failed'));
    });

    // Admin command: /checkremoval
    this.bot.onText(/^\/checkremoval(?:@montana_helper_bot)?\s*$/i, (msg) => {
      void this.handleCheckRemoval(msg).catch(() => log.warn('handleCheckRemoval failed'));
    });

    // Admin command: /addgroup [chat_id] [hours]
    this.bot.onText(/^\/addgroup(?:@montana_helper_bot)?(?:\s+(.+))?$/i, (msg, match) => {
      void this.handleAddGroup(msg, match?.[1]).catch(() => log.warn('handleAddGroup failed'));
    });

    // Admin command: /addpermanentgroup [chat_id] [hours]
    this.bot.onText(/^\/addpermanentgroup(?:@montana_helper_bot)?(?:\s+(.+))?$/i, (msg, match) => {
      void this.handleAddPermanentGroup(msg, match?.[1]).catch(() =>
        log.warn('handleAddPermanentGroup failed')
      );
    });

    // Admin command: /removegroup
    this.bot.onText(/^\/removegroup(?:@montana_helper_bot)?\s+(.+)$/i, (msg, match) => {
      void this.handleRemoveGroup(msg, match![1]).catch(() => log.warn('handleRemoveGroup failed'));
    });

    // Admin command: /listgroups
    this.bot.onText(/^\/listgroups(?:@montana_helper_bot)?\s*$/i, (msg) => {
      void this.handleListGroups(msg).catch(() => log.warn('handleListGroups failed'));
    });

    // Admin command: /syncgroup
    this.bot.onText(/^\/syncgroup(?:@montana_helper_bot)?\s*$/i, (msg) => {
      void this.handleSyncGroup(msg).catch(() => log.warn('handleSyncGroup failed'));
    });

    // Admin command: /fullsync
    this.bot.onText(/^\/fullsync(?:@montana_helper_bot)?\s*$/i, (msg) => {
      void this.handleFullSync(msg).catch(() => log.warn('handleFullSync failed'));
    });

    // Admin command: /updategroup <chat_id> [hours|unlimited]
    this.bot.onText(/^\/updategroup(?:@montana_helper_bot)?(?:\s+(.+))?$/i, (msg, match) => {
      void this.handleUpdateGroup(msg, match?.[1]).catch(() =>
        log.warn('handleUpdateGroup failed')
      );
    });

    // Discord command: /discord [nickname|отвязать]
    this.bot.onText(
      /^\/(?:discord|linkdiscord|discordstatus|setdiscord|unlinkdiscord)(?:@montana_helper_bot)?(?:\s+(.+))?$/i,
      (msg, match) => {
        if (msg.chat.type !== 'private' || msg.from?.is_bot || msg.from?.id !== msg.chat.id) return;
        const param = match?.[1]?.trim().replace(/^@/, '');
        const unlink =
          msg.text?.toLowerCase().startsWith('/unlinkdiscord') ||
          ['отвязать', 'unlink'].includes(param?.toLowerCase() || '');
        const nick =
          !unlink && param && !['привязать', 'link'].includes(param.toLowerCase())
            ? param
            : undefined;
        void discordMenu(
          this.bot,
          this.discordService,
          this.discordRepo,
          msg.chat.id,
          unlink ? 'unlink' : 'link',
          nick
        );
      }
    );
    this.bot.onText(
      /^(?:discord|дискорд|дс|(?:получить доступ в|как привязать) (?:discord|дс|дискорд)(?: канал)?)\??\s*$/i,
      (msg) => {
        if (
          msg.chat.type === 'private' &&
          !msg.from?.is_bot &&
          msg.from?.id === msg.chat.id &&
          !this.pendingNicknameInput.has(msg.chat.id)
        ) {
          void discordMenu(this.bot, this.discordService, this.discordRepo, msg.chat.id);
        }
      }
    );

    this.bot.onText(/^\/minecraft(?:@montana_helper_bot)?\s*$/i, (msg) => {
      void this.handleMinecraft(msg).catch(() => log.warn('handleMinecraft failed'));
    });

    this.bot.on('chat_join_request', (request) => {
      void this.handleJoinRequest(request).catch(() => log.warn('handleJoinRequest failed'));
    });

    // Handle member left/kicked from chat
    this.bot.on('left_chat_member', (msg) => {
      void this.handleMemberLeft(msg).catch(() => log.warn('handleMemberLeft failed'));
    });

    // Handle callback queries (inline buttons)
    const callback = async (query: BotApi.CallbackQuery) => {
      if (await this.campaign?.localCallback(query)) return;
      await this.handleCallbackQuery(query);
    };
    this.bot.on('callback_query', (query) => {
      void callback(query).catch(() => log.warn('Telegram callback unavailable'));
    });

    // Error handling
    this.bot.on('polling_error', (error) => {
      log.error('Polling error', error);
    });

    this.bot.on('error', (error) => {
      log.error('Bot error', error);
    });
  }

  /**
   * CRM updates the bot answers itself while GigaCRM records the interaction.
   * Returns true when the bot answered, so a CRM outage shows no error.
   */
  private answerCrmUpdate(update: BotApi.Update): boolean {
    const message = update.message;
    const command = message?.text?.trim().split(/\s+/);
    if (
      message?.chat.type === 'private' &&
      message.chat.id === message.from?.id &&
      !message.from.is_bot &&
      command?.length === 2 &&
      command[0] === '/start' &&
      command[1] === QA_REFERRAL_START
    ) {
      void this.handleStart(message, QA_REFERRAL_START).catch(() => {
        log.error('Could not send the QA referral welcome', { updateId: update.update_id });
      });
      return true;
    }
    const query = update.callback_query;
    if (this.campaign || !query || query.from.is_bot || query.message?.chat.type !== 'private'
      || query.message.chat.id !== query.from.id) return false;
    const chatId = query.message.chat.id;
    if (this.materials?.isRequestButton(query.data)) {
      void this.sendMaterials(chatId, this.materials.enrollmentOf(query.data));
      return true;
    }
    if (this.join?.isRequest(query.data)) {
      void this.sendJoinLink(chatId);
      return true;
    }
    return false;
  }

  private async sendMaterials(chatId: number, enrollmentId: string | null = null): Promise<void> {
    if (!this.materials) return;
    try {
      await this.materials.send(chatId, this.join ? enrollmentId : null);
    } catch (error) {
      log.error('Failed to send stream materials', {
        chatId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async sendJoinLink(chatId: number): Promise<void> {
    if (!this.join) return;
    try {
      await this.join.send(chatId);
    } catch (error) {
      log.error('Failed to send the Montanium join link', {
        chatId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** The answer is personal, so only in a private chat. */
  private async handleOld(msg: BotApi.Message, overrideUserId?: number): Promise<void> {
    const userId = overrideUserId ?? msg.from?.id;
    if (!this.oldOffer || msg.chat.type !== 'private' || !userId) return;
    try {
      await this.oldOffer.handle(msg.chat.id, userId);
    } catch (error) {
      log.error('Failed to answer /old', {
        userId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async handleOldStats(msg: BotApi.Message): Promise<void> {
    if (!this.oldOffer || !(await this.checkAdminAndReply(msg, '/oldstats'))) return;
    try {
      await this.bot.sendMessage(msg.chat.id, await this.oldOffer.summaryText());
    } catch (error) {
      log.error('Failed to build the /old summary', {
        error: error instanceof Error ? error.message : String(error),
      });
      await this.bot.sendMessage(
        msg.chat.id,
        'Не получилось собрать сводку по /old, попробуй позже'
      );
    }
  }

  private async askQuestion(chatId: number): Promise<void> {
    this.pendingNicknameInput.delete(chatId);
    await this.bot.sendMessage(
      chatId,
      'напиши свой вопрос прямо сюда)\n\nесли дело в оплате, расскажи, на каком шаге застрял. если деньги уже списались, повторно платить не нужно\n\nномер карты и коды из смс не присылай'
    );
  }

  private personal(msg: BotApi.Message): boolean {
    return msg.chat.type === 'private' && msg.from?.id === msg.chat.id && !msg.from.is_bot;
  }

  private memberMenu() {
    return memberButtons({
      discord: config.discord.enabled,
      minecraft: config.minecraft.enabled,
      materials: !!this.materials,
    });
  }

  private async handleStart(msg: BotApi.Message, deepLinkParam?: string): Promise<void> {
    const chatId = msg.chat.id;
    const userId = msg.from?.id;

    if (!userId || !this.personal(msg)) return;

    if (deepLinkParam === 'app') {
      await this.handleClubMenu(chatId, userId);
      return;
    }
    if (deepLinkParam === 'question') {
      if (msg.chat.type === 'private' && chatId === userId && !msg.from?.is_bot)
        await this.askQuestion(chatId);
      return;
    }
    if (
      deepLinkParam === 'discord' ||
      deepLinkParam === 'linkdiscord' ||
      deepLinkParam?.startsWith('ds_')
    ) {
      if (msg.chat.type !== 'private' || chatId !== userId || msg.from?.is_bot) return;
      await discordMenu(
        this.bot,
        this.discordService,
        this.discordRepo,
        userId,
        deepLinkParam.startsWith('ds_') ? 'from:' + deepLinkParam.slice(3) : 'link'
      );
      return;
    }

    const fromQa =
      deepLinkParam === QA_REFERRAL_START &&
      msg.chat.type === 'private' &&
      chatId === userId &&
      !msg.from?.is_bot;
    if (msg.chat.type === 'private' && !fromQa) await this.campaign?.opt(userId, false);

    // Save user to database
    await this.userRepo.create({
      id: userId,
      username: msg.from?.username,
      first_name: msg.from?.first_name,
      last_name: msg.from?.last_name,
      is_bot: msg.from?.is_bot || false,
      language_code: msg.from?.language_code,
      is_premium: msg.from?.is_premium,
    });

    // Handle deep link parameters
    if (deepLinkParam) {
      log.info('Deep link accessed', { userId, param: deepLinkParam });

      if (this.materials?.isRequestStart(deepLinkParam)) {
        if (msg.chat.type !== 'private' || chatId !== userId) return;
        if (this.campaign) {
          const name =
            [msg.from?.first_name, msg.from?.last_name].filter(Boolean).join(' ').trim() || null;
          await this.campaign.direct(chatId, name);
        } else await this.sendMaterials(chatId);
        return;
      }

      if (deepLinkParam === 'old' && this.oldOffer) {
        await this.handleOld(msg);
        return;
      }

      // Referral link (например: start=ref_12345)
      if (deepLinkParam.startsWith('ref_')) {
        const referrerId = deepLinkParam.replace('ref_', '');
        await this.bot.sendMessage(chatId, `✅ Вы присоединились по реферальной ссылке!`);
        log.info('Referral link used', { userId, referrerId });
      }

      // Promo code (например: start=promo_summer)
      if (deepLinkParam.startsWith('promo_')) {
        const promoCode = deepLinkParam.replace('promo_', '');
        await this.bot.sendMessage(chatId, `🎁 Промокод "${promoCode}" активирован!`);
        log.info('Promo code used', { userId, promoCode });
      }

      // Group invite (например: start=group_123456)
      if (deepLinkParam.startsWith('group_')) {
        const groupId = deepLinkParam.replace('group_', '');
        await this.bot.sendMessage(
          chatId,
          `Приглашение в группу #${groupId}\n\n` + `Используйте /status чтобы проверить доступ.`
        );
        log.info('Group invite link used', { userId, groupId });
      }
    }

    // Check if user has access to Montana
    const { isInMainGroup } = await this.membershipService.checkMainGroupMembership(userId);
    const offerAvailable = !isInMainGroup && (!this.campaign || Date.now() < offerEnd());
    const menu = copyStore.common().menu;
    if (fromQa) {
      // Without an acknowledged lesson enrollment never redirect a minor to payment.
      const welcome = isInMainGroup
        ? menu.qa_welcome_member
        : 'урок пока недоступен, попробуй открыть его чуть позже';
      await this.bot.sendMessage(chatId, welcome, undefined);
      return;
    }

    const canJoinViaCallback = typeof this.campaign?.menuJoin === 'function' || Boolean(this.join);
    const menuButtons: BotApi.InlineKeyboardButton[][] = [];
    let welcomeMessage: string;

    if (isInMainGroup) {
      welcomeMessage = menu.member_welcome;

      menuButtons.push(...this.memberMenu());
    } else {
      welcomeMessage = this.campaign?.hasFreeLesson
        ? menu.guest_welcome
        : 'привет) это Монтана, выбирай, что открыть';
      if (this.campaign?.hasFreeLesson) {
        menuButtons.push([
          { text: copyStore.egPython().buttons.sample, callback_data: 'menu_sample' },
        ]);
      }

      if (this.campaign?.hasCourse) {
        menuButtons.push([{ text: menu.guest_course_button, callback_data: 'menu_course' }]);
      }
      if (this.materials) {
        menuButtons.push([{ text: menu.guest_pdf_button, callback_data: 'menu_materials' }]);
      }
      if (canJoinViaCallback) {
        menuButtons.push([{ text: menu.guest_join_button, callback_data: 'menu_join' }]);
      } else if (offerAvailable) {
        menuButtons.push([{ text: menu.guest_join_button, url: config.telegram.subscriptionUrl }]);
      }
      menuButtons.push([{ text: 'Задать вопрос', callback_data: 'menu_question' }]);
      const clubExtras = [
        'чаты',
        ...(config.discord.enabled ? ['Discord'] : []),
        ...(config.minecraft.enabled ? ['Minecraft'] : []),
      ].join(' / ');
      menuButtons.push([{ text: `🔑 Уже в клубе? (${clubExtras})`, callback_data: 'menu_club' }]);
    }

    await this.bot.sendMessage(
      chatId,
      welcomeMessage,
      menuButtons.length > 0 ? { reply_markup: { inline_keyboard: menuButtons } } : undefined
    );
  }

  private async handleClubMenu(chatId: number, userId: number, help = false): Promise<void> {
    if (chatId !== userId) return;
    const { isInMainGroup, user } = await this.membershipService.checkMainGroupMembership(userId);
    const buttons: BotApi.InlineKeyboardButton[][] = [];
    let text: string;

    if (isInMainGroup) {
      text = help
        ? 'Помощь участнику Montanium\n\nВ кабинете есть курс Python, материалы и срок подписки. Прогресс общий на сайте и в Telegram.\n\nЕсли что-то не получается, нажми «Задать вопрос».'
        : 'Кабинет Montanium\n\nДоступ открыт. Продолжи курс Python, посмотри срок подписки или подключи Discord.';
      buttons.push(...this.memberMenu());
    } else if (!user) {
      text = 'Сейчас Telegram не подтвердил статус. Попробуй ещё раз через минуту.';
      buttons.push([recheck], [ask]);
    } else {
      text = help
        ? 'Помощь с Montanium\n\nЕсли уже оплатил подписку, вступи в закрытый канал по приглашению от Tribute с того же аккаунта Telegram. Потом проверь доступ здесь.'
        : 'Не вижу этот аккаунт в закрытом канале Montanium. Если уже оплатил подписку, открой приглашение от Tribute и вступи в канал. Повторно платить не нужно.';
      if (help && this.campaign?.hasFreeLesson) {
        buttons.push([{ text: 'Бесплатный урок Python', callback_data: 'menu_sample' }]);
      }
      buttons.push([recheck]);
      if (this.campaign?.menuJoin || this.join) {
        buttons.push([{ text: 'О клубе и подписке', callback_data: 'menu_join' }]);
      } else if (!this.campaign || Date.now() < offerEnd()) {
        buttons.push([{ text: 'О клубе и подписке', url: config.telegram.subscriptionUrl }]);
      }
      buttons.push([ask]);
    }
    if (help && this.campaign) text += '\n\n/stop — отключить рассылку.';
    await this.bot.sendMessage(chatId, text, { reply_markup: { inline_keyboard: buttons } });
  }

  private async handleStatus(msg: BotApi.Message, overrideUserId?: number): Promise<void> {
    const chatId = msg.chat.id;
    const userId = overrideUserId ?? msg.from?.id;
    if (!userId || msg.chat.type !== 'private' || chatId !== userId) return;

    const { isInMainGroup, user } = await this.membershipService.checkMainGroupMembership(userId);
    if (!isInMainGroup) {
      const status = user
        ? 'Не вижу этот аккаунт в закрытом канале Montanium. Если подписка оплачена, вступи в канал по приглашению от Tribute и проверь доступ ещё раз.'
        : 'Сейчас не получается проверить доступ в Telegram. Попробуй ещё раз через минуту.';
      await this.bot.sendMessage(chatId, status, {
        reply_markup: { inline_keyboard: [[recheck], [ask]] },
      });
      return;
    }

    const groups = (await this.userRepo.getUserGroups(userId)).filter(
      (group) =>
        !group.is_main_group &&
        group.is_active !== false &&
        ['member', 'admin', 'administrator', 'creator'].includes(group.status ?? '')
    );
    const lines = ['Montanium · Доступ открыт'];
    const plan = await this.oldOffer?.portalPlan(userId).catch(() => undefined);
    if (plan?.plan === 'onetime' || user?.status === 'creator') lines.push('Доступ навсегда');
    else if (plan?.expires) {
      const date = new Date(plan.expires * 1000).toLocaleDateString('ru-RU', {
        day: 'numeric',
        month: 'long',
        year: 'numeric',
        timeZone: 'Europe/Moscow',
      });
      lines.push(
        'Подписка до ' + date,
        'Автопродление ' + (plan.renewing ? 'включено' : 'отключено')
      );
    }
    if (groups.length) {
      lines.push('', 'Твои чаты', ...groups.map((group) => '• ' + group.title));
    } else {
      lines.push('', 'Ты пока не присоединился к дополнительным чатам.');
    }
    const buttons: BotApi.InlineKeyboardButton[][] = [[cabinet]];
    if (config.discord.enabled) buttons.push([{ text: 'Discord', callback_data: 'discord_link' }]);
    buttons.push([ask]);
    await this.bot.sendMessage(chatId, lines.join('\n'), {
      reply_markup: { inline_keyboard: buttons },
    });
  }

  private async handleSync(msg: BotApi.Message): Promise<void> {
    const chatId = msg.chat.id;
    const userId = msg.from?.id;

    if (!userId || !this.isAdmin(userId)) {
      log.warn('Unauthorized /sync attempt', { userId, chatId, username: msg.from?.username });
      await this.bot.sendMessage(chatId, 'У вас нет прав для выполнения этой команды.');
      return;
    }

    await this.bot.sendMessage(chatId, 'Начинаю синхронизацию членства...');
    const usersToRemove = await this.membershipService.syncMemberships();

    if (config.telegram.testMode && usersToRemove.length > 0) {
      const message = this.formatRemovalList(usersToRemove);
      await this.bot.sendMessage(chatId, message, { parse_mode: 'HTML' });
    } else if (config.telegram.testMode) {
      await this.bot.sendMessage(
        chatId,
        '✅ Синхронизация завершена (ТЕСТ). Пользователей для удаления не найдено.'
      );
    } else {
      await this.bot.sendMessage(
        chatId,
        `✅ Синхронизация завершена. Удалено пользователей: ${usersToRemove.length}`
      );
    }
  }

  private async handleAddGroup(msg: BotApi.Message, params?: string): Promise<void> {
    const chatId = msg.chat.id;
    const userId = msg.from?.id;

    if (!userId || !this.isAdmin(userId)) {
      await this.bot.sendMessage(chatId, 'У вас нет прав для выполнения этой команды.');
      return;
    }

    // Parse parameters: <chat_id> [hours]
    let targetChatId: number;
    let accessDurationHours: number | null = null;

    if (msg.chat.type === 'private') {
      // In private chat, chat_id is required
      if (!params) {
        await this.bot.sendMessage(
          chatId,
          'Использование: /addgroup <chat_id> [часы]\n\n' +
            'Примеры:\n' +
            '/addgroup -1001234567890 - добавить группу без ограничения времени\n' +
            '/addgroup -1001234567890 48 - доступ только 48 часов с момента добавления'
        );
        return;
      }

      const parts = params.trim().split(/\s+/);
      targetChatId = parseInt(parts[0]);
      if (parts[1]) {
        accessDurationHours = parseInt(parts[1]);
      }

      if (isNaN(targetChatId)) {
        await this.bot.sendMessage(chatId, '❌ Некорректный ID группы.');
        return;
      }
    } else {
      // In group chat, use current chat
      targetChatId = chatId;

      // Parse hours if provided
      if (params) {
        const hours = parseInt(params.trim());
        if (!isNaN(hours)) {
          accessDurationHours = hours;
        }
      }
    }

    try {
      const chat = await this.bot.getChat(targetChatId);
      const group = await this.groupRepo.create({
        chat_id: targetChatId,
        title: chat.title || 'Unknown',
        username: chat.username,
        description: chat.description,
        is_active: true,
        is_main_group: false,
        is_permanent: false,
        access_duration_hours: accessDurationHours,
      });

      let responseMsg = `✅ Группа "${group.title}" добавлена в систему управления.`;
      if (accessDurationHours) {
        responseMsg += `\n\n⏰ Доступ ограничен: ${accessDurationHours} часов с момента добавления.`;
      }

      await this.bot.sendMessage(chatId, responseMsg);
    } catch (error) {
      log.error('Failed to add group', { chatId: targetChatId, error });
      await this.bot.sendMessage(
        chatId,
        '❌ Не удалось добавить группу. Проверьте права бота и корректность ID группы.'
      );
    }
  }

  private async handleAddPermanentGroup(msg: BotApi.Message, params?: string): Promise<void> {
    const chatId = msg.chat.id;
    const userId = msg.from?.id;

    if (!userId || !this.isAdmin(userId)) {
      log.warn('Unauthorized /addpermanentgroup attempt', {
        userId,
        chatId,
        username: msg.from?.username,
      });
      await this.bot.sendMessage(chatId, 'У вас нет прав для выполнения этой команды.');
      return;
    }

    // Parse parameters: <chat_id> [hours]
    let targetChatId: number;
    let accessDurationHours: number | null = null;

    if (msg.chat.type === 'private') {
      // In private chat, chat_id is required
      if (!params) {
        await this.bot.sendMessage(
          chatId,
          'Использование: /addpermanentgroup <chat_id> [часы]\n\n' +
            'Примеры:\n' +
            '/addpermanentgroup -1001234567890 - постоянная группа без ограничения времени\n' +
            '/addpermanentgroup -1001234567890 48 - окно для вступления 48 часов'
        );
        return;
      }

      const parts = params.trim().split(/\s+/);
      targetChatId = parseInt(parts[0]);
      if (parts[1]) {
        accessDurationHours = parseInt(parts[1]);
      }

      if (isNaN(targetChatId)) {
        await this.bot.sendMessage(chatId, '❌ Некорректный ID группы.');
        return;
      }
    } else {
      // In group chat, use current chat
      targetChatId = chatId;

      // Parse hours if provided
      if (params) {
        const hours = parseInt(params.trim());
        if (!isNaN(hours)) {
          accessDurationHours = hours;
        }
      }
    }

    try {
      const chat = await this.bot.getChat(targetChatId);
      const group = await this.groupRepo.create({
        chat_id: targetChatId,
        title: chat.title || 'Unknown',
        username: chat.username,
        description: chat.description,
        is_active: true,
        is_main_group: false,
        is_permanent: true,
        access_duration_hours: accessDurationHours,
      });

      let responseMsg = `✅ Группа "${group.title}" добавлена как ПОСТОЯННАЯ.\n\n🔒 Пользователи получат пожизненный доступ после проверки членства в Montana.\n💡 Даже если пользователь выйдет из Montana, он останется в этой группе.`;

      if (accessDurationHours) {
        responseMsg += `\n\n⏰ Окно для вступления: ${accessDurationHours} часов с момента добавления группы.`;
      }

      await this.bot.sendMessage(chatId, responseMsg);

      log.info('Permanent group added', {
        chatId: targetChatId,
        title: group.title,
        accessDurationHours,
      });
    } catch (error) {
      log.error('Failed to add permanent group', { chatId: targetChatId, error });
      await this.bot.sendMessage(
        chatId,
        '❌ Не удалось добавить группу. Проверьте права бота и корректность ID группы.'
      );
    }
  }

  private async handleRemoveGroup(msg: BotApi.Message, groupId: string): Promise<void> {
    const chatId = msg.chat.id;
    const userId = msg.from?.id;

    if (!userId || !this.isAdmin(userId)) {
      await this.bot.sendMessage(chatId, 'У вас нет прав для выполнения этой команды.');
      return;
    }

    const success = await this.groupRepo.setActive(groupId, false);

    if (success) {
      await this.bot.sendMessage(chatId, '✅ Группа деактивирована.');
    } else {
      await this.bot.sendMessage(chatId, '❌ Группа не найдена.');
    }
  }

  private async handleUpdateGroup(msg: BotApi.Message, params?: string): Promise<void> {
    const chatId = msg.chat.id;
    const userId = msg.from?.id;

    if (!userId || !this.isAdmin(userId)) {
      await this.bot.sendMessage(chatId, 'У вас нет прав для выполнения этой команды.');
      return;
    }

    if (!params) {
      await this.bot.sendMessage(
        chatId,
        'Использование: /updategroup <chat_id> [часы|unlimited]\n\n' +
          'Примеры:\n' +
          '/updategroup -1001234567890 unlimited - убрать ограничение времени\n' +
          '/updategroup -1001234567890 72 - установить окно доступа 72 часа с текущего момента'
      );
      return;
    }

    const parts = params.trim().split(/\s+/);
    const targetChatId = parseInt(parts[0]);

    if (isNaN(targetChatId)) {
      await this.bot.sendMessage(chatId, '❌ Неверный формат chat_id');
      return;
    }

    const group = await this.groupRepo.findByChatId(targetChatId);
    if (!group) {
      await this.bot.sendMessage(
        chatId,
        '❌ Группа не найдена в базе данных. Сначала добавьте её через /addgroup'
      );
      return;
    }

    let accessDurationHours: number | null = null;
    if (parts[1]) {
      if (parts[1].toLowerCase() === 'unlimited') {
        accessDurationHours = null;
      } else {
        accessDurationHours = parseInt(parts[1]);
        if (isNaN(accessDurationHours)) {
          await this.bot.sendMessage(
            chatId,
            '❌ Неверный формат времени. Используйте число или "unlimited"'
          );
          return;
        }
      }
    }

    // Update group with new access duration and reset created_at to NOW
    await this.groupRepo.update(group.id, {
      access_duration_hours: accessDurationHours,
    });

    // Also reset created_at to current timestamp to restart the access window
    if (accessDurationHours !== null) {
      await this.groupRepo.resetGroupCreatedAt(group.id);
    }

    let message = `✅ Группа "${group.title}" обновлена.\n\n`;
    if (accessDurationHours === null) {
      message += '⏰ Ограничение по времени снято. Доступ без ограничений.';
    } else {
      message += `⏰ Новое окно доступа: ${accessDurationHours} часов с текущего момента.`;
    }

    await this.bot.sendMessage(chatId, message);
  }

  private async handleSyncGroup(msg: BotApi.Message): Promise<void> {
    const chatId = msg.chat.id;
    const userId = msg.from?.id;

    if (msg.chat.type === 'private') {
      await this.bot.sendMessage(
        chatId,
        'Эту команду нужно использовать в группе, которую вы хотите синхронизировать.'
      );
      return;
    }

    if (!userId || !this.isAdmin(userId)) {
      await this.bot.sendMessage(chatId, 'У вас нет прав для выполнения этой команды.');
      return;
    }

    await this.bot.sendMessage(chatId, '🔄 Синхронизирую участников группы...');

    const { synced, errors } = await this.membershipService.syncGroupMembers(chatId);

    await this.bot.sendMessage(
      chatId,
      `✅ Синхронизация завершена.\n\n📊 Синхронизировано администраторов: ${synced}\n❌ Ошибок: ${errors}\n\n⚠️ Обычные участники будут добавлены в базу по мере их активности в группе.`
    );
  }

  private async handleFullSync(msg: BotApi.Message): Promise<void> {
    const chatId = msg.chat.id;
    const userId = msg.from?.id;

    if (msg.chat.type === 'private') {
      await this.bot.sendMessage(
        chatId,
        'Эту команду нужно использовать в группе, которую вы хотите синхронизировать.'
      );
      return;
    }

    if (!userId || !this.isAdmin(userId)) {
      await this.bot.sendMessage(chatId, 'У вас нет прав для выполнения этой команды.');
      return;
    }

    await this.bot.sendMessage(
      chatId,
      '🔄 Запускаю ПОЛНУЮ синхронизацию (MTProto API)...\n\nЭто может занять несколько минут для больших групп.'
    );

    const { synced, errors } = await this.membershipService.fullSyncGroupMembers(chatId);

    await this.bot.sendMessage(
      chatId,
      `✅ Полная синхронизация завершена!\n\n📊 Синхронизировано участников: ${synced}\n❌ Ошибок: ${errors}\n\n🎉 Теперь в базе все ${synced} участников!`
    );
  }

  private async handleJoinRequest(request: BotApi.ChatJoinRequest): Promise<void> {
    const userId = request.from.id;
    const chatId = request.chat.id;

    log.info('Processing join request', { userId, chatId });

    const result = await this.membershipService.processJoinRequest(userId, chatId, request.from);

    // Approval needs Montanium membership, so /old can recognise the person later.
    if (result.approved) await this.oldOffer?.rememberMember(userId, 'join_request');

    if (!result.approved) {
      await this.bot.declineChatJoinRequest(chatId, userId);

      // Send message to user with specific reason
      try {
        let message = '';

        if (result.reason === 'not_in_main_group') {
          message =
            'Ваша заявка отклонена.\n\n' +
            'Для вступления в дополнительные группы необходимо быть участником основной группы Montana.';
        } else if (result.reason === 'access_window_closed') {
          message =
            'Ваша заявка отклонена.\n\n' +
            '⏰ Окно для вступления в эту группу закрыто. Доступ к группе был ограничен по времени.';
        } else if (result.reason === 'already_member') {
          message =
            'Ваша заявка отклонена.\n\n' +
            '✅ Вы уже являетесь участником этой группы. Повторная заявка не требуется.';
        } else {
          message =
            'Ваша заявка отклонена.\n\n' +
            'Произошла ошибка при обработке вашей заявки. Пожалуйста, попробуйте позже.';
        }

        await this.bot.sendMessage(userId, message);
      } catch (error) {
        // User might have blocked the bot
        log.debug('Could not send rejection message to user', { userId });
      }
    }
  }

  private async handleMemberLeft(msg: BotApi.Message): Promise<void> {
    const leftMember = msg.left_chat_member;
    const chatId = msg.chat.id;

    if (!leftMember) return;

    log.info('Member left chat', {
      userId: leftMember.id,
      chatId,
      username: leftMember.username,
    });

    // Check if this is the main group
    const mainGroupId = parseInt(config.telegram.mainGroupId);
    if (chatId === mainGroupId) {
      await this.membershipService.handleMainGroupLeave(leftMember.id);
    } else {
      // Update status in database for other groups
      const group = await this.groupRepo.findByChatId(chatId);
      if (group) {
        await this.userRepo.updateGroupStatus(leftMember.id, group.id, 'left');
      }
    }
  }

  private async handleCheckRemoval(msg: BotApi.Message): Promise<void> {
    const chatId = msg.chat.id;
    const userId = msg.from?.id;

    if (!userId || !this.isAdmin(userId)) {
      await this.bot.sendMessage(chatId, 'У вас нет прав для выполнения этой команды.');
      return;
    }

    await this.bot.sendMessage(chatId, '🔍 Проверяю пользователей (без удаления)...');
    const usersToRemove = await this.membershipService.syncMemberships(true);

    if (usersToRemove.length === 0) {
      await this.bot.sendMessage(
        chatId,
        '✅ Все пользователи в актуальном состоянии. Никого не нужно удалять.'
      );
      return;
    }

    const message = this.formatRemovalList(usersToRemove, true);
    await this.bot.sendMessage(chatId, message, { parse_mode: 'HTML' });
  }

  private escapeHtml(value: string): string {
    return value
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  private formatRemovalList(
    users: UserToRemove[],
    dryRun: boolean = config.telegram.testMode
  ): string {
    const testModeWarning = dryRun
      ? '⚠️ <b>РЕЖИМ ПРОВЕРКИ — пользователи НЕ были удалены!</b>\n\n'
      : '⚠️ <b>Следующие пользователи будут удалены:</b>\n\n';

    let message = testModeWarning;
    message += `📊 Всего пользователей к удалению: <b>${users.length}</b>\n\n`;

    users.forEach((user, index) => {
      const rawUserName = user.username
        ? `@${user.username}`
        : `${user.firstName || ''} ${user.lastName || ''}`.trim() || 'Без имени';
      const userName = this.escapeHtml(rawUserName);

      message += `${index + 1}. <b>${userName}</b> (ID: <code>${user.userId}</code>)\n`;
      message += `   Будет удален из групп:\n`;

      user.groups.forEach((group) => {
        message += `   • ${this.escapeHtml(group.groupTitle || '')}\n`;
      });

      message += '\n';
    });

    if (config.telegram.testMode) {
      message += '\n💡 Для реального удаления установите TEST_MODE=false в .env';
    } else if (dryRun) {
      message += '\n💡 Для выполнения синхронизации и удаления используйте /sync';
    }

    return message;
  }

  private async handleHelp(msg: BotApi.Message): Promise<void> {
    if (!this.personal(msg)) return;
    await this.handleClubMenu(msg.chat.id, msg.chat.id, true);
  }

  private async handleMyStats(msg: BotApi.Message): Promise<void> {
    const chatId = msg.chat.id;
    const userId = msg.from?.id;

    if (!userId || !this.personal(msg)) return;

    try {
      const { isInMainGroup } = await this.membershipService.checkMainGroupMembership(userId);
      const userGroups = await this.userRepo.getUserGroups(userId);
      const user = await this.userRepo.findById(userId);

      let statsMessage = `📊 *Ваша статистика*\n\n`;

      statsMessage += `👤 *Профиль:*\n`;
      statsMessage += `• User ID: \`${userId}\`\n`;
      if (user?.username) {
        const escapedUsername = this.escapeMarkdown(user.username);
        statsMessage += `• Username: @${escapedUsername}\n`;
      }
      statsMessage += `• Закрытый клуб Montanium: ${isInMainGroup ? '✅ Активна (участник)' : '❌ Нет активной подписки'}\n`;

      if (userGroups.length > 0) {
        statsMessage += `\n📁 *Ваши группы (${userGroups.length}):*\n`;

        const activeGroups = userGroups.filter(
          (g) => !g.is_main_group && ['member', 'administrator', 'creator'].includes(g.status || '')
        );
        const permanentGroups = activeGroups.filter((g) => g.is_permanent);
        const regularGroups = activeGroups.filter((g) => !g.is_permanent);

        if (permanentGroups.length > 0) {
          statsMessage += `\n⭐ *Постоянные группы:*\n`;
          permanentGroups.forEach((group) => {
            const escapedTitle = this.escapeMarkdown(group.title || 'Без названия');
            statsMessage += `• ${escapedTitle}${group.status === 'administrator' || group.status === 'creator' ? ' 👑' : ''}\n`;
          });
        }

        if (regularGroups.length > 0) {
          statsMessage += `\n📺 *Обычные группы:*\n`;
          regularGroups.forEach((group) => {
            const escapedTitle = this.escapeMarkdown(group.title || 'Без названия');
            statsMessage += `• ${escapedTitle}${group.status === 'administrator' || group.status === 'creator' ? ' 👑' : ''}\n`;
          });
        }
      } else {
        statsMessage += `\n📁 Вы пока не состоите в дополнительных чатах клуба.`;
      }

      if (!isInMainGroup) {
        statsMessage += `\n\n⚠️ *Примечание:* Доступ к закрытым чатам открывается при активной подписке на клуб Montanium.`;
      }

      await this.bot.sendMessage(chatId, statsMessage.trim(), { parse_mode: 'Markdown' });
    } catch (error) {
      log.error('Failed to get user stats', { userId, error });
      await this.bot.sendMessage(chatId, '❌ Не удалось получить статистику. Попробуйте позже.');
    }
  }

  private async handleListGroups(msg: BotApi.Message): Promise<void> {
    const chatId = msg.chat.id;
    const userId = msg.from?.id;

    if (!userId || !this.isAdmin(userId)) {
      await this.bot.sendMessage(chatId, 'У вас нет прав для выполнения этой команды.');
      return;
    }

    try {
      const allGroups = await this.groupRepo.findAll();

      if (allGroups.length === 0) {
        await this.bot.sendMessage(chatId, '📋 Групп не найдено.');
        return;
      }

      const mainGroup = allGroups.find((g) => g.is_main_group);
      const permanentGroups = allGroups.filter(
        (g) => !g.is_main_group && g.is_permanent && g.is_active
      );
      const regularGroups = allGroups.filter(
        (g) => !g.is_main_group && !g.is_permanent && g.is_active
      );
      const inactiveGroups = allGroups.filter((g) => !g.is_active);

      let message = `📋 *Список всех групп*\n\n`;
      message += `📊 Всего: ${allGroups.length} групп\n\n`;

      if (mainGroup) {
        message += `🏠 *Основная группа:*\n`;
        const escapedMainTitle = this.escapeMarkdown(mainGroup.title || 'Без названия');
        message += `• ${escapedMainTitle}\n`;
        message += `  ID: \`${mainGroup.chat_id}\`\n\n`;
      }

      if (permanentGroups.length > 0) {
        message += `⭐ *Постоянные группы (${permanentGroups.length}):*\n`;
        permanentGroups.forEach((group) => {
          const escapedTitle = this.escapeMarkdown(group.title || 'Без названия');
          message += `• ${escapedTitle}\n`;
          message += `  ID: \`${group.chat_id}\`\n`;
          if (group.access_duration_hours) {
            message += `  ⏰ Окно вступления: ${group.access_duration_hours}ч\n`;
          }
        });
        message += '\n';
      }

      if (regularGroups.length > 0) {
        message += `📺 *Обычные группы (${regularGroups.length}):*\n`;
        regularGroups.forEach((group) => {
          const escapedTitle = this.escapeMarkdown(group.title || 'Без названия');
          message += `• ${escapedTitle}\n`;
          message += `  ID: \`${group.chat_id}\`\n`;
          if (group.access_duration_hours) {
            message += `  ⏰ Доступ: ${group.access_duration_hours}ч\n`;
          }
        });
        message += '\n';
      }

      if (inactiveGroups.length > 0) {
        message += `❌ *Неактивные группы (${inactiveGroups.length}):*\n`;
        inactiveGroups.forEach((group) => {
          const escapedTitle = this.escapeMarkdown(group.title || 'Без названия');
          message += `• ${escapedTitle} (ID: \`${group.chat_id}\`)\n`;
        });
      }

      await this.bot.sendMessage(chatId, message.trim(), { parse_mode: 'Markdown' });
    } catch (error) {
      log.error('Failed to list groups', { error });
      await this.bot.sendMessage(chatId, '❌ Не удалось получить список групп.');
    }
  }

  private async setBotCommands(): Promise<void> {
    const commands = visibleCommands(config.discord.enabled);
    const adminCommands = visibleCommands(config.discord.enabled, true);

    try {
      // Set default commands
      await this.bot.setMyCommands(commands);

      // Set admin commands for admin users
      for (const adminId of config.telegram.adminIds) {
        await this.bot.setMyCommands(adminCommands, {
          scope: { type: 'chat', chat_id: adminId },
        });
      }

      log.info('Bot commands set successfully');
    } catch (error) {
      log.error('Failed to set bot commands', error);
    }
  }

  private startPeriodicSync(): void {
    const intervalMs = config.telegram.checkIntervalMinutes * 60 * 1000;

    const runSync = async () => {
      try {
        log.debug('Starting periodic membership sync...');
        const usersToRemove = await this.membershipService.syncMemberships();

        // In test mode, notify admins about users that would be removed
        if (config.telegram.testMode && usersToRemove.length > 0) {
          const message = this.formatRemovalList(usersToRemove);

          for (const adminId of config.telegram.adminIds) {
            try {
              await this.bot.sendMessage(adminId, `🔄 Периодическая проверка\n\n${message}`, {
                parse_mode: 'HTML',
              });
            } catch (error) {
              log.error('Failed to send periodic sync notification to admin', { adminId, error });
            }
          }
        }

        log.debug('Periodic membership sync completed', { usersToRemove: usersToRemove.length });
      } catch (error) {
        log.error('Periodic sync failed - will retry on next interval', error);
        // Notify admins about sync failure
        for (const adminId of config.telegram.adminIds) {
          try {
            await this.bot.sendMessage(
              adminId,
              `⚠️ Ошибка периодической синхронизации:\n${error instanceof Error ? error.message : 'Unknown error'}`
            );
          } catch (notifyError) {
            log.error('Failed to notify admin about sync error', { adminId, notifyError });
          }
        }
      }
    };

    // Run immediately on start
    runSync().catch((error) => log.error('Initial sync failed', error));

    // Then run periodically
    this.syncInterval = setInterval(() => {
      runSync().catch((error) => log.error('Periodic sync failed', error));
    }, intervalMs);

    log.info(
      `Periodic sync started (every ${config.telegram.checkIntervalMinutes} minutes)${config.telegram.testMode ? ' [TEST MODE]' : ''}`
    );
  }

  private isAdmin(userId: number): boolean {
    return config.telegram.adminIds.includes(userId);
  }

  private async checkAdminAndReply(
    msg: BotApi.Message,
    commandName: string
  ): Promise<boolean> {
    const chatId = msg.chat.id;
    const userId = msg.from?.id;

    if (!userId || !this.isAdmin(userId)) {
      log.warn(`Unauthorized ${commandName} attempt`, {
        userId,
        username: msg.from?.username,
        chatId,
        chatType: msg.chat.type,
        chatTitle: msg.chat.title,
      });
      await this.bot.sendMessage(chatId, 'У вас нет прав для выполнения этой команды.');
      return false;
    }
    return true;
  }

  private startDiscordRoleSync(): void {
    if (!this.discordService || this.discordSyncInterval) {
      return;
    }

    const intervalMs = config.telegram.checkIntervalMinutes * 60 * 1000;
    let running = false;
    const runDiscordSync = async (isInitialSync = false) => {
      if (running) return;
      running = true;
      try {
        if (!this.discordService) {
          log.warn('Discord service not available, skipping sync');
          return;
        }

        log.debug('Starting Discord role sync...');
        const result = await this.discordService.syncRoles();

        if (result.success) {
          log.info('Discord role sync completed', {
            added: result.added,
            removed: result.removed,
            errors: result.errors,
          });
        } else {
          log.error('Discord role sync failed');

          // Keep the existing policy of notifying admins only on periodic failures.
          if (!isInitialSync) {
            for (const adminId of config.telegram.adminIds) {
              try {
                await this.bot.sendMessage(
                  adminId,
                  `⚠️ Discord синхронизация ролей не удалась. Проверьте статус Discord бота.`
                );
              } catch (error) {
                log.error('Failed to notify admin about Discord sync failure', { adminId, error });
              }
            }
          }
        }
      } catch (error) {
        log.error('Discord role sync error - will retry on next interval', error);
      } finally {
        running = false;
      }
    };

    // Run immediately on start (but don't notify admins if it fails)
    runDiscordSync(true).catch((error) => log.error('Initial Discord sync failed', error));

    // Then run periodically (will notify admins if it fails)
    this.discordSyncInterval = setInterval(() => {
      runDiscordSync(false).catch((error) => log.error('Discord periodic sync failed', error));
    }, intervalMs);

    log.info(`Discord role sync started (every ${config.telegram.checkIntervalMinutes} minutes)`);
  }

  /**
   * Handle callback queries from inline buttons
   */
  /**
   * Handle /minecraft — shows whitelist status and the action menu.
   * Access is granted only to active subscribers (members of the main group).
   */
  private async handleMinecraft(msg: BotApi.Message, overrideUserId?: number): Promise<void> {
    const chatId = msg.chat.id;
    const userId = overrideUserId ?? msg.from?.id;

    if (!userId) return;

    if (!config.minecraft.enabled) {
      await this.bot.sendMessage(chatId, '❌ Minecraft-сервер сейчас недоступен.');
      return;
    }

    const { isInMainGroup } = await this.membershipService.checkMainGroupMembership(userId);

    if (!isInMainGroup) {
      await this.bot.sendMessage(chatId, this.minecraftNoSubscriptionMessage());
      return;
    }

    const link = await this.minecraftRepo.findByTelegramId(userId);
    const address = this.minecraftService.address;

    if (link && link.is_whitelisted) {
      let message = `⛏️ Minecraft-сервер\n\n`;
      message += `✅ Доступ открыт\n`;
      message += `Ваш ник: ${this.escapeMarkdown(link.minecraft_nickname)}\n`;

      if (address) {
        message += `Адрес сервера: ${address}\n`;
      }

      message += `\nВход только с лицензионного аккаунта — того же, чей ник в списке.`;

      await this.bot.sendMessage(chatId, message, {
        reply_markup: {
          inline_keyboard: [
            [{ text: 'Изменить ник', callback_data: 'mc_link' }],
            [{ text: 'Убрать из вайтлиста', callback_data: 'mc_unlink' }],
          ],
        },
      });
      return;
    }

    let message = `⛏️ Minecraft-сервер\n\n`;
    message += `✅ Подписка активна — доступ можно получить.\n\n`;
    message += `Нажмите кнопку ниже и пришлите свой ник в Minecraft.\n`;
    message += `Ник добавится в вайтлист сервера.\n\n`;
    message += `⚠️ Сервер принимает только лицензионные аккаунты.`;

    await this.bot.sendMessage(chatId, message, {
      reply_markup: {
        inline_keyboard: [[{ text: 'Добавить свой ник', callback_data: 'mc_link' }]],
      },
    });
  }

  private minecraftNoSubscriptionMessage(): string {
    return (
      `⛏️ Minecraft-сервер доступен только участникам Montana.\n\n` +
      `❌ Активной подписки не найдено.\n\n` +
      `Купить подписку: ${config.telegram.subscriptionUrl}\n` +
      `После оформления вернитесь и нажмите /minecraft`
    );
  }

  private async promptForNickname(chatId: number, userId: number): Promise<void> {
    this.pendingNicknameInput.set(userId, Date.now() + NICKNAME_PROMPT_TTL_MS);

    await this.bot.sendMessage(
      chatId,
      `Пришлите ваш ник в Minecraft одним сообщением.\n\n` +
        `Ник должен совпадать с аккаунтом Minecraft — от 3 до 16 символов, ` +
        `латиница, цифры и подчёркивание.`
    );
  }

  /**
   * Processes the nickname sent after the prompt: verifies the subscription
   * again, checks the account exists at Mojang (which is what makes it
   * licensed) and puts it into the server whitelist.
   */
  private async handleNicknameInput(msg: BotApi.Message): Promise<void> {
    const chatId = msg.chat.id;
    const userId = msg.from?.id;
    const nickname = msg.text?.trim();

    if (!userId || !nickname) return;

    const deadline = this.pendingNicknameInput.get(userId);
    this.pendingNicknameInput.delete(userId);

    if (!deadline) return;

    if (!config.minecraft.enabled) {
      await this.bot.sendMessage(chatId, '❌ Minecraft-сервер сейчас недоступен.');
      return;
    }

    if (Date.now() > deadline) {
      await this.bot.sendMessage(chatId, 'Время ожидания истекло. Нажмите /minecraft ещё раз.');
      return;
    }

    try {
      // Re-check at the moment of the grant: the subscription could have ended
      // between opening the menu and sending the nickname
      const { isInMainGroup } = await this.membershipService.checkMainGroupMembership(userId);

      if (!isInMainGroup) {
        await this.bot.sendMessage(chatId, this.minecraftNoSubscriptionMessage());
        return;
      }

      if (!this.minecraftService.isValidNickname(nickname)) {
        await this.bot.sendMessage(
          chatId,
          `❌ Это не похоже на ник Minecraft.\n\n` +
            `Допустимы 3-16 символов: латиница, цифры и подчёркивание.\n` +
            `Попробуйте ещё раз: /minecraft`
        );
        return;
      }

      let profile;
      try {
        profile = await this.minecraftService.resolveProfile(nickname);
      } catch {
        await this.bot.sendMessage(
          chatId,
          '❌ Сервис Mojang сейчас не отвечает. Попробуйте через несколько минут: /minecraft'
        );
        return;
      }

      if (!profile) {
        await this.bot.sendMessage(
          chatId,
          `❌ Аккаунт «${this.escapeMarkdown(nickname)}» не найден у Mojang.\n\n` +
            `Сервер пускает только лицензионные аккаунты. Проверьте написание ника ` +
            `в лаунчере и попробуйте снова: /minecraft`
        );
        return;
      }

      const owner = await this.minecraftRepo.findByUuid(profile.uuid);

      if (owner && owner.telegram_id !== userId) {
        await this.bot.sendMessage(
          chatId,
          '❌ Этот аккаунт Minecraft уже привязан к другому пользователю.'
        );
        log.warn('Minecraft nickname already linked to another user', {
          userId,
          nickname: profile.nickname,
        });
        return;
      }

      // Switching nickname: drop the previous one from the whitelist first
      const current = await this.minecraftRepo.findByTelegramId(userId);

      if (current && current.is_whitelisted && current.minecraft_uuid !== profile.uuid) {
        await this.minecraftService.removeFromWhitelist(current.minecraft_uuid);
      }

      await this.minecraftService.addToWhitelist(profile);
      await this.minecraftRepo.upsert(userId, profile.uuid, profile.nickname);

      const address = this.minecraftService.address;
      let message = `✅ Готово! Ник ${this.escapeMarkdown(profile.nickname)} добавлен в вайтлист.\n\n`;

      if (address) {
        message += `Адрес сервера: ${address}\n`;
      }

      message += `Заходите с того же лицензионного аккаунта.`;

      if (!(await this.minecraftService.isServerRunning())) {
        message += `\n\n⚠️ Сервер сейчас выключен — доступ появится, когда его запустят.`;
      }

      await this.bot.sendMessage(chatId, message);

      log.info('Minecraft whitelist granted', {
        userId,
        nickname: profile.nickname,
        uuid: profile.uuid,
      });
    } catch (error) {
      log.error('Failed to process Minecraft nickname', { userId, nickname, error });
      await this.bot.sendMessage(
        chatId,
        '❌ Не удалось добавить ник в вайтлист. Попробуйте позже или напишите администратору.'
      );
    }
  }

  private async handleMinecraftUnlink(chatId: number, userId: number): Promise<void> {
    try {
      const link = await this.minecraftRepo.findByTelegramId(userId);

      if (!link || !link.is_whitelisted) {
        await this.bot.sendMessage(chatId, 'У вас нет ника в вайтлисте.');
        return;
      }

      await this.minecraftService.removeFromWhitelist(link.minecraft_uuid);
      await this.minecraftRepo.markRevoked(userId);

      await this.bot.sendMessage(
        chatId,
        `Ник ${this.escapeMarkdown(link.minecraft_nickname)} убран из вайтлиста.\n\n` +
          `Вернуть доступ можно в любой момент: /minecraft`
      );

      log.info('Minecraft whitelist revoked by user', {
        userId,
        nickname: link.minecraft_nickname,
      });
    } catch (error) {
      log.error('Failed to remove Minecraft whitelist entry', { userId, error });
      await this.bot.sendMessage(chatId, '❌ Не удалось убрать ник. Попробуйте позже.');
    }
  }

  private async handleCallbackQuery(query: BotApi.CallbackQuery): Promise<void> {
    const chatId = query.message?.chat.id;
    const userId = query.from.id;
    const data = query.data;

    if (!chatId || !data) return;

    try {
      // Acknowledge the callback
      await this.bot.answerCallbackQuery(query.id);

      if (data.startsWith('menu_') &&
          (query.message?.chat.type !== 'private' || chatId !== userId || query.from.is_bot)) return;
      if (data === 'menu_status') {
        await this.handleStatus(query.message as BotApi.Message, userId);
      } else if (data === 'menu_club') {
        await this.handleClubMenu(chatId, userId);
      } else if (data === 'menu_question') {
        if (query.message?.chat.type !== 'private' || chatId !== userId || query.from.is_bot)
          return;
        await this.askQuestion(chatId);
      } else if (data === 'menu_join') {
        if (query.message?.chat.type !== 'private' || chatId !== userId) return;
        const name = [query.from.first_name, query.from.last_name].filter(Boolean).join(' ').trim() || null;
        if (typeof this.campaign?.menuJoin === 'function') {
          await this.campaign.menuJoin(userId, name);
        } else if (this.join) {
          await this.sendJoinLink(chatId);
        } else {
          await this.bot.sendMessage(chatId, `Вступить в закрытый клуб Montanium: ${config.telegram.subscriptionUrl}`);
        }
      } else if (data === 'menu_old') {
        await this.handleOld(query.message as BotApi.Message, userId);
      } else if (data === 'menu_materials') {
        if (query.message?.chat.type !== 'private' || chatId !== userId) return;
        if (typeof this.campaign?.direct === 'function') {
          const name = [query.from.first_name, query.from.last_name].filter(Boolean).join(' ').trim() || null;
          await this.campaign.direct(userId, name);
        } else {
          await this.sendMaterials(chatId);
        }
      } else if (data === 'menu_course') {
        if (query.message?.chat.type !== 'private' || chatId !== userId) return;
        await this.bot.sendMessage(chatId, 'Мини-курс пока недоступен. Попробуй чуть позже.');
      } else if (data?.startsWith('discord_')) {
        if (query.message?.chat.type !== 'private' || chatId !== userId || query.from.is_bot)
          return;
        const action = data.slice('discord_'.length);
        await discordMenu(
          this.bot,
          this.discordService,
          this.discordRepo,
          userId,
          action === 'relink' ? 'unlink' : action
        );
      } else if (data === 'mc_menu') {
        await this.handleMinecraft(query.message as BotApi.Message, userId);
      } else if (data === 'mc_link') {
        // A button from an older message must not bypass the kill switch
        if (!config.minecraft.enabled) {
          await this.bot.sendMessage(chatId, '❌ Minecraft-сервер сейчас недоступен.');
          return;
        }

        const { isInMainGroup } = await this.membershipService.checkMainGroupMembership(userId);

        if (!isInMainGroup) {
          await this.bot.sendMessage(chatId, this.minecraftNoSubscriptionMessage());
        } else {
          await this.promptForNickname(chatId, userId);
        }
      } else if (data === 'mc_unlink') {
        await this.handleMinecraftUnlink(chatId, userId);
      }
    } catch (error) {
      log.error('Error handling callback query', { userId, action: data.split(':')[0] });
      await this.bot.answerCallbackQuery(query.id, {
        text: '❌ Произошла ошибка. Попробуйте позже.',
        show_alert: true,
      });
    }
  }

  async stop(): Promise<void> {
    this.cancelDiscordReady?.();
    this.cancelDiscordReady = undefined;
    this.portal?.close();
    copyStore.stopPolling();
    this.cancelAudienceSync?.();
    this.cancelAudienceSync = undefined;
    await this.campaign?.stop();
    this.oldOffer?.stop();

    if (this.syncInterval) {
      clearInterval(this.syncInterval);
      this.syncInterval = null;
    }

    if (this.discordSyncInterval) {
      clearInterval(this.discordSyncInterval);
      this.discordSyncInterval = null;
    }

    if (this.discordService) {
      await this.discordService.disconnect();
    }

    await this.bot.stopPolling({ cancel: true });
    log.info('Bot stopped');
  }
}
