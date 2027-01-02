import fs from 'node:fs';
import { copyStore } from './DynamicCopyStore';

export type Segment = 'work' | 'uni' | 'school' | null;
export type LegacyTouch = 'J1' | 'J2' | 'D1' | 'D2' | 'D3' | 'D4' | 'L1' | 'B1' | 'B2';
export type LessonTouch = 'FL0' | 'FL1' | 'FL2' | 'FL3' | 'L15' | 'BFL';
export type EvergreenTouch = 'EG0' | 'EGD1' | 'EGD3' | 'EGD5' | 'EGL12';
export type Touch = LegacyTouch | LessonTouch | EvergreenTouch;

export function evergreenTouch(touch: Touch): touch is EvergreenTouch {
  return touch.startsWith('EG');
}

export const OFFER_END = Date.parse('2026-12-31T23:59:00+03:00');
export const JANUARY_START = Date.parse('2027-01-01T00:00:00+03:00');
export const JANUARY_FOREVER_PRICE = '9990р';
export const BROADCAST_WINDOWS = {
  B1: [Date.parse('2026-12-10T00:00:00+03:00'), Date.parse('2026-12-11T00:00:00+03:00')],
  B2: [Date.parse('2026-12-12T00:00:00+03:00'), Date.parse('2026-12-14T00:00:00+03:00')],
} as const;
export const PAYMENT_URL = 'https://t.me/tribute/app?startapp=sWi7';

export function offerEnd(): number {
  const parsed = Date.parse(copyStore.common().deadlines.offer_end_iso);
  return Number.isFinite(parsed) ? parsed : OFFER_END;
}

export function januaryStart(): number {
  const parsed = Date.parse(copyStore.common().deadlines.january_start_iso);
  return Number.isFinite(parsed) ? parsed : JANUARY_START;
}

export function januaryForeverPrice(): string {
  return copyStore.common().deadlines.january_forever_price || JANUARY_FOREVER_PRICE;
}

export function paymentUrl(): string {
  return copyStore.advent().buttons.payment_url || PAYMENT_URL;
}

export function adventButtons() {
  return copyStore.advent().buttons;
}

export function adventTimings() {
  return copyStore.advent().timings;
}

export function januaryOfferText(now: number): string {
  const verb = now < januaryStart() ? 'будет стоить' : 'стоит';
  return `с 1 января Montanium навсегда ${verb} ${januaryForeverPrice()}`;
}

export function endsAt(touch: Touch, evergreen = false): number {
  if (touch === 'B1' || touch === 'B2') return BROADCAST_WINDOWS[touch][1];
  const end = offerEnd();
  if (touch === 'L1' || touch === 'D4' || touch === 'J2') return end;
  return evergreen || evergreenTouch(touch) || touch.startsWith('FL') || touch === 'L15' || touch === 'BFL'
    ? Infinity : end;
}

export function nameText(text: string, name: string | null): string {
  const clean = name?.trim() ?? '';
  // Telegram names like ".", "/" or a lone emoji are not a way to address a person.
  if ((clean.match(/\p{L}/gu)?.length ?? 0) >= 2) return text.replaceAll('{{name}}', clean);
  return text
    .replace(/,[ \t]*\{\{name\}\}(?=[,!.?:\n]|$)/g, '')
    .replace(/\{\{name\}\}(?:,[ \t]*|[ \t]*)/g, '');
}

export function priceText(text: string): string {
  return text.replace(
    /(?<![\d.,])(\d{1,2}[ \u00a0\u202f]\d{3}|\d+)[ \t\u00a0\u202f]*(?:₽|р(?![А-Яа-яЁё]))/g,
    (_, amount: string) => amount.replace(/\s/g, '').replace('4990', '4900') + 'р'
  );
}

interface TouchTemplate {
  text: string;
  label: string;
  media: boolean;
}

export class MontaniumCopy {
  private config: {
    join: string;
    pdf: Record<string, string>;
    touches: Record<string, TouchTemplate>;
  };

  constructor(file: string) {
    this.config = JSON.parse(fs.readFileSync(file, 'utf8'));
    const priceFields = [
      this.config.join,
      ...['work', 'uni', 'school', 'fallback'].map((key) => this.config.pdf[key]),
    ];
    if (priceFields.some((text) => !text || text.length > 4096 || priceText(text) !== text)) {
      throw new Error('Montanium v10: invalid offer copy');
    }
    for (const key of [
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
    ]) {
      const item = this.config.touches[key];
      if (
        !item ||
        typeof item.media !== 'boolean' ||
        !item.text ||
        typeof item.text !== 'string' ||
        item.text.length > (item.media ? 1024 : 4096) ||
        !item.label ||
        item.label.length > 64 ||
        priceText(item.text) !== item.text ||
        priceText(item.label) !== item.label
      ) {
        throw new Error('Montanium v10: invalid follow-up copy');
      }
    }
  }

  private activeConfig(): {
    join: string;
    pdf: Record<string, string>;
    touches: Record<string, TouchTemplate>;
  } {
    return copyStore.hasRemote('montanium-advent') ? copyStore.advent() : this.config;
  }

  get join() {
    return this.activeConfig().join;
  }

  pdf(segment: Segment) {
    return this.activeConfig().pdf[segment ?? 'fallback'];
  }

  touch(touch: LegacyTouch, segment: Segment, name: string | null) {
    const key =
      touch === 'B2' && (segment === 'work' || segment === 'school') ? 'B2_' + segment : touch;
    const template = this.activeConfig().touches[key];
    return { ...template, text: nameText(template.text, name) };
  }
}

export function legacySegment(value: unknown): Segment {
  if (value === 'work' || value === 'Работаю') return 'work';
  if (value === 'uni' || value === 'Учусь в вузе/колледже') return 'uni';
  if (value === 'school' || value === 'Учусь в школе' || value === 'Школьник / школьница')
    return 'school';
  return null;
}
