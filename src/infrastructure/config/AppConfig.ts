import 'dotenv/config';
import type { NotifyPolicy } from '../../application/SyncListingsUseCase.js';

export interface AppConfig {
  readonly telegram: {
    readonly botToken: string;
    readonly allowedChatIds: readonly string[];
    readonly sendIntervalMs: number;
    readonly dryRun: boolean;
    readonly loudMaxPrice: number;
  };
  readonly search: {
    readonly trip: string;
    readonly gubun: string;
    readonly adt: number;
  };
  readonly cronSchedule: string;
  readonly runOnStart: boolean;
  readonly timezone: string;
  readonly databasePath: string;
  readonly messageDeleteMaxAttempts: number;
  readonly policy: NotifyPolicy;
}

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.trim() === '') {
    throw new Error(`환경변수 ${name} 가 설정되지 않았습니다. .env 를 확인하십시오.`);
  }
  return value.trim();
}

function optional(name: string, fallback: string): string {
  const value = process.env[name];
  return value === undefined || value.trim() === '' ? fallback : value.trim();
}

function bool(name: string, fallback: boolean): boolean {
  const value = process.env[name];
  if (value === undefined || value.trim() === '') return fallback;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  throw new Error(`환경변수 ${name} 는 true 또는 false 여야 합니다.`);
}

function int(name: string, fallback: number, min?: number): number {
  const value = process.env[name];
  if (value === undefined || value.trim() === '') return fallback;
  const trimmed = value.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new Error(`환경변수 ${name} 는 정수여야 합니다.`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`환경변수 ${name} 는 정수여야 합니다.`);
  }
  if (min !== undefined && parsed < min) {
    throw new Error(`환경변수 ${name} 는 ${min} 이상이어야 합니다.`);
  }
  return parsed;
}

function enumValue<T extends string>(name: string, fallback: T, allowed: readonly T[]): T {
  const value = optional(name, fallback).toUpperCase();
  if (!allowed.includes(value as T)) {
    throw new Error(`환경변수 ${name} 는 ${allowed.join(', ')} 중 하나여야 합니다.`);
  }
  return value as T;
}

function timezoneValue(name: string, fallback: string): string {
  const value = optional(name, fallback);
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: value });
  } catch {
    throw new Error(`환경변수 ${name} 에 올바르지 않은 타임존이 설정되었습니다: ${value}`);
  }
  return value;
}

export function loadConfig(): AppConfig {
  const allowedChatIds = [
    ...new Set(
      required('TELEGRAM_ALLOWED_CHAT_IDS')
        .split(',')
        .map((id) => id.trim())
        .filter((id) => id.length > 0),
    ),
  ];

  if (allowedChatIds.length === 0) {
    throw new Error('TELEGRAM_ALLOWED_CHAT_IDS 에 최소 1개의 채팅 ID 가 필요합니다.');
  }

  return {
    telegram: {
      botToken: required('TELEGRAM_BOT_TOKEN'),
      allowedChatIds,
      sendIntervalMs: int('SEND_INTERVAL_MS', 1200, 0),
      dryRun: bool('DRY_RUN', false),
      loudMaxPrice: int('LOUD_MAX_PRICE', 250000, 0),
    },
    search: {
      trip: enumValue('TTANG_TRIP', 'RT', ['RT', 'OW'] as const),
      gubun: enumValue('TTANG_GUBUN', 'L', ['L', 'D'] as const),
      adt: int('TTANG_ADT', 1, 1),
    },
    cronSchedule: optional('CRON_SCHEDULE', '0 * * * *'),
    runOnStart: bool('RUN_ON_START', false),
    timezone: timezoneValue('TZ', 'Asia/Seoul'),
    databasePath: optional('DATABASE_PATH', './data/listings.db'),
    messageDeleteMaxAttempts: int('MESSAGE_DELETE_MAX_ATTEMPTS', 5, 1),
    policy: {
      NEW: bool('NOTIFY_ON_NEW', true),
      PRICE_DOWN: bool('NOTIFY_ON_PRICE_DOWN', true),
      PRICE_UP: bool('NOTIFY_ON_PRICE_UP', true),
    },
  };
}
