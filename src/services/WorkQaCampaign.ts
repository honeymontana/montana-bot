import type TelegramBot from 'node-telegram-bot-api';
import { WorkQaRepository, type WorkQaJob } from '../repositories/WorkQaRepository';
import { log } from '../utils/logger';

const statusRetry = 10 * 60_000;

const messages = [
  {
    key: 'intro',
    button: 'да, расскажи',
    text: [
      'результаты ребят с нашей программы по QA',
      '',
      '180 000 ₽ — средняя зарплата нашего выпускника',
      '60+ трудоустройств за этот год',
      '4 месяца — средний срок обучения',
      '',
      'да, ты всё правильно прочёл)',
      '',
      'хочешь, расскажу, как мы готовим к работе в QA с Python, SQL и ещё парой технологий?',
    ].join('\n'),
  },
  {
    key: 'd1',
    button: 'Посмотреть историю Ромы',
    text: [
      '«я вообще из другой сферы. у меня в IT ничего не получится» — знакомая мысль?',
      '',
      'Рома до QA работал в KFC и на складе. В первом уроке он сам рассказывает, как получил свою первую работу в тестировании.',
      '',
      'если тебе сейчас сложно представить такой переход для себя, посмотри, с чего он начал.',
    ].join('\n'),
  },
  {
    key: 'd3',
    button: 'Смотреть первый урок',
    text: [
      'помнишь 180к из первого сообщения? у Ромы первый оффер в QA был на 40к.',
      '',
      'дальше были Альфа-Банк и автоматизация на Python. В первом уроке он рассказывает про весь этот путь. Особенно интересно послушать, как он сделал самый первый шаг, когда весь его рабочий опыт был из другой сферы.',
    ].join('\n'),
  },
  {
    key: 'd6',
    button: 'Начать с урока',
    text: [
      'если примеряешь QA на себя и пока непонятно, с чего начать с твоим опытом и графиком, начни с одного бесплатного урока.',
      '',
      'если направление тебе зайдёт, приходи на карьерный разбор. Посмотрим, что из твоего опыта пригодится, чему стоит научиться первым и как вписать учёбу в рабочую неделю.',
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
