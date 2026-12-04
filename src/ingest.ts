import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describeImage } from './ai.ts';
import { departmentIdForDocPath } from './accounts.ts';
import { config } from './config.ts';
import { DOCUMENT_EXT, extensionFor, extractText, mimeFor } from './extract.ts';
import {
  embedPending,
  getSource,
  listSourceIds,
  markDeleted,
  removeSource,
  saveSource,
  setSourceDepartment,
  type ResourceInput,
} from './store.ts';
import {
  extractUrls,
  firstLine,
  formatDate,
  looksLikeFormFile,
  looksLikeFormUrl,
  safeFileName,
  titleForUrl,
  truncate,
} from './text.ts';

const MAX_EXTRACTED_CHARS = 400_000;

function kickEmbedding(): void {
  embedPending().catch((err) => console.error('[embedding] lỗi, sẽ thử lại sau:', (err as Error).message));
}

function linkResources(text: string): ResourceInput[] {
  return extractUrls(text).map((url) => {
    const title = titleForUrl(url, text);
    return { kind: 'link' as const, url, title, isForm: looksLikeFormUrl(url, title) };
  });
}

// ── Thông báo WhatsApp ───────────────────────────────────────────────

export interface AnnouncementInput {
  /** ID tin nhắn WhatsApp. */
  messageId: string;
  senderJid: string | null;
  senderName: string | null;
  /** Unix giây. */
  ts: number;
  text: string;
  file?: { buffer: Buffer; name: string; mime: string } | null;
  /** Phòng ban nhận thông báo mới (null = dữ liệu chung). Thông báo đã có thì giữ nguyên phòng ban. */
  departmentId?: number | null;
}

export const announcementId = (messageId: string) => `wa:${messageId}`;

export async function ingestAnnouncement(input: AnnouncementInput): Promise<string | null> {
  const id = announcementId(input.messageId);
  const text = input.text.trim();
  if (!text && !input.file) return null;

  let filePath: string | null = null;
  let fileName: string | null = null;
  let fileMime: string | null = null;
  let extracted = '';

  if (input.file) {
    fileName = safeFileName(input.file.name);
    fileMime = input.file.mime;
    filePath = path.join(config.mediaDir, `${input.messageId.replace(/[^\w-]/g, '_')}-${fileName}`);
    await fs.promises.writeFile(filePath, input.file.buffer);
    try {
      if (fileMime.startsWith('image/')) {
        if (config.imageOcr) extracted = await describeImage(input.file.buffer, fileMime);
      } else {
        extracted = await extractText(input.file.buffer, fileName, fileMime);
      }
    } catch (err) {
      console.error(`[ingest] không đọc được nội dung tệp ${fileName}:`, (err as Error).message);
    }
  }

  const resources = linkResources(text);
  if (fileName && fileMime && !fileMime.startsWith('image/')) {
    resources.push({ kind: 'file', url: fileName, title: fileName, isForm: looksLikeFormFile(fileName) });
  }

  saveSource(
    {
      id,
      kind: 'announcement',
      title: truncate(firstLine(text) || fileName || `Thông báo ngày ${formatDate(input.ts)}`, 120),
      body: text,
      extracted: extracted.slice(0, MAX_EXTRACTED_CHARS),
      senderJid: input.senderJid,
      senderName: input.senderName,
      ts: input.ts,
      filePath,
      fileName,
      fileMime,
      // Nạp lại một tin đã có (vd lịch sử gửi lại) không được ghi đè phân vùng quản trị viên đã chọn.
      departmentId: getSource(id) ? undefined : (input.departmentId ?? null),
    },
    resources,
  );
  kickEmbedding();
  return id;
}

/** Người đăng sửa tin: cập nhật nội dung, giữ nguyên tệp đính kèm và thời gian gốc. */
export function editAnnouncement(messageId: string, newText: string, editedTs: number): boolean {
  const existing = getSource(announcementId(messageId));
  if (!existing) return false;
  const text = newText.trim();
  const resources = linkResources(text);
  if (existing.file_name && existing.file_mime && !existing.file_mime.startsWith('image/')) {
    resources.push({
      kind: 'file',
      url: existing.file_name,
      title: existing.file_name,
      isForm: looksLikeFormFile(existing.file_name),
    });
  }
  saveSource(
    {
      id: existing.id,
      kind: 'announcement',
      title: truncate(firstLine(text) || existing.file_name || existing.title, 120),
      body: text,
      extracted: existing.extracted,
      senderJid: existing.sender_jid,
      senderName: existing.sender_name,
      ts: existing.ts,
      filePath: existing.file_path,
      fileName: existing.file_name,
      fileMime: existing.file_mime,
      editedTs,
    },
    resources,
  );
  kickEmbedding();
  return true;
}

export function revokeAnnouncement(messageId: string): boolean {
  return markDeleted(announcementId(messageId));
}

// ── Tài liệu công ty ─────────────────────────────────────────────────

export const documentId = (relativePath: string) => `doc:${relativePath.split(path.sep).join('/')}`;

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name.startsWith('~$')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.isFile() && DOCUMENT_EXT.has(path.extname(entry.name).toLowerCase())) out.push(full);
  }
  return out;
}

/** Tệp không trích được chữ (theo hash) để không đọc lại mỗi lần quét. */
const emptyDocs = new Map<string, string>();

export async function ingestDocumentFile(absPath: string): Promise<'added' | 'unchanged' | 'empty'> {
  const relative = path.relative(config.docsDir, absPath);
  const id = documentId(relative);
  const buffer = await fs.promises.readFile(absPath);
  const hash = crypto.createHash('sha1').update(buffer).digest('hex');
  // Phòng ban của tài liệu do thư mục con quyết định, kể cả khi phòng ban được tạo sau khi tệp đã nạp.
  const departmentId = departmentIdForDocPath(relative);
  const existing = getSource(id);
  if (existing?.hash === hash) {
    if (existing.department_id !== departmentId) setSourceDepartment(id, departmentId);
    return 'unchanged';
  }
  if (emptyDocs.get(id) === hash) return 'empty';

  const fileName = path.basename(absPath);
  const text = (await extractText(buffer, fileName)).slice(0, MAX_EXTRACTED_CHARS);
  if (!text.trim()) {
    emptyDocs.set(id, hash);
    console.warn(`[docs] ${relative}: không trích được chữ (PDF scan hoặc tệp rỗng?)`);
    return 'empty';
  }
  const stat = await fs.promises.stat(absPath);
  const title = path.basename(fileName, path.extname(fileName)).replace(/[_]+/g, ' ').trim();
  const resources: ResourceInput[] = [
    { kind: 'file', url: relative.split(path.sep).join('/'), title: fileName, isForm: looksLikeFormFile(fileName) },
    ...linkResources(text).slice(0, 30),
  ];
  saveSource(
    {
      id,
      kind: 'document',
      title,
      body: '',
      extracted: text,
      ts: Math.floor(stat.mtimeMs / 1000),
      filePath: absPath,
      fileName,
      fileMime: mimeFor(fileName),
      hash,
      departmentId,
    },
    resources,
  );
  return 'added';
}

let scanning: Promise<{ added: number; removed: number; total: number }> | null = null;

/** Đồng bộ thư mục tài liệu với chỉ mục: thêm tệp mới/đã sửa, gỡ tệp đã xoá. */
export function scanDocs(): Promise<{ added: number; removed: number; total: number }> {
  scanning ??= (async () => {
    let added = 0;
    let removed = 0;
    const files = fs.existsSync(config.docsDir) ? walk(config.docsDir) : [];
    const seen = new Set<string>();
    for (const file of files) {
      seen.add(documentId(path.relative(config.docsDir, file)));
      try {
        if ((await ingestDocumentFile(file)) === 'added') {
          added++;
          console.log(`[docs] đã nạp ${path.relative(config.docsDir, file)}`);
        }
      } catch (err) {
        console.error(`[docs] lỗi khi nạp ${file}:`, (err as Error).message);
      }
    }
    for (const { id } of listSourceIds('document')) {
      if (!seen.has(id)) {
        removeSource(id);
        removed++;
      }
    }
    if (added > 0) kickEmbedding();
    return { added, removed, total: files.length };
  })().finally(() => {
    scanning = null;
  });
  return scanning;
}

export function isSupportedDocument(fileName: string): boolean {
  return DOCUMENT_EXT.has(extensionFor(fileName, null));
}
