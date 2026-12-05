import path from 'node:path';

const TEXT_EXT = new Set(['.txt', '.md', '.markdown', '.csv', '.json', '.html', '.htm']);
export const DOCUMENT_EXT = new Set(['.pdf', '.docx', ...TEXT_EXT]);

const MIME_EXT: Record<string, string> = {
  'application/pdf': '.pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'application/msword': '.doc',
  'application/vnd.ms-excel': '.xls',
  'text/plain': '.txt',
  'text/csv': '.csv',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
};

export function extensionFor(fileName: string | null | undefined, mime: string | null | undefined): string {
  const ext = fileName ? path.extname(fileName).toLowerCase() : '';
  if (ext) return ext;
  return MIME_EXT[(mime ?? '').split(';')[0]!.trim().toLowerCase()] ?? '';
}

export function mimeFor(fileName: string): string {
  const ext = path.extname(fileName).toLowerCase();
  const found = Object.entries(MIME_EXT).find(([, e]) => e === ext);
  if (found) return found[0];
  if (ext === '.md' || ext === '.markdown') return 'text/markdown';
  if (ext === '.jpeg') return 'image/jpeg';
  return 'application/octet-stream';
}

/** Trích văn bản từ tệp. Trả về chuỗi rỗng nếu định dạng không hỗ trợ. */
export async function extractText(buffer: Buffer, fileName: string, mime?: string | null): Promise<string> {
  const ext = extensionFor(fileName, mime);
  if (ext === '.pdf') {
    const { extractText: pdfText, getDocumentProxy } = await import('unpdf');
    const pdf = await getDocumentProxy(new Uint8Array(buffer));
    try {
      const { text } = await pdfText(pdf, { mergePages: true });
      return tidy(text);
    } finally {
      // Không huỷ thì pdf.js giữ lại tài liệu (vài MB mỗi tệp) và tiến trình hết bộ nhớ sau vài nghìn PDF.
      await pdf.loadingTask.destroy();
    }
  }
  if (ext === '.docx') {
    const mammoth = await import('mammoth');
    const { value } = await mammoth.default.extractRawText({ buffer });
    return tidy(value);
  }
  if (TEXT_EXT.has(ext)) {
    const raw = buffer.toString('utf8');
    return tidy(ext === '.html' || ext === '.htm' ? raw.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ') : raw);
  }
  return '';
}

function tidy(text: string): string {
  return text
    .replace(/\u0000/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
