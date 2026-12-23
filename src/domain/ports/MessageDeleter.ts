import type { Listing } from '../entities/Listing.js';

export type MessageDeleteStatus = 'deleted' | 'gone' | 'undeletable' | 'failed' | 'skipped';

export interface MessageDeleteResult {
  readonly status: MessageDeleteStatus;
  readonly detail?: string;
}

export type MessageCloseStatus = 'edited' | 'gone' | 'failed' | 'skipped';

export interface MessageCloseResult {
  readonly status: MessageCloseStatus;
  readonly detail?: string;
}

export interface MessageDeleter {
  deleteMessage(chatId: string, messageId: number): Promise<MessageDeleteResult>;
  markClosed(
    chatId: string,
    messageId: number,
    listing: Listing | null,
  ): Promise<MessageCloseResult>;
}
