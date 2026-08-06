export type MessageDeleteStatus = 'deleted' | 'gone' | 'failed';

export interface MessageDeleteResult {
  readonly status: MessageDeleteStatus;
  readonly detail?: string;
}

export interface MessageDeleter {
  deleteMessage(chatId: string, messageId: number): Promise<MessageDeleteResult>;
}
