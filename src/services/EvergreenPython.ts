import type TelegramBot from 'node-telegram-bot-api';
import { log } from '../utils/logger';
import { EvergreenPythonRepository } from '../repositories/EvergreenPythonRepository';
import type { CourseDue, CourseLead } from '../repositories/EvergreenPythonRepository';
import { nameText, offerEnd } from './MontaniumCopy';
import {
  courseButtons,
  courseFinalSummary,
  courseLesson3Caption,
  courseLessonCopy,
  courseQuestions,
  courseWelcome,
} from './EvergreenPythonCopy';
import type { CourseLesson } from './EvergreenPythonCopy';
import type { LessonReceipt } from './MontaniumFreeLessonCopy';
import type { PublicChannelGate } from './PublicChannelGate';

type Access = 'inside' | 'outside' | 'unknown';
type AnnounceKind = 'announcement' | 'reminder' | 'nextDayReminder';

export interface CourseMedia {
  chatId: string;
  ids: readonly [number, number, number, number?];
}

interface CourseHooks {
  promotionsStopped(uid: number): Promise<boolean | null>;
  access(uid: number): Promise<Access>;
  stop(uid: number, reason: 'access' | 'unreachable'): Promise<void>;
  finish(lead: CourseLead): Promise<void>;
  report(receipt: LessonReceipt): Promise<boolean>;
}

function button(lead: CourseLead, text: string, action: string): TelegramBot.InlineKeyboardButton {
  return { text, callback_data: `e:${lead.enrollment}:${action}` };
}

function watch(lead: CourseLead, lesson: CourseLesson) {
  return button(
    lead,
    courseButtons().watch_template.replace('{{lesson}}', String(lesson)),
    `eg_watch${lesson}`
  );
}

function nextPart(lead: CourseLead, nextLesson: CourseLesson) {
  return button(
    lead,
    courseButtons().next_part_template.replace('{{lesson}}', String(nextLesson)),
    `eg_watch${nextLesson}`
  );
}

function lesson3Buttons(lead: CourseLead): TelegramBot.InlineKeyboardButton[][] {
  const buttons = courseButtons();
  return [
    [button(lead, buttons.sample, 'eg_watch_sample')],
    [button(lead, buttons.pdf, 'give_pdf_bonus')],
    [button(lead, buttons.join, 'join')],
  ];
}

export class EvergreenPython {
  private readonly repo = new EvergreenPythonRepository();

  constructor(
    private readonly bot: TelegramBot,
    private readonly gate: PublicChannelGate,
    private readonly media: CourseMedia,
    private readonly hooks: CourseHooks,
    private readonly now = Date.now,
  ) {}

  async start(lead: CourseLead) {
    if (await this.hooks.access(lead.uid) === 'inside') {
      await this.openForMember(lead);
      return;
    }
    if (await this.sendResume(lead)) return;
    await this.bot.sendMessage(lead.uid, nameText(courseWelcome(), lead.name), {
      reply_markup: { inline_keyboard: [[button(lead, courseButtons().begin, 'eg_begin')]] },
    });
  }

  private async openForMember(lead: CourseLead, showKeyboard = true) {
    await this.hooks.stop(lead.uid, 'access');
    await this.repo.open(lead, new Date(this.now()), true);
    if (showKeyboard) {
      await this.bot.sendMessage(lead.uid, courseButtons().already_member, {
        reply_markup: { inline_keyboard: ([1, 2, 3] as const).map(lesson => [watch(lead, lesson)]) },
      });
    }
  }

  private async sendResume(lead: CourseLead) {
    const run = await this.repo.current(lead);
    if (!run) return false;
    const keyboard = [[watch(lead, run.opened)]];
    if (run.opened === 3 && await this.hooks.access(lead.uid) === 'outside') {
      keyboard.push(...lesson3Buttons(lead));
    }
    await this.bot.sendMessage(lead.uid, courseButtons().resume, {
      reply_markup: { inline_keyboard: keyboard },
    });
    return true;
  }

  async continue(lead: CourseLead, experience: string | null | undefined, messageId: number, verifying: boolean) {
    if (await this.hooks.access(lead.uid) === 'inside') {
      await this.openForMember(lead);
      return;
    }
    if (await this.sendResume(lead)) return;
    const question = !lead.segment ? 'segment' : !experience ? 'experience' : null;
    if (question) {
      const step = courseQuestions()[question];
      await this.edit(lead, messageId, step.text, step.options.map(([value, label]) => [
        button(lead, label, `eg_${question}.${value}`),
      ]));
      return;
    }
    if (!verifying) await this.edit(lead, messageId, courseButtons().answers_saved, []);
    const retry = button(lead, '', 'eg_verify').callback_data!;
    if (!(await this.gate.allow(lead.uid, retry, 'урок 1'))) return;
    if (await this.repo.open(lead, new Date(this.now()))) await this.announce(lead, 1, 'announcement');
    if (verifying) await this.edit(lead, messageId, courseButtons().first_lesson_opened, []);
  }

  private async edit(lead: CourseLead, messageId: number, text: string, keyboard: TelegramBot.InlineKeyboardButton[][]) {
    try {
      await this.bot.editMessageText(text, {
        chat_id: lead.uid, message_id: messageId, reply_markup: { inline_keyboard: keyboard },
      });
    } catch (error) {
      const description = (error as { response?: { body?: { description?: string } } }).response?.body?.description;
      if (!description?.includes('message is not modified')) throw error;
    }
  }

  private async announce(lead: CourseLead, lesson: CourseLesson, kind: AnnounceKind) {
    const copy = courseLessonCopy(lesson);
    await this.bot.sendMessage(lead.uid, copy[kind], {
      reply_markup: { inline_keyboard: [[watch(lead, lesson)]] },
    });
  }

  async video(lead: CourseLead, lesson: CourseLesson) {
    const access = await this.hooks.access(lead.uid);
    if (access === 'inside') await this.openForMember(lead, false);
    const claimed = await this.repo.claimVideo(lead, lesson, new Date(this.now()));
    if (claimed.kind === 'unavailable') return;
    const buttons = courseButtons();
    if (claimed.kind === 'already') {
      const next = lesson < 3
        ? { reply_markup: { inline_keyboard: [[nextPart(lead, (lesson + 1) as CourseLesson)]] } }
        : undefined;
      await this.bot.sendMessage(
        lead.uid,
        lesson < 3
          ? buttons.already_requested_next
          : buttons.already_requested_final,
        next,
      );
      return;
    }
    const source = lesson === 3 && this.now() >= offerEnd() ? this.media.ids[3] : this.media.ids[lesson - 1];
    const outsideLesson3 = access === 'outside' && lesson === 3;
    const options = lesson < 3
      ? { reply_markup: { inline_keyboard: [[nextPart(lead, (lesson + 1) as CourseLesson)]] } }
      : outsideLesson3
        ? { reply_markup: { inline_keyboard: lesson3Buttons(lead) } }
        : access === 'unknown' && lesson === 3
          ? { reply_markup: { inline_keyboard: [[button(lead, buttons.pdf, 'give_pdf_bonus')]] } }
          : {};
    const caption = outsideLesson3 ? courseLesson3Caption(this.now()) : `Урок ${lesson} из 3`;
    try {
      const sent = source
        ? await this.bot.copyMessage(lead.uid, this.media.chatId, source, {
          caption, protect_content: true, ...options,
        })
        : await this.bot.sendMessage(lead.uid, courseFinalSummary(), options);
      await this.repo.delivered(lead, lesson, claimed.version, sent.message_id, new Date(this.now()), Boolean(source));
    } catch (error) {
      const code = (error as { response?: { body?: { error_code?: number } } }).response?.body?.error_code;
      if (code && code >= 400 && code < 500) await this.repo.allowRetry(lead, lesson);
      if (code === 403) await this.pause(lead.uid, 'unreachable');
      log.warn('Evergreen Python video delivery not confirmed', { lesson, code: code ?? null });
    }
  }

  async pause(uid: number, reason?: 'unreachable') {
    if (reason) await this.hooks.stop(uid, reason);
    await this.repo.pause(uid);
  }

  async report() {
    for (const receipt of await this.repo.pendingReports()) {
      if (!(await this.hooks.report(receipt))) break;
      await this.repo.markReported(receipt);
    }
  }

  async tick(active: () => boolean) {
    for (const job of await this.repo.due(new Date(this.now()))) {
      if (!active()) break;
      try {
        await this.deliver(job);
      } catch (error) {
        const code = (error as { response?: { body?: { error_code?: number } } }).response?.body?.error_code;
        if (code === 403) await this.pause(job.uid, 'unreachable');
        log.warn('Evergreen Python timer delivery not confirmed', { action: job.action, code: code ?? null });
      }
    }
  }

  private async deliver(job: CourseDue) {
    const access = await this.hooks.access(job.uid);
    if (access === 'inside') {
      await this.openForMember(job, false);
      return;
    }
    if (access === 'unknown') {
      await this.repo.defer(job, new Date(this.now() + 10 * 60_000));
      return;
    }
    const stopped = await this.hooks.promotionsStopped(job.uid);
    if (stopped === null) {
      await this.repo.defer(job, new Date(this.now() + 10 * 60_000));
      return;
    }
    // Let the course unlock normally, without the scheduled reminder or upsell.
    if (!(await this.repo.advance(job, new Date(this.now()))) || stopped) return;
    if (job.action === 'finish') {
      await this.hooks.finish(job);
      return;
    }
    const number = job.action === 'announce' ? job.opened + 1 as CourseLesson : job.opened;
    const kind: AnnounceKind =
      job.action === 'reminder_24h' ? 'nextDayReminder'
        : job.action === 'reminder' ? 'reminder' : 'announcement';
    await this.announce(job, number, kind);
  }
}
