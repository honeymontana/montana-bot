import { JANUARY_START, nameText, OFFER_END, Segment } from './MontaniumCopy';

export const LESSON_ENTRY_SOURCES = [
  'free_lesson', 'stream_live_emig', 'yt_python_base', 'from_qa_under18', 'eg_python',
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

export const PDF_LESSON_INVITE = `{{name}}, ну как, открыл PDF с задачами?

Попробуй решить хотя бы одну задачу из уровня 1 руками и прогнать свой код через промпт из PDF.

Если интересно, как я объясняю Python, держи один из первых уроков курса. Он идёт восемь минут.`;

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

const OFFERS = {
  work: `Ну как урок, {{name}}?

Если такой формат заходит, внутри Montanium тебя ждёт весь фундамент по порядку:
• база Python, уже 20+ коротких уроков с кодом
• дальше инструменты разработчика, Linux и база Си
• библиотека гайдов за два года: деньги, английский с ИИ, тайм-менеджмент, продуктивность, нетворкинг, медийка и вайбкодинг
• записи закрытых стримов (включая Влада Тена), чат и Discord

Клубу уже два года, он постоянно обновляется.`,
  uni: `Ну как подача, {{name}}?

В Montanium можно добрать практику, которой часто не хватает в универе:
• 20+ коротких уроков по базе Python, дальше Linux и Си
• гайды об учёбе, английском с ИИ, нетворкинге, деньгах, медийке и продуктивности
• записи стримов (включая Влада Тена), чат и Discord

С доступом навсегда тебе будут доступны и следующие обновления клуба.`,
  school: `Ну как урок, {{name}}?

Если хочешь начать кодить ещё в школе или попробовать олимпиады, в Montanium есть с чего начать:
• 20+ уроков базы Python, дальше Linux и Си
• отдельный гайд про поиск первых проектов и работы в IT до 18
• гайды по английскому с ИИ, учёбе, деньгам и медийке
• живой чат и Discord, где можно спросить про код`,
} as const;

export function lessonWelcome(source: LessonEntrySource, name: string | null): string {
  if (source === 'from_qa_under18') {
    return nameText(`Йоу, {{name}}! Раз на QA-наставничество пока рано из-за возраста, лови другой вариант.

В Montanium есть база Python, материалы по Linux и отдельный гайд про первые проекты и работу в IT до 18. Можешь бесплатно глянуть один из первых уроков курса. Он идёт восемь минут.`, name);
  }
  return nameText(`Йоу, {{name}}! Ты в боте Montanium, моего закрытого IT-клуба. Веду его уже два года.

Внутри идём от базы Python, Linux и Си до проектов и AI-инженерии. Плюс мои гайды, чат и Discord.

Чтобы не покупать кота в мешке, можешь бесплатно посмотреть один из первых уроков курса по Python. Он идёт восемь минут. Если уже всё знаешь про клуб, можешь сразу зайти.`, name);
}

export function lessonPrices(now: number): string {
  if (now < OFFER_END) {
    return 'До 31 декабря:\n3 месяца: 2290р (с 1 января 2990р)\nНавсегда: 4900р (с 1 января 9900р)';
  }
  if (now < JANUARY_START) return 'С 1 января навсегда будет стоить 9900р.';
  return '3 месяца: 2990р\nНавсегда: 9900р\nОтдельный модуль: 2500р.';
}

export function lessonOffer(segment: Segment, name: string | null, now: number): string {
  return nameText(OFFERS[segment ?? 'work'], name) + '\n\n' + lessonPrices(now);
}

export function existingLessonPing(now: number): string {
  return 'Ну как подача? В Montanium уже лежат 20+ таких уроков по Python. Дальше Linux и Си, плюс гайды, чат и Discord.\n\n'
    + lessonPrices(now);
}

export function practiceFollowup(name: string | null, hadPdf: boolean, now: number): string {
  const opening = hadPdf
    ? 'Бери пару задач из PDF со стрима и попробуй решить их руками.'
    : 'Закинул бонусом мой PDF с задачами по уровням и промптом, который проверяет код по стилю и ошибкам.';
  return nameText(`{{name}}, ${opening}

Попробуй сегодня потыкать Python в терминале и решить пару задач. Если хочешь пройти всю базу Python, Linux и Си в одном клубе, вот условия Montanium.

${lessonPrices(now)}`, name);
}

export function currentOfferCopy(text: string, now: number): string {
  if (now < OFFER_END) return text;
  const paragraphs = text.split(/\n\n/).filter(paragraph => !/4900р|2290р|9900р/.test(paragraph));
  return [...paragraphs, lessonPrices(now)].join('\n\n');
}
