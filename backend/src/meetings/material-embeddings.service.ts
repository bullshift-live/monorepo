import { Inject, Injectable } from "@nestjs/common";
import { OpenRouterTransport } from "../llm/openrouter-transport";
import { currentOperationId } from "../common/operation-context";
import { AppConfigService } from "../config/app-config.service";

const MAX_BATCH_SIZE = 24;
const REQUEST_TIMEOUT_MS = 15_000;
const INVALID_RESPONSE = "OpenRouter returned invalid material embeddings";

@Injectable()
export class MaterialEmbeddingsService {
  readonly model = process.env.OPENROUTER_EMBEDDING_MODEL?.trim() || "openai/text-embedding-3-large";
  readonly dimensions = readDimensions();

  constructor(
    private readonly config: AppConfigService,
    @Inject(OpenRouterTransport) private readonly transport: Pick<OpenRouterTransport, "fetch">,
  ) {}

  isConfigured(): boolean {
    return Boolean(this.config.openRouterKey);
  }

  async embed(input: string[], signal: AbortSignal): Promise<number[][]> {
    if (!this.isConfigured()) throw new Error("Material embeddings require OPENROUTER_API_KEY");
    if (!input.length || input.length > MAX_BATCH_SIZE || input.some((item) => typeof item !== "string" || !item.trim())) {
      throw new Error("Embeddings require a batch of 1–24 non-empty texts");
    }

    const deadline = AbortSignal.timeout(Math.min(REQUEST_TIMEOUT_MS, this.config.requestTimeoutMs));
    const requestSignal = AbortSignal.any([signal, deadline]);
    const operationId = currentOperationId();
    let response: Response;
    try {
      response = await this.transport.fetch(`${this.config.openRouterBaseUrl}/embeddings`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.config.openRouterKey}`,
          "Content-Type": "application/json",
          ...(operationId ? { "X-Request-ID": operationId } : {}),
        },
        body: JSON.stringify({
          model: this.model,
          dimensions: this.dimensions,
          encoding_format: "float",
          input,
        }),
        redirect: "error",
        signal: requestSignal,
      });
    } catch {
      throw requestError(signal, deadline, "Failed to connect to OpenRouter for embeddings");
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`OpenRouter returned HTTP ${response.status} for the embeddings request`);
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw requestError(signal, deadline, INVALID_RESPONSE);
    }
    if (requestSignal.aborted) throw requestError(signal, deadline, INVALID_RESPONSE);
    return readVectors(body, input.length, this.dimensions);
  }
}

function readDimensions(): number {
  const raw = process.env.OPENROUTER_EMBEDDING_DIMENSIONS?.trim() ?? "1536";
  const dimensions = Number(raw);
  if (!/^\d+$/.test(raw) || dimensions < 1 || dimensions > 3072) {
    throw new Error("OPENROUTER_EMBEDDING_DIMENSIONS must be an integer from 1 to 3072");
  }
  return dimensions;
}

function requestError(signal: AbortSignal, deadline: AbortSignal, fallback: string): Error {
  if (signal.aborted) return new Error("Embedding request cancelled");
  if (deadline.aborted) return new Error("Embedding request timed out");
  return new Error(fallback);
}

function readVectors(body: unknown, count: number, dimensions: number): number[][] {
  const data = (body as { data?: unknown } | null)?.data;
  if (!Array.isArray(data) || data.length !== count) throw new Error(INVALID_RESPONSE);

  const byIndex = new Map<number, number[]>();
  for (const entry of data) {
    if (!entry || typeof entry !== "object") throw new Error(INVALID_RESPONSE);
    const { index, embedding } = entry as { index?: unknown; embedding?: unknown };
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= count || byIndex.has(index)
      || !Array.isArray(embedding) || embedding.length !== dimensions) {
      throw new Error(INVALID_RESPONSE);
    }
    const vector = embedding.map((value: unknown) => {
      if (typeof value !== "number") throw new Error(INVALID_RESPONSE);
      const component = Math.fround(value);
      if (!Number.isFinite(component)) throw new Error(INVALID_RESPONSE);
      return component;
    });
    if (vector.every((value) => value === 0)) throw new Error(INVALID_RESPONSE);
    byIndex.set(index, vector);
  }
  return Array.from({ length: count }, (_, index) => byIndex.get(index)!);
}
