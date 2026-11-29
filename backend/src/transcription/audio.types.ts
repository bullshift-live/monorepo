export type AudioInput = {
  buffer: Uint8Array;
  mimeType?: string;
  fileName?: string;
  language?: "ru" | "en";
};

export class TranscriptionUnavailableError extends Error {
  constructor(message: string, readonly retryable = true, options?: ErrorOptions) { super(message, options); }
}
