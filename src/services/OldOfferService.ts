import TelegramBot from 'node-telegram-bot-api';
import { log } from '../utils/logger';
import type { OldOfferStore, OldOfferSummary } from '../repositories/OldOfferRepository';
import {
  annualRecords,
  CASE_LABELS,
  decide,
  moscowHour,
  offerable,
  OldDecision,
  OldOfferLinks,
  OldOfferRules,
  reminderButtonText,
  reminderText,
  render,
  TributeRecord,
  tributeSubscriptionId,
} from './OldOffer';
import { TributeApi } from './TributeApi';

/**
 * /old (and the deep link ?start=old): the person's personal "forever" price for
 * Montanium, from their Tribute history, with a button to the right Tribute page.
 *
 * Also keeps the free forever upgrade of yearly and halfyearly subscribers: an
 * hourly job records them in forever_grants and, before a renewal that is still
 * on, reminds them that it can be switched off.
 */
export interface OldOfferSettings {
  apiKey: string;
  subscribersUrl: string;
  /** Comma-separated Tribute links (or ids) that give Montanium access */
  montaniumLinks: string;
  oldUrl: string;
  loyalUrl: string;
  loyalRecentUrl: string;
  publicUrl: string;
  oldDeadline: Date;
  foreverDeadline: Date;
  mainGroupId: string;
  reminderDays: number;
}

type OfferBot = Pick<TelegramBot, 'sendMessage' | 'getChatMember'>;
type Subscribers = Pick<TributeApi, 'subscribers' | 'recordsOf'>;

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** Renewal reminders go out between these hours, Moscow time */
const REMINDER_HOURS = { from: 10, to: 21 };

export class OldOfferService {
  private readonly busy = new Set<number>();
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly bot: OfferBot,
    private readonly tribute: Subscribers,
    private readonly store: OldOfferStore,
    private readonly links: OldOfferLinks,
    private readonly rules: OldOfferRules,
    private readonly options: { mainGroupId: string; reminderDays: number },
    private readonly now: () => Date = () => new Date()
  ) {}

  /** Null (feature off) without a Tribute key or with links that are not Tribute pages. */
  static fromSettings(
    bot: OfferBot,
    store: OldOfferStore,
    settings: OldOfferSettings
  ): OldOfferService | null {
    if (!settings.apiKey) return null;
    if (!settings.oldUrl || !settings.publicUrl) {
      log.error('Old offer disabled: OLD_OFFER_URL or SUBSCRIPTION_URL is empty');
      return null;
    }
    const montanium = new Set<number>();
    const values = [
      ...settings.montaniumLinks.split(','),
      settings.oldUrl,
      settings.loyalUrl,
      settings.loyalRecentUrl,
      settings.publicUrl,
    ];
    for (const value of values) {
      if (!value.trim()) continue;
      const id = tributeSubscriptionId(value);
      if (id === null) {
        log.error('Old offer disabled: a Montanium link is not a Tribute subscription link');
        return null;
      }
      montanium.add(id);
    }
    return new OldOfferService(
      bot,
      new TributeApi({ url: settings.subscribersUrl, apiKey: settings.apiKey }),
      store,
      {
        old: settings.oldUrl,
        loyal: settings.loyalUrl,
        loyalRecent: settings.loyalRecentUrl,
        public: settings.publicUrl,
      },
      {
        montanium,
        oldDeadline: settings.oldDeadline,
        foreverDeadline: settings.foreverDeadline,
      },
      { mainGroupId: settings.mainGroupId, reminderDays: settings.reminderDays }
    );
  }

  get montaniumSubscriptions(): number {
    return this.rules.montanium.size;
  }

  /** Read-only. Never trigger an offer, a charge, a message or an upgrade on a page view. */
  async portalPlan(uid: number) {
    if (await this.store.hasGrant(uid)) return { plan: 'onetime' };
    const rows = await this.tribute.recordsOf(uid);
    if (!rows) return { plan: 'unknown' };
    const now = this.now().getTime();
    const active = rows.filter(
      (r) =>
        r.telegramUserId === uid &&
        this.rules.montanium.has(r.subscriptionId) &&
        ((!r.expireAt && r.period === 'onetime') || Date.parse(r.expireAt) > now)
    );
    // The annual upgrade is also valid before the hourly grant snapshot runs.
    if (active.some((r) => ['onetime', 'yearly', 'halfyearly'].includes(r.period))) {
      return { plan: 'onetime' };
    }
    const current = active.sort((a, b) => Date.parse(b.expireAt) - Date.parse(a.expireAt))[0];
    if (!current) return { plan: 'none' };
    if (!['trial', 'weekly', 'monthly', 'quarterly'].includes(current.period)) {
      return { plan: 'unknown' };
    }
    return {
      plan: current.period,
      expires: Math.floor(Date.parse(current.expireAt) / 1000),
      renewing: current.status === 'active',
    };
  }

  /** Answers /old. A second tap while the first is being checked is ignored. */
  async handle(chatId: number, userId: number): Promise<void> {
    if (this.busy.has(userId)) return;
    this.busy.add(userId);
    try {
      const now = this.now();
      const decision = await this.decideFor(userId, now);
      const message = render(decision, this.links, this.rules, now);
      await this.bot.sendMessage(chatId, message.text, {
        link_preview_options: { is_disabled: true },
        ...(message.button ? { reply_markup: { inline_keyboard: [[message.button]] } } : {}),
      });
      log.info('Old offer shown', {
        userId,
        case: decision.case,
        detail: decision.detail,
        price: message.price,
      });
      await this.quietly('log an /old answer', () =>
        this.store.logShown(userId, decision.case, message.price, decision.detail ?? null)
      );
    } finally {
      this.busy.delete(userId);
    }
  }

  /** The bot saw the person in Montanium (e.g. an approved join request). */
  async rememberMember(userId: number, source: string): Promise<void> {
    await this.quietly('remember a Montanium member', () =>
      this.store.rememberMember(userId, source)
    );
  }

  /** Runs the jobs now and then every hour. */
  start(): void {
    const run = () => void this.runJobs();
    run();
    this.timer = setInterval(run, HOUR_MS);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async runJobs(): Promise<void> {
    let records: TributeRecord[];
    try {
      records = await this.tribute.subscribers();
    } catch {
      return; // TributeApi logged it; the next run retries
    }
    await this.quietly('sync forever grants', () => this.syncGrants(records));
    await this.quietly('send renewal reminders', () => this.sendReminders(records));
  }

  /** Every Montanium yearly or halfyearly subscriber gets forever access, /old or not. */
  async syncGrants(records: TributeRecord[]): Promise<number> {
    let added = 0;
    for (const record of annualRecords(records, this.rules.montanium)) {
      if (await this.store.saveGrant(record, 'snapshot')) added++;
    }
    if (added > 0) log.info('Forever grants added', { added });
    return added;
  }

  /** Before a renewal that is still on: access is forever, so the renewal can go. */
  async sendReminders(records: TributeRecord[]): Promise<number> {
    const now = this.now();
    const hour = moscowHour(now);
    if (hour < REMINDER_HOURS.from || hour >= REMINDER_HOURS.to) return 0;
    const window = this.options.reminderDays * DAY_MS;
    let sent = 0;
    for (const record of annualRecords(records, this.rules.montanium)) {
      if (record.status !== 'active') continue;
      const expireAt = new Date(record.expireAt);
      const left = expireAt.getTime() - now.getTime();
      if (!(left > 0 && left <= window)) continue;
      const reminded = await this.store.remindedFor(record.telegramUserId);
      if (reminded && reminded.getTime() === expireAt.getTime()) continue;
      const outcome = await this.remind(record, expireAt);
      if (!outcome) continue; // tried again next hour
      await this.store.markReminded(record.telegramUserId, expireAt, outcome);
      if (outcome === 'sent') sent++;
    }
    return sent;
  }

  /** Text for the admin command /oldstats */
  async summaryText(): Promise<string> {
    const summary = await this.store.summary();
    const byCase = new Map(summary.lastCase.map((row) => [row.offerCase, row.people]));
    const lines = [`/old нажали ${summary.people} чел., всего нажатий ${summary.presses}`];
    if (summary.people > 0) {
      lines.push('', 'в каком случае оказались (последний ответ):');
      for (const [offerCase, label] of CASE_LABELS) {
        const people = byCase.get(offerCase);
        if (people) lines.push(`${label}: ${people}`);
      }
    }
    if (summary.firstOffers.length > 0) {
      const bought = await this.boughtAfterOffer(summary.firstOffers);
      lines.push(
        '',
        `купили навсегда после своей цены: ${bought ?? 'Tribute не ответил'} из ${summary.firstOffers.length}`
      );
    }
    lines.push(
      '',
      `годовых с бесплатным навсегда: ${summary.grants}, напоминаний о продлении: ${summary.reminders}`
    );
    return lines.join('\n');
  }

  private async decideFor(userId: number, now: Date): Promise<OldDecision> {
    const records = await this.tribute.recordsOf(userId);
    let decision: OldDecision;
    try {
      decision = await decide(
        {
          records,
          inChannel: () => this.inChannel(userId),
          wasMember: () => this.store.wasMember(userId),
          hasGrant: () => this.store.hasGrant(userId),
        },
        this.rules,
        now
      );
    } catch (error) {
      log.warn('Old offer check failed', { userId, error: errorText(error) });
      return { case: 'error', detail: 'check' };
    }
    const grant = decision.grant;
    if (grant) {
      await this.quietly('save a forever grant', async () => {
        if (await this.store.saveGrant(grant, 'old')) {
          log.info('Forever grant added', { userId, period: grant.period });
        }
      });
    }
    if (decision.case === 'inside' && decision.detail === 'channel') {
      await this.rememberMember(userId, 'channel');
    }
    return offerable(decision, this.links);
  }

  /** Throws when Telegram cannot tell, so a member never gets the offer for olds by mistake. */
  private async inChannel(userId: number): Promise<boolean> {
    try {
      const member = await this.bot.getChatMember(this.options.mainGroupId, userId);
      if (['creator', 'administrator', 'member'].includes(member.status)) return true;
      return member.status === 'restricted' && 'is_member' in member && member.is_member === true;
    } catch (error) {
      if (isUnknownMember(error)) return false;
      throw error;
    }
  }

  private async remind(record: TributeRecord, expireAt: Date): Promise<string | null> {
    try {
      await this.bot.sendMessage(record.telegramUserId, reminderText(record.period, expireAt), {
        link_preview_options: { is_disabled: true },
        reply_markup: { inline_keyboard: [[{ text: reminderButtonText(), url: record.link }]] },
      });
      log.info('Forever renewal reminder sent', { userId: record.telegramUserId });
      return 'sent';
    } catch (error) {
      const { code, description } = telegramError(error);
      // Blocked the bot, or never started it: retrying will not help.
      if (code === 403) return 'blocked';
      if (code === 400) return 'unreachable';
      log.warn('Forever renewal reminder failed, will retry', {
        userId: record.telegramUserId,
        error: description,
      });
      return null;
    }
  }

  private async boughtAfterOffer(
    firstOffers: OldOfferSummary['firstOffers']
  ): Promise<number | null> {
    let records: TributeRecord[];
    try {
      records = await this.tribute.subscribers();
    } catch {
      return null;
    }
    const lastForever = new Map<number, number>();
    for (const record of records) {
      if (!this.rules.montanium.has(record.subscriptionId) || record.period !== 'onetime') continue;
      const at = Date.parse(record.activatedAt);
      if (!Number.isFinite(at)) continue;
      lastForever.set(
        record.telegramUserId,
        Math.max(lastForever.get(record.telegramUserId) ?? 0, at)
      );
    }
    return firstOffers.filter(({ userId, at }) => (lastForever.get(userId) ?? 0) > at.getTime())
      .length;
  }

  private async quietly(what: string, work: () => Promise<unknown>): Promise<void> {
    try {
      await work();
    } catch (error) {
      log.error(`Old offer: failed to ${what}`, { error: errorText(error) });
    }
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function telegramError(error: unknown): { code?: number; description: string } {
  const body = (error as { response?: { body?: { error_code?: number; description?: string } } })
    ?.response?.body;
  return { code: body?.error_code, description: body?.description ?? errorText(error) };
}

/** Telegram does not know the person in the channel at all */
function isUnknownMember(error: unknown): boolean {
  const { code, description } = telegramError(error);
  return (
    code === 400 && /member not found|user not found|participant_id_invalid/i.test(description)
  );
}
