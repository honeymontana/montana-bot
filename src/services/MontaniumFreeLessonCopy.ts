import { MONTANIUM_COPY_DEFAULTS } from './montaniumCopyDefaults';
import { copyStore } from './DynamicCopyStore';
import { januaryStart, nameText, offerEnd, Segment } from './MontaniumCopy';

export const LESSON_ENTRY_SOURCES = [
  'free_lesson', 'site_free_lesson', 'stream_live_emig', 'yt_python_base', 'from_qa_under18', 'eg_python',
] as const;
export type LessonEntrySource = (typeof LESSON_ENTRY_SOURCES)[number];
export type EvergreenSource = 'eg_python' | `eg_python_${string}`;
export type LessonSource = LessonEntrySource | EvergreenSource | 'pdf_drip' | 'existing_broadcast';
export type LessonFollowup = 'none' | 'ping' | 'series' | 'eg_ping';

export interface LessonMedia {
  chatId: string;
  messageId: number;
}

export interface LessonReceipt {
  telegram_id: number;
  telegram_message_id: number;
  source_funnel: LessonSource;
  enrollment_id: string | null;
  lesson_number?: 1 | 2 | 3;
}

export function lessonSource(text: string | undefined): LessonEntrySource | null {
  const command = text?.trim().split(/\s+/);
  if (command?.length !== 2 || command[0] !== '/start') return null;
  return LESSON_ENTRY_SOURCES.find(source => source === command[1]) ?? null;
}

const defaults = MONTANIUM_COPY_DEFAULTS['montanium-free-lesson'];
export const LESSON_CAPTION = defaults.lesson_caption;
export const EXISTING_LESSON_INVITE = defaults.existing_lesson_invite;
export const PDF_LESSON_INVITE = defaults.pdf_lesson_invite;
export const LESSON_QUESTIONS = defaults.questions;

export function lessonCaption(): string {
  return copyStore.freeLesson().lesson_caption;
}

export function existingLessonInvite(): string {
  return copyStore.freeLesson().existing_lesson_invite;
}

export function pdfLessonInvite(): string {
  return copyStore.freeLesson().pdf_lesson_invite;
}

export function lessonQuestions() {
  return copyStore.freeLesson().questions;
}

export function freeLessonButtons() {
  return copyStore.freeLesson().buttons;
}

export function freeLessonTimings() {
  return copyStore.freeLesson().timings;
}

export function lessonWelcome(source: LessonEntrySource, name: string | null): string {
  const fl = copyStore.freeLesson();
  if (source === 'from_qa_under18') {
    return nameText(fl.welcome_from_qa_under18, name);
  }
  return nameText(fl.welcome_default, name);
}

export function lessonPrices(now: number): string {
  const prices = copyStore.freeLesson().prices;
  if (now < offerEnd()) {
    return prices.before_deadline;
  }
  if (now < januaryStart()) return prices.transition;
  return prices.january;
}

export function lessonOffer(segment: Segment, name: string | null, now: number): string {
  const offers = copyStore.freeLesson().offers;
  return currentOfferCopy(nameText(offers[segment ?? 'work'], name), now);
}

export function existingLessonPing(now: number, name: string | null = null): string {
  return currentOfferCopy(nameText(copyStore.freeLesson().existing_lesson_ping, name), now);
}

export function practiceFollowup(name: string | null, hadPdf: boolean, now: number): string {
  const practice = copyStore.freeLesson().practice;
  const opening = hadPdf ? practice.opening_had_pdf : practice.opening_sent_pdf;
  return currentOfferCopy(nameText(`{{name}}, ${opening}\n\n${practice.body}`, name), now);
}

export function currentOfferCopy(text: string, now: number): string {
  // The new price replaces an existing offer. Educational copy has no price footer.
  const price = /4900р|2290р|9900р|9990р/;
  if (now < offerEnd() || !price.test(text)) return text;
  const paragraphs = text.split(/\n\n/).filter((paragraph) => !price.test(paragraph));
  return [...paragraphs, lessonPrices(now)].join('\n\n');
}
