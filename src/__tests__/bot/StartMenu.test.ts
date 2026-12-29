import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import TelegramBot, * as BotApi from 'node-telegram-bot-api';
import { AxiosInstance } from 'axios';
import { MontanaBot } from '../../bot/MontanaBot';
import { attachCrmBridge, CrmBridge } from '../../services/CrmBridge';
import { MontaniumCampaign } from '../../services/MontaniumCampaign';
import { MontaniumRepository } from '../../repositories/MontaniumRepository';
import { EvergreenPythonRepository } from '../../repositories/EvergreenPythonRepository';
import { OldOfferRepository } from '../../repositories/OldOfferRepository';
import { TributeApi } from '../../services/TributeApi';
import { StreamMaterials } from '../../services/StreamMaterials';
import { OFFER_END, PAYMENT_URL } from '../../services/MontaniumCopy';

function startMsg(userId = 42, firstName = 'Nick'): BotApi.Message {
  return {
    message_id: 10,
    date: 0,
    text: '/start',
    chat: { id: userId, type: 'private' },
    from: { id: userId, is_bot: false, first_name: firstName },
  };
}

function callbackFromMenu(data: string, userId = 42, firstName = 'Nick'): BotApi.CallbackQuery {
  return {
    id: 'cb-99',
    chat_instance: 'ci-1',
    data,
    from: { id: userId, is_bot: false, first_name: firstName },
    // In real Telegram, query.message.from is the BOT, not the user who tapped the button!
    message: {
      message_id: 11,
      date: 0,
      text: 'Menu',
      chat: { id: userId, type: 'private' },
      from: { id: 777000, is_bot: true, first_name: 'Montana helper' },
    },
  };
}

describe('General /start menu and club callbacks', () => {
  const tempDirs: string[] = [];

  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date('2026-12-13T15:00:00Z'));
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function setupBot(isInMainGroup = false) {
    const sendMessage = jest.fn().mockResolvedValue({ message_id: 50 });
    const answerCallbackQuery = jest.fn().mockResolvedValue(true);
    const checkMainGroupMembership = jest.fn().mockResolvedValue({
      isInMainGroup, user: { status: isInMainGroup ? 'member' : 'left' },
    });
    const getUserGroups = jest.fn().mockResolvedValue([]);
    const opt = jest.fn().mockResolvedValue(undefined);
    const menuJoin = jest.fn().mockResolvedValue(undefined);
    const oldHandle = jest.fn().mockResolvedValue(undefined);

    const botInstance = Object.assign(Object.create(MontanaBot.prototype), {
      bot: { sendMessage, answerCallbackQuery },
      userRepo: {
        create: jest.fn().mockResolvedValue(undefined),
        getUserGroups,
      },
      membershipService: { checkMainGroupMembership },
      pendingNicknameInput: new Map(),
      campaign: { opt, hasCourse: true, hasFreeLesson: true, menuJoin },
      materials: { isRequestStart: jest.fn().mockReturnValue(false) },
      oldOffer: { handle: oldHandle, portalPlan: jest.fn().mockResolvedValue({plan:'onetime'}) },
      join: null,
    }) as unknown as {
      handleStart(msg: BotApi.Message, param?: string): Promise<void>;
      handleCallbackQuery(query: BotApi.CallbackQuery): Promise<void>;
      handleStatus(msg: BotApi.Message, overrideUserId?: number): Promise<void>;
      handleHelp(msg: BotApi.Message): Promise<void>;
      handleMyStats(msg: BotApi.Message): Promise<void>;
    };

    return {
      botInstance,
      sendMessage,
      answerCallbackQuery,
      checkMainGroupMembership,
      opt,
      menuJoin,
      oldHandle,
      getUserGroups,
    };
  }

  it('shows non-members a clear general menu with free Python course, PDF, club entry, and club cabinet', async () => {
    const { botInstance, sendMessage } = setupBot(false);
    await botInstance.handleStart(startMsg());

    expect(sendMessage).toHaveBeenCalledTimes(1);
    const [chatId, text, options] = sendMessage.mock.calls[0];
    expect(chatId).toBe(42);
    expect(text).toContain('это Монтана');
    expect(text).toContain('один урок');
    const callbacks = options.reply_markup.inline_keyboard.flat().map((b: BotApi.InlineKeyboardButton) => b.callback_data);
    expect(callbacks).toEqual([
      'menu_sample',
      'menu_course',
      'menu_materials',
      'menu_join',
      'menu_question',
      'menu_club',
    ]);
  });

  it('takes private questions from the site and menu without resetting opt-out or sending a sale', async () => {
    const { botInstance, sendMessage, opt, menuJoin } = setupBot(false);
    await botInstance.handleStart(startMsg(), 'question');
    await botInstance.handleCallbackQuery(callbackFromMenu('menu_question', 42, 'Nick'));
    await botInstance.handleStart({ ...startMsg(), chat: { id: -10, type: 'group', title: 'Group' } }, 'question');
    expect(sendMessage).toHaveBeenCalledTimes(2);
    expect(sendMessage).toHaveBeenCalledWith(42, expect.stringContaining('напиши свой вопрос'));
    expect(opt).not.toHaveBeenCalled();
    expect(menuJoin).not.toHaveBeenCalled();
  });

  it('shows active Montanium club members their active status and club actions up front', async () => {
    const { botInstance, sendMessage } = setupBot(true);
    await botInstance.handleStart(startMsg());

    expect(sendMessage).toHaveBeenCalledTimes(1);
    const [, text, options] = sendMessage.mock.calls[0];
    expect(text).toContain('ты уже в Montanium');
    const callbacks = options.reply_markup.inline_keyboard.flat().map((b: BotApi.InlineKeyboardButton) => b.callback_data);
    expect(callbacks).toContain('menu_status');
    const links = options.reply_markup.inline_keyboard.flat()
      .map((b: BotApi.InlineKeyboardButton) => b.web_app?.url).filter(Boolean);
    expect(links).toEqual(['https://python.xmontana.com/', 'https://python.xmontana.com/?open=python']);
    expect(callbacks).not.toContain('menu_course');
    expect(callbacks).toContain('menu_materials');
    expect(callbacks).not.toContain('menu_old');
    expect(callbacks).toContain('menu_question');
  });

  it('uses the clicking user ID (not the bot message author) for menu_status, menu_old, menu_join, and menu_club', async () => {
    const { botInstance, sendMessage, checkMainGroupMembership, oldHandle, menuJoin } = setupBot(false);

    await botInstance.handleCallbackQuery(callbackFromMenu('menu_status', 1251549166, 'ᶠᵃᵍ'));
    expect(checkMainGroupMembership).toHaveBeenLastCalledWith(1251549166);
    expect(sendMessage).toHaveBeenLastCalledWith(
      1251549166,
      expect.stringContaining('Не вижу этот аккаунт'),
      expect.any(Object)
    );

    await botInstance.handleCallbackQuery(callbackFromMenu('menu_club', 1251549166, 'ᶠᵃᵍ'));
    expect(sendMessage).toHaveBeenLastCalledWith(
      1251549166,
      expect.stringContaining('Повторно платить не нужно'),
      expect.any(Object)
    );
    const clubMenuCallbacks = sendMessage.mock.calls.at(-1)?.[2]?.reply_markup?.inline_keyboard
      ?.flat()
      ?.map((b: BotApi.InlineKeyboardButton) => b.callback_data);
    expect(clubMenuCallbacks).not.toContain('menu_old');

    await botInstance.handleCallbackQuery(callbackFromMenu('menu_old', 1251549166, 'ᶠᵃᵍ'));
    expect(oldHandle).toHaveBeenCalledWith(1251549166, 1251549166);

    await botInstance.handleCallbackQuery(callbackFromMenu('menu_join', 1251549166, 'ᶠᵃᵍ'));
    expect(menuJoin).toHaveBeenCalledWith(1251549166, 'ᶠᵃᵍ');
  });

  it('opens the member app without opting in to marketing, also through help and the app link', async () => {
    const { botInstance, sendMessage, opt, menuJoin, getUserGroups } = setupBot(true);
    await botInstance.handleStart(startMsg(), 'app');
    await botInstance.handleHelp(startMsg());
    getUserGroups.mockResolvedValue([
      { is_main_group: false, status: 'member', title: 'Active' },
      { is_main_group: false, status: 'left', title: 'Left' },
    ]);
    await botInstance.handleStatus(startMsg());
    expect(sendMessage).toHaveBeenCalledTimes(3);
    for (const [id, text, options] of sendMessage.mock.calls) {
      expect(id).toBe(42);
      expect(text).not.toContain('/sync');
      expect(options.reply_markup.inline_keyboard[0][0].web_app.url).toBe('https://python.xmontana.com/');
    }
    expect(sendMessage.mock.calls[2][1]).toContain('навсегда');
    expect(sendMessage.mock.calls[2][1]).toContain('Active');
    expect(sendMessage.mock.calls[2][1]).not.toContain('Left');
    expect(opt).not.toHaveBeenCalled();
    expect(menuJoin).not.toHaveBeenCalled();
  });

  it('does not disclose membership, administrator actions or private chats in a group', async () => {
    const { botInstance, sendMessage, checkMainGroupMembership, getUserGroups } = setupBot(true);
    const group = { ...startMsg(), chat: { id: -10, type: 'group' as const, title: 'Team' } };
    await botInstance.handleStatus(group);
    await botInstance.handleHelp(group);
    await botInstance.handleStart(group, 'app');
    await botInstance.handleMyStats(group);
    await botInstance.handleCallbackQuery({ ...callbackFromMenu('menu_status'), message: group });
    await botInstance.handleCallbackQuery({ ...callbackFromMenu('menu_club'), message: startMsg(93) });
    expect(checkMainGroupMembership).not.toHaveBeenCalled();
    expect(getUserGroups).not.toHaveBeenCalled();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('keeps the existing free lesson button for guests and avoids offers when Telegram is down', async () => {
    const { botInstance, sendMessage, checkMainGroupMembership } = setupBot(false);
    await botInstance.handleHelp(startMsg());
    const buttons = sendMessage.mock.calls[0][2].reply_markup.inline_keyboard.flat();
    expect(buttons[0].callback_data).toBe('menu_sample');
    expect(buttons.some((b: BotApi.InlineKeyboardButton) => b.web_app)).toBe(false);
    checkMainGroupMembership.mockResolvedValueOnce({isInMainGroup: false});
    await botInstance.handleStart(startMsg(), 'app');
    const unavailable = sendMessage.mock.calls[1][2].reply_markup.inline_keyboard.flat();
    expect(unavailable.map((b: BotApi.InlineKeyboardButton) => b.callback_data)).toEqual(['menu_club', 'menu_question']);
  });

  it('forwards menu_course through CrmBridge as /start eg_python_menu and launches EvergreenPython on one tap', async () => {
    jest.useRealTimers();
    jest.spyOn(MontaniumRepository.prototype, 'opt').mockResolvedValue(undefined);
    jest.spyOn(MontaniumRepository.prototype, 'known').mockResolvedValue(null);
    jest.spyOn(EvergreenPythonRepository.prototype, 'current').mockResolvedValue(undefined);
    jest.spyOn(OldOfferRepository.prototype, 'hasGrant').mockResolvedValue(false);
    jest.spyOn(TributeApi.prototype, 'subscribers').mockResolvedValue([
      {
        telegramUserId: 999,
        subscriptionId: 224075,
        status: 'active',
        period: 'onetime',
        activatedAt: '2026-12-01',
        expireAt: '2027-01-01',
        link: PAYMENT_URL,
      },
    ]);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'start-menu-test-'));
    tempDirs.push(dir);
    const touches = Object.fromEntries(
      ['J1', 'J2', 'D1', 'D2', 'D3', 'D4', 'L1', 'B1', 'B2', 'B2_work', 'B2_school'].map((id) => [
        id,
        { text: 'hi', label: 'Join', media: false },
      ])
    );
    fs.writeFileSync(
      path.join(dir, 'copy.json'),
      JSON.stringify({ touches, pdf: { work: 'A', uni: 'B', school: 'C', fallback: 'D' }, join: 'join-copy' })
    );
    fs.writeFileSync(path.join(dir, 'reviews.png'), '');
    fs.writeFileSync(path.join(dir, 'lessons.png'), '');
    fs.writeFileSync(path.join(dir, 'python-introduction.mp4'), 'video');

    const sendMessage = jest.fn().mockResolvedValue({ message_id: 77 });
    const answerCallbackQuery = jest.fn().mockResolvedValue(true);
    const processUpdate = jest.fn();
    const bot = {
      getMe: jest.fn().mockResolvedValue({ id: 777000, is_bot: true }),
      getChatMember: jest.fn().mockResolvedValue({ status: 'left', user: { id: 42 } }),
      sendMessage,
      answerCallbackQuery,
      processUpdate,
    } as unknown as TelegramBot;

    const campaign = new MontaniumCampaign(
      bot,
      { send: jest.fn().mockResolvedValue(true) } as unknown as StreamMaterials,
      {
        tributeUrl: 'https://tribute.tg/api/v1/subscribers',
        tributeKey: 'k',
        links: [PAYMENT_URL],
        channel: '-1001234567890',
        publicChannel: '@dejavu041',
        images: dir,
        admins: [],
        deliveryPaused: true,
        promotionsStopped: async () => false,
        courseMedia: { chatId: '-5300695681', ids: [101, 102, 103, 104] },
        freeLesson: {
          media: { chatId: '-5300695681', messageId: 100 },
          report: jest.fn().mockResolvedValue(true),
          januaryPaymentUrl: '',
          januaryModuleUrl: '',
          januarySchoolUrl: '',
        },
      },
      () => OFFER_END - 60_000
    );

    const enrollmentId = '80aad202-dd1c-4a46-8897-adc4b955818e';
    const post = jest.fn().mockResolvedValue({
      status: 200,
      data: {
        ok: true,
        montanium: {
          enrollment_id: enrollmentId,
          version: 1,
          action: 'eg_python_start',
          source_funnel: 'eg_python_menu',
        },
      },
    });
    const crm = new CrmBridge(
      {
        url: 'https://crm.example.test/api/v1/telegram/bot-1',
        secret: 's3cret',
        startPrefixes: ['f_'],
        callbackPrefixes: ['e:'],
      },
      { post } as unknown as AxiosInstance
    );

    attachCrmBridge(bot, crm, undefined, campaign);

    bot.processUpdate({
      update_id: 555001,
      callback_query: callbackFromMenu('menu_course', 42, 'Nick'),
    });

    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][1]).toEqual(
      expect.objectContaining({
        update_id: 555001,
        message: expect.objectContaining({
          text: '/start eg_python_menu',
          chat: { id: 42, type: 'private' },
          from: expect.objectContaining({ id: 42, first_name: 'Nick' }),
        }),
      })
    );
    expect(answerCallbackQuery).toHaveBeenCalledWith('cb-99');
    expect(sendMessage).toHaveBeenCalledWith(
      42,
      expect.stringContaining('рассказал в трёх видео'),
      expect.objectContaining({
        reply_markup: {
          inline_keyboard: [[{ text: 'Начать бесплатно', callback_data: `e:${enrollmentId}:eg_begin` }]],
        },
      })
    );
    expect(processUpdate).not.toHaveBeenCalled();
  });
});
