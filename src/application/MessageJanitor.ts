import type { ListingRepository } from '../domain/ports/ListingRepository.js';
import type { MessageCloseStatus, MessageDeleter } from '../domain/ports/MessageDeleter.js';
import type { SentMessage, SentMessageStore } from '../domain/ports/SentMessageStore.js';
import type { Logger } from './SyncListingsUseCase.js';

export interface CleanupSummary {
  readonly deleted: number;
  readonly markedClosed: number;
  readonly retryScheduled: number;
  readonly abandoned: number;
}

const UNDELETABLE_ERROR_PATTERNS = ["message can't be deleted", 'message_delete_forbidden'];

export class MessageJanitor {
  constructor(
    private readonly store: SentMessageStore,
    private readonly listings: ListingRepository,
    private readonly deleter: MessageDeleter,
    private readonly logger: Logger,
    private readonly maxAttempts: number,
    private readonly dryRun: boolean,
  ) {}

  async sweep(activeFareKeys: ReadonlySet<string>): Promise<CleanupSummary> {
    let deleted = 0;
    let markedClosed = 0;
    let retryScheduled = 0;
    let abandoned = 0;
    let skipped = 0;

    for (const tracked of this.store.findAll()) {
      if (activeFareKeys.has(tracked.fareKey)) continue;

      if (tracked.deleteAttempts >= this.maxAttempts) {
        if (!isUndeletableError(tracked.lastDeleteError)) {
          abandoned += 1;
          continue;
        }
        const status = await this.fallbackMarkClosed(tracked);
        if (status === 'edited' || status === 'gone') {
          markedClosed += 1;
        } else if (status === 'skipped') {
          skipped += 1;
        } else {
          abandoned += 1;
        }
        continue;
      }

      const result = await this.deleter.deleteMessage(tracked.chatId, tracked.messageId);

      if (result.status === 'skipped') {
        skipped += 1;
        continue;
      }

      if (result.status === 'undeletable') {
        const status = await this.fallbackMarkClosed(tracked);
        if (status === 'edited' || status === 'gone') {
          markedClosed += 1;
        } else if (status === 'skipped') {
          skipped += 1;
        } else {
          retryScheduled += 1;
        }
        continue;
      }

      if (result.status === 'failed') {
        retryScheduled += 1;
        if (!this.dryRun) {
          this.store.recordDeleteFailure(tracked.fareKey, tracked.chatId, result.detail ?? '');
        }
        continue;
      }

      deleted += 1;
      if (!this.dryRun) {
        this.store.remove(tracked.fareKey, tracked.chatId);
      }
    }

    if (skipped > 0) {
      this.logger.info(`허용 목록에 없는 채팅의 메시지 ${skipped}건은 정리를 건너뛰었습니다.`);
    }
    if (markedClosed > 0) {
      this.logger.info(`삭제 불가 메시지 ${markedClosed}건을 마감 표시로 전환했습니다.`);
    }
    if (retryScheduled > 0) {
      this.logger.info(`정리 실패 ${retryScheduled}건은 다음 회차에 재시도합니다.`);
    }
    if (abandoned > 0) {
      this.logger.error(
        `정리 재시도 한도 ${this.maxAttempts}회를 넘겨 보류한 메시지 ${abandoned}건이 있습니다.`,
      );
    }

    return { deleted, markedClosed, retryScheduled, abandoned };
  }

  private async fallbackMarkClosed(tracked: SentMessage): Promise<MessageCloseStatus> {
    const listing = this.listings.findListing(tracked.fareKey);
    const result = await this.deleter.markClosed(tracked.chatId, tracked.messageId, listing);

    if (result.status === 'edited' || result.status === 'gone') {
      if (!this.dryRun) {
        this.store.remove(tracked.fareKey, tracked.chatId);
      }
      return result.status;
    }

    if (result.status === 'failed' && !this.dryRun) {
      this.store.recordDeleteFailure(tracked.fareKey, tracked.chatId, result.detail ?? '');
    }

    return result.status;
  }
}

function isUndeletableError(detail: string | null): boolean {
  if (!detail) return false;
  const lower = detail.toLowerCase();
  return UNDELETABLE_ERROR_PATTERNS.some((pattern) => lower.includes(pattern));
}
