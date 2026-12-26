import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { CrmBridge } from '../../services/CrmBridge';
import { copyStore, DynamicCopyStore } from '../../services/DynamicCopyStore';
import { courseButtons, courseWelcome } from '../../services/EvergreenPythonCopy';
import { JoinButton } from '../../services/JoinButton';
import { adventTimings, offerEnd, paymentUrl } from '../../services/MontaniumCopy';
import { lessonCaption, lessonWelcome } from '../../services/MontaniumFreeLessonCopy';
import { render } from '../../services/OldOffer';
import { PublicChannelGate } from '../../services/PublicChannelGate';

describe('DynamicCopyStore & CrmBridge live funnel copy sync', () => {
  afterEach(() => {
    copyStore.resetForTests();
  });

  test('syncs ETag 200 -> 304 -> 200 and persists atomic disk cache', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crm-copy-store-'));
    const cacheFile = path.join(tmpDir, 'crm-copy-cache.json');
    let currentEtag = '"rev-1"';
    let welcomeText = 'Привет, {{name}}! Новый текст бесплатного урока v1.';
    let requestCount = 0;

    const server = http.createServer((req, res) => {
      requestCount += 1;
      expect(req.url).toBe('/api/v1/webhooks/telegram/external/montanium-copy');
      expect(req.headers['x-telegram-bot-api-secret-token']).toBe('test-secret');
      if (req.headers['if-none-match'] === currentEtag) {
        res.writeHead(304);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json', ETag: currentEtag });
      res.end(
        JSON.stringify({
          etag: 'rev-1',
          revisions: { 'montanium-free-lesson': 2 },
          scopes: {
            'montanium-free-lesson': {
              welcome_default: welcomeText,
            },
          },
        })
      );
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP address');

    try {
      const bridge = new CrmBridge({
        url: `http://127.0.0.1:${address.port}/api/v1/webhooks/telegram/external`,
        secret: 'test-secret',
        startPrefixes: ['free_lesson'],
        callbackPrefixes: ['e:'],
        timeoutMs: 2000,
      });

      const store = new DynamicCopyStore(cacheFile);
      expect(await store.syncOnce(bridge)).toBe(true);
      expect(store.freeLesson().welcome_default).toBe(welcomeText);
      expect(fs.existsSync(cacheFile)).toBe(true);

      // Second sync with matching ETag hits 304 Not Modified
      expect(await store.syncOnce(bridge)).toBe(false);
      expect(requestCount).toBe(2);

      // Hot-swap on new ETag
      currentEtag = '"rev-2"';
      welcomeText = 'Привет, {{name}}! Горячая замена текста v2.';
      expect(await store.syncOnce(bridge)).toBe(true);
      expect(store.freeLesson().welcome_default).toBe(welcomeText);

      // Restart recovery from disk cache without network
      const restarted = new DynamicCopyStore(cacheFile);
      expect(restarted.loadDiskCache()).toBe(true);
      expect(restarted.freeLesson().welcome_default).toBe(welcomeText);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('hot-swaps all 5 Montanium funnel scopes and falls back safely on invalid fields', async () => {
    copyStore.applyBundle(
      {
        'montanium-free-lesson': {
          welcome_default: 'Хот-свап welcome {{name}}!',
          lesson_caption: 'Обновлённый caption 4 990 ₽',
        },
        'eg-python': {
          welcome: 'Новый старт мини-курса {{name}}',
          buttons: {
            begin: 'Поехали в мини-курс',
            watch_template: '', // invalid empty -> falls back to default
          },
        },
        'montanium-advent': {
          join: 'Новый оффер вступления за 4900р',
          buttons: {
            payment: 'Оплатить в Tribute сейчас',
            payment_url: 'http://insecure.example.com', // non-https -> falls back to default
          },
          timings: {
            d1_hours: 12,
            d2_hours: -5, // invalid negative -> falls back to default 72
          },
        },
        'work-qa-drip': {
          timings: {
            initial_delay_hours: 6,
            followup_days: [2, 4, 7],
          },
        },
        'montanium-common': {
          gate: {
            outside_text: 'Подпишись на канал перед уроком!',
          },
          deadlines: {
            offer_end_iso: '2027-01-15T23:59:00+03:00',
          },
          old_offer: {
            prices: {
              old: 1990,
            },
          },
        },
      },
      { etag: '"live-etag"', revisions: { 'montanium-free-lesson': 3 } }
    );

    expect(lessonWelcome('free_lesson', 'Никита')).toBe('Хот-свап welcome Никита!');
    expect(lessonCaption()).toBe('Обновлённый caption 4900р');
    expect(courseWelcome()).toBe('Новый старт мини-курса {{name}}');
    expect(courseButtons().begin).toBe('Поехали в мини-курс');
    expect(courseButtons().watch_template).toBe('Включить урок {{lesson}}');
    expect(paymentUrl()).toBe('https://t.me/tribute/app?startapp=sWi7');
    expect(adventTimings().d1_hours).toBe(12);
    expect(adventTimings().d2_hours).toBe(72);
    expect(copyStore.workQa().timings.initial_delay_hours).toBe(6);
    expect(copyStore.workQa().timings.followup_days).toEqual([2, 4, 7]);
    expect(offerEnd()).toBe(Date.parse('2027-01-15T23:59:00+03:00'));

    const sentMessages: Array<{ text: string; opts?: unknown }> = [];
    const fakeBot = {
      getMe: async () => ({ id: 1, is_bot: true, first_name: 'Bot' } as never),
      getChatMember: async (_chat: string, uid: number) =>
        uid === 1
          ? ({ status: 'administrator', user: { id: 1 } } as never)
          : ({ status: 'left', user: { id: uid } } as never),
      sendMessage: async (_uid: number, text: string, opts?: unknown) => {
        sentMessages.push({ text, opts });
        return { message_id: 1 } as never;
      },
    };

    const gate = new PublicChannelGate(fakeBot, '@montana_channel');
    expect(await gate.allow(42, 'retry_cb', 'PDF')).toBe(false);
    expect(sentMessages[0]?.text).toBe('Подпишись на канал перед уроком!');

    const joinBtn = new JoinButton(fakeBot, {
      event: 'join',
      textFile: '',
      url: 'https://t.me/tribute/app?startapp=sWi7',
    });
    await joinBtn.send(42);
    expect(sentMessages[1]?.text).toBe('Новый оффер вступления за 4900р');

    const oldRendered = render(
      { case: 'old', detail: 'member' },
      { old: 'https://t.me/old', loyal: '', loyalRecent: '', public: 'https://t.me/pub' },
      {
        montanium: new Set([1]),
        oldDeadline: new Date('2026-12-25T20:59:00Z'),
        foreverDeadline: new Date('2026-12-31T20:59:00Z'),
      },
      new Date('2026-12-16T10:00:00Z')
    );
    expect(oldRendered.price).toBe(1990);
    expect(oldRendered.button?.text).toContain('1990р');
  });
});
