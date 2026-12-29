import TelegramBot, * as BotApi from 'node-telegram-bot-api';
import { WorkQaRepository, type WorkQaJob } from '../repositories/WorkQaRepository';
import { log } from '../utils/logger';
import { copyStore } from './DynamicCopyStore';

const statusRetry = 10 * 60_000;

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
    const message = copyStore.workQa().messages[job.step];
    if (!message) {
      await this.repo.close(job, new Date(this.now()), 'qa_finished');
      return;
    }
    let sent: BotApi.Message;
    try {
      sent = await this.options.bot.sendMessage(job.uid, message.text, {
        link_preview_options: { is_disabled: true },
        reply_markup: {
          inline_keyboard: [[{
            text: message.button,
            url: message.url || `https://t.me/montanaitbot?start=qa_work_${message.key}`,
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
