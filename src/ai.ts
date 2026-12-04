import OpenAI from 'openai';
import { config } from './config.ts';

export type ChatMessage = OpenAI.Chat.Completions.ChatCompletionMessageParam;

const client = new OpenAI({
  baseURL: config.llm.baseUrl,
  apiKey: config.llm.apiKey,
  timeout: 120_000,
  maxRetries: 1,
});

/**
 * Luôn gọi ở chế độ stream: một số router (9router) trả về SSE kể cả khi không yêu cầu,
 * nên stream là cách duy nhất chạy đúng ở mọi nơi.
 */
export async function* chatStream(messages: ChatMessage[], signal?: AbortSignal): AsyncGenerator<string> {
  const stream = await client.chat.completions.create(
    { model: config.llm.model, messages, stream: true },
    { signal },
  );
  for await (const part of stream) {
    const delta = part.choices?.[0]?.delta?.content;
    if (delta) yield delta;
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
