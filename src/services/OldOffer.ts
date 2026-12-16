/**
 * /old: a personal "forever" price for Montanium, based on the person's Tribute history.
 *
 * This file is pure logic (no network, no database): which case a person is in,
 * and the message for that case. OldOfferService does the Telegram, Tribute and
 * database side.
 */

import { copyStore } from './DynamicCopyStore';
import { januaryForeverPrice, januaryOfferText, offerEnd } from './MontaniumCopy';

/** One row of Tribute GET /api/v1/subscribers: access that is still valid. */
export interface TributeRecord {
  telegramUserId: number;
  /** active | pre_cancelled | cancelled */
  status: string;
  subscriptionId: number;
  activatedAt: string;
  expireAt: string;
  /** trial | onetime | weekly | monthly | quarterly | halfyearly | yearly */
  period: string;
  /** The subscription's page in Tribute */
  link: string;
}

export type OldCase =
  | 'error'
  | 'forever'
  | 'yearly'
  | 'inside'
  | 'monthly_long'
  | 'monthly_recent'
  | 'monthly_ended'
  | 'old'
  | 'old_ended'
  | 'not_found';

export interface OldDecision {
  case: OldCase;
  /** Why: quarterly / channel / grant / member / purchase / tribute / check / no_link */
  detail?: string;
  /** yearly | halfyearly, for the free upgrade */
  period?: string;
  /** Whole months with Montanium, for monthly_long */
  months?: number;
  /** A Montanium monthly that still renews, for "forever" */
  activeMonthly?: boolean;
  /** The yearly or halfyearly record to keep in forever_grants */
  grant?: TributeRecord;
}

export interface OldOfferLinks {
  /** "навсегда для олдов", 1 799 ₽ */
  old: string;
  /** "навсегда для своих", 1 799 ₽: monthly for 90 days or more; empty until it exists */
  loyal: string;
  /** "навсегда для своих", 3 990 ₽: monthly for less than 90 days; empty until it exists */
  loyalRecent: string;
  /** The public Montanium page */
  public: string;
}

export interface OldOfferRules {
  /** Tribute subscription ids that give Montanium access */
  montanium: ReadonlySet<number>;
  /** Last moment of the offer for olds */
  oldDeadline: Date;
  /** Last moment of every "forever" offer, the public one included */
  foreverDeadline: Date;
}

/** Lookups are lazy: most people never need the Telegram or database check. */
export interface OldFacts {
  /** null when Tribute did not answer */
  records: TributeRecord[] | null;
  /** Throws when Telegram cannot tell */
  inChannel: () => Promise<boolean>;
  /** The bot saw the person in Montanium before */
  wasMember: () => Promise<boolean>;
  /** The person already has a free forever upgrade */
  hasGrant: () => Promise<boolean>;
}

export interface OldMessage {
  text: string;
  button?: { text: string; url: string };
  /** The forever price shown, for the log: 0 is the free upgrade, null is no price */
  price: number | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** Moscow has no daylight saving time */
const MSK_OFFSET_MS = 3 * 60 * 60 * 1000;
export const LONG_TENURE_DAYS = 90;

export const PRICE = {
  old: 1799,
  loyal: 1799,
  loyalRecent: 3990,
  publicForever: 4900,
};

const ANNUAL = ['yearly', 'halfyearly'];

const BASE62 = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';

/**
 * Subscription id from a Tribute link (…?startapp=s<id in base62>),
 * a bare "s<base62>" code, or a plain number. Null for anything else.
 */
export function tributeSubscriptionId(value: string): number | null {
  const text = value.trim();
  if (/^\d+$/.test(text)) return Number(text);
  const code = text.includes('startapp=') ? text.split('startapp=')[1].split(/[&#]/)[0] : text;
  if (!/^s[0-9a-zA-Z]{1,8}$/.test(code)) return null;
  let id = 0;
  for (const char of code.slice(1)) id = id * 62 + BASE62.indexOf(char);
  return id;
}

/** 1 месяц, 2 месяца, 5 месяцев, 11 месяцев, 21 месяц, 22 месяца */
export function monthsWord(count: number): string {
  const lastTwo = count % 100;
  const last = count % 10;
  if (last === 1 && lastTwo !== 11) return 'месяц';
  if (last >= 2 && last <= 4 && (lastTwo < 12 || lastTwo > 14)) return 'месяца';
  return 'месяцев';
}

const MONTHS = [
  'января',
  'февраля',
  'марта',
  'апреля',
  'мая',
  'июня',
  'июля',
  'августа',
  'сентября',
  'октября',
  'ноября',
  'декабря',
];

/** "5 декабря", Moscow time */
export function moscowDay(date: Date): string {
  const moscow = new Date(date.getTime() + MSK_OFFSET_MS);
  return `${moscow.getUTCDate()} ${MONTHS[moscow.getUTCMonth()]}`;
}

/** Hour of day in Moscow, 0-23 */
export function moscowHour(date: Date): number {
  return new Date(date.getTime() + MSK_OFFSET_MS).getUTCHours();
}

function time(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : NaN;
}

function stillValid(record: TributeRecord, now: Date): boolean {
  const expireAt = time(record.expireAt);
  return Number.isNaN(expireAt) || expireAt > now.getTime();
}

/** The record that runs longest; ties keep the first. */
export function latest(records: TributeRecord[]): TributeRecord | undefined {
  let best: TributeRecord | undefined;
  for (const record of records) {
    if (!best || time(record.expireAt) > time(best.expireAt)) best = record;
  }
  return best;
}

/** Montanium yearly and halfyearly records, one per person (the one that runs longest). */
export function annualRecords(
  records: TributeRecord[],
  montanium: ReadonlySet<number>
): TributeRecord[] {
  const byPerson = new Map<number, TributeRecord[]>();
  for (const record of records) {
    if (!montanium.has(record.subscriptionId) || !ANNUAL.includes(record.period)) continue;
    const list = byPerson.get(record.telegramUserId) ?? [];
    list.push(record);
    byPerson.set(record.telegramUserId, list);
  }
  return [...byPerson.values()].map((list) => latest(list)!);
}

/** The case for a person. The first matching rule wins. */
export async function decide(
  facts: OldFacts,
  rules: OldOfferRules,
  now: Date
): Promise<OldDecision> {
  if (facts.records === null) return { case: 'error', detail: 'tribute' };

  const live = facts.records.filter((record) => stillValid(record, now));
  const mine = live.filter((record) => rules.montanium.has(record.subscriptionId));

  if (mine.some((record) => record.period === 'onetime')) {
    return {
      case: 'forever',
      detail: 'onetime',
      activeMonthly: mine.some(
        (record) => record.period === 'monthly' && record.status === 'active'
      ),
    };
  }

  const annual =
    latest(mine.filter((record) => record.period === 'yearly')) ??
    latest(mine.filter((record) => record.period === 'halfyearly'));
  if (annual) return { case: 'yearly', period: annual.period, grant: annual };

  if (mine.some((record) => record.period === 'quarterly')) {
    return { case: 'inside', detail: 'quarterly' };
  }

  const monthly = mine.filter((record) => record.period === 'monthly');
  if (monthly.length > 0) {
    if (foreverClosed(rules, now)) return { case: 'monthly_ended' };
    const starts = monthly.map((record) => time(record.activatedAt)).filter((t) => !isNaN(t));
    const days = starts.length > 0 ? Math.floor((now.getTime() - Math.min(...starts)) / DAY_MS) : 0;
    if (days >= LONG_TENURE_DAYS) return { case: 'monthly_long', months: Math.floor(days / 30) };
    return { case: 'monthly_recent' };
  }

  // Not in Tribute any more, but the yearly upgrade made them forever members.
  if (await facts.hasGrant()) return { case: 'forever', detail: 'grant' };

  if (await facts.inChannel()) return { case: 'inside', detail: 'channel' };

  const member = await facts.wasMember();
  if (member || live.length > 0) {
    const detail = member ? 'member' : 'purchase';
    return { case: now > rules.oldDeadline || foreverClosed(rules, now) ? 'old_ended' : 'old', detail };
  }

  return { case: 'not_found' };
}

/**
 * A monthly offer needs its Tribute position. Until it exists the person, who
 * pays monthly and so is inside, gets "Уже внутри" instead of a dead button.
 */
export function offerable(decision: OldDecision, links: OldOfferLinks): OldDecision {
  if (decision.case === 'monthly_long' && !links.loyal) {
    return { case: 'inside', detail: 'no_link' };
  }
  if (decision.case === 'monthly_recent' && !links.loyalRecent) {
    return { case: 'inside', detail: 'no_link' };
  }
  return decision;
}

function rub(amount: number): string {
  return `${amount}р`;
}

function activeOldOffer() {
  return copyStore.common().old_offer;
}

function foreverClosed(rules: OldOfferRules, now: Date): boolean {
  return now.getTime() >= offerEnd() || now > rules.foreverDeadline;
}

function publicPrices(rules: OldOfferRules): { text: string; price: number } {
  const prices = activeOldOffer().prices;
  return {
    text: `3 месяца за 2290р или навсегда за ${rub(prices.publicForever)} до ${moscowDay(rules.foreverDeadline)}. с 1 января навсегда будет стоить ${januaryForeverPrice()}`,
    price: prices.publicForever,
  };
}

export function render(
  decision: OldDecision,
  links: OldOfferLinks,
  rules: OldOfferRules,
  now: Date
): OldMessage {
  const cfg = activeOldOffer();
  const prices = cfg.prices;
  switch (decision.case) {
    case 'old': {
      const history =
        decision.detail === 'member'
          ? 'вижу, что ты уже покупал подписку на моё сообщество'
          : 'вижу, что ты уже что-то у меня покупал';
      return {
        text: [
          'бро, привет',
          history,
          'рад, что ты был со мной))',
          'сейчас у Montanium жёсткий камбэк: весь декабрь адвент, первый модуль курса Python с нуля уже открыт, дальше новый урок почти каждый день',
          'плюс стримы два раза в неделю, чат и камбэк дискорда',
          'впереди много интересного, и я хочу, чтобы ты снова был со мной',
          `поэтому специально для тебя: Montanium навсегда за ${rub(prices.old)} вместо ${rub(prices.publicForever)}`,
          'платишь один раз, и доступ остаётся навсегда, без продлений',
          'такой цены больше не будет никогда, реально',
          `действует до ${moscowDay(rules.oldDeadline)} включительно`,
        ].join('\n\n'),
        button: {
          text: cfg.old_button_template.replace('{{price}}', rub(prices.old)),
          url: links.old,
        },
        price: prices.old,
      };
    }
    case 'old_ended': {
      if (foreverClosed(rules, now)) return { text: januaryOfferText(now.getTime()), price: null };
      const pub = publicPrices(rules);
      return {
        text: `оффер для олдов закончился ${moscowDay(rules.oldDeadline)}(\n\nно зайти можно и сейчас: ${pub.text}`,
        button: { text: cfg.join_button, url: links.public },
        price: pub.price,
      };
    }
    case 'monthly_long': {
      const months = decision.months ?? 3;
      return {
        text: [
          `йоу, вижу, ты со мной уже ${months} ${monthsWord(months)}, это уважение))`,
          `чем дольше ты со мной, тем дешевле навсегда, и для тебя это ${rub(prices.loyal)} вместо ${rub(prices.publicForever)}`,
          'платишь один раз, и доступ остаётся навсегда, без продлений',
          'после оплаты отключи месячную в Tribute, чтобы она больше не списывалась',
          `действует до ${moscowDay(rules.foreverDeadline)}`,
        ].join('\n\n'),
        button: {
          text: cfg.loyal_button_template.replace('{{price}}', rub(prices.loyal)),
          url: links.loyal,
        },
        price: prices.loyal,
      };
    }
    case 'monthly_recent':
      return {
        text: [
          'йоу, рад, что ты со мной))',
          `чем дольше ты со мной, тем дешевле навсегда, и для тебя это ${rub(prices.loyalRecent)} вместо ${rub(prices.publicForever)}`,
          'платишь один раз, и доступ остаётся навсегда, без продлений',
          'после оплаты отключи месячную в Tribute, чтобы она больше не списывалась',
          `действует до ${moscowDay(rules.foreverDeadline)}`,
        ].join('\n\n'),
        button: {
          text: cfg.loyal_button_template.replace('{{price}}', rub(prices.loyalRecent)),
          url: links.loyalRecent,
        },
        price: prices.loyalRecent,
      };
    case 'monthly_ended':
      return {
        text: `${januaryOfferText(now.getTime())}\n\nтвоя месячная остаётся на тех же условиях в Tribute, пока ты её не отменишь`,
        price: null,
      };
    case 'yearly': {
      const kind = decision.period === 'halfyearly' ? 'полугодовая' : 'годовая';
      return {
        text: [
          `йоу, вижу, у тебя оплачена ${kind}, огромное уважение))`,
          'для тебя апгрейд бесплатно: доступ к Montanium теперь навсегда, ничего платить не нужно',
          'до конца оплаченного срока всё работает как обычно, а перед продлением я напомню его отключить',
        ].join('\n\n'),
        price: 0,
      };
    }
    case 'forever': {
      const lines = ['у тебя уже навсегда, красавчик))', 'всё открыто, докупать ничего не нужно'];
      if (decision.activeMonthly) {
        lines.push('у тебя ещё висит месячная, отключи её в Tribute, чтобы не списывалась');
      }
      return { text: lines.join('\n\n'), price: null };
    }
    case 'inside':
      return {
        text: cfg.inside_text,
        price: null,
      };
    case 'not_found': {
      if (foreverClosed(rules, now)) return { text: januaryOfferText(now.getTime()), price: null };
      const pub = publicPrices(rules);
      return {
        text: `этот оффер для тех, кто уже был со мной, а тебя я среди них не нашёл(\n\nно заходи и так: ${pub.text}`,
        button: { text: cfg.join_button, url: links.public },
        price: pub.price,
      };
    }
    case 'error':
      return {
        text: cfg.error_text,
        price: null,
      };
  }
}

export const REMINDER_BUTTON = 'Открыть подписку';

export function reminderButtonText(): string {
  return activeOldOffer().reminder_button || REMINDER_BUTTON;
}

/** Sent before a yearly or halfyearly renewal: access is forever now. */
export function reminderText(period: string, expireAt: Date): string {
  const kind = period === 'halfyearly' ? 'полугодовой' : 'годовой';
  return `йоу, напоминаю: ${moscowDay(expireAt)} у тебя продление ${kind}\n\nдоступ у тебя и так навсегда, так что продление можно отключить`;
}

/** Labels for the admin summary, in the order of the rules */
export const CASE_LABELS: Array<[OldCase, string]> = [
  ['forever', 'уже навсегда'],
  ['yearly', 'годовая, бесплатный апгрейд'],
  ['inside', 'уже внутри'],
  ['monthly_long', 'месячная давно, 1799р'],
  ['monthly_recent', 'месячная недавно, 3990р'],
  ['monthly_ended', 'месячная, оффер закончился'],
  ['old', 'олд, 1799р'],
  ['old_ended', 'олд, оффер закончился'],
  ['not_found', 'не нашёл'],
  ['error', 'ошибка'],
];

/** Cases that show a personal forever price */
export const OFFER_CASES: OldCase[] = ['old', 'monthly_long', 'monthly_recent'];
