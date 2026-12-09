import {
  annualRecords,
  decide,
  monthsWord,
  moscowDay,
  offerable,
  OldFacts,
  OldOfferLinks,
  OldOfferRules,
  reminderText,
  render,
  TributeRecord,
  tributeSubscriptionId,
} from '../../services/OldOffer';

const OLD_SUBSCRIPTION = 1001; // monthly / halfyearly / yearly
const NEW_TARIFFS = 224075; // quarterly + onetime
const OTHER_PRODUCT = 999;

const rules: OldOfferRules = {
  montanium: new Set([OLD_SUBSCRIPTION, NEW_TARIFFS, 1002, 1003]),
  oldDeadline: new Date('2026-12-05T23:59:59+03:00'),
  foreverDeadline: new Date('2026-12-31T23:59:59+03:00'),
};

const links: OldOfferLinks = {
  old: 'https://t.me/tribute/app?startapp=sOLD',
  loyal: 'https://t.me/tribute/app?startapp=sLOYAL',
  loyalRecent: 'https://t.me/tribute/app?startapp=sRECENT',
  public: 'https://t.me/tribute/app?startapp=sWi7',
};

const NOW = new Date('2026-12-02T12:00:00+03:00');

function record(overrides: Partial<TributeRecord> = {}): TributeRecord {
  return {
    telegramUserId: 42,
    status: 'active',
    subscriptionId: OLD_SUBSCRIPTION,
    activatedAt: '2026-01-01T00:00:00.000000Z',
    expireAt: '2027-01-01T00:00:00.000000Z',
    period: 'monthly',
    link: 'https://t.me/tribute/app?startapp=sOld',
    ...overrides,
  };
}

function facts(records: TributeRecord[] | null, overrides: Partial<OldFacts> = {}): OldFacts {
  return {
    records,
    inChannel: jest.fn().mockResolvedValue(false),
    wasMember: jest.fn().mockResolvedValue(false),
    hasGrant: jest.fn().mockResolvedValue(false),
    ...overrides,
  };
}

function daysBefore(date: Date, days: number): string {
  return new Date(date.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
}

describe('tributeSubscriptionId', () => {
  it('reads the base62 id from Tribute links', () => {
    expect(tributeSubscriptionId('https://t.me/tribute/app?startapp=s10')).toBe(62);
    expect(tributeSubscriptionId('https://t.me/tribute/app?startapp=sWi7')).toBe(224075);
    expect(tributeSubscriptionId('https://t.me/tribute/app?startapp=sZz&x=1')).toBe(3817);
    expect(tributeSubscriptionId('https://t.me/tribute/app?startapp=sAb')).toBe(2243);
    expect(tributeSubscriptionId(' sAb ')).toBe(2243);
    expect(tributeSubscriptionId('1001')).toBe(1001);
  });

  it('rejects anything that is not a subscription link', () => {
    expect(tributeSubscriptionId('https://t.me/tribute/app?startapp=p10')).toBeNull();
    expect(tributeSubscriptionId('https://example.com')).toBeNull();
    expect(tributeSubscriptionId('')).toBeNull();
  });
});

describe('words and dates', () => {
  it('declines months', () => {
    const cases: Array<[number, string]> = [
      [1, 'месяц'],
      [21, 'месяц'],
      [2, 'месяца'],
      [3, 'месяца'],
      [4, 'месяца'],
      [22, 'месяца'],
      [24, 'месяца'],
      [5, 'месяцев'],
      [11, 'месяцев'],
      [12, 'месяцев'],
      [14, 'месяцев'],
      [20, 'месяцев'],
      [25, 'месяцев'],
      [111, 'месяцев'],
    ];
    for (const [count, word] of cases)
      expect(`${count} ${monthsWord(count)}`).toBe(`${count} ${word}`);
  });

  it('formats days in Moscow time', () => {
    expect(moscowDay(new Date('2026-12-05T20:59:59Z'))).toBe('5 декабря');
    expect(moscowDay(new Date('2026-12-05T21:00:00Z'))).toBe('6 декабря');
    expect(moscowDay(new Date('2027-02-10T10:00:00Z'))).toBe('10 февраля');
  });
});

describe('decide', () => {
  it('reports an error when Tribute did not answer', async () => {
    const f = facts(null);
    await expect(decide(f, rules, NOW)).resolves.toEqual({ case: 'error', detail: 'tribute' });
    expect(f.inChannel).not.toHaveBeenCalled();
  });

  it('sees a Montanium one-time purchase as forever, with a reminder about a live monthly', async () => {
    const onetime = record({
      subscriptionId: NEW_TARIFFS,
      period: 'onetime',
      status: 'pre_cancelled',
    });
    await expect(decide(facts([onetime, record()]), rules, NOW)).resolves.toMatchObject({
      case: 'forever',
      activeMonthly: true,
    });
    await expect(
      decide(facts([onetime, record({ status: 'pre_cancelled' })]), rules, NOW)
    ).resolves.toMatchObject({ case: 'forever', activeMonthly: false });
  });

  it('upgrades yearly and halfyearly subscribers for free, yearly first', async () => {
    const yearly = record({ period: 'yearly' });
    const halfyearly = record({ period: 'halfyearly', expireAt: '2027-06-01T00:00:00Z' });
    await expect(decide(facts([halfyearly, yearly]), rules, NOW)).resolves.toEqual({
      case: 'yearly',
      period: 'yearly',
      grant: yearly,
    });
    await expect(decide(facts([halfyearly]), rules, NOW)).resolves.toMatchObject({
      case: 'yearly',
      period: 'halfyearly',
    });
  });

  it('offers nothing to quarterly subscribers', async () => {
    const quarterly = record({ subscriptionId: NEW_TARIFFS, period: 'quarterly' });
    await expect(decide(facts([quarterly, record()]), rules, NOW)).resolves.toEqual({
      case: 'inside',
      detail: 'quarterly',
    });
  });

  it('prices the monthly offer by tenure from the earliest monthly start', async () => {
    const at = (days: number) => record({ activatedAt: daysBefore(NOW, days) });
    await expect(decide(facts([at(89)]), rules, NOW)).resolves.toEqual({ case: 'monthly_recent' });
    await expect(decide(facts([at(90)]), rules, NOW)).resolves.toEqual({
      case: 'monthly_long',
      months: 3,
    });
    await expect(decide(facts([at(10), at(400)]), rules, NOW)).resolves.toEqual({
      case: 'monthly_long',
      months: 13,
    });
    const january = new Date('2027-01-01T00:00:00+03:00');
    await expect(decide(facts([at(400)]), rules, january)).resolves.toEqual({
      case: 'monthly_ended',
    });
  });

  it('keeps forever for a yearly upgrade that Tribute no longer lists', async () => {
    const f = facts([], { hasGrant: jest.fn().mockResolvedValue(true) });
    await expect(decide(f, rules, NOW)).resolves.toEqual({ case: 'forever', detail: 'grant' });
    expect(f.inChannel).not.toHaveBeenCalled();
  });

  it('lets channel members without a Montanium record in, without asking the database', async () => {
    const f = facts([record({ subscriptionId: OTHER_PRODUCT, period: 'onetime' })], {
      inChannel: jest.fn().mockResolvedValue(true),
    });
    await expect(decide(f, rules, NOW)).resolves.toEqual({ case: 'inside', detail: 'channel' });
    expect(f.wasMember).not.toHaveBeenCalled();
  });

  it('offers the price for olds to former members and to buyers of other products', async () => {
    const member = facts([], { wasMember: jest.fn().mockResolvedValue(true) });
    await expect(decide(member, rules, NOW)).resolves.toEqual({ case: 'old', detail: 'member' });

    const buyer = facts([record({ subscriptionId: OTHER_PRODUCT, period: 'yearly' })]);
    await expect(decide(buyer, rules, NOW)).resolves.toEqual({ case: 'old', detail: 'purchase' });

    const both = facts([record({ subscriptionId: OTHER_PRODUCT, period: 'onetime' })], {
      wasMember: jest.fn().mockResolvedValue(true),
    });
    await expect(decide(both, rules, NOW)).resolves.toEqual({ case: 'old', detail: 'member' });

    const after = new Date('2026-12-06T00:00:00+03:00');
    await expect(
      decide(facts([], { wasMember: jest.fn().mockResolvedValue(true) }), rules, after)
    ).resolves.toEqual({ case: 'old_ended', detail: 'member' });
    const lastMinute = new Date('2026-12-05T23:59:00+03:00');
    await expect(
      decide(facts([], { wasMember: jest.fn().mockResolvedValue(true) }), rules, lastMinute)
    ).resolves.toMatchObject({ case: 'old' });
  });

  it('does not find people with no history', async () => {
    await expect(decide(facts([]), rules, NOW)).resolves.toEqual({ case: 'not_found' });
  });

  it('ignores records whose access already ended', async () => {
    const ended = record({ period: 'yearly', expireAt: daysBefore(NOW, 1) });
    await expect(decide(facts([ended]), rules, NOW)).resolves.toEqual({ case: 'not_found' });
  });

  it('fails when Telegram cannot tell whether the person is in the channel', async () => {
    const f = facts([], { inChannel: jest.fn().mockRejectedValue(new Error('timeout')) });
    await expect(decide(f, rules, NOW)).rejects.toThrow('timeout');
  });
});

describe('offerable', () => {
  it('shows "inside" for a monthly offer whose Tribute page does not exist yet', () => {
    const noLinks = { ...links, loyal: '', loyalRecent: '' };
    expect(offerable({ case: 'monthly_long', months: 5 }, noLinks)).toEqual({
      case: 'inside',
      detail: 'no_link',
    });
    expect(offerable({ case: 'monthly_recent' }, noLinks)).toEqual({
      case: 'inside',
      detail: 'no_link',
    });
    expect(offerable({ case: 'monthly_long', months: 5 }, links)).toEqual({
      case: 'monthly_long',
      months: 5,
    });
  });
});

describe('render', () => {
  it('writes the offer for olds word for word', () => {
    const message = render({ case: 'old', detail: 'member' }, links, rules, NOW);
    expect(message.text).toBe(
      'бро, привет\n\n' +
        'вижу, что ты уже покупал подписку на моё сообщество\n\n' +
        'рад, что ты был со мной))\n\n' +
        'сейчас у Montanium жёсткий камбэк: весь декабрь адвент, первый модуль курса Python с нуля уже открыт, дальше новый урок почти каждый день\n\n' +
        'плюс стримы два раза в неделю, чат и камбэк дискорда\n\n' +
        'впереди много интересного, и я хочу, чтобы ты снова был со мной\n\n' +
        'поэтому специально для тебя: Montanium навсегда за 1799р вместо 4900р\n\n' +
        'платишь один раз, и доступ остаётся навсегда, без продлений\n\n' +
        'такой цены больше не будет никогда, реально\n\n' +
        'действует до 5 декабря включительно'
    );
    expect(message.button).toEqual({ text: 'Забрать навсегда за 1799р', url: links.old });
    expect(message.price).toBe(1799);

    const buyer = render({ case: 'old', detail: 'purchase' }, links, rules, NOW);
    expect(buyer.text.split('\n\n')[1]).toBe('вижу, что ты уже что-то у меня покупал');
  });

  it('points olds to the public page after their deadline, without forever after the year ends', () => {
    const december = render({ case: 'old_ended' }, links, rules, new Date('2026-12-10T12:00:00Z'));
    expect(december.text).toBe(
      'оффер для олдов закончился 5 декабря(\n\n' +
        'но зайти можно и сейчас: 3 месяца за 2290р или навсегда за 4900р до 31 декабря. с 1 января навсегда будет стоить 9900р'
    );
    expect(december.button).toEqual({ text: 'Зайти в Montanium', url: links.public });
    expect(december.price).toBe(4900);

    const january = render(
      { case: 'old_ended' },
      links,
      rules,
      new Date('2027-01-01T00:00:00+03:00')
    );
    expect(january.text).toBe('с 1 января Montanium навсегда стоит 9900р');
    expect(january.button).toBeUndefined();
    expect(january.price).toBeNull();
  });

  it('writes the monthly offers', () => {
    const long = render({ case: 'monthly_long', months: 22 }, links, rules, NOW);
    expect(long.text).toBe(
      'йоу, вижу, ты со мной уже 22 месяца, это уважение))\n\n' +
        'чем дольше ты со мной, тем дешевле навсегда, и для тебя это 1799р вместо 4900р\n\n' +
        'платишь один раз, и доступ остаётся навсегда, без продлений\n\n' +
        'после оплаты отключи месячную в Tribute, чтобы она больше не списывалась\n\n' +
        'действует до 31 декабря'
    );
    expect(long.button).toEqual({ text: 'Навсегда за 1799р', url: links.loyal });

    const recent = render({ case: 'monthly_recent' }, links, rules, NOW);
    expect(recent.text.split('\n\n')[0]).toBe('йоу, рад, что ты со мной))');
    expect(recent.text.split('\n\n')[1]).toBe(
      'чем дольше ты со мной, тем дешевле навсегда, и для тебя это 3990р вместо 4900р'
    );
    expect(recent.button).toEqual({ text: 'Навсегда за 3990р', url: links.loyalRecent });
    expect(recent.price).toBe(3990);

    const ended = render({ case: 'monthly_ended' }, links, rules, NOW);
    expect(ended.text).toBe(
      'с 1 января Montanium навсегда будет стоить 9900р\n\nтвоя месячная остаётся на тех же условиях в Tribute, пока ты её не отменишь'
    );
    expect(ended.button).toBeUndefined();
  });

  it('writes the free upgrade, forever, inside, not found and error answers', () => {
    expect(render({ case: 'yearly', period: 'yearly' }, links, rules, NOW)).toEqual({
      text:
        'йоу, вижу, у тебя оплачена годовая, огромное уважение))\n\n' +
        'для тебя апгрейд бесплатно: доступ к Montanium теперь навсегда, ничего платить не нужно\n\n' +
        'до конца оплаченного срока всё работает как обычно, а перед продлением я напомню его отключить',
      price: 0,
    });
    expect(render({ case: 'yearly', period: 'halfyearly' }, links, rules, NOW).text).toMatch(
      /^йоу, вижу, у тебя оплачена полугодовая,/
    );
    expect(render({ case: 'forever' }, links, rules, NOW).text).toBe(
      'у тебя уже навсегда, красавчик))\n\nвсё открыто, докупать ничего не нужно'
    );
    expect(render({ case: 'forever', activeMonthly: true }, links, rules, NOW).text).toBe(
      'у тебя уже навсегда, красавчик))\n\nвсё открыто, докупать ничего не нужно\n\n' +
        'у тебя ещё висит месячная, отключи её в Tribute, чтобы не списывалась'
    );
    expect(render({ case: 'inside' }, links, rules, NOW).text).toBe(
      'ты уже внутри, у тебя всё открыто))\n\nдокупать ничего не нужно, enjoy'
    );
    const notFound = render({ case: 'not_found' }, links, rules, NOW);
    expect(notFound.text).toBe(
      'этот оффер для тех, кто уже был со мной, а тебя я среди них не нашёл(\n\n' +
        'но заходи и так: 3 месяца за 2290р или навсегда за 4900р до 31 декабря. с 1 января навсегда будет стоить 9900р'
    );
    expect(notFound.button).toEqual({ text: 'Зайти в Montanium', url: links.public });
    expect(render({ case: 'not_found' }, links, rules, new Date('2027-01-02T00:00:00Z')).text).toBe(
      'с 1 января Montanium навсегда стоит 9900р'
    );
    expect(render({ case: 'error' }, links, rules, NOW)).toEqual({
      text: 'не получилось проверить твою подписку, попробуй через пару минут',
      price: null,
    });
  });

  it('writes the renewal reminder', () => {
    expect(reminderText('yearly', new Date('2027-02-10T09:00:00Z'))).toBe(
      'йоу, напоминаю: 10 февраля у тебя продление годовой\n\n' +
        'доступ у тебя и так навсегда, так что продление можно отключить'
    );
    expect(reminderText('halfyearly', new Date('2027-03-03T09:00:00Z'))).toMatch(
      /продление полугодовой/
    );
  });
});

describe('annualRecords', () => {
  it('keeps one Montanium yearly or halfyearly record per person, the longest', () => {
    const early = record({ period: 'yearly', expireAt: '2027-02-10T00:00:00Z' });
    const late = record({ period: 'halfyearly', expireAt: '2027-03-03T00:00:00Z' });
    const other = record({ telegramUserId: 7, period: 'yearly', subscriptionId: OTHER_PRODUCT });
    const monthly = record({ telegramUserId: 8 });
    expect(annualRecords([early, late, other, monthly], rules.montanium)).toEqual([late]);
  });
});
