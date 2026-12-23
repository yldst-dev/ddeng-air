export interface SentMessage {
  readonly fareKey: string;
  readonly chatId: string;
  readonly messageId: number;
  readonly deleteAttempts: number;
  readonly lastDeleteError: string | null;
}

export interface SentMessageStore {
  save(fareKey: string, chatId: string, messageId: number): void;
  findByFareKey(fareKey: string): SentMessage[];
  findAll(): SentMessage[];
  remove(fareKey: string, chatId: string): void;
  recordDeleteFailure(fareKey: string, chatId: string, detail: string): void;
}
