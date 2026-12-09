import fs from 'node:fs';
import path from 'node:path';
import TelegramBot from 'node-telegram-bot-api';
import { log } from '../utils/logger';
import { Due, Lead, MontaniumRepository } from '../repositories/MontaniumRepository';
import { TributeApi } from './TributeApi';
import { TributeRecord, tributeSubscriptionId } from './OldOffer';
import { OldOfferRepository } from '../repositories/OldOfferRepository';
import {
  MontaniumCopy,
  Segment,
  endsAt,
  januaryOfferText,
  legacySegment,
  OFFER_END,
  PAYMENT_URL,
} from './MontaniumCopy';
import { PublicChannelGate, membershipStatus } from './PublicChannelGate';
import { StreamMaterials } from './StreamMaterials';
import type { BridgeActions } from './CrmBridge';

const fallbackJoin = 'mont10:join';
const fallbackPdf = 'mont10:pdf';
const fallbackLesson = 'mont10:lesson';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const callbackType =
  /^(materials|join|free_lesson_1|verify_materials|verify_direct|verify_lesson_1|broadcast_join\.(?:b1|b2))$/;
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

function callbackData(lead: Lead, action: string, standalone: string): string {
  return lead.enrollment ? `e:${lead.enrollment}:${action}` : standalone;
}

export function joinKeyboard(
  lead: Lead,
  label = 'Вступить в Montanium',
  action = 'join'
): TelegramBot.InlineKeyboardButton {
  return {
    text: label,
    callback_data: callbackData(lead, action, fallbackJoin),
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
  private readonly gate: PublicChannelGate;
  private readonly lessonFile: string;
  private readonly deliveryPaused: boolean;
  private lessonFileId: string | null = null;
  private readonly sendingLesson = new Set<number>();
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
      publicChannel: string;
      images: string;
      admins: number[];
      deliveryPaused: boolean;
    },
    private readonly now = Date.now
  ) {
    this.channel = options.channel;
    this.deliveryPaused = options.deliveryPaused;
    this.excluded = new Set(options.admins);
    this.gate = new PublicChannelGate(bot, options.publicChannel, now);
    this.lessonFile = path.join(options.images, 'python-introduction.mp4');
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
    const lesson = fs.statSync(this.lessonFile, { throwIfNoEntry: false });
    if (!lesson?.isFile() || !lesson.size || lesson.size >= 50_000_000) {
      throw new Error(
        'Montanium v10 needs the first Python lesson within the Telegram video limit'
      );
    }
  }
  private readonly channel: string;

  async start() {
    const self = await this.bot.getMe();
    const member = await this.bot.getChatMember(this.channel, self.id);
    if (member.status !== 'administrator' && member.status !== 'creator')
      throw new Error('Montanium v10 requires bot admin rights to verify membership');
    if (this.deliveryPaused) {
      log.info('Montanium scheduled delivery paused');
      return;
    }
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
    const parts = input.data?.split(':');
    return (
      parts?.length === 3 && parts[0] === 'e' && UUID.test(parts[1]) && callbackType.test(parts[2])
    );
  }

  async handle(update: TelegramBot.Update, reply: unknown) {
    const input = verified(update);
    if (!input) return;
    if (input.text === '/start materials' && !input.data) {
      const result = bridgeAcknowledgement(reply, 'direct_materials');
      await this.opt(input.uid, false);
      await this.direct(
        input.uid,
        input.name,
        result?.enrollment_id ?? null,
        legacySegment(result?.segment)
      );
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
    switch (action) {
      case 'materials':
      case 'verify_materials':
        await this.pdf(lead, result.version >= 10, 'verify_materials');
        break;
      case 'verify_direct':
        await this.pdf(lead, true, 'verify_direct');
        break;
      case 'free_lesson_1':
      case 'verify_lesson_1':
        await this.lesson(lead);
        break;
      default:
        await this.join(lead, result.version >= 10 && action === 'join');
    }
  }

  async direct(
    uid: number,
    name: string | null,
    enrollment: string | null = null,
    segment: Segment = null
  ) {
    await this.pdf({ uid, name, enrollment, segment }, true, 'verify_direct');
  }

  async opt(uid: number, stop: boolean) {
    await this.repo.opt(uid, stop);
  }

  async localCallback(query: TelegramBot.CallbackQuery): Promise<boolean> {
    if (![fallbackJoin, fallbackPdf, fallbackLesson].includes(query.data ?? '')) return false;
    if (
      query.from.is_bot ||
      query.message?.chat.type !== 'private' ||
      query.message.chat.id !== query.from.id
    )
      return true;
    await this.bot.answerCallbackQuery(query.id).catch(() => {});
    if (query.data === fallbackPdf) {
      const name =
        [query.from.first_name, query.from.last_name].filter(Boolean).join(' ').trim() || null;
      await this.direct(query.from.id, name);
      return true;
    }
    const lead = await this.repo.known(query.from.id);
    if (lead && query.data === fallbackLesson) await this.lesson(lead);
    if (lead && query.data === fallbackJoin) await this.join(lead, true);
    return true;
  }

  private async pdf(lead: Lead, schedule: boolean, retry: 'verify_direct' | 'verify_materials') {
    if (!(await this.gate.allow(lead.uid, callbackData(lead, retry, fallbackPdf), 'PDF'))) return;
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

  private async lesson(lead: Lead) {
    if (this.sendingLesson.has(lead.uid)) return;
    this.sendingLesson.add(lead.uid);
    try {
      if (
        !(await this.gate.allow(
          lead.uid,
          callbackData(lead, 'verify_lesson_1', fallbackLesson),
          'первый урок'
        ))
      )
        return;
      const options = {
        caption: '01 Знакомство с Python',
        supports_streaming: true,
        protect_content: true,
      };
      const sent = await this.bot.sendVideo(
        lead.uid,
        this.lessonFileId ?? fs.createReadStream(this.lessonFile),
        options,
        { filename: '01 Знакомство с Python.mp4', contentType: 'video/mp4' }
      );
      this.lessonFileId = sent.video?.file_id ?? this.lessonFileId;
      if (!this.excluded.has(lead.uid))
        await this.repo.anchor(lead, 'lesson', new Date(this.now()));
    } finally {
      this.sendingLesson.delete(lead.uid);
    }
  }

  private async join(lead: Lead, schedule: boolean) {
    if (this.sendingJoin.has(lead.uid)) return;
    this.sendingJoin.add(lead.uid);
    try {
      if (this.now() >= OFFER_END) {
        await this.bot.sendMessage(lead.uid, januaryOfferText(this.now()));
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
    if (this.deliveryPaused) return;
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
    if (this.deliveryPaused) return;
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
      const keyRows = [[button]];
      if (job.touch === 'D1') {
        keyRows.unshift([
          {
            text: 'Смотреть 1-й урок бесплатно',
            callback_data: callbackData(job, 'free_lesson_1', fallbackLesson),
          },
        ]);
      }
      const options = { reply_markup: { inline_keyboard: keyRows } };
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
