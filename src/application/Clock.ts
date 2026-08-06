export interface Clock {
  nowIso(): string;
  today(): Date;
  todayYmd(): string;
}
