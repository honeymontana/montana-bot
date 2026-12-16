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

export const LESSON_CAPTION = `Лови один из первых уроков курса по базе Python прямо из Montanium (8 минут).

Выложил как есть, чтобы ты увидел мой стиль объяснения. На уроке разбираем терминал, байты, типы и REPL.

Если заходит такая подача, внутри уже лежат 20+ уроков по Python. Дальше пойдут Linux, инструменты разработчика и Си. Плюс мои гайды, чат и Discord.`;

export const EXISTING_LESSON_INVITE = `Йоу, {{name}}! Многие спрашивали, как вообще выглядят уроки внутри Montanium, чтобы не брать кота в мешке.

Выложил один из первых уроков курса по базе Python прямо сюда в бот бесплатно. Восемь минут про терминал, байты, типы и REPL. Посмотри и сам оцени подачу.`;

export const PDF_LESSON_INVITE = `{{name}}, знаю судьбу 90% полезных файлов в Телеграме: открыл, пробежал глазами за десять секунд, закинул в «Избранное» и пошёл смотреть двадцатый ролик на Ютубе про вкат в айти. Мозгу приятно, будто ты при деле, а по факту ноль движения.

Сделай сегодня один короткий эксперимент на 10 минут: возьми любую задачу первого уровня из PDF, закрой все нейронки, напиши эти десять строк кода руками и прогони их через промпт проверки из файла. Голова включится сильнее, чем за неделю просмотра чужих разборов.

И чтобы ты сразу увидел на деле, как должна объясняться база без вузовской духоты, открыл тебе реальный 8-минутный урок прямо изнутри Montanium: с первых минут лезем в терминал, устройство байтов в памяти, типы данных и живой REPL.`;

export const LESSON_QUESTIONS = {
  segment: {
    text: 'Открою урок через пару секунд, сначала два коротких вопроса, чтобы понимать, кто ко мне приходит.\n\n1 из 2. Какой вариант про тебя?',
    options: [['school', 'Учусь в школе'], ['uni', 'Учусь в вузе/колледже'], ['work', 'Работаю']],
  },
  experience: {
    text: '2 из 2. Какой у тебя сейчас опыт с кодом?',
    options: [['zero', 'Начинаю с нуля'], ['tried', 'Уже пробовал кодить'], ['projects', 'Уже пишу проекты']],
  },
} as const;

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

function capitalizeLeading(text: string): string {
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

export function lessonOffer(segment: Segment, name: string | null, now: number): string {
  const offers = copyStore.freeLesson().offers;
  return currentOfferCopy(capitalizeLeading(nameText(offers[segment ?? 'work'], name)), now);
}

export function existingLessonPing(now: number, name: string | null = null): string {
  return currentOfferCopy(capitalizeLeading(nameText(copyStore.freeLesson().existing_lesson_ping, name)), now);
}

export function practiceFollowup(name: string | null, hadPdf: boolean, now: number): string {
  const practice = copyStore.freeLesson().practice;
  const opening = hadPdf ? practice.opening_had_pdf : practice.opening_sent_pdf;
  return nameText(`{{name}}, ${opening}\n\n${practice.body}\n\n${lessonPrices(now)}`, name);
}

export function currentOfferCopy(text: string, now: number): string {
  if (now < offerEnd()) return text;
  const paragraphs = text.split(/\n\n/).filter(paragraph => !/4900р|2290р|9900р/.test(paragraph));
  return [...paragraphs, lessonPrices(now)].join('\n\n');
}
