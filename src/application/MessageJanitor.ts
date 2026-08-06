import type { MessageDeleter } from '../domain/ports/MessageDeleter.js';
import type { SentMessageStore } from '../domain/ports/SentMessageStore.js';
import type { Logger } from './SyncListingsUseCase.js';

export interface CleanupSummary {
  readonly deleted: number;
  readonly retryScheduled: number;
  readonly abandoned: number;
}

export class MessageJanitor {
  constructor(
    private readonly store: SentMessageStore,
    private readonly deleter: MessageDeleter,
    private readonly logger: Logger,
    private readonly maxAttempts: number,
    private readonly dryRun: boolean,
  ) {}

  async sweep(activeFareKeys: ReadonlySet<string>): Promise<CleanupSummary> {
    let deleted = 0;
    let retryScheduled = 0;
    let abandoned = 0;

    for (const tracked of this.store.findAll()) {
      if (activeFareKeys.has(tracked.fareKey)) continue;

      if (tracked.deleteAttempts >= this.maxAttempts) {
        abandoned += 1;
        continue;
      }

      const result = await this.deleter.deleteMessage(tracked.chatId, tracked.messageId);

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

    if (retryScheduled > 0) {
      this.logger.info(`삭제 실패 ${retryScheduled}건은 다음 회차에 재시도합니다.`);
    }
    if (abandoned > 0) {
      this.logger.error(
        `삭제 재시도 한도 ${this.maxAttempts}회를 넘겨 보류한 메시지 ${abandoned}건이 있습니다.`,
      );
    }

    return { deleted, retryScheduled, abandoned };
  }
}
