import type { Clock } from '../../application/Clock.js';

export class SystemClock implements Clock {
  nowIso(): string {
    return new Date().toISOString();
  }

  today(): Date {
    return new Date();
  }

  todayYmd(): string {
    return formatYmd(this.today());
  }
}

export function formatYmd(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function addDays(date: Date, days: number): Date {
  const next = new Date(date);
  next.setDate(next.getDate() + days);
  return next;
}

export function limitDepartureWindow(today: Date): { from: Date; to: Date } {
  const [start, end] = windowOffsets(today.getDay());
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
