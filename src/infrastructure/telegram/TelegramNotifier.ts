import type { Notifier } from '../../domain/ports/Notifier.js';
import type { Listing } from '../../domain/entities/Listing.js';
import type { ListingChange } from '../../domain/entities/ListingChange.js';
import type { SentMessageStore } from '../../domain/ports/SentMessageStore.js';
import type {
  MessageCloseResult,
  MessageDeleteResult,
  MessageDeleter,
} from '../../domain/ports/MessageDeleter.js';
import type { Logger } from '../../application/SyncListingsUseCase.js';
import { formatChange } from './messageFormatter.js';

export interface TelegramOptions {
  readonly botToken: string;
  readonly allowedChatIds: readonly string[];
  readonly sendIntervalMs: number;
  readonly dryRun: boolean;
  readonly loudMaxPrice: number;
}

interface TelegramResponse {
  readonly ok?: boolean;
  readonly description?: string;
  readonly parameters?: { readonly retry_after?: number };
  readonly result?: { readonly message_id?: number };
}

interface TelegramCallResult {
  readonly ok: boolean;
  readonly status: number;
  readonly rawBody: string;
  readonly json: TelegramResponse | undefined;
}

type EditStatus = 'edited' | 'gone' | 'failed';

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RETRY_AFTER_SEC = 60;

const GONE_PATTERNS = [
  'message to delete not found',
  'message_id_invalid',
  'message identifier is not specified',
  'message to edit not found',
];

const UNEDITABLE_PATTERNS = ["message can't be edited"];
const UNDELETABLE_PATTERNS = ["message can't be deleted", 'message_delete_forbidden'];
const NOT_MODIFIED_PATTERN = 'message is not modified';
const FALLBACK_CLOSED_TEXT = '<b>[마감]</b> <s>판매가 마감된 항공권입니다.</s>';

export class TelegramNotifier implements Notifier, MessageDeleter {
  private readonly allowed: ReadonlySet<string>;

  constructor(
    private readonly options: TelegramOptions,
    private readonly store: SentMessageStore,
    private readonly logger: Logger,
  ) {
    this.allowed = new Set(options.allowedChatIds);
  }

  async notify(change: ListingChange): Promise<void> {
    if (change.kind === 'SOLD_OUT') return;
    if (change.kind === 'NEW') {
      await this.notifyNew(change);
    } else {
      await this.notifyUpdate(change);
    }
  }

  private async notifyNew(change: ListingChange): Promise<void> {
    const { text, bookingUrl } = formatChange(change);
    const replyMarkup = bookingMarkup(bookingUrl);
    const silent = this.isSilent(change);
    const stale = new Map(
      this.store.findByFareKey(change.listing.fareKey).map((m) => [m.chatId, m.messageId]),
    );

    let succeeded = 0;
    const errors: Error[] = [];

    for (const chatId of this.allowed) {
      try {
        const staleId = stale.get(chatId);
        if (staleId !== undefined) {
          const result = await this.deleteMessage(chatId, staleId);
          if (result.status === 'undeletable') {
            await this.markClosed(chatId, staleId, null);
          }
          if (
            (result.status === 'deleted' ||
              result.status === 'gone' ||
              result.status === 'undeletable') &&
            !this.options.dryRun
          ) {
            this.store.remove(change.listing.fareKey, chatId);
          }
        }

        const messageId = await this.sendMessage(chatId, text, replyMarkup, silent);
        if (messageId !== null) {
          this.store.save(change.listing.fareKey, chatId, messageId);
        }
        succeeded += 1;
      } catch (error) {
        const sanitized = this.toSanitizedError(error);
        this.logger.error(`신규 발송 실패 (chat ${chatId})`, sanitized);
        errors.push(sanitized);
      } finally {
        await this.throttle();
      }
    }

    if (this.allowed.size > 0 && succeeded === 0 && errors[0]) {
      throw errors[0];
    }
  }

  private async notifyUpdate(change: ListingChange): Promise<void> {
    const { text, bookingUrl } = formatChange(change);
    const replyMarkup = bookingMarkup(bookingUrl);
    const silent = this.isSilent(change);
    const byChat = new Map(
      this.store.findByFareKey(change.listing.fareKey).map((m) => [m.chatId, m.messageId]),
    );

    let succeeded = 0;
    const errors: Error[] = [];

    for (const chatId of this.allowed) {
      try {
        const messageId = byChat.get(chatId);
        if (messageId !== undefined) {
          const editStatus = await this.editMessage(chatId, messageId, text, replyMarkup);
          if (editStatus === 'edited') {
            succeeded += 1;
            continue;
          }
          if (editStatus === 'failed') {
            errors.push(new Error(`메시지 수정 실패 (chat ${chatId}#${messageId})`));
            continue;
          }
          await this.throttle();
        }

        const newId = await this.sendMessage(chatId, text, replyMarkup, silent);
        if (newId !== null) {
          this.store.save(change.listing.fareKey, chatId, newId);
        }
        succeeded += 1;
      } catch (error) {
        const sanitized = this.toSanitizedError(error);
        this.logger.error(`변동 발송 실패 (chat ${chatId})`, sanitized);
        errors.push(sanitized);
      } finally {
        await this.throttle();
      }
    }

    if (this.allowed.size > 0 && succeeded === 0 && errors[0]) {
      throw errors[0];
    }
  }

  private isSilent(change: ListingChange): boolean {
    return change.listing.price > this.options.loudMaxPrice;
  }

  private async sendMessage(
    chatId: string,
    text: string,
    replyMarkup: unknown,
    silent: boolean,
  ): Promise<number | null> {
    if (!this.allowed.has(chatId)) {
      throw new Error(`허용 목록에 없는 채팅 ID 입니다: ${chatId}`);
    }

    if (this.options.dryRun) {
      this.logger.info(`[DRY_RUN]${silent ? '(무음)' : '(알림)'} send -> ${chatId}\n${text}`);
      return null;
    }

    const res = await this.postTelegram('sendMessage', {
      chat_id: chatId,
      text,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      disable_notification: silent,
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    });

    if (!res.ok) {
      throw new Error(`텔레그램 발송 실패 (chat ${chatId}): HTTP ${res.status} ${res.rawBody}`);
    }

    return res.json?.result?.message_id ?? null;
  }

  private async editMessage(
    chatId: string,
    messageId: number,
    text: string,
    replyMarkup: unknown,
  ): Promise<EditStatus> {
    if (!this.allowed.has(chatId)) {
      return 'failed';
    }

    if (this.options.dryRun) {
      this.logger.info(`[DRY_RUN] edit -> ${chatId}#${messageId}\n${text}`);
      return 'edited';
    }

    let res: TelegramCallResult;
    try {
      res = await this.postTelegram('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      });
    } catch (error) {
      this.logger.error(
        `메시지 수정 요청 실패 (chat ${chatId}#${messageId})`,
        this.toSanitizedError(error),
      );
      return 'failed';
    }

    if (res.ok || isNotModified(res.rawBody)) {
      return 'edited';
    }

    if (isAlreadyGone(res.rawBody) || isUneditable(res.rawBody)) {
      this.logger.info(
        `기존 메시지를 수정할 수 없어 새 메시지로 대체합니다 (chat ${chatId}#${messageId})`,
      );
      return 'gone';
    }

    this.logger.error(`메시지 수정 실패 (chat ${chatId}#${messageId})`, res.rawBody);
    return 'failed';
  }

  async deleteMessage(chatId: string, messageId: number): Promise<MessageDeleteResult> {
    if (!this.allowed.has(chatId)) {
      return { status: 'skipped' };
    }

    if (this.options.dryRun) {
      this.logger.info(`[DRY_RUN] delete -> ${chatId}#${messageId}`);
      return { status: 'deleted' };
    }

    let res: TelegramCallResult;
    try {
      res = await this.postTelegram('deleteMessage', {
        chat_id: chatId,
        message_id: messageId,
      });
    } catch (error) {
      const sanitized = this.toSanitizedError(error);
      this.logger.error(`메시지 삭제 요청 실패 (chat ${chatId}#${messageId})`, sanitized);
      await this.throttle();
      return { status: 'failed', detail: sanitized.message };
    }

    await this.throttle();

    if (res.ok) {
      return { status: 'deleted' };
    }

    if (isAlreadyGone(res.rawBody)) {
      this.logger.info(`이미 없는 메시지로 판단해 추적을 해제합니다 (chat ${chatId}#${messageId})`);
      return { status: 'gone' };
    }

    if (isUndeletable(res.rawBody)) {
      this.logger.info(
        `삭제 기한이 지난 메시지로 판단해 마감 전환을 시도합니다 (chat ${chatId}#${messageId})`,
      );
      return { status: 'undeletable', detail: `HTTP ${res.status} ${res.rawBody}` };
    }

    this.logger.error(`메시지 삭제 실패 (chat ${chatId}#${messageId})`, res.rawBody);
    return { status: 'failed', detail: `HTTP ${res.status} ${res.rawBody}` };
  }

  async markClosed(
    chatId: string,
    messageId: number,
    listing: Listing | null,
  ): Promise<MessageCloseResult> {
    if (!this.allowed.has(chatId)) {
      return { status: 'skipped' };
    }

    const text = listing
      ? formatChange({ kind: 'SOLD_OUT', listing }).text
      : FALLBACK_CLOSED_TEXT;

    if (this.options.dryRun) {
      this.logger.info(`[DRY_RUN] markClosed -> ${chatId}#${messageId}\n${text}`);
      return { status: 'edited' };
    }

    let res: TelegramCallResult;
    try {
      res = await this.postTelegram('editMessageText', {
        chat_id: chatId,
        message_id: messageId,
        text,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      });
    } catch (error) {
      const sanitized = this.toSanitizedError(error);
      this.logger.error(`마감 수정 요청 실패 (chat ${chatId}#${messageId})`, sanitized);
      await this.throttle();
      return { status: 'failed', detail: sanitized.message };
    }

    await this.throttle();

    if (res.ok || isNotModified(res.rawBody)) {
      return { status: 'edited' };
    }

    if (isAlreadyGone(res.rawBody)) {
      this.logger.info(`이미 없는 메시지로 판단해 추적을 해제합니다 (chat ${chatId}#${messageId})`);
      return { status: 'gone' };
    }

    this.logger.error(`마감 수정 실패 (chat ${chatId}#${messageId})`, res.rawBody);
    return { status: 'failed', detail: `HTTP ${res.status} ${res.rawBody}` };
  }

  private async postTelegram(
    method: string,
    payload: Record<string, unknown>,
  ): Promise<TelegramCallResult> {
    const url = `https://api.telegram.org/bot${this.options.botToken}/${method}`;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      let res: Response;
      try {
        res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (error) {
        throw this.toSanitizedError(error);
      }

      const rawBody = this.sanitize(await res.text().catch(() => ''));
      const json = parseTelegramJson(rawBody);

      if (res.status === 429 && attempt === 0) {
        const retryAfter = json?.parameters?.retry_after;
        const waitSec =
          typeof retryAfter === 'number' && Number.isFinite(retryAfter) && retryAfter > 0
            ? Math.min(Math.ceil(retryAfter), MAX_RETRY_AFTER_SEC)
            : 1;
        this.logger.info(
          `텔레그램 요청 제한(429)으로 ${waitSec + 1}초 후 재시도합니다 (${method})`,
        );
        await sleep((waitSec + 1) * 1000);
        continue;
      }

      return { ok: res.ok && json?.ok !== false, status: res.status, rawBody, json };
    }

    throw new Error(`텔레그램 API 호출에 실패했습니다 (${method})`);
  }

  private sanitize(text: string): string {
    if (!this.options.botToken) return text;
    return text.split(this.options.botToken).join('[REDACTED]');
  }

  private toSanitizedError(error: unknown): Error {
    const message = error instanceof Error ? error.message : String(error);
    return new Error(this.sanitize(message));
  }

  private async throttle(): Promise<void> {
    if (!this.options.dryRun && this.options.sendIntervalMs > 0) {
      await sleep(this.options.sendIntervalMs);
    }
  }
}

function parseTelegramJson(rawBody: string): TelegramResponse | undefined {
  if (!rawBody) return undefined;
  try {
    const parsed: unknown = JSON.parse(rawBody);
    return parsed !== null && typeof parsed === 'object' ? (parsed as TelegramResponse) : undefined;
  } catch {
    return undefined;
  }
}

function isAlreadyGone(detail: string): boolean {
  const lower = detail.toLowerCase();
  return GONE_PATTERNS.some((pattern) => lower.includes(pattern));
}

function isUneditable(detail: string): boolean {
  const lower = detail.toLowerCase();
  return UNEDITABLE_PATTERNS.some((pattern) => lower.includes(pattern));
}

function isUndeletable(detail: string): boolean {
  const lower = detail.toLowerCase();
  return UNDELETABLE_PATTERNS.some((pattern) => lower.includes(pattern));
}

function isNotModified(detail: string): boolean {
  return detail.toLowerCase().includes(NOT_MODIFIED_PATTERN);
}

function bookingMarkup(url: string): unknown {
  return { inline_keyboard: [[{ text: '예약하러 가기', url }]] };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
