import { config } from './config.ts';

/** Bỏ dấu tiếng Việt: "Đơn xin nghỉ phép" -> "Don xin nghi phep". */
export function stripDiacritics(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D');
}

export function normalizeForSearch(input: string): string {
  return stripDiacritics(input).toLowerCase();
}

export function tokenize(input: string): string[] {
  return normalizeForSearch(input).match(/[a-z0-9]+/g) ?? [];
}

/** Cắt văn bản thành các đoạn ~size ký tự, ưu tiên ngắt ở ranh giới đoạn/câu. */
export function chunkText(text: string, size = 900, overlap = 120): string[] {
  const clean = text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  if (!clean) return [];
  if (clean.length <= size) return [clean];

  const chunks: string[] = [];
  let start = 0;
  while (start < clean.length) {
    let end = Math.min(start + size, clean.length);
    if (end < clean.length) {
      const window = clean.slice(start, end);
      const min = Math.floor(size * 0.5);
      for (const boundary of ['\n\n', '\n', '. ', ' ']) {
        const at = window.lastIndexOf(boundary);
        if (at >= min) {
          end = start + at + boundary.length;
          break;
        }
      }
    }
    const piece = clean.slice(start, end).trim();
    if (piece) chunks.push(piece);
    if (end >= clean.length) break;
    start = Math.max(end - overlap, start + 1);
  }
  return chunks;
}

export function extractUrls(text: string): string[] {
  const found = text.match(/https?:\/\/[^\s<>"'`)\]]+/g) ?? [];
  const urls = found.map((u) => u.replace(/[.,;:!?…]+$/u, ''));
  return [...new Set(urls)];
}

const FORM_HOSTS =
  /(docs\.google\.com\/forms|forms\.gle|forms\.office\.com|forms\.microsoft\.com|forms\.cloud\.microsoft|typeform\.com|jotform\.com|surveymonkey\.com|tally\.so|airtable\.com\/(app|shr)|larksuite\.com\/share\/base\/form|feishu\.cn\/share\/base\/form|base\.vn)/i;
const FORM_WORDS = /\b(form|bieu mau|mau don|mau dang ky|dang ky|khao sat|template|to khai|phieu)\b/;

export function looksLikeFormUrl(url: string, surroundingText = ''): boolean {
  return FORM_HOSTS.test(url) || FORM_WORDS.test(normalizeForSearch(surroundingText));
}

export function looksLikeFormFile(fileName: string): boolean {
  return /\b(form|bieu mau|mau|don|template|to khai|phieu)\b/.test(
    normalizeForSearch(fileName).replace(/[_\-.]+/g, ' '),
  );
}

/** Dòng chứa URL (bỏ URL đi) làm tiêu đề cho link; không có thì dùng dòng đầu của tin. */
export function titleForUrl(url: string, text: string): string {
  const lines = text.split('\n').map((l) => l.trim());
  const idx = lines.findIndex((l) => l.includes(url));
  const clean = (line: string | undefined) =>
    (line ?? '')
      .replace(/https?:\/\/\S+/g, '')
      .replace(/[*_~`]/g, '')
      .replace(/^[^\p{L}\p{N}]+|[\s\-–:>([{👉]+$/gu, '')
      .trim();
  // Ưu tiên: chữ cùng dòng với link → dòng nhãn ngắn ngay phía trên ("Form A:") → dòng đầu của tin.
  const sameLine = clean(lines[idx]);
  const above = clean(lines[idx - 1]);
  const candidates = [sameLine, above.length <= 60 ? above : '', clean(firstLine(text)), above];
  for (const candidate of candidates) {
    if (candidate.length >= 3) return truncate(candidate, 120);
  }
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

export function firstLine(text: string): string {
  return (
    text
      .split('\n')
      .map((l) => l.replace(/[*_~`]/g, '').trim())
      .find((l) => l.length > 0) ?? ''
  );
}

export function truncate(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max - 1).trimEnd() + '…';
}

const dateFmt = new Intl.DateTimeFormat('vi-VN', {
  timeZone: config.timezone,
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
});
const dateTimeFmt = new Intl.DateTimeFormat('vi-VN', {
  timeZone: config.timezone,
  day: '2-digit',
  month: '2-digit',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});
const weekdayFmt = new Intl.DateTimeFormat('vi-VN', { timeZone: config.timezone, weekday: 'long' });

export function formatDate(unixSeconds: number): string {
  return dateFmt.format(new Date(unixSeconds * 1000));
}

export function formatDateTime(unixSeconds: number): string {
  return dateTimeFmt.format(new Date(unixSeconds * 1000));
}

export function todayLabel(): string {
  const now = new Date();
  return `${weekdayFmt.format(now)}, ${dateTimeFmt.format(now)}`;
}

export function safeFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? 'file';
  const cleaned = base
    .normalize('NFC')
    .replace(/[\u0000-\u001f<>:"|?*\\/]/g, '_')
    .replace(/^\.+/, '')
    .trim();
  return truncate(cleaned || 'file', 150);
}

/** Chuỗi trông như số điện thoại (vd "+84 912 345 678"), dùng để không hiển thị số thay cho tên. */
export function looksLikePhone(input: string | null | undefined): boolean {
  if (!input) return false;
  const digits = input.replace(/\D/g, '');
  return digits.length >= 8 && /^[+\d\s().-]+$/.test(input.trim());
}
