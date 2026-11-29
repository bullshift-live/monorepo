import type { ContactPage, DialogPage } from "./telegram-session.store";

export type DialogReadJob = {
  user_id: string;
  session_id: string;
  cursor: string;
  attempts: number;
  claim: string;
};

// Delivery is at least once. Coalesce active jobs by session and cursor; a
// completion or retry must only acknowledge the worker's current claim.
export abstract class TelegramReadQueue {
  abstract deferredRead<T extends DialogPage | ContactPage>(userId: string, sessionId: string, cursor: string):
    Promise<{value: T; queued?: undefined} | {queued: true; value?: undefined} | undefined>;
  abstract queueDialogRead(userId: string, sessionId: string, cursor: string, waitSeconds: number): Promise<void>;
  abstract claimDialogRead(): Promise<DialogReadJob | undefined>;
  abstract finishDialogRead(job: DialogReadJob, page?: DialogPage | ContactPage, waitSeconds?: number): Promise<void>;
}
