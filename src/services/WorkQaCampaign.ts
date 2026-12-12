import type TelegramBot from 'node-telegram-bot-api';
import { WorkQaRepository, type WorkQaJob } from '../repositories/WorkQaRepository';
import { log } from '../utils/logger';

const statusRetry = 10 * 60_000;

const messages = [
  {
    key: 'intro',
    button: 'Открыть первый урок по QA',
    text: [
      'Когда у тебя уже есть основная работа, счета и график 5/2, у входа в IT появляется совсем другая математика времени, о которой редко говорят вслух на YouTube.',
      '',
      'Смотри, давай честно разделим две цели. Если ты хочешь понимать код для себя, автоматизировать рабочие задачи или строить собственные digital-продукты по пути инди-хакера, база Python в Montanium закроет это идеально.',
      '',
      'Но если твоя главная задача на ближайшие полгода: уйти с текущей работы в продуктовую IT-команду на хорошие деньги, лобовой штурм джун-бэкенда по два часа после смены занимает у большинства взрослых 1–1,5 года. Ты банально конкурируешь за одну стартовую вакансию со студентами, у которых свободны все двенадцать часов в сутки.',
      '',
      'У работающих взрослых есть гораздо более прагматичный манёвр входа в ту же разработку: зайти через QA и автоматизацию тестирования на Python и SQL.',
      '• твой прошлый опыт вне IT (продажи, логистика, поддержка, производство, финансы) там не обнуляется, а помогает быстрее понимать бизнес-логику продукта',
      '• порог входа на первый оффер кратно адекватнее, а потолка по деньгам нет: дальше ты пишешь автотесты на Python (Pytest и Playwright) на уровне зарплат разработчиков',
      '',
      'Мой товарищ Рома, Senior QA Automation (сам прошёл этот маршрут после работы в KFC, поваром и ночных смен на складе), записал бесплатный мини-курс из трёх коротких уроков с полной механикой профессии. Открыть тебе первый урок?',
    ].join('\n'),
  },
  {
    key: 'd1',
    button: 'Смотреть первый урок Ромы',
    text: [
      '«Мне уже не девятнадцать лет, профильного диплома нет, весь опыт из другой сферы: кто вообще будет смотреть моё резюме в IT?»',
      '',
      'Забавно, но именно то, чего взрослые ребята стесняются на старте, в тестировании часто оказывается их главным козырем. Вчерашний студент умеет писать учебный цикл, но в глаза не видел, как устроены живые процессы, живые клиенты и цена ошибки для бизнеса, когда на проде отваливается оплата.',
      '',
      'У Ромы до IT в трудовой были KFC, кухня и ночной склад. Первый вход в тестирование он сделал на Госуслугах за 40к, следом перешёл в Альфа-Банк на 130к, а дальше вырос в автоматизацию на Python с чеком 250к+ и валютные контракты.',
      '',
      'В первом уроке (16 минут) он на реальных примерах разбирает, за что компании платят инженеру по тестированию в эпоху нейросетей и как взрослый не-айтишный опыт упаковывается в сильный профиль.',
    ].join('\n'),
  },
  {
    key: 'd3',
    button: 'Смотреть бесплатный мини-курс по QA',
    text: [
      'Положи рядом два сценария ближайшего года при графике 5/2.',
      '',
      'Первый сценарий: полтора года учить бэкенд вечерами «в стол», собирать учебные пет-проекты, выгорать без обратной связи и всё это время оставаться на старом месте.',
      '',
      'Второй сценарий: за несколько месяцев плотно освоить рабочую связку ручного QA, API (Postman), SQL и базового терминала Linux, зайти в живую IT-команду, начать получать зарплату уже внутри индустрии и спокойно добирать Python с автотестами прямо на боевых задачах.',
      '',
      'В бесплатном мини-курсе из трёх коротких уроков Рома разложил весь этот маршрут по полочкам: какие инструменты реально спрашивают на собеседованиях первыми, а на что на старте вообще не стоит тратить вечера. Начни с первого видео.',
    ].join('\n'),
  },
  {
    key: 'd6',
    button: 'Открыть первый урок по QA',
    text: [
      'Короткая финальная отсечка от меня по теме перехода в IT через QA, дальше пушить этими сообщениями не буду.',
      '',
      'Если задача сменить работу в новом году стоит всерьёз, но пока не складывается пазл, как совместить учёбу с графиком 5/2 и не просесть по деньгам: выдели сегодня 16 минут на первый урок Ромы.',
      '',
      'А если после просмотра захочешь прикинуть этот маршрут конкретно под свой прошлый опыт, возраст и график, прямо внутри бота есть запись на бесплатную карьерную консультацию (18+). Спокойно разберёте твою ситуацию и соберёте трезвый план действий.',
    ].join('\n'),
  },
] as const;

export interface WorkQaStatus {
  eligible: boolean;
  qa: 'none' | 'active' | 'finished';
}

interface Options {
  bot: Pick<TelegramBot, 'sendMessage'>;
  repo?: WorkQaRepository;
  status(uid: number): Promise<WorkQaStatus | null>;
  access(uid: number): Promise<'inside' | 'outside' | 'unknown'>;
  stop(uid: number, reason: 'access' | 'unreachable'): Promise<void>;
  excluded: ReadonlySet<number>;
  now?: () => number;
}

export class WorkQaCampaign {
  private readonly repo: WorkQaRepository;
  private readonly now: () => number;

  constructor(private readonly options: Options) {
    this.repo = options.repo ?? new WorkQaRepository();
    this.now = options.now ?? Date.now;
  }

  async enqueue(uid: number, enrollment: string, due: Date): Promise<boolean> {
    if (this.options.excluded.has(uid)) return false;
    return this.repo.enqueue(uid, enrollment, due);
  }

  async held(uid: number) {
    return this.repo.held(uid);
  }

  async tick(continuing: () => boolean = () => true) {
    await this.repo.recover(new Date(this.now()));
    for (const job of await this.repo.due(new Date(this.now()))) {
      if (!continuing()) break;
      await this.deliver(job, continuing);
    }
  }

  private async deliver(job: WorkQaJob, continuing: () => boolean) {
    const due = () => new Date(this.now() + statusRetry);
    if (this.options.excluded.has(job.uid)) {
      await this.repo.close(job, new Date(this.now()), 'ineligible');
      return;
    }
    const status = await this.options.status(job.uid).catch(() => null);
    if (!status) {
      await this.repo.defer(job, due());
      return;
    }
    if (!status.eligible || status.qa === 'finished') {
      await this.repo.close(job, new Date(this.now()), status.eligible ? 'qa_finished' : 'ineligible');
      return;
    }
    if (status.qa === 'active' || job.entered) {
      await this.repo.defer(job, due(), new Date(this.now()));
      return;
    }
    const access = await this.options.access(job.uid).catch(() => 'unknown' as const);
    if (access === 'inside') {
      await this.options.stop(job.uid, 'access');
      await this.repo.close(job, new Date(this.now()), 'access');
      return;
    }
    if (access === 'unknown') {
      await this.repo.defer(job, due());
      return;
    }
    const reservedAt = new Date(this.now());
    if (!continuing() || !(await this.repo.reserve(job, reservedAt))) return;
    const message = messages[job.step];
    let sent: TelegramBot.Message;
    try {
      sent = await this.options.bot.sendMessage(job.uid, message.text, {
        disable_web_page_preview: true,
        reply_markup: {
          inline_keyboard: [[{
            text: message.button,
            url: `https://t.me/montanaitbot?start=qa_work_${message.key}`,
          }]],
        },
      });
    } catch (error) {
      const code = (error as { response?: { body?: { error_code?: number } } })?.response?.body?.error_code;
      const reason = code === 403 ? 'unreachable' : 'uncertain';
      await this.repo.failed(job, reservedAt, new Date(this.now()), reason);
      if (reason === 'unreachable') await this.options.stop(job.uid, reason);
      log.warn('Work QA Telegram delivery not confirmed', { step: job.step, code: code ?? null });
      return;
    }
    await this.repo.confirmed(job, reservedAt, new Date(this.now()), sent.message_id);
  }
}
