import fs from 'node:fs';
import path from 'node:path';
import TelegramBot from 'node-telegram-bot-api';
import { log } from '../utils/logger';
import { Due, Lead, MontaniumRepository } from '../repositories/MontaniumRepository';
import { TributeApi } from './TributeApi';
import { TributeRecord, tributeSubscriptionId } from './OldOffer';
import { OldOfferRepository } from '../repositories/OldOfferRepository';
import { MontaniumCopy, endsAt, legacySegment, OFFER_END, PAYMENT_URL } from './MontaniumCopy';
import { StreamMaterials } from './StreamMaterials';
import type { BridgeActions } from './CrmBridge';

const fallbackJoin = 'mont10:join';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const callbackType = /^(materials|join|broadcast_join\.(?:b1|b2))$/;
const guardRetry = 10 * 60_000;

interface Acknowledgement {
  enrollment_id: string;
  version: number;
  action: string;
  segment?: string | null;
}

function verified(update: TelegramBot.Update) {
  const callback = update.callback_query;
  const message = update.message ?? callback?.message;
  const sender = callback?.from ?? message?.from;
  if (
    !sender ||
    sender.is_bot ||
    !Number.isSafeInteger(sender.id) ||
    message?.chat.type !== 'private' ||
    sender.id !== message.chat.id
  )
    return null;
  const name = [sender.first_name, sender.last_name].filter(Boolean).join(' ').trim() || null;
  return { uid: sender.id, name, text: message.text, data: callback?.data };
}

export function bridgeAcknowledgement(
  value: unknown,
  action: string,
  enrollment?: string
): Acknowledgement | null {
  if (typeof value !== 'object' || value === null) return null;
  const result = (value as { montanium?: Acknowledgement }).montanium;
  if (
    !result ||
    !UUID.test(result.enrollment_id) ||
    !Number.isInteger(result.version) ||
    result.action !== action ||
    (enrollment && result.enrollment_id !== enrollment)
  )
    return null;
  return result;
}

export function membershipStatus(
  member: TelegramBot.ChatMember,
  uid: number
): 'inside' | 'outside' | 'unknown' {
  if (!member?.user || member.user.id !== uid) return 'unknown';
  if (
    ['member', 'administrator', 'creator'].includes(member.status) ||
    (member.status === 'restricted' && (member as { is_member?: boolean }).is_member)
  )
    return 'inside';
  return ['left', 'kicked'].includes(member.status) ? 'outside' : 'unknown';
}

export function joinKeyboard(
  lead: Lead,
  label = 'Вступить в Montanium',
  action = 'join'
): TelegramBot.InlineKeyboardButton {
  return {
    text: label,
    callback_data: lead.enrollment ? `e:${lead.enrollment}:${action}` : fallbackJoin,
  };
}

export class MontaniumCampaign implements BridgeActions {
  private readonly repo = new MontaniumRepository();
  private readonly grants = new OldOfferRepository();
  private readonly tribute: TributeApi;
  private readonly productIds: Set<number>;
  private readonly media: string[];
  private readonly copy: MontaniumCopy;
  private readonly excluded: Set<number>;
  private interval: NodeJS.Timeout | null = null;
  private running: Promise<void> | null = null;
  private readonly sendingJoin = new Set<number>();

  constructor(
    private readonly bot: TelegramBot,
    private readonly stream: StreamMaterials,
    options: {
      tributeUrl: string;
      tributeKey: string;
      links: string[];
      channel: string;
      images: string;
      admins: number[];
    },
    private readonly now = Date.now
  ) {
    this.channel = options.channel;
    this.excluded = new Set(options.admins);
    this.tribute = new TributeApi({
      url: options.tributeUrl,
      apiKey: options.tributeKey,
      ttlMs: 1000,
      strict: true,
    });
    this.productIds = new Set(
      [...options.links, PAYMENT_URL]
        .map(tributeSubscriptionId)
        .filter((n): n is number => n !== null)
    );
    this.copy = new MontaniumCopy(path.join(options.images, 'copy.json'));
    this.media = ['reviews.png', 'lessons.png'].map((file) => path.join(options.images, file));
    if (
      !options.tributeKey ||
      !/^https:\/\/tribute\.tg\//.test(options.tributeUrl) ||
      !/^\-100\d+$/.test(options.channel) ||
      this.media.some((file) => !fs.statSync(file, { throwIfNoEntry: false })?.isFile())
    )
      throw new Error('Montanium v10: invalid access checker or missing media');
  }
  private readonly channel: string;

  async start() {
    const self = await this.bot.getMe();
    const member = await this.bot.getChatMember(this.channel, self.id);
    if (member.status !== 'administrator' && member.status !== 'creator')
      throw new Error('Montanium v10 requires bot admin rights to verify membership');
    this.interval = setInterval(() => this.kick(), 5000);
    this.kick();
  }

  async stop() {
    if (this.interval) clearInterval(this.interval);
    this.interval = null;
    await this.running;
  }

  private kick() {
    if (this.running) return;
    this.running = this.tick()
      .catch(() => log.error('Montanium v10 delivery processing interrupted'))
      .finally(() => {
        this.running = null;
      });
  }

  accepts(update: TelegramBot.Update) {
    const input = verified(update);
    if (!input) return false;
    if (input.text === '/start materials' && !input.data) return true;
    return (
      !!input.data && /^e:[^:]+:(?:materials|join|broadcast_join\.(?:b1|b2))$/.test(input.data)
    );
  }

  async handle(update: TelegramBot.Update, reply: unknown) {
    const input = verified(update);
    if (!input) return;
    if (input.text === '/start materials' && !input.data) {
      const result = bridgeAcknowledgement(reply, 'direct_materials');
      await this.opt(input.uid, false);
      await this.direct(input.uid, input.name, result?.enrollment_id ?? null);
      return;
    }
    const [prefix, enrollment, action] = (input.data ?? '').split(':');
    if (prefix !== 'e' || !callbackType.test(action ?? '')) return;
    const result = bridgeAcknowledgement(reply, action, enrollment);
    if (!result) return;
    const lead = {
      uid: input.uid,
      enrollment,
      segment: legacySegment(result.segment),
      name: input.name,
    };
    if (action === 'materials') await this.pdf(lead, result.version >= 10);
    else await this.join(lead, result.version >= 10 && action === 'join');
  }

  async direct(uid: number, name: string | null, enrollment: string | null = null) {
    await this.pdf({ uid, name, enrollment, segment: null }, true);
  }

  async opt(uid: number, stop: boolean) {
    await this.repo.opt(uid, stop);
  }

  async localJoin(query: TelegramBot.CallbackQuery): Promise<boolean> {
    if (query.data !== fallbackJoin) return false;
    if (query.message?.chat.type !== 'private' || query.message.chat.id !== query.from.id)
      return true;
    await this.bot.answerCallbackQuery(query.id).catch(() => {});
    const lead = await this.repo.known(query.from.id);
    if (lead) await this.join(lead, true);
    return true;
  }

  private async pdf(lead: Lead, schedule: boolean) {
    await this.stream.send(lead.uid, lead.enrollment, {
      afterDocument: async () => {
        if (schedule && this.now() < OFFER_END && !this.excluded.has(lead.uid))
          await this.repo.anchor(lead, 'pdf', new Date(this.now()));
      },
      offer: async () => {
        if (this.now() >= OFFER_END) return null;
        const access = await this.access(lead.uid);
        if (access === 'inside') await this.repo.stop(lead.uid, 'access');
        if (access !== 'outside' || this.now() >= OFFER_END) return null;
        return { text: this.copy.pdf(lead.segment), button: joinKeyboard(lead) };
      },
    });
  }

  private async join(lead: Lead, schedule: boolean) {
    if (this.sendingJoin.has(lead.uid)) return;
    this.sendingJoin.add(lead.uid);
    try {
      if (this.now() >= OFFER_END) {
        await this.bot.sendMessage(lead.uid, 'декабрьское предложение Montanium закончилось');
        return;
      }
      if (schedule && !this.excluded.has(lead.uid))
        await this.repo.anchor(lead, 'join', new Date(this.now()));
      const access = await this.access(lead.uid);
      if (access === 'inside') {
        await this.repo.stop(lead.uid, 'access');
        await this.bot.sendMessage(lead.uid, 'ты уже внутри, у тебя всё открыто))');
        return;
      }
      if (this.now() >= OFFER_END) return;
      if (access === 'unknown') {
        await this.bot.sendMessage(
          lead.uid,
          'не получилось проверить доступ, попробуй нажать ещё раз через минуту'
        );
        return;
      }
      await this.bot.sendMessage(lead.uid, this.copy.join, {
        reply_markup: { inline_keyboard: [[{ text: 'Оплатить Montanium', url: PAYMENT_URL }]] },
      });
      log.info('Montanium join link sent', { chatId: lead.uid });
    } finally {
      this.sendingJoin.delete(lead.uid);
    }
  }

  private async access(uid: number): Promise<'inside' | 'outside' | 'unknown'> {
    try {
      const [records, member, granted] = await Promise.allSettled([
        this.tribute.subscribers(),
        this.bot.getChatMember(this.channel, uid),
        this.grants.hasGrant(uid),
      ]);
      const status =
        member.status === 'fulfilled' ? membershipStatus(member.value, uid) : 'unknown';
      const relevant =
        records.status === 'fulfilled'
          ? records.value.filter((r) => this.productIds.has(r.subscriptionId))
          : [];
      if (
        status === 'inside' ||
        (granted.status === 'fulfilled' && granted.value) ||
        relevant.some((r) => this.active(r, uid))
      )
        return 'inside';
      return status === 'outside' && relevant.length && granted.status === 'fulfilled'
        ? 'outside'
        : 'unknown';
    } catch {
      return 'unknown';
    }
  }

  private active(record: TributeRecord, uid: number) {
    return (
      record.telegramUserId === uid &&
      (record.period === 'onetime' ||
        !Number.isFinite(Date.parse(record.expireAt)) ||
        Date.parse(record.expireAt) > this.now())
    );
  }

  async tick() {
    const now = new Date(this.now());
    await this.repo.recover(now);
    await this.repo.expire(now);
    if (now.getTime() >= OFFER_END) return;
    for (const job of await this.repo.due(now)) {
      if (!this.interval) break;
      await this.deliver(job);
    }
  }

  private async deliver(job: Due) {
    const deadline = endsAt(job.touch);
    if (this.now() >= deadline) return;
    if (this.excluded.has(job.uid)) {
      await this.repo.stop(job.uid, 'access');
      return;
    }
    const access = await this.access(job.uid);
    if (access === 'inside') {
      await this.repo.stop(job.uid, 'access');
      return;
    }
    if (access === 'unknown') {
      await this.repo.defer(job, new Date(this.now() + guardRetry));
      return;
    }
    if (!(await this.repo.reserve(job, new Date(this.now())))) return;
    const copy = this.copy.touch(job.touch, job.segment, job.name);
    const campaign = job.touch === 'B1' || job.touch === 'B2';
    const button: TelegramBot.InlineKeyboardButton = campaign
      ? joinKeyboard(job, copy.label, `broadcast_join.${job.touch.toLowerCase()}`)
      : job.touch.startsWith('J')
        ? { text: copy.label, url: PAYMENT_URL }
        : joinKeyboard(job, copy.label);
    let messageId: number | undefined;
    try {
      if (this.now() >= deadline) {
        await this.repo.finish(job, 'expired', new Date(this.now()));
        return;
      }
      const options = { reply_markup: { inline_keyboard: [[button]] } };
      if (copy.media) {
        const [reviews, lessons] = this.media;
        messageId = (await this.bot.sendPhoto(job.uid, reviews)).message_id;
        const still = await this.access(job.uid);
        if (still === 'inside') await this.repo.stop(job.uid, 'access');
        if (
          still === 'outside' &&
          (await this.repo.canContinue(job.uid)) &&
          this.now() < deadline
        ) {
          messageId = (
            await this.bot.sendPhoto(job.uid, lessons, { caption: copy.text, ...options })
          ).message_id;
        } else {
          await this.repo.finish(job, 'partial', new Date(this.now()), messageId);
          return;
        }
      } else {
        messageId = (await this.bot.sendMessage(job.uid, copy.text, options)).message_id;
      }
      await this.repo.finish(job, 'sent', new Date(this.now()), messageId);
    } catch (error) {
      const code = (error as { response?: { body?: { error_code?: number } } })?.response?.body
        ?.error_code;
      if (code === 403) await this.repo.stop(job.uid, 'unreachable');
      await this.repo.finish(
        job,
        messageId !== undefined ? 'partial' : code === 403 ? 'unreachable' : 'uncertain',
        new Date(this.now()),
        messageId
      );
      log.warn('Montanium v10 Telegram delivery not confirmed', {
        touch: job.touch,
        code: code ?? null,
      });
    }
  }
}
