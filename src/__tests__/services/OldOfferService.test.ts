import TelegramBot, * as BotApi from 'node-telegram-bot-api';
import type { OldOfferStore } from '../../repositories/OldOfferRepository';
import { OldOfferLinks, OldOfferRules, TributeRecord } from '../../services/OldOffer';
import { OldOfferService, OldOfferSettings } from '../../services/OldOfferService';

const MAIN_GROUP = '-1001234567890';
const links: OldOfferLinks = {
  old: 'https://t.me/tribute/app?startapp=sOLD',
  loyal: 'https://t.me/tribute/app?startapp=sLoyal',
  loyalRecent: 'https://t.me/tribute/app?startapp=sRecent',
  public: 'https://t.me/tribute/app?startapp=sWi7',
};
const rules: OldOfferRules = {
  montanium: new Set([1001, 224075, 1002, 1003]),
  oldDeadline: new Date('2026-12-05T23:59:59+03:00'),
  foreverDeadline: new Date('2026-12-31T23:59:59+03:00'),
};
const NOON = new Date('2026-12-02T12:00:00+03:00');

function record(overrides: Partial<TributeRecord> = {}): TributeRecord {
  return {
    telegramUserId: 42,
    status: 'active',
    subscriptionId: 1001,
    activatedAt: '2025-01-20T10:00:00.000000Z',
    expireAt: '2027-02-10T10:00:00.000000Z',
    period: 'yearly',
    link: 'https://t.me/tribute/app?startapp=sOld',
    ...overrides,
  };
}

function telegramError(code: number, description: string): Error {
  return Object.assign(new Error(`ETELEGRAM: ${code} ${description}`), {
    code: 'ETELEGRAM',
    response: { body: { ok: false, error_code: code, description } },
  });
}

function setup(
  options: {
    records?: TributeRecord[] | null;
    member?: Partial<BotApi.ChatMember> | Error;
    store?: Partial<jest.Mocked<OldOfferStore>>;
    now?: Date;
    links?: OldOfferLinks;
  } = {}
) {
  const sendMessage = jest.fn().mockResolvedValue({ message_id: 1 });
  const member = options.member ?? { status: 'left' };
  const getChatMember =
    member instanceof Error
      ? jest.fn().mockRejectedValue(member)
      : jest.fn().mockResolvedValue(member);
  const records = options.records === undefined ? [] : options.records;
  const tribute = {
    subscribers: jest.fn(() =>
      records === null ? Promise.reject(new Error('down')) : Promise.resolve(records)
    ),
    recordsOf: jest.fn((userId: number) =>
      Promise.resolve(records === null ? null : records.filter((r) => r.telegramUserId === userId))
    ),
  };
  const store: jest.Mocked<OldOfferStore> = {
    wasMember: jest.fn().mockResolvedValue(false),
    rememberMember: jest.fn().mockResolvedValue(undefined),
    hasGrant: jest.fn().mockResolvedValue(false),
    saveGrant: jest.fn().mockResolvedValue(true),
    remindedFor: jest.fn().mockResolvedValue(null),
    markReminded: jest.fn().mockResolvedValue(undefined),
    logShown: jest.fn().mockResolvedValue(undefined),
    summary: jest.fn(),
    ...options.store,
  };
  const bot = { sendMessage, getChatMember } as unknown as TelegramBot;
  const service = new OldOfferService(
    bot,
    tribute,
    store,
    options.links ?? links,
    rules,
    { mainGroupId: MAIN_GROUP, reminderDays: 14 },
    () => options.now ?? NOON
  );
  return { service, sendMessage, getChatMember, tribute, store };
}

describe('OldOfferService /old', () => {
  it('gives a former member the price for olds with the button, and logs it', async () => {
    const { service, sendMessage, getChatMember, store } = setup({
      store: { wasMember: jest.fn().mockResolvedValue(true) },
    });
    await service.handle(42, 42);

    expect(getChatMember).toHaveBeenCalledWith(MAIN_GROUP, 42);
    const [chatId, text, options] = sendMessage.mock.calls[0];
    expect(chatId).toBe(42);
    expect(text).toContain('вижу, что ты уже покупал подписку на моё сообщество');
    expect(options.reply_markup.inline_keyboard).toEqual([
      [{ text: 'Забрать навсегда за 1799р', url: links.old }],
    ]);
    expect(store.logShown).toHaveBeenCalledWith(42, 'old', 1799, 'member');
  });

  it('records the free upgrade of a yearly subscriber', async () => {
    const yearly = record();
    const { service, sendMessage, store, getChatMember } = setup({ records: [yearly] });
    await service.handle(42, 42);

    expect(store.saveGrant).toHaveBeenCalledWith(yearly, 'old');
    expect(sendMessage.mock.calls[0][1]).toMatch(/^вижу, у тебя оплачена годовая/);
    expect(sendMessage.mock.calls[0][2].reply_markup).toBeUndefined();
    expect(store.logShown).toHaveBeenCalledWith(42, 'yearly', 0, null);
    expect(getChatMember).not.toHaveBeenCalled();
  });

  it('answers with an error, and checks nothing else, when Tribute is down', async () => {
    const { service, sendMessage, store, getChatMember } = setup({ records: null });
    await service.handle(42, 42);
    expect(sendMessage.mock.calls[0][1]).toBe(
      'не получилось проверить доступ\n\nпопробуй ещё раз через пару минут'
    );
    expect(store.logShown).toHaveBeenCalledWith(42, 'error', null, 'tribute');
    expect(getChatMember).not.toHaveBeenCalled();
  });

  it('answers with an error when Telegram cannot say whether the person is in the channel', async () => {
    const { service, sendMessage, store } = setup({
      member: new Error('socket hang up'),
      store: { wasMember: jest.fn().mockResolvedValue(true) },
    });
    await service.handle(42, 42);
    expect(sendMessage.mock.calls[0][1]).toMatch(/^не получилось проверить/);
    expect(store.logShown).toHaveBeenCalledWith(42, 'error', null, 'check');
  });

  it('treats "member not found" as not in the channel', async () => {
    const { service, store } = setup({
      member: telegramError(400, 'Bad Request: member not found'),
    });
    await service.handle(42, 42);
    expect(store.logShown).toHaveBeenCalledWith(42, 'not_found', 4900, null);
  });

  it('does not treat other Telegram errors as "not in the channel"', async () => {
    const { service, store } = setup({ member: telegramError(400, 'Bad Request: chat not found') });
    await service.handle(42, 42);
    expect(store.logShown).toHaveBeenCalledWith(42, 'error', null, 'check');
  });

  it('lets channel members know they are inside and remembers them', async () => {
    for (const member of [
      { status: 'member' },
      { status: 'creator' },
      { status: 'restricted', is_member: true },
    ] as Array<Partial<BotApi.ChatMember>>) {
      const { service, store, sendMessage } = setup({ member });
      await service.handle(42, 42);
      expect(sendMessage.mock.calls[0][1]).toMatch(/^ты уже в Montanium/);
      expect(store.rememberMember).toHaveBeenCalledWith(42, 'channel');
      expect(store.wasMember).not.toHaveBeenCalled();
    }
  });

  it('shows "inside" to a monthly subscriber until the loyal Tribute page exists', async () => {
    const monthly = record({ period: 'monthly', activatedAt: '2025-01-01T00:00:00Z' });
    const { service, store, sendMessage } = setup({
      records: [monthly],
      links: { ...links, loyal: '' },
    });
    await service.handle(42, 42);
    expect(sendMessage.mock.calls[0][1]).toMatch(/^ты уже в Montanium/);
    expect(store.logShown).toHaveBeenCalledWith(42, 'inside', null, 'no_link');
  });

  it('answers a double tap once', async () => {
    const { service, sendMessage } = setup();
    await Promise.all([service.handle(42, 42), service.handle(42, 42)]);
    expect(sendMessage).toHaveBeenCalledTimes(1);
    await service.handle(42, 42);
    expect(sendMessage).toHaveBeenCalledTimes(2);
  });

  it('still answers when the database log fails', async () => {
    const { service, sendMessage } = setup({
      store: { logShown: jest.fn().mockRejectedValue(new Error('db down')) },
    });
    await expect(service.handle(42, 42)).resolves.toBeUndefined();
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });
});

describe('OldOfferService forever grants and reminders', () => {
  const soon = (days: number, overrides: Partial<TributeRecord> = {}) =>
    record({
      expireAt: new Date(NOON.getTime() + days * 24 * 60 * 60 * 1000).toISOString(),
      ...overrides,
    });

  it('records every Montanium yearly and halfyearly subscriber once', async () => {
    const records = [
      record({ telegramUserId: 1 }),
      record({ telegramUserId: 2, period: 'halfyearly' }),
      record({ telegramUserId: 3, period: 'monthly' }),
      record({ telegramUserId: 4, subscriptionId: 999 }),
    ];
    const { service, store } = setup({ records });
    await expect(service.syncGrants(records)).resolves.toBe(2);
    expect(store.saveGrant.mock.calls.map(([r, source]) => [r.telegramUserId, source])).toEqual([
      [1, 'snapshot'],
      [2, 'snapshot'],
    ]);
  });

  it('reminds two weeks ahead of a renewal that is still on, once per renewal', async () => {
    const due = soon(10);
    const records = [
      due,
      soon(10, { telegramUserId: 2, status: 'pre_cancelled' }),
      soon(20, { telegramUserId: 3 }),
    ];
    const { service, sendMessage, store } = setup({ records });
    await expect(service.sendReminders(records)).resolves.toBe(1);

    const [chatId, text, options] = sendMessage.mock.calls[0];
    expect(chatId).toBe(42);
    expect(text).toMatch(/^напоминаю: 12 декабря у тебя продление годовой/);
    expect(options.reply_markup.inline_keyboard).toEqual([
      [{ text: 'Открыть подписку', url: due.link }],
    ]);
    expect(store.markReminded).toHaveBeenCalledWith(42, new Date(due.expireAt), 'sent');

    store.remindedFor.mockResolvedValue(new Date(due.expireAt));
    await expect(service.sendReminders(records)).resolves.toBe(0);
    expect(sendMessage).toHaveBeenCalledTimes(1);
  });

  it('does not write at night', async () => {
    const records = [soon(10)];
    const { service, sendMessage } = setup({
      records,
      now: new Date('2026-12-02T23:30:00+03:00'),
    });
    await expect(service.sendReminders(records)).resolves.toBe(0);
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it('gives up on people who blocked the bot, but retries other failures', async () => {
    const records = [soon(10)];
    const blocked = setup({ records });
    blocked.sendMessage.mockRejectedValue(
      telegramError(403, 'Forbidden: bot was blocked by the user')
    );
    await blocked.service.sendReminders(records);
    expect(blocked.store.markReminded).toHaveBeenCalledWith(42, expect.any(Date), 'blocked');

    const flaky = setup({ records });
    flaky.sendMessage.mockRejectedValue(new Error('socket hang up'));
    await flaky.service.sendReminders(records);
    expect(flaky.store.markReminded).not.toHaveBeenCalled();
  });

  it('runs both jobs from one Tribute answer and survives Tribute being down', async () => {
    const records = [soon(10)];
    const { service, store, sendMessage, tribute } = setup({ records });
    await service.runJobs();
    expect(tribute.subscribers).toHaveBeenCalledTimes(1);
    expect(store.saveGrant).toHaveBeenCalledTimes(1);
    expect(sendMessage).toHaveBeenCalledTimes(1);

    const down = setup({ records: null });
    await expect(down.service.runJobs()).resolves.toBeUndefined();
    expect(down.store.saveGrant).not.toHaveBeenCalled();
  });
});

describe('OldOfferService setup and summary', () => {
  const settings: OldOfferSettings = {
    apiKey: 'key',
    subscribersUrl: 'https://tribute.tg/api/v1/subscribers',
    montaniumLinks: 'https://t.me/tribute/app?startapp=sAb, https://t.me/tribute/app?startapp=sZz',
    oldUrl: 'https://t.me/tribute/app?startapp=sOLD',
    loyalUrl: '',
    loyalRecentUrl: '',
    publicUrl: 'https://t.me/tribute/app?startapp=sWi7',
    oldDeadline: rules.oldDeadline,
    foreverDeadline: rules.foreverDeadline,
    mainGroupId: MAIN_GROUP,
    reminderDays: 14,
  };
  const bot = {} as TelegramBot;
  const store = {} as OldOfferStore;

  it('is off without a key or with a link that is not a Tribute subscription', () => {
    expect(OldOfferService.fromSettings(bot, store, { ...settings, apiKey: '' })).toBeNull();
    expect(
      OldOfferService.fromSettings(bot, store, {
        ...settings,
        montaniumLinks: 'https://example.com',
      })
    ).toBeNull();
    expect(OldOfferService.fromSettings(bot, store, { ...settings, oldUrl: '' })).toBeNull();
  });

  it('counts the offer pages and the public page as Montanium', () => {
    expect(OldOfferService.fromSettings(bot, store, settings)?.montaniumSubscriptions).toBe(4);
    expect(
      OldOfferService.fromSettings(bot, store, {
        ...settings,
        loyalUrl: 'https://t.me/tribute/app?startapp=s2aaa',
      })?.montaniumSubscriptions
    ).toBe(5);
  });

  it('summarises who pressed /old, where they landed and who bought after their price', async () => {
    const offeredAt = new Date('2026-12-02T10:00:00Z');
    const { service } = setup({
      records: [
        record({
          telegramUserId: 1,
          subscriptionId: 1003,
          period: 'onetime',
          activatedAt: '2026-12-02T11:00:00Z',
        }),
        record({
          telegramUserId: 2,
          subscriptionId: 1003,
          period: 'onetime',
          activatedAt: '2026-12-01T11:00:00Z',
        }),
      ],
      store: {
        summary: jest.fn().mockResolvedValue({
          people: 4,
          presses: 6,
          lastCase: [
            { offerCase: 'old', people: 2 },
            { offerCase: 'inside', people: 1 },
            { offerCase: 'not_found', people: 1 },
          ],
          firstOffers: [
            { userId: 1, at: offeredAt },
            { userId: 2, at: offeredAt },
          ],
          grants: 18,
          reminders: 0,
        }),
      },
    });
    await expect(service.summaryText()).resolves.toBe(
      [
        '/old нажали 4 чел., всего нажатий 6',
        '',
        'в каком случае оказались (последний ответ):',
        'уже внутри: 1',
        'олд, 1799р: 2',
        'не нашёл: 1',
        '',
        'купили навсегда после своей цены: 1 из 2',
        '',
        'годовых с бесплатным навсегда: 18, напоминаний о продлении: 0',
      ].join('\n')
    );
  });
});

describe('portal plan', () => {
  it.each(['yearly', 'halfyearly', 'onetime'])(
    'honors %s forever without side effects',
    async (period) => {
      const { service, sendMessage, store } = setup({ records: [record({ period })] });
      expect(await service.portalPlan(42)).toEqual({ plan: 'onetime' });
      expect(sendMessage).not.toHaveBeenCalled();
      expect(store.saveGrant).not.toHaveBeenCalled();
    }
  );
  it('keeps manual grants, excludes unrelated products and selects the latest active expiry', async () => {
    const { service, store, tribute } = setup({
      records: [
        record({ subscriptionId: 99 }),
        record({ expireAt: '2026-01-01' }),
        record({ telegramUserId: 43 }),
        record({ period: 'monthly', expireAt: '2026-12-10' }),
        record({ period: 'quarterly', status: 'pre_cancelled' }),
      ],
    });
    expect(await service.portalPlan(42)).toEqual({
      plan: 'quarterly',
      expires: Date.parse(record().expireAt) / 1000,
      renewing: false,
    });
    expect(await service.portalPlan(44)).toEqual({ plan: 'none' });
    store.hasGrant.mockResolvedValue(true);
    tribute.recordsOf.mockClear();
    expect(await service.portalPlan(44)).toEqual({ plan: 'onetime' });
    expect(tribute.recordsOf).not.toHaveBeenCalled();
    expect(await setup({ records: null }).service.portalPlan(42)).toEqual({ plan: 'unknown' });
  });
});
