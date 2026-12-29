import fs from 'node:fs';
import path from 'node:path';
import TelegramBot, * as BotApi from 'node-telegram-bot-api';
import { log } from '../utils/logger';
import { Due, HOUR, Lead, MontaniumRepository } from '../repositories/MontaniumRepository';
import type { CourseLead } from '../repositories/EvergreenPythonRepository';
import { copyStore } from './DynamicCopyStore';
import { TributeApi } from './TributeApi';
import { TributeRecord, tributeSubscriptionId } from './OldOffer';
import { OldOfferRepository } from '../repositories/OldOfferRepository';
import {
  adventButtons,
  LegacyTouch,
  MontaniumCopy,
  Segment,
  endsAt,
  januaryOfferText,
  januaryStart,
  legacySegment,
  nameText,
  offerEnd,
  PAYMENT_URL,
  paymentUrl,
} from './MontaniumCopy';
import { PublicChannelGate, membershipStatus } from './PublicChannelGate';
import { StreamMaterials } from './StreamMaterials';
import type { BridgeActions } from './CrmBridge';
import { WorkQaCampaign, type WorkQaStatus } from './WorkQaCampaign';
import { EvergreenPython } from './EvergreenPython';
import type { CourseMedia } from './EvergreenPython';
import {
  courseButtons,
  courseCallback,
  courseCopy,
  evergreenSamplePing,
  evergreenSource,
  evergreenStart,
  sampleCaption,
  sampleInvite,
} from './EvergreenPythonCopy';
import type { CourseLesson } from './EvergreenPythonCopy';
import {
  currentOfferCopy,
  existingLessonInvite,
  existingLessonPing,
  freeLessonButtons,
  lessonCaption,
  lessonOffer,
  lessonPrices,
  lessonQuestions,
  lessonSource,
  lessonWelcome,
  pdfLessonInvite,
  practiceFollowup,
} from './MontaniumFreeLessonCopy';
import type {
  LessonEntrySource, LessonFollowup, LessonMedia, LessonReceipt, LessonSource,
} from './MontaniumFreeLessonCopy';

const fallbackJoin = 'mont10:join';
const fallbackPdf = 'mont10:pdf';
const fallbackLesson = 'mont10:lesson';
const fallbackExistingLesson = 'mont10:free';
const fallbackBonus = 'mont10:bonus';
const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const callbackType =
  /^(materials|join|free_lesson_1|verify_materials|verify_direct|verify_lesson_1|broadcast_join\.(?:b1|b2))$/;
const freeCallbackType =
  /^(free_lesson|free_lesson_verify|give_pdf_bonus|send_free_lesson_existing|fl_segment\.(?:school|uni|work)|fl_experience\.(?:zero|tried|projects))$/;
// A returning visitor's CRM enrollment keeps its first source. Carry the
// under-18 restriction across the survey even when that source was different.
const qaLessonAction =
  /^(free_lesson|free_lesson_verify|fl_segment\.(?:school|uni|work)|fl_experience\.(?:zero|tried|projects))$/;
const surveyCallback = /^sa\.\d+\.\d+$/;
const guardRetry = 10 * 60_000;

interface Acknowledgement {
  enrollment_id: string;
  version: number;
  action: string;
  segment?: string | null;
  experience?: string | null;
  source_funnel?: string;
  school_verified?: boolean;
  campaign?: string;
  watched_free_lesson?: boolean;
}

interface FreeLessonOptions {
  media: LessonMedia;
  report: (receipt: LessonReceipt) => Promise<boolean>;
  januaryPaymentUrl: string;
  januaryModuleUrl: string;
  januarySchoolUrl: string;
}

function verified(update: BotApi.Update) {
  const callback = update.callback_query;
  const message = update.message ?? callback?.message;
  const sender = callback?.from ?? update.message?.from;
  if (
    !sender ||
    sender.is_bot ||
    !Number.isSafeInteger(sender.id) ||
    message?.chat.type !== 'private' ||
    sender.id !== message.chat.id
  )
    return null;
  const name = [sender.first_name, sender.last_name].filter(Boolean).join(' ').trim() || null;
  return {
    uid: sender.id,
    name,
    text: update.message?.text,
    data: callback?.data,
    messageId: message.message_id,
  };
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
  const prefix = lead.source === 'from_qa_under18' && qaLessonAction.test(action) ? 'q' : 'e';
  return lead.enrollment ? `${prefix}:${lead.enrollment}:${action}` : standalone;
}

export function questionButton(): BotApi.InlineKeyboardButton {
  return { text: 'Задать вопрос', callback_data: 'menu_question' };
}

export function joinKeyboard(
  lead: Lead,
  label = adventButtons().join,
  action = 'join'
): BotApi.InlineKeyboardButton {
  return {
    text: label,
    callback_data: callbackData(lead, action, fallbackJoin),
  };
}

export class MontaniumCampaign implements BridgeActions {
  private readonly repo: MontaniumRepository;
  private readonly grants = new OldOfferRepository();
  private readonly tribute: TributeApi;
  private readonly productIds: Set<number>;
  private readonly media: string[];
  private readonly copy: MontaniumCopy;
  private readonly excluded: Set<number>;
  private readonly gate: PublicChannelGate;
  private readonly lessonFile: string;
  private readonly deliveryPaused: boolean;
  private readonly freeLesson?: FreeLessonOptions;
  private readonly course?: EvergreenPython;
  private readonly workQa?: WorkQaCampaign;
  private readonly promotionsStopped: (uid: number) => Promise<boolean | null>;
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
      freeLesson?: FreeLessonOptions;
      courseMedia?: CourseMedia;
      workQaStatus?: (uid: number) => Promise<WorkQaStatus | null>;
      promotionsStopped: (uid: number) => Promise<boolean | null>;
    },
    private readonly now = Date.now
  ) {
    this.channel = options.channel;
    this.deliveryPaused = options.deliveryPaused;
    this.promotionsStopped = options.promotionsStopped;
    this.freeLesson = options.freeLesson;
    this.repo = new MontaniumRepository(Boolean(this.freeLesson), Boolean(options.courseMedia),
      Boolean(options.workQaStatus));
    this.excluded = new Set(options.admins);
    if (options.workQaStatus) {
      this.workQa = new WorkQaCampaign({
        bot, status: options.workQaStatus, access: uid => this.access(uid),
        stop: (uid, reason) => this.repo.stop(uid, reason), excluded: this.excluded, now,
      });
    }
    this.gate = new PublicChannelGate(bot, options.publicChannel, now);
    if (options.courseMedia) {
      if (!options.freeLesson) throw new Error('The Montanium mini-course needs the shared Python sample');
      this.course = new EvergreenPython(bot, this.gate, options.courseMedia, {
        promotionsStopped: this.promotionsStopped,
        access: uid => this.access(uid),
        stop: (uid, reason) => this.repo.stop(uid, reason),
        finish: lead => this.finishCourse(lead),
        report: options.freeLesson.report,
      }, now);
    }
    this.lessonFile = path.join(options.images, 'python-introduction.mp4');
    this.tribute = new TributeApi({
      url: options.tributeUrl,
      apiKey: options.tributeKey,
      ttlMs: 1000,
      strict: true,
    });
    this.productIds = new Set(
      [...options.links, PAYMENT_URL, options.freeLesson?.januaryPaymentUrl ?? '',
        options.freeLesson?.januarySchoolUrl ?? '']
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
    if (this.freeLesson) {
      const { chatId } = this.freeLesson.media;
      const [storage, storageMember] = await Promise.all([
        this.bot.getChat(chatId),
        this.bot.getChatMember(chatId, self.id),
      ]);
      const activeUsernames = (storage as BotApi.Chat & { active_usernames?: string[] }).active_usernames;
      const privateStorage = ['group', 'supergroup', 'channel'].includes(storage.type)
        && !storage.username && !activeUsernames?.length;
      if (!privateStorage || !['administrator', 'creator'].includes(storageMember.status)) {
        throw new Error('Free lesson storage must be private and accessible to the helper as an administrator');
      }
    }
    if (this.deliveryPaused) {
      log.info('Montanium scheduled delivery paused');
      if (!this.freeLesson) return;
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

  get hasFreeLesson(): boolean {
    return Boolean(this.freeLesson);
  }

  get hasCourse(): boolean {
    return Boolean(this.course);
  }

  private menuStartText(data: string | undefined): string | null {
    if (data === 'menu_sample' && this.freeLesson) return '/start free_lesson';
    if (data === 'menu_course' && this.course) return '/start eg_python_menu';
    if (data === 'menu_materials') return '/start materials';
    return null;
  }

  accepts(update: BotApi.Update) {
    const input = verified(update);
    if (!input) return false;
    if (!input.data && (input.text === '/start materials' || (this.freeLesson && lessonSource(input.text))
                        || (this.course && evergreenStart(input.text)))) {
      return true;
    }
    if (input.data && this.menuStartText(input.data)) return true;
    const parts = input.data?.split(':');
    if (parts?.length === 3 && parts[0] === 'q') {
      return Boolean(this.freeLesson && UUID.test(parts[1]) && qaLessonAction.test(parts[2]));
    }
    return (
      parts?.length === 3 && parts[0] === 'e' && UUID.test(parts[1]) &&
      this.ownsCallback(parts[2])
    );
  }

  prepare(update: BotApi.Update): BotApi.Update {
    const callback = update.callback_query;
    if (callback?.data?.startsWith('q:') && this.accepts(update)) {
      return { ...update, callback_query: { ...callback, data: `e${callback.data.slice(1)}` } };
    }
    const text = callback ? this.menuStartText(callback.data) : null;
    if (!callback?.message || !text || !verified(update)) return update;
    return {
      update_id: update.update_id,
      message: {
        message_id: callback.message.message_id,
        date: Math.floor(this.now() / 1000),
        chat: callback.message.chat,
        from: callback.from,
        text,
      },
    };
  }

  private ownsCallback(action: string) {
    return callbackType.test(action) || Boolean(this.freeLesson && freeCallbackType.test(action))
      || Boolean(this.course && courseCallback.test(action))
      || Boolean(this.workQa && surveyCallback.test(action));
  }

  async handle(update: BotApi.Update, reply: unknown, original?: BotApi.Update) {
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
    const courseEntry = this.course && !input.data ? evergreenStart(input.text) : null;
    if (this.course && courseEntry) {
      const result = bridgeAcknowledgement(reply, 'eg_python_start');
      const source = evergreenSource(result?.source_funnel);
      if (result && source) {
        await this.opt(input.uid, false);
        if (result.watched_free_lesson) await this.repo.recordKnownSample(input.uid, new Date(this.now()));
        await this.course.start({ uid: input.uid, name: input.name, enrollment: result.enrollment_id,
          segment: legacySegment(result.segment), source, course: true });
        return;
      }
      if (courseEntry !== 'eg_python') {
        await this.bot.sendMessage(input.uid, 'Мини-курс пока недоступен. Попробуй чуть позже.');
        return;
      }
    }
    const source = this.freeLesson && !input.data ? lessonSource(input.text) : null;
    if (source) {
      const result = bridgeAcknowledgement(reply, 'free_lesson_start');
      if (!result || result.source_funnel !== source) {
        await this.bot.sendMessage(input.uid, 'Урок пока недоступен. Попробуй чуть позже.');
        return;
      }
      const lead = { uid: input.uid, name: input.name, enrollment: result.enrollment_id,
        segment: legacySegment(result.segment), source };
      await this.startFreeLesson(lead, source, String(update.update_id));
      return;
    }
    const [prefix, enrollment, action] = (input.data ?? '').split(':');
    if (prefix !== 'e' || !this.ownsCallback(action ?? '')) return;
    if (this.workQa && surveyCallback.test(action)) {
      const selection = bridgeAcknowledgement(reply, 'qa_work', enrollment);
      if (selection?.segment === 'work' && !this.excluded.has(input.uid)) {
        const delayMs = copyStore.workQa().timings.initial_delay_hours * HOUR;
        await this.workQa.enqueue(input.uid, enrollment, new Date(this.now() + delayMs));
      }
      return;
    }
    const result = bridgeAcknowledgement(reply, action, enrollment);
    if (!result) return;
    const fromUnderage =
      original?.callback_query?.data === `q:${enrollment}:${action}` && qaLessonAction.test(action);
    const entrySource = fromUnderage
      ? 'from_qa_under18'
      : lessonSource(`/start ${result.source_funnel ?? ''}`);
    const lead: Lead = {
      uid: input.uid,
      enrollment,
      segment: legacySegment(result.segment),
      name: input.name,
      ...(entrySource ? { source: entrySource } : {}),
    };
    if (result.campaign === 'eg_python') {
      const courseSource = evergreenSource(result.source_funnel);
      if (!this.course || !courseSource) return;
      await this.courseAction({ ...lead, enrollment, source: courseSource, course: true }, result, input.messageId);
      return;
    }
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
        if (this.freeLesson) await this.existingLesson(lead, 'pdf_drip', String(update.update_id));
        else await this.lesson(lead);
        break;
      case 'send_free_lesson_existing':
        await this.existingLesson(lead, 'existing_broadcast', String(update.update_id));
        break;
      case 'give_pdf_bonus':
        await this.bonusPdf(lead, true);
        break;
      default:
        if (this.freeLesson && entrySource && freeCallbackType.test(action)) {
          await this.continueFreeLesson(lead, entrySource, result, input.messageId, String(update.update_id));
        } else {
          await this.join(lead, action === 'join' && (result.version >= 10 || !!entrySource), result.school_verified);
        }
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

  async menuJoin(uid: number, name: string | null) {
    const lead = await this.repo.known(uid);
    await this.join(lead ?? { uid, name, enrollment: null, segment: null }, Boolean(lead));
  }

  async opt(uid: number, stop: boolean) {
    await this.repo.opt(uid, stop);
    if (stop) await this.course?.pause(uid);
  }

  private async courseAction(lead: CourseLead, result: Acknowledgement, messageId: number) {
    const course = this.course;
    if (!course) return;
    const action = result.action;
    if (action === 'join') {
      await this.join(lead, true, result.school_verified);
    } else if (action === 'give_pdf_bonus') {
      await this.bonusPdf(lead, true);
    } else if (action === 'eg_watch_sample') {
      if (result.watched_free_lesson || await this.repo.hasFreeLesson(lead.uid)) {
        await this.bot.sendMessage(lead.uid, courseButtons().sample_already_sent);
        return;
      }
      const access = await this.access(lead.uid);
      if (access === 'inside') await this.repo.stop(lead.uid, 'access');
      await this.sendSharedLesson(lead, lead.source, access === 'outside' ? 'eg_ping' : 'none',
        `eg-sample:${lead.enrollment}`, access === 'inside');
    } else if (/^eg_watch[123]$/.test(action)) {
      await course.video(lead, Number(action.slice(-1)) as CourseLesson);
    } else if (courseCallback.test(action)) {
      await course.continue(lead, result.experience, messageId, action === 'eg_verify');
    }
  }

  private async finishCourse(lead: CourseLead) {
    const queued = !this.excluded.has(lead.uid) && await this.repo.beginCourseDrip(lead, new Date(this.now()));
    if (!queued || await this.workQa?.held(lead.uid)) {
      await this.bonusPdf(lead, false);
    }
  }

  async localCallback(query: BotApi.CallbackQuery): Promise<boolean> {
    if (![fallbackJoin, fallbackPdf, fallbackLesson, fallbackExistingLesson, fallbackBonus].includes(query.data ?? '')) return false;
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
    if (lead && query.data === fallbackLesson) {
      if (this.freeLesson) await this.existingLesson(lead, 'pdf_drip', 'callback:' + query.id);
      else await this.lesson(lead);
    }
    if (lead && this.freeLesson && query.data === fallbackExistingLesson) {
      await this.existingLesson(lead, 'existing_broadcast', 'callback:' + query.id);
    }
    if (lead && this.freeLesson && query.data === fallbackBonus) await this.bonusPdf(lead, true);
    if (lead && query.data === fallbackJoin) await this.join(lead, true);
    return true;
  }

  private async pdf(lead: Lead, schedule: boolean, retry: 'verify_direct' | 'verify_materials') {
    if (!(await this.gate.allow(lead.uid, callbackData(lead, retry, fallbackPdf), 'PDF'))) return;
    await this.stream.send(lead.uid, lead.enrollment, {
      afterDocument: async () => {
        await this.repo.recordPdf(lead, new Date(this.now()));
        if (schedule && (this.freeLesson || this.now() < offerEnd()) && !this.excluded.has(lead.uid))
          await this.repo.anchor(lead, 'pdf', new Date(this.now()));
      },
      offer: async () => {
        if (this.now() >= offerEnd() && !this.freeLesson) return null;
        if (await this.workQa?.held(lead.uid)) return null;
        const access = await this.access(lead.uid);
        if (access === 'inside') await this.repo.stop(lead.uid, 'access');
        if (access !== 'outside' || (this.now() >= offerEnd() && !this.freeLesson)) return null;
        return { text: currentOfferCopy(this.copy.pdf(lead.segment), this.now()), button: joinKeyboard(lead) };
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

  private async startFreeLesson(lead: Lead, source: LessonEntrySource, request: string) {
    const access = await this.access(lead.uid);
    if (access === 'inside') {
      await this.repo.stop(lead.uid, 'access');
      await this.sendSharedLesson(lead, source, 'none', request, true);
      return;
    }
    if (source !== 'from_qa_under18' && (await this.repo.activeSeries(lead.uid))) {
      await this.sendSharedLesson(lead, source, 'none', request);
      return;
    }
    const buttons = freeLessonButtons();
    await this.bot.sendMessage(lead.uid, lessonWelcome(source, lead.name), {
      reply_markup: { inline_keyboard: [
        [{ text: buttons.watch_free, callback_data: callbackData(lead, 'free_lesson', fallbackExistingLesson) }],
      ] },
    });
  }

  private async continueFreeLesson(
    lead: Lead, source: LessonEntrySource, answer: Acknowledgement, messageId: number, request: string
  ) {
    const access = await this.access(lead.uid);
    if (access === 'inside') {
      await this.repo.stop(lead.uid, 'access');
      await this.sendSharedLesson(lead, source, 'none', request, true);
      return;
    }
    if (source !== 'from_qa_under18' && (await this.repo.activeSeries(lead.uid))) {
      await this.sendSharedLesson(lead, source, 'none', request);
      return;
    }
    const missing = !lead.segment ? 'segment' : !answer.experience ? 'experience' : null;
    if (missing) {
      const question = lessonQuestions()[missing];
      await this.editLessonScreen(lead.uid, messageId, question.text, question.options.map(([value, text]) => [
        { text, callback_data: callbackData(lead, `fl_${missing}.${value}`, fallbackExistingLesson) },
      ]));
      return;
    }
    const retry = callbackData(lead, 'free_lesson_verify', fallbackExistingLesson);
    if (await this.gate.allow(lead.uid, retry, 'урок')) {
      const delivered = await this.sendSharedLesson(
        lead,
        source,
        source === 'from_qa_under18' ? 'none' : 'series',
        request
      );
      if (delivered) await this.editLessonScreen(lead.uid, messageId, freeLessonButtons().sent_notice, []);
    }
  }

  private async editLessonScreen(
    uid: number, messageId: number, text: string, buttons: BotApi.InlineKeyboardButton[][]
  ) {
    try {
      await this.bot.editMessageText(text, {
        chat_id: uid,
        message_id: messageId,
        reply_markup: { inline_keyboard: buttons },
      });
    } catch (error) {
      const detail = (error as { response?: { body?: { description?: string } } })?.response?.body?.description;
      if (!detail?.includes('message is not modified')) throw error;
    }
  }

  private async existingLesson(lead: Lead, source: 'pdf_drip' | 'existing_broadcast', request: string) {
    const access = await this.access(lead.uid);
    if (access === 'inside') await this.repo.stop(lead.uid, 'access');
    await this.sendSharedLesson(lead, source, access === 'inside' ? 'none' : 'ping', request, access === 'inside');
  }

  private async sendSharedLesson(
    lead: Lead, source: LessonSource, followup: LessonFollowup, request: string, inside = false
  ) {
    if (!this.freeLesson || this.sendingLesson.has(lead.uid)) return false;
    this.sendingLesson.add(lead.uid);
    try {
      const taggedLead = { ...lead, source };
      if (!(await this.repo.claimLesson(taggedLead, request, source, new Date(this.now()), Boolean(lead.course)))) return false;
      const { chatId, messageId } = this.freeLesson.media;
      const flButtons = freeLessonButtons();
      const sent = await this.bot.copyMessage(lead.uid, chatId, messageId, {
        caption: inside ? flButtons.inside_caption : lead.course ? sampleCaption() : lessonCaption(),
        protect_content: true,
        ...(inside || source === 'from_qa_under18'
          ? {}
          : { reply_markup: { inline_keyboard: [[joinKeyboard(lead, flButtons.join)]] } }),
      });
      await this.repo.lessonDelivered(taggedLead, request,
        this.excluded.has(lead.uid) ? 'none' : followup, new Date(this.now()), sent.message_id);
      return true;
    } finally {
      this.sendingLesson.delete(lead.uid);
    }
  }

  private async bonusPdf(lead: Lead, manual: boolean) {
    if (!this.freeLesson) return false;
    if (await this.repo.hasPdf(lead.uid)) {
      if (manual) await this.bot.sendMessage(lead.uid, freeLessonButtons().pdf_already_sent);
      return false;
    }
    if (!(await this.gate.allow(lead.uid, callbackData(lead, 'give_pdf_bonus', fallbackBonus),
                               lead.course ? 'PDF мини-курса' : 'PDF'))) {
      return false;
    }
    if (!manual) {
      const access = await this.access(lead.uid);
      if (access === 'inside') {
        await this.repo.stop(lead.uid, 'access');
        return false;
      }
      if (access !== 'outside' || !(await this.repo.canContinue(lead.uid))) return false;
    }
    return this.stream.send(lead.uid, lead.enrollment, {
      afterDocument: () => this.repo.recordPdf(lead, new Date(this.now())),
      offer: () => Promise.resolve(null),
    });
  }

  private async join(lead: Lead, schedule: boolean, schoolVerified = false) {
    if (this.sendingJoin.has(lead.uid)) return;
    this.sendingJoin.add(lead.uid);
    try {
      if (!this.freeLesson && this.now() >= offerEnd()) {
        await this.bot.sendMessage(lead.uid, januaryOfferText(this.now()));
        return;
      }
      if (schedule && !this.excluded.has(lead.uid))
        await this.repo.anchor(lead, 'join', new Date(this.now()));
      const access = await this.access(lead.uid);
      const buttons = adventButtons();
      if (access === 'inside') {
        await this.repo.stop(lead.uid, 'access');
        await this.bot.sendMessage(lead.uid, buttons.already_inside);
        return;
      }
      if (access === 'unknown') {
        await this.bot.sendMessage(
          lead.uid,
          buttons.access_check_error
        );
        return;
      }
      const now = this.now();
      if (now >= offerEnd()) {
        if (!this.freeLesson || now < januaryStart()) {
          await this.bot.sendMessage(lead.uid, januaryOfferText(now));
          return;
        }
        const { januaryPaymentUrl, januaryModuleUrl, januarySchoolUrl } = this.freeLesson;
        const keyboard: BotApi.InlineKeyboardButton[][] = [];
        keyboard.push([
          { text: buttons.payment, url: januaryPaymentUrl ? januaryPaymentUrl : paymentUrl() },
        ]);
        if (januaryModuleUrl) keyboard.push([{ text: 'Купить отдельный модуль', url: januaryModuleUrl }]);
        if (lead.segment === 'school' && schoolVerified && januarySchoolUrl) {
          keyboard.push([{ text: 'Тариф для школьника 3900р', url: januarySchoolUrl }]);
        }
        keyboard.push([questionButton()]);
        const moduleNote =
          januaryModuleUrl && !lessonPrices(now).includes('2500р')
            ? '\n\nотдельный модуль за 2500р'
            : '';
        await this.bot.sendMessage(lead.uid, lessonPrices(now) + moduleNote, {
          reply_markup: { inline_keyboard: keyboard },
        });
        log.info('Montanium join link sent', { chatId: lead.uid });
        return;
      }
      await this.bot.sendMessage(lead.uid, lead.course ? courseCopy(this.copy.join) : this.copy.join, {
        reply_markup: {
          inline_keyboard: [[{ text: buttons.payment, url: paymentUrl() }], [questionButton()]],
        },
      });
      log.info('Montanium join link sent', { chatId: lead.uid });
    } finally {
      this.sendingJoin.delete(lead.uid);
    }
  }

  subscriptionIds(): number[] {
    const ids = new Set(this.productIds);
    const current = tributeSubscriptionId(paymentUrl());
    if (current !== null) ids.add(current);
    return [...ids];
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
      const products = this.subscriptionIds();
      const relevant =
        records.status === 'fulfilled'
          ? records.value.filter(
              (r) => products.includes(r.subscriptionId)
            )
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
    if (this.freeLesson) {
      const reports = await this.repo.pendingLessonReports();
      for (const { request, ...receipt } of reports) {
        if (!(await this.freeLesson.report(receipt))) break;
        await this.repo.markLessonReported(request);
      }
    }
    await this.course?.report();
    if (this.deliveryPaused) return;
    await this.course?.tick(() => this.interval !== null);
    const now = new Date(this.now());
    await this.repo.recover(now);
    await this.repo.expire(now);
    await this.workQa?.tick(() => this.interval !== null);
    if (!this.freeLesson && now.getTime() >= offerEnd()) return;
    for (const job of await this.repo.due(now)) {
      if (!this.interval) break;
      await this.deliver(job);
    }
  }

  private async canSendOffer(uid: number) {
    if ((await this.promotionsStopped(uid)) !== false) return false;
    if (await this.workQa?.held(uid)) return false;
    const access = await this.access(uid);
    if (access === 'inside') await this.repo.stop(uid, 'access');
    return access === 'outside' && await this.repo.canContinue(uid);
  }

  private scheduledCopy(job: Due, now: number, sentPdf = false) {
    const regular = { label: adventButtons().join, media: false };
    if (job.touch === 'FL2' || job.touch === 'EGD5' || job.touch === 'EG0') {
      const variant = copyStore.advent().touches[job.touch];
      if (variant) {
        const text = nameText(variant.text, job.name);
        return { ...variant, text: currentOfferCopy(text, now) };
      }
    }
    switch (job.touch) {
      case 'FL0':
      case 'EG0':
        return { ...regular, text: lessonOffer(job.segment, job.name, now) };
      case 'EGD1':
        return { ...regular, text: nameText(sampleInvite(), job.name) };
      case 'EGL12':
        return { ...regular, text: evergreenSamplePing(now) };
      case 'L15':
        return { ...regular, text: existingLessonPing(now, job.name) };
      case 'FL1':
        return { ...regular, text: practiceFollowup(job.name, !sentPdf, now) };
      case 'BFL':
        return { ...regular, text: nameText(existingLessonInvite(), job.name) };
      case 'D1':
        if (this.freeLesson) return { ...regular, text: nameText(pdfLessonInvite(), job.name) };
        break;
    }
    const touch: LegacyTouch =
      job.touch === 'FL2' || job.touch === 'EGD3' ? 'D2'
        : job.touch === 'FL3' || job.touch === 'EGD5' ? 'D3' : job.touch;
    const raw = this.copy.touch(touch, job.segment, job.name);
    const copy = job.course || (this.course && touch.startsWith('J') && evergreenSource(job.source))
      ? { ...raw, text: courseCopy(raw.text), label: courseCopy(raw.label) } : raw;
    if (now < offerEnd()) return copy;
    return { ...copy, text: currentOfferCopy(copy.text, now),
      label: copy.label.includes('4900р') ? regular.label : copy.label };
  }

  private scheduledButtons(job: Due, label: string, now: number) {
    if (job.touch === 'BFL') {
      return [[{ text: freeLessonButtons().watch_free,
        callback_data: callbackData(job, 'send_free_lesson_existing', fallbackExistingLesson) }]];
    }
    if (job.touch === 'EGD1') {
      return [[{
        text: courseButtons().sample,
        callback_data: callbackData(job, 'eg_watch_sample', fallbackExistingLesson),
      }]];
    }
    if (job.touch === 'D1') {
      return [[{
        text: adventButtons().watch_sample,
        callback_data: callbackData(job, 'free_lesson_1', fallbackLesson),
      }]];
    }
    const campaign = job.touch === 'B1' || job.touch === 'B2';
    const button: BotApi.InlineKeyboardButton = campaign
      ? joinKeyboard(job, label, `broadcast_join.${job.touch.toLowerCase()}`)
      : job.touch.startsWith('J') && now < offerEnd()
        ? { text: label, url: paymentUrl() }
        : joinKeyboard(job, label);
    const rows: BotApi.InlineKeyboardButton[][] = [[button]];
    if (job.touch === 'J1') rows.push([questionButton()]);
    if (job.touch === 'FL0') {
      rows.push([{
        text: freeLessonButtons().bonus_pdf,
        callback_data: callbackData(job, 'give_pdf_bonus', fallbackBonus),
      }]);
    }
    return rows;
  }

  private async deliver(job: Due) {
    if (this.deliveryPaused) return;
    const deadline = endsAt(job.touch, Boolean(this.freeLesson));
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
    const stopped = await this.promotionsStopped(job.uid);
    if (stopped === null) {
      await this.repo.defer(job, new Date(this.now() + guardRetry));
      return;
    }
    if (stopped) {
      await this.repo.cancelPromotions(job.uid);
      return;
    }
    if (!(await this.repo.reserve(job, new Date(this.now())))) return;
    let messageId: number | undefined;
    try {
      if (this.now() >= deadline) {
        await this.repo.finish(job, 'expired', new Date(this.now()));
        return;
      }
      let sentPdf = false;
      if ((job.touch === 'FL1' || job.touch === 'EG0') && !(await this.repo.hasPdf(job.uid))) {
        sentPdf = await this.bonusPdf(job, false);
        if ((!sentPdf && !(await this.repo.hasPdf(job.uid))) || !(await this.canSendOffer(job.uid))) {
          await this.repo.finish(job, 'partial', new Date(this.now()));
          return;
        }
      }
      const copy = this.scheduledCopy(job, this.now(), sentPdf);
      const options = { reply_markup: { inline_keyboard: this.scheduledButtons(job, copy.label, this.now()) } };
      if (copy.media) {
        const [reviews, lessons] = this.media;
        messageId = (await this.bot.sendPhoto(job.uid, reviews)).message_id;
        if ((await this.canSendOffer(job.uid)) && this.now() < deadline) {
          const current = this.scheduledCopy(job, this.now());
          const keyboard = this.scheduledButtons(job, current.label, this.now());
          messageId = (
            await this.bot.sendPhoto(job.uid, lessons, {
              caption: current.text, reply_markup: { inline_keyboard: keyboard },
            })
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
      log.warn('Montanium Telegram delivery not confirmed', {
        touch: job.touch,
        code: code ?? null,
      });
    }
  }
}
