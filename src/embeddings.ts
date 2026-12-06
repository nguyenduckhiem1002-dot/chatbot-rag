import { config } from './config.ts';

export interface Embedder {
  /** Định danh model, lưu kèm vector để biết khi nào cần embed lại. */
  id: string;
  embed(texts: string[], kind: 'query' | 'passage'): Promise<Float32Array[]>;
}

function l2normalize(vec: Float32Array): Float32Array {
  let sum = 0;
  for (let i = 0; i < vec.length; i++) sum += vec[i]! * vec[i]!;
  const norm = Math.sqrt(sum) || 1;
  for (let i = 0; i < vec.length; i++) vec[i] = vec[i]! / norm;
  return vec;
}

type Pooling = 'mean' | 'cls' | 'last_token';
type Dtype = 'fp32' | 'fp16' | 'q8' | 'int8' | 'uint8' | 'q4' | 'q4f16' | 'bnb4';

/** Mỗi họ model có quy ước riêng về cách gộp vector và câu dẫn cho câu hỏi / đoạn văn. */
export interface ModelProfile {
  pooling: Pooling;
  /** Độ nén trọng số mặc định; đổi bằng EMBEDDING_DTYPE. */
  dtype: Dtype;
  query(text: string): string;
  passage(text: string): string;
}

const asIs = (text: string) => text;

// Qwen3-Embedding cần một câu mô tả nhiệm vụ (bằng tiếng Anh) đứng trước câu hỏi; đoạn văn để nguyên.
const QWEN_TASK = 'Given a question from an employee, retrieve company announcements and internal documents that answer the question';

export function profileFor(model: string): ModelProfile {
  if (/qwen3-embedding/i.test(model)) {
    return { pooling: 'last_token', dtype: 'q8', query: (t) => `Instruct: ${QWEN_TASK}\nQuery:${t}`, passage: asIs };
  }
  if (/\be5\b|[-_/]e5[-_]/i.test(model)) {
    return { pooling: 'mean', dtype: 'q8', query: (t) => `query: ${t}`, passage: (t) => `passage: ${t}` };
  }
  if (/\bbge-/i.test(model)) return { pooling: 'cls', dtype: 'q8', query: asIs, passage: asIs };
  return { pooling: 'mean', dtype: 'q8', query: asIs, passage: asIs };
}

/** Chạy model embedding ngay trên máy bằng transformers.js (ONNX), không gọi API ngoài. */
function createLocalEmbedder(model: string, dtypeOverride: string): Embedder {
  type Extractor = (
    texts: string[],
    opts: { pooling: Pooling; normalize: boolean },
  ) => Promise<{ tolist(): number[][] }>;
  let loading: Promise<Extractor> | null = null;
  const profile = profileFor(model);
  const dtype = (dtypeOverride || profile.dtype) as Dtype;

  const load = () => {
    loading ??= (async () => {
      const { pipeline, env } = await import('@huggingface/transformers');
      env.cacheDir = config.modelsDir;
      const started = Date.now();
      console.log(`[embedding] đang nạp model ${model} (${dtype}); lần đầu phải tải về, có thể mất vài phút…`);
      const extractor = await pipeline('feature-extraction', model, { dtype });
      console.log(`[embedding] sẵn sàng sau ${((Date.now() - started) / 1000).toFixed(1)}s`);
      return extractor as unknown as Extractor;
    })();
    loading.catch(() => {
      loading = null;
    });
    return loading;
  };

  return {
    // Đổi model hoặc độ nén là vector khác đi, nên cả hai nằm trong định danh để các đoạn cũ được embed lại.
    id: `local:${model}@${dtype}`,
    async embed(texts, kind) {
      if (texts.length === 0) return [];
      const extractor = await load();
      const inputs = texts.map(kind === 'query' ? profile.query : profile.passage);
      const output = await extractor(inputs, { pooling: profile.pooling, normalize: true });
      return output.tolist().map((row) => Float32Array.from(row));
    },
  };
}

/** Lỗi từ dịch vụ embedding; `retryable` = lỗi tạm thời (quá tải, mạng), thử lại có thể được. */
export class EmbeddingError extends Error {
  readonly status: number;
  readonly retryable: boolean;
  readonly retryAfterMs: number | null;
  constructor(message: string, status: number, retryable: boolean, retryAfterMs: number | null = null) {
    super(message);
    this.status = status;
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function retryAfter(header: string | null): number | null {
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(header);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : null;
}

export interface OpenAIEmbedderOptions {
  retries?: number;
  timeoutMs?: number;
  /** Đợi tối thiểu giữa hai lần thử (nhân đôi mỗi lần, có nhiễu ngẫu nhiên). */
  backoffMs?: number;
  fetch?: typeof fetch;
}

/**
 * Gọi endpoint /embeddings theo chuẩn OpenAI: dịch vụ GPU riêng (Text Embeddings Inference, Infinity, vLLM…),
 * OpenAI, hoặc router có hỗ trợ embedding.
 * Lỗi tạm thời (429, 5xx, mất mạng, quá giờ) được thử lại với thời gian chờ tăng dần, tôn trọng Retry-After.
 * Lỗi do nội dung (400/413/422) ném ra ngay với `retryable = false`; store.ts khi đó embed lại từng đoạn
 * để chỉ bỏ đúng đoạn hỏng.
 */
export function createOpenAIEmbedder(model: string, baseUrl: string, apiKey: string, opts: OpenAIEmbedderOptions = {}): Embedder {
  const url = `${baseUrl.replace(/\/+$/, '')}/embeddings`;
  const retries = opts.retries ?? config.embedding.retries;
  const timeoutMs = opts.timeoutMs ?? config.embedding.timeoutMs;
  const backoffMs = opts.backoffMs ?? 1000;
  const doFetch = opts.fetch ?? fetch;
  const profile = profileFor(model);

  async function once(texts: string[]): Promise<Float32Array[]> {
    let res: Response;
    try {
      res = await doFetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}) },
        body: JSON.stringify({ model, input: texts }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (err) {
      throw new EmbeddingError(`không gọi được dịch vụ embedding: ${(err as Error).message}`, 0, true);
    }
    const body = (await res.json().catch(() => null)) as {
      data?: { index: number; embedding: number[] }[];
      error?: { message?: string } | string;
    } | null;
    if (!res.ok || !body?.data) {
      const detail = typeof body?.error === 'string' ? body.error : (body?.error?.message ?? 'không rõ');
      const retryable = res.ok || res.status === 408 || res.status === 429 || res.status >= 500;
      throw new EmbeddingError(`Embedding API lỗi ${res.status}: ${detail}`, res.status, retryable, retryAfter(res.headers.get('retry-after')));
    }
    if (body.data.length !== texts.length) {
      throw new EmbeddingError(`Embedding API trả ${body.data.length} vector cho ${texts.length} đoạn`, res.status, true);
    }
    return [...body.data].sort((a, b) => a.index - b.index).map((d) => l2normalize(Float32Array.from(d.embedding)));
  }

  async function withRetry(texts: string[]): Promise<Float32Array[]> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await once(texts);
      } catch (err) {
        if (!(err instanceof EmbeddingError) || !err.retryable || attempt >= retries) throw err;
        const wait = err.retryAfterMs ?? backoffMs * 2 ** attempt * (0.75 + Math.random() * 0.5);
        await sleep(Math.min(wait, 60_000));
      }
    }
  }

  return {
    id: `openai:${model}`,
    async embed(texts, kind) {
      if (texts.length === 0) return [];
      return withRetry(texts.map(kind === 'query' ? profile.query : profile.passage));
    },
  };
}

let current: Embedder | null = null;

export function getEmbedder(): Embedder {
  if (current) return current;
  const { provider, model, dtype, baseUrl, apiKey } = config.embedding;
  if (provider === 'openai') {
    current = createOpenAIEmbedder(model, baseUrl || 'https://api.openai.com/v1', apiKey || process.env.OPENAI_API_KEY || '');
  } else {
    current = createLocalEmbedder(model, dtype);
  }
  return current;
}

/** Dùng trong test để thay embedder thật bằng bản giả. */
export function setEmbedder(embedder: Embedder): void {
  current = embedder;
}
