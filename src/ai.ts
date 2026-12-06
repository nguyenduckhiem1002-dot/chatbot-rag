import OpenAI from 'openai';
import { config } from './config.ts';

export type ChatMessage = OpenAI.Chat.Completions.ChatCompletionMessageParam;

const client = new OpenAI({
  baseURL: config.llm.baseUrl,
  apiKey: config.llm.apiKey,
  timeout: 120_000,
  maxRetries: 1,
});

/** Hàng chờ LLM đã đầy hoặc chờ quá lâu: server trả 503 kèm Retry-After để người dùng thử lại sau. */
export class LlmBusyError extends Error {
  readonly retryAfterSeconds: number;
  constructor(message: string, retryAfterSeconds = 10) {
    super(message);
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * Giới hạn số lời gọi LLM chạy cùng lúc trên tiến trình này. Cổng LLM (và hạn mức của nhà cung cấp) có trần;
 * 5.000 người hỏi đầu giờ mà mở hết cùng lúc thì mọi câu đều chậm hoặc lỗi 429. Vượt trần thì xếp hàng có
 * giới hạn độ dài và thời gian chờ.
 */
export class Semaphore {
  private active = 0;
  private readonly waiting: { resolve: () => void; reject: (e: Error) => void; timer: NodeJS.Timeout }[] = [];
  private readonly max: number;
  private readonly queueMax: number;
  private readonly timeoutMs: number;

  constructor(max: number, queueMax: number, timeoutMs: number) {
    this.max = max;
    this.queueMax = queueMax;
    this.timeoutMs = timeoutMs;
  }

  get stats() {
    return { active: this.active, queued: this.waiting.length, max: this.max, queueMax: this.queueMax };
  }

  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (this.active < this.max) {
      this.active++;
      return this.releaser();
    }
    if (this.waiting.length >= this.queueMax) throw new LlmBusyError('Hệ thống đang quá tải, vui lòng thử lại sau ít phút', 30);
    await new Promise<void>((resolve, reject) => {
      const entry = {
        resolve: () => {
          clearTimeout(entry.timer);
          signal?.removeEventListener('abort', onAbort);
          resolve();
        },
        reject,
        timer: setTimeout(() => {
          this.remove(entry);
          reject(new LlmBusyError('Hệ thống đang bận, chờ quá lâu. Vui lòng thử lại.', 15));
        }, this.timeoutMs),
      };
      const onAbort = () => {
        this.remove(entry);
        clearTimeout(entry.timer);
        reject(new Error('aborted'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiting.push(entry);
    });
    return this.releaser();
  }

  private remove(entry: (typeof this.waiting)[number]): void {
    const at = this.waiting.indexOf(entry);
    if (at >= 0) this.waiting.splice(at, 1);
  }

  private releaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiting.shift();
      // Chuyển thẳng chỗ cho người chờ kế tiếp (active giữ nguyên), không để người mới chen ngang.
      if (next) next.resolve();
      else this.active--;
    };
  }
}

export const llmSlots = new Semaphore(config.llm.maxConcurrent, config.llm.queueMax, config.llm.queueTimeoutMs);

/** Không nhận thêm chữ nào trong ngần này thì coi luồng trả lời đã treo. */
const STREAM_IDLE_MS = 45_000;

/**
 * Luôn gọi ở chế độ stream: một số router (9router) trả về SSE kể cả khi không yêu cầu,
 * nên stream là cách duy nhất chạy đúng ở mọi nơi.
 */
export async function* chatStream(messages: ChatMessage[], signal?: AbortSignal): AsyncGenerator<string> {
  const release = await llmSlots.acquire(signal);
  const idle = new AbortController();
  let idleTimer = setTimeout(() => idle.abort(), STREAM_IDLE_MS);
  const combined = signal ? AbortSignal.any([signal, idle.signal]) : idle.signal;
  try {
    const stream = await client.chat.completions.create(
      { model: config.llm.model, messages, stream: true, max_tokens: config.llm.maxTokens },
      { signal: combined },
    );
    for await (const part of stream) {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => idle.abort(), STREAM_IDLE_MS);
      const delta = part.choices?.[0]?.delta?.content;
      if (delta) yield delta;
    }
  } catch (err) {
    if (idle.signal.aborted && !signal?.aborted) throw new Error(`LLM không phản hồi trong ${STREAM_IDLE_MS / 1000} giây`);
    throw err;
  } finally {
    clearTimeout(idleTimer);
    release();
  }
}

export async function complete(messages: ChatMessage[], signal?: AbortSignal): Promise<string> {
  let text = '';
  for await (const delta of chatStream(messages, signal)) text += delta;
  return text.trim();
}

/** Đọc chữ trong ảnh thông báo (poster, ảnh chụp văn bản) để đưa vào chỉ mục. */
export async function describeImage(buffer: Buffer, mime: string): Promise<string> {
  const text = await complete(
    [
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text:
              'Đây là ảnh đính kèm một thông báo nội bộ. Hãy chép lại toàn bộ chữ trong ảnh (giữ nguyên ngôn ngữ, ngày giờ, số liệu, đường link). ' +
              'Nếu ảnh không có chữ, mô tả nội dung ảnh trong 1-2 câu. Chỉ trả về nội dung, không thêm lời dẫn.',
          },
          { type: 'image_url', image_url: { url: `data:${mime};base64,${buffer.toString('base64')}` } },
        ],
      },
    ],
    AbortSignal.timeout(90_000),
  );
  return text;
}
