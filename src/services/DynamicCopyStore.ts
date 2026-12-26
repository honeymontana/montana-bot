import fs from 'node:fs';
import path from 'node:path';
import { log } from '../utils/logger';
import type { CopyBundleResult } from './CrmBridge';
import { MONTANIUM_COPY_DEFAULTS } from './montaniumCopyDefaults';

export type MontaniumScopeKey =
  | 'montanium-free-lesson'
  | 'eg-python'
  | 'montanium-advent'
  | 'work-qa-drip'
  | 'montanium-common';

export interface QuestionOptionPair {
  0: string;
  1: string;
}

export interface QuestionConfig {
  text: string;
  options: [string, string][];
}

export interface FreeLessonCopyConfig {
  title: string;
  welcome_default: string;
  welcome_from_qa_under18: string;
  lesson_caption: string;
  existing_lesson_invite: string;
  pdf_lesson_invite: string;
  questions: {
    segment: QuestionConfig;
    experience: QuestionConfig;
  };
  offers: {
    work: string;
    uni: string;
    school: string;
  };
  existing_lesson_ping: string;
  practice: {
    opening_had_pdf: string;
    opening_sent_pdf: string;
    body: string;
  };
  prices: {
    before_deadline: string;
    transition: string;
    january: string;
  };
  buttons: {
    watch_free: string;
    join_now: string;
    join: string;
    bonus_pdf: string;
    sent_notice: string;
    inside_caption: string;
    pdf_already_sent: string;
  };
  timings: {
    fl0_minutes: number;
    fl1_hours: number;
    fl2_hours: number;
    fl3_hours: number;
    l15_minutes: number;
  };
}

export interface EgLessonTexts {
  announcement: string;
  reminder: string;
  nextDayReminder: string;
}

export interface EgPythonCopyConfig {
  title: string;
  welcome: string;
  questions: {
    segment: QuestionConfig;
    experience: QuestionConfig;
  };
  lessons: {
    '1': EgLessonTexts;
    '2': EgLessonTexts;
    '3': EgLessonTexts;
  };
  lesson_3_caption: string;
  final_summary: string;
  sample_invite: string;
  sample_caption: string;
  sample_ping: string;
  buttons: {
    begin: string;
    watch_template: string;
    next_part_template: string;
    pdf: string;
    sample: string;
    join: string;
    already_member: string;
    resume: string;
    answers_saved: string;
    first_lesson_opened: string;
    already_requested_next: string;
    already_requested_final: string;
    sample_already_sent: string;
  };
  timings: {
    lesson1_reminder_minutes: number;
    lesson2_reminder_minutes: number;
    lesson3_reminder_minutes: number;
    next_day_reminder_hours: number;
    after_video_minutes: number;
    unwatched_advance_12_minutes: number;
    unwatched_advance_3_minutes: number;
    egd1_hours: number;
    egd3_hours: number;
    egd5_hours: number;
    egl12_minutes: number;
  };
}

export interface AdventTouchConfig {
  text: string;
  label: string;
  media: boolean;
}

export interface AdventCopyConfig {
  title: string;
  join: string;
  pdf: {
    work: string;
    uni: string;
    school: string;
    fallback: string;
  };
  touches: Record<
    'J1' | 'J2' | 'D1' | 'D2' | 'D3' | 'D4' | 'L1' | 'B1' | 'B2' | 'B2_work' | 'B2_school',
    AdventTouchConfig
  > &
    Partial<Record<'FL2' | 'EGD5' | 'EG0', AdventTouchConfig>>;
  buttons: {
    payment: string;
    payment_url: string;
    join: string;
    watch_sample: string;
    already_inside: string;
    access_check_error: string;
  };
  timings: {
    d1_hours: number;
    d2_hours: number;
    d3_hours: number;
    d4_hours: number;
    j1_hours: number;
    j2_hours: number;
    l1_hours: number;
  };
}

export interface WorkQaStepMessage {
  key: string;
  button: string;
  url: string;
  text: string;
}

export interface WorkQaCopyConfig {
  title: string;
  messages: WorkQaStepMessage[];
  timings: {
    initial_delay_hours: number;
    followup_days: number[];
  };
}

export interface CommonCopyConfig {
  title: string;
  gate: {
    outside_text: string;
    unknown_text: string;
    subscribe_button: string;
    verify_pdf_button: string;
    verify_lesson_template: string;
    verify_default_button: string;
  };
  menu: {
    qa_welcome: string;
    qa_welcome_member: string;
    qa_conditions_button: string;
    member_welcome: string;
    guest_welcome: string;
    guest_course_button: string;
    guest_pdf_button: string;
    guest_join_button: string;
  };
  deadlines: {
    offer_end_iso: string;
    january_start_iso: string;
    january_forever_price: string;
  };
  old_offer: {
    prices: {
      old: number;
      loyal: number;
      loyalRecent: number;
      publicForever: number;
    };
    join_button: string;
    reminder_button: string;
    old_button_template: string;
    loyal_button_template: string;
    inside_text: string;
    error_text: string;
  };
}

export interface MontaniumCopyScopes {
  'montanium-free-lesson': FreeLessonCopyConfig;
  'eg-python': EgPythonCopyConfig;
  'montanium-advent': AdventCopyConfig;
  'work-qa-drip': WorkQaCopyConfig;
  'montanium-common': CommonCopyConfig;
}

export interface CopyBundleFetcher {
  fetchCopyBundle(etag?: string): Promise<CopyBundleResult>;
}

function cloneDefaults(): MontaniumCopyScopes {
  return JSON.parse(JSON.stringify(MONTANIUM_COPY_DEFAULTS)) as MontaniumCopyScopes;
}

function normalizePrices(text: string): string {
  return text.replace(
    /(?<![\d.,])(\d{1,2}[ \u00a0\u202f]\d{3}|\d+)[ \t\u00a0\u202f]*(?:₽|р(?![А-Яа-яЁё]))/g,
    (_, amount: string) => amount.replace(/\s/g, '').replace('4990', '4900') + 'р'
  );
}

function isObj(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function validStr(val: unknown, fallback: string, maxLen = 4096, normalizePrice = false): string {
  if (typeof val !== 'string') return fallback;
  const trimmed = val.trim();
  if (!trimmed) return fallback;
  const candidate = normalizePrice ? normalizePrices(val) : val;
  if (candidate.length > maxLen) return fallback;
  return candidate;
}

function validPosNum(val: unknown, fallback: number, min = 0.01, max = 10_000): number {
  if (typeof val !== 'number' || !Number.isFinite(val) || val < min || val > max) return fallback;
  return val;
}

function validHttps(val: unknown, fallback: string): string {
  if (typeof val !== 'string') return fallback;
  try {
    const parsed = new URL(val.trim());
    return parsed.protocol === 'https:' && parsed.hostname ? parsed.toString() : fallback;
  } catch {
    return fallback;
  }
}

function validIso(val: unknown, fallback: string): string {
  if (typeof val !== 'string') return fallback;
  return Number.isFinite(Date.parse(val)) ? val : fallback;
}

function mergeQuestion(raw: unknown, fallback: QuestionConfig): QuestionConfig {
  if (!isObj(raw)) return fallback;
  const text = validStr(raw.text, fallback.text, 1024);
  let options = fallback.options;
  if (Array.isArray(raw.options) && raw.options.length >= 2 && raw.options.length <= 8) {
    const parsed: [string, string][] = [];
    let ok = true;
    for (const pair of raw.options) {
      if (
        Array.isArray(pair) &&
        pair.length === 2 &&
        typeof pair[0] === 'string' &&
        pair[0].trim() &&
        typeof pair[1] === 'string' &&
        pair[1].trim() &&
        pair[1].length <= 64
      ) {
        parsed.push([pair[0].trim(), pair[1]]);
      } else {
        ok = false;
        break;
      }
    }
    if (ok) options = parsed;
  }
  return { text, options };
}

function sanitizeFreeLesson(raw: unknown, base: FreeLessonCopyConfig): FreeLessonCopyConfig | null {
  if (!isObj(raw)) return null;
  const offers = isObj(raw.offers) ? raw.offers : {};
  const practice = isObj(raw.practice) ? raw.practice : {};
  const prices = isObj(raw.prices) ? raw.prices : {};
  const buttons = isObj(raw.buttons) ? raw.buttons : {};
  const timings = isObj(raw.timings) ? raw.timings : {};
  const questions = isObj(raw.questions) ? raw.questions : {};

  return {
    title: validStr(raw.title, base.title, 200),
    welcome_default: validStr(raw.welcome_default, base.welcome_default, 4096, true),
    welcome_from_qa_under18: validStr(raw.welcome_from_qa_under18, base.welcome_from_qa_under18, 4096, true),
    lesson_caption: validStr(raw.lesson_caption, base.lesson_caption, 1024, true),
    existing_lesson_invite: validStr(raw.existing_lesson_invite, base.existing_lesson_invite, 4096, true),
    pdf_lesson_invite: validStr(raw.pdf_lesson_invite, base.pdf_lesson_invite, 4096, true),
    questions: {
      segment: mergeQuestion(questions.segment, base.questions.segment),
      experience: mergeQuestion(questions.experience, base.questions.experience),
    },
    offers: {
      work: validStr(offers.work, base.offers.work, 4096, true),
      uni: validStr(offers.uni, base.offers.uni, 4096, true),
      school: validStr(offers.school, base.offers.school, 4096, true),
    },
    existing_lesson_ping: validStr(raw.existing_lesson_ping, base.existing_lesson_ping, 4096, true),
    practice: {
      opening_had_pdf: validStr(practice.opening_had_pdf, base.practice.opening_had_pdf, 1024),
      opening_sent_pdf: validStr(practice.opening_sent_pdf, base.practice.opening_sent_pdf, 1024),
      body: validStr(practice.body, base.practice.body, 2048),
    },
    prices: {
      before_deadline: validStr(prices.before_deadline, base.prices.before_deadline, 1024, true),
      transition: validStr(prices.transition, base.prices.transition, 1024, true),
      january: validStr(prices.january, base.prices.january, 1024, true),
    },
    buttons: {
      watch_free: validStr(buttons.watch_free, base.buttons.watch_free, 64),
      join_now: validStr(buttons.join_now, base.buttons.join_now, 64),
      join: validStr(buttons.join, base.buttons.join, 64),
      bonus_pdf: validStr(buttons.bonus_pdf, base.buttons.bonus_pdf, 64),
      sent_notice: validStr(buttons.sent_notice, base.buttons.sent_notice, 512),
      inside_caption: validStr(buttons.inside_caption, base.buttons.inside_caption, 1024),
      pdf_already_sent: validStr(buttons.pdf_already_sent, base.buttons.pdf_already_sent, 512),
    },
    timings: {
      fl0_minutes: validPosNum(timings.fl0_minutes, base.timings.fl0_minutes),
      fl1_hours: validPosNum(timings.fl1_hours, base.timings.fl1_hours),
      fl2_hours: validPosNum(timings.fl2_hours, base.timings.fl2_hours),
      fl3_hours: validPosNum(timings.fl3_hours, base.timings.fl3_hours),
      l15_minutes: validPosNum(timings.l15_minutes, base.timings.l15_minutes),
    },
  };
}

function sanitizeEgPython(raw: unknown, base: EgPythonCopyConfig): EgPythonCopyConfig | null {
  if (!isObj(raw)) return null;
  const questions = isObj(raw.questions) ? raw.questions : {};
  const lessons = isObj(raw.lessons) ? raw.lessons : {};
  const buttons = isObj(raw.buttons) ? raw.buttons : {};
  const timings = isObj(raw.timings) ? raw.timings : {};

  const mergeLesson = (key: '1' | '2' | '3'): EgLessonTexts => {
    const item = isObj(lessons[key]) ? lessons[key] : {};
    const fb = base.lessons[key];
    return {
      announcement: validStr(item.announcement, fb.announcement, 4096),
      reminder: validStr(item.reminder, fb.reminder, 4096),
      nextDayReminder: validStr(item.nextDayReminder, fb.nextDayReminder, 4096),
    };
  };

  return {
    title: validStr(raw.title, base.title, 200),
    welcome: validStr(raw.welcome, base.welcome, 4096),
    questions: {
      segment: mergeQuestion(questions.segment, base.questions.segment),
      experience: mergeQuestion(questions.experience, base.questions.experience),
    },
    lessons: {
      '1': mergeLesson('1'),
      '2': mergeLesson('2'),
      '3': mergeLesson('3'),
    },
    lesson_3_caption: validStr(raw.lesson_3_caption, base.lesson_3_caption, 1024, true),
    final_summary: validStr(raw.final_summary, base.final_summary, 4096),
    sample_invite: validStr(raw.sample_invite, base.sample_invite, 4096),
    sample_caption: validStr(raw.sample_caption, base.sample_caption, 1024),
    sample_ping: validStr(raw.sample_ping, base.sample_ping, 4096, true),
    buttons: {
      begin: validStr(buttons.begin, base.buttons.begin, 64),
      watch_template: validStr(buttons.watch_template, base.buttons.watch_template, 64),
      next_part_template: validStr(buttons.next_part_template, base.buttons.next_part_template, 64),
      pdf: validStr(buttons.pdf, base.buttons.pdf, 64),
      sample: validStr(buttons.sample, base.buttons.sample, 64),
      join: validStr(buttons.join, base.buttons.join, 64),
      already_member: validStr(buttons.already_member, base.buttons.already_member, 512),
      resume: validStr(buttons.resume, base.buttons.resume, 512),
      answers_saved: validStr(buttons.answers_saved, base.buttons.answers_saved, 512),
      first_lesson_opened: validStr(buttons.first_lesson_opened, base.buttons.first_lesson_opened, 512),
      already_requested_next: validStr(buttons.already_requested_next, base.buttons.already_requested_next, 512),
      already_requested_final: validStr(buttons.already_requested_final, base.buttons.already_requested_final, 512),
      sample_already_sent: validStr(buttons.sample_already_sent, base.buttons.sample_already_sent, 512),
    },
    timings: {
      lesson1_reminder_minutes: validPosNum(timings.lesson1_reminder_minutes, base.timings.lesson1_reminder_minutes),
      lesson2_reminder_minutes: validPosNum(timings.lesson2_reminder_minutes, base.timings.lesson2_reminder_minutes),
      lesson3_reminder_minutes: validPosNum(timings.lesson3_reminder_minutes, base.timings.lesson3_reminder_minutes),
      next_day_reminder_hours: validPosNum(timings.next_day_reminder_hours, base.timings.next_day_reminder_hours),
      after_video_minutes: validPosNum(timings.after_video_minutes, base.timings.after_video_minutes),
      unwatched_advance_12_minutes: validPosNum(
        timings.unwatched_advance_12_minutes,
        base.timings.unwatched_advance_12_minutes
      ),
      unwatched_advance_3_minutes: validPosNum(
        timings.unwatched_advance_3_minutes,
        base.timings.unwatched_advance_3_minutes
      ),
      egd1_hours: validPosNum(timings.egd1_hours, base.timings.egd1_hours),
      egd3_hours: validPosNum(timings.egd3_hours, base.timings.egd3_hours),
      egd5_hours: validPosNum(timings.egd5_hours, base.timings.egd5_hours),
      egl12_minutes: validPosNum(timings.egl12_minutes, base.timings.egl12_minutes),
    },
  };
}

function sanitizeAdvent(raw: unknown, base: AdventCopyConfig): AdventCopyConfig | null {
  if (!isObj(raw)) return null;
  const pdf = isObj(raw.pdf) ? raw.pdf : {};
  const touchesRaw = isObj(raw.touches) ? raw.touches : {};
  const buttons = isObj(raw.buttons) ? raw.buttons : {};
  const timings = isObj(raw.timings) ? raw.timings : {};

  const touchKeys = [
    'J1',
    'J2',
    'D1',
    'D2',
    'D3',
    'D4',
    'L1',
    'B1',
    'B2',
    'B2_work',
    'B2_school',
  ] as const;

  const touches = {} as AdventCopyConfig['touches'];
  for (const key of touchKeys) {
    const fb = base.touches[key];
    const item = isObj(touchesRaw[key]) ? touchesRaw[key] : {};
    const media = typeof item.media === 'boolean' ? item.media : fb.media;
    touches[key] = {
      media,
      text: validStr(item.text, fb.text, media ? 1024 : 4096, true),
      label: validStr(item.label, fb.label, 64, true),
    };
  }

  // Older revisions have no overrides. Keep their inherited copy on rollback.
  for (const key of ['FL2', 'EGD5', 'EG0'] as const) {
    const item = touchesRaw[key];
    if (!isObj(item)) continue;
    const media = key === 'FL2';
    const text = validStr(item.text, '', media ? 850 : 4096, true);
    const label = validStr(item.label, '', 64, true);
    if (text && label) touches[key] = { text, label, media };
  }
  return {
    title: validStr(raw.title, base.title, 200),
    join: validStr(raw.join, base.join, 4096, true),
    pdf: {
      work: validStr(pdf.work, base.pdf.work, 4096, true),
      uni: validStr(pdf.uni, base.pdf.uni, 4096, true),
      school: validStr(pdf.school, base.pdf.school, 4096, true),
      fallback: validStr(pdf.fallback, base.pdf.fallback, 4096, true),
    },
    touches,
    buttons: {
      payment: validStr(buttons.payment, base.buttons.payment, 64),
      payment_url: validHttps(buttons.payment_url, base.buttons.payment_url),
      join: validStr(buttons.join, base.buttons.join, 64),
      watch_sample: validStr(buttons.watch_sample, base.buttons.watch_sample, 64),
      already_inside: validStr(buttons.already_inside, base.buttons.already_inside, 512),
      access_check_error: validStr(buttons.access_check_error, base.buttons.access_check_error, 512),
    },
    timings: {
      d1_hours: validPosNum(timings.d1_hours, base.timings.d1_hours),
      d2_hours: validPosNum(timings.d2_hours, base.timings.d2_hours),
      d3_hours: validPosNum(timings.d3_hours, base.timings.d3_hours),
      d4_hours: validPosNum(timings.d4_hours, base.timings.d4_hours),
      j1_hours: validPosNum(timings.j1_hours, base.timings.j1_hours),
      j2_hours: validPosNum(timings.j2_hours, base.timings.j2_hours),
      l1_hours: validPosNum(timings.l1_hours, base.timings.l1_hours),
    },
  };
}

function sanitizeWorkQa(raw: unknown, base: WorkQaCopyConfig): WorkQaCopyConfig | null {
  if (!isObj(raw)) return null;
  const timings = isObj(raw.timings) ? raw.timings : {};

  let messages = base.messages;
  if (Array.isArray(raw.messages) && raw.messages.length === base.messages.length) {
    messages = base.messages.map((fb, idx) => {
      const item = isObj(raw.messages && (raw.messages as unknown[])[idx])
        ? ((raw.messages as unknown[])[idx] as Record<string, unknown>)
        : {};
      return {
        key: fb.key,
        button: validStr(item.button, fb.button, 64),
        url: validHttps(item.url, fb.url),
        text: validStr(item.text, fb.text, 4096),
      };
    });
  }

  let followupDays = base.timings.followup_days;
  if (
    Array.isArray(timings.followup_days) &&
    timings.followup_days.length === base.timings.followup_days.length &&
    timings.followup_days.every((d) => typeof d === 'number' && Number.isFinite(d) && d > 0 && d <= 90)
  ) {
    followupDays = [...(timings.followup_days as number[])];
  }

  return {
    title: validStr(raw.title, base.title, 200),
    messages,
    timings: {
      initial_delay_hours: validPosNum(timings.initial_delay_hours, base.timings.initial_delay_hours),
      followup_days: followupDays,
    },
  };
}

function sanitizeCommon(raw: unknown, base: CommonCopyConfig): CommonCopyConfig | null {
  if (!isObj(raw)) return null;
  const gate = isObj(raw.gate) ? raw.gate : {};
  const menu = isObj(raw.menu) ? raw.menu : {};
  const deadlines = isObj(raw.deadlines) ? raw.deadlines : {};
  const oldOffer = isObj(raw.old_offer) ? raw.old_offer : {};
  const oldPrices = isObj(oldOffer.prices) ? oldOffer.prices : {};

  return {
    title: validStr(raw.title, base.title, 200),
    gate: {
      outside_text: validStr(gate.outside_text, base.gate.outside_text, 2048),
      unknown_text: validStr(gate.unknown_text, base.gate.unknown_text, 1024),
      subscribe_button: validStr(gate.subscribe_button, base.gate.subscribe_button, 64),
      verify_pdf_button: validStr(gate.verify_pdf_button, base.gate.verify_pdf_button, 64),
      verify_lesson_template: validStr(gate.verify_lesson_template, base.gate.verify_lesson_template, 64),
      verify_default_button: validStr(gate.verify_default_button, base.gate.verify_default_button, 64),
    },
    menu: {
      qa_welcome: validStr(menu.qa_welcome, base.menu.qa_welcome, 4096),
      qa_welcome_member: validStr(menu.qa_welcome_member, base.menu.qa_welcome_member, 4096),
      qa_conditions_button: validStr(menu.qa_conditions_button, base.menu.qa_conditions_button, 64),
      member_welcome: validStr(menu.member_welcome, base.menu.member_welcome, 4096),
      guest_welcome: validStr(menu.guest_welcome, base.menu.guest_welcome, 4096),
      guest_course_button: validStr(menu.guest_course_button, base.menu.guest_course_button, 64),
      guest_pdf_button: validStr(menu.guest_pdf_button, base.menu.guest_pdf_button, 64),
      guest_join_button: validStr(menu.guest_join_button, base.menu.guest_join_button, 64),
    },
    deadlines: {
      offer_end_iso: validIso(deadlines.offer_end_iso, base.deadlines.offer_end_iso),
      january_start_iso: validIso(deadlines.january_start_iso, base.deadlines.january_start_iso),
      january_forever_price: validStr(
        deadlines.january_forever_price,
        base.deadlines.january_forever_price,
        32,
        true
      ),
    },
    old_offer: {
      prices: {
        old: Math.round(validPosNum(oldPrices.old, base.old_offer.prices.old, 1, 1_000_000)),
        loyal: Math.round(validPosNum(oldPrices.loyal, base.old_offer.prices.loyal, 1, 1_000_000)),
        loyalRecent: Math.round(
          validPosNum(oldPrices.loyalRecent, base.old_offer.prices.loyalRecent, 1, 1_000_000)
        ),
        publicForever: Math.round(
          validPosNum(oldPrices.publicForever, base.old_offer.prices.publicForever, 1, 1_000_000)
        ),
      },
      join_button: validStr(oldOffer.join_button, base.old_offer.join_button, 64),
      reminder_button: validStr(oldOffer.reminder_button, base.old_offer.reminder_button, 64),
      old_button_template: validStr(oldOffer.old_button_template, base.old_offer.old_button_template, 64),
      loyal_button_template: validStr(oldOffer.loyal_button_template, base.old_offer.loyal_button_template, 64),
      inside_text: validStr(oldOffer.inside_text, base.old_offer.inside_text, 2048),
      error_text: validStr(oldOffer.error_text, base.old_offer.error_text, 1024),
    },
  };
}

interface DiskCachePayload {
  etag: string;
  revisions: Record<string, number>;
  scopes: Record<string, unknown>;
}

export class DynamicCopyStore {
  private readonly defaults: MontaniumCopyScopes = cloneDefaults();
  private state: MontaniumCopyScopes = cloneDefaults();
  private readonly appliedScopes = new Set<MontaniumScopeKey>();
  private etagValue: string | undefined;
  private revisionsMap: Record<string, number> = {};
  private timer: NodeJS.Timeout | null = null;
  private syncing: Promise<boolean> | null = null;
  private readonly cacheFile: string;

  constructor(cacheFile = path.resolve(process.cwd(), 'data/crm-copy-cache.json')) {
    this.cacheFile = cacheFile;
  }

  get etag(): string | undefined {
    return this.etagValue;
  }

  get revisions(): Readonly<Record<string, number>> {
    return this.revisionsMap;
  }

  hasRemote(scope: MontaniumScopeKey): boolean {
    return this.appliedScopes.has(scope);
  }

  freeLesson(): FreeLessonCopyConfig {
    return this.state['montanium-free-lesson'];
  }

  egPython(): EgPythonCopyConfig {
    return this.state['eg-python'];
  }

  advent(): AdventCopyConfig {
    return this.state['montanium-advent'];
  }

  workQa(): WorkQaCopyConfig {
    return this.state['work-qa-drip'];
  }

  common(): CommonCopyConfig {
    return this.state['montanium-common'];
  }

  applyBundle(
    scopes: Record<string, unknown>,
    meta?: { etag?: string; revisions?: Record<string, number> }
  ): MontaniumScopeKey[] {
    const updated: MontaniumScopeKey[] = [];

    if ('montanium-free-lesson' in scopes) {
      const next = sanitizeFreeLesson(scopes['montanium-free-lesson'], this.defaults['montanium-free-lesson']);
      if (next) {
        this.state['montanium-free-lesson'] = next;
        this.appliedScopes.add('montanium-free-lesson');
        updated.push('montanium-free-lesson');
      }
    }
    if ('eg-python' in scopes) {
      const next = sanitizeEgPython(scopes['eg-python'], this.defaults['eg-python']);
      if (next) {
        this.state['eg-python'] = next;
        this.appliedScopes.add('eg-python');
        updated.push('eg-python');
      }
    }
    if ('montanium-advent' in scopes) {
      const next = sanitizeAdvent(scopes['montanium-advent'], this.defaults['montanium-advent']);
      if (next) {
        this.state['montanium-advent'] = next;
        this.appliedScopes.add('montanium-advent');
        updated.push('montanium-advent');
      }
    }
    if ('work-qa-drip' in scopes) {
      const next = sanitizeWorkQa(scopes['work-qa-drip'], this.defaults['work-qa-drip']);
      if (next) {
        this.state['work-qa-drip'] = next;
        this.appliedScopes.add('work-qa-drip');
        updated.push('work-qa-drip');
      }
    }
    if ('montanium-common' in scopes) {
      const next = sanitizeCommon(scopes['montanium-common'], this.defaults['montanium-common']);
      if (next) {
        this.state['montanium-common'] = next;
        this.appliedScopes.add('montanium-common');
        updated.push('montanium-common');
      }
    }

    if (updated.length > 0) {
      if (meta?.etag !== undefined) this.etagValue = meta.etag || undefined;
      if (meta?.revisions) this.revisionsMap = { ...this.revisionsMap, ...meta.revisions };
    }
    return updated;
  }

  loadDiskCache(): boolean {
    try {
      if (!fs.existsSync(this.cacheFile)) return false;
      const raw = JSON.parse(fs.readFileSync(this.cacheFile, 'utf8')) as Partial<DiskCachePayload>;
      if (!raw || !isObj(raw.scopes)) return false;
      const applied = this.applyBundle(raw.scopes, {
        etag: typeof raw.etag === 'string' ? raw.etag : undefined,
        revisions: isObj(raw.revisions) ? (raw.revisions as Record<string, number>) : undefined,
      });
      return applied.length > 0;
    } catch (error) {
      log.warn('CRM copy cache could not be read, falling back to built-in defaults', {
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  private saveDiskCache(payload: DiskCachePayload): void {
    try {
      const dir = path.dirname(this.cacheFile);
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${this.cacheFile}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
      fs.renameSync(tmp, this.cacheFile);
    } catch (error) {
      log.warn('CRM copy cache could not be persisted', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async syncOnce(fetcher: CopyBundleFetcher): Promise<boolean> {
    if (this.syncing) return this.syncing;
    this.syncing = (async () => {
      const res = await fetcher.fetchCopyBundle(this.etagValue);
      if (res.status === 'not_modified' || res.status === 'error') {
        return false;
      }
      const applied = this.applyBundle(res.scopes, {
        etag: res.etag,
        revisions: res.revisions,
      });
      if (applied.length > 0) {
        this.saveDiskCache({
          etag: res.etag,
          revisions: this.revisionsMap,
          scopes: res.scopes,
        });
        log.info('Synced live funnel copy from GigaCRM', {
          etag: res.etag,
          revisions: this.revisionsMap,
          scopes: applied,
        });
        return true;
      }
      return false;
    })().finally(() => {
      this.syncing = null;
    });
    return this.syncing;
  }

  startPolling(fetcher: CopyBundleFetcher, intervalMs = 30_000): void {
    this.stopPolling();
    this.loadDiskCache();
    void this.syncOnce(fetcher);
    this.timer = setInterval(() => {
      void this.syncOnce(fetcher);
    }, intervalMs);
    this.timer.unref?.();
  }

  stopPolling(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  resetForTests(): void {
    this.stopPolling();
    this.state = cloneDefaults();
    this.appliedScopes.clear();
    this.etagValue = undefined;
    this.revisionsMap = {};
  }
}

export const copyStore = new DynamicCopyStore();
