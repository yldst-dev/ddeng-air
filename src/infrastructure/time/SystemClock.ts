import type { Clock } from '../../application/Clock.js';

export class SystemClock implements Clock {
  private readonly formatter: Intl.DateTimeFormat;

  constructor(timezone = 'Asia/Seoul') {
    this.formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
  }

  nowIso(): string {
    return new Date().toISOString();
  }

  today(): Date {
    return this.calendarDate(new Date());
  }

  todayYmd(): string {
    return formatYmd(this.today());
  }

  calendarDate(instant: Date): Date {
    const parts = this.formatter.formatToParts(instant);
    const year = Number(parts.find((p) => p.type === 'year')?.value);
    const month = Number(parts.find((p) => p.type === 'month')?.value);
    const day = Number(parts.find((p) => p.type === 'day')?.value);
    return new Date(Date.UTC(year, month - 1, day));
  }
}

export function formatYmd(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function addDays(date: Date, days: number): Date {
  const next = new Date(date.getTime());
  next.setUTCDate(next.getUTCDate() + days);
  return next;
}

export function limitDepartureWindow(today: Date): { from: Date; to: Date } {
  const [start, end] = windowOffsets(today.getUTCDay());
  return { from: addDays(today, start), to: addDays(today, end) };
}

function windowOffsets(day: number): [number, number] {
  switch (day) {
    case 0:
      return [2, 4];
    case 4:
      return [1, 4];
    case 5:
      return [4, 6];
    case 6:
      return [3, 5];
    default:
      return [1, 3];
  }
}
