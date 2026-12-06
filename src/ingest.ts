import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describeImage } from './ai.ts';
import { departmentIdForDocPath } from './accounts.ts';
import { config } from './config.ts';
import { DOCUMENT_EXT, extensionFor, extractText, mimeFor } from './extract.ts';
import {
  clearDocSkip,
  embedPending,
  getSource,
  listDocSkips,
  listDocumentIndex,
  markDeleted,
  removeSource,
  saveSource,
  setDocSkip,
  setSourceDepartment,
  touchSourceFile,
  UNCLASSIFIED_DEPARTMENT,
  type DocumentIndexRow,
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

/** Cắt văn bản trích ở MAX_EXTRACTED_CHARS, kèm cảnh báo để người vận hành biết phần đuôi không vào chỉ mục. */
function capExtracted(text: string, label: string): string {
  if (text.length <= MAX_EXTRACTED_CHARS) return text;
  console.warn(
    `[docs] ${label}: dài ${text.length.toLocaleString('vi-VN')} ký tự, chỉ đánh chỉ mục ${MAX_EXTRACTED_CHARS.toLocaleString('vi-VN')} ký tự đầu. ` +
      'Tách tệp thành nhiều phần nếu cần tìm được phần sau.',
  );
  return text.slice(0, MAX_EXTRACTED_CHARS);
}

function kickEmbedding(): void {
  // Tiến trình web không embed (tốn CPU/GPU, làm chậm trả lời): tiến trình worker sẽ nhặt các đoạn đang chờ.
  if (config.role === 'web') return;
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

  // Nạp lại một tin đã có (vd lịch sử gửi lại) không được ghi đè phân vùng quản trị viên đã chọn.
  const known = Boolean(await getSource(id));
  await saveSource(
    {
      id,
      kind: 'announcement',
      title: truncate(firstLine(text) || fileName || `Thông báo ngày ${formatDate(input.ts)}`, 120),
      body: text,
      extracted: capExtracted(extracted, fileName ?? id),
      senderJid: input.senderJid,
      senderName: input.senderName,
      ts: input.ts,
      filePath,
      fileName,
      fileMime,
      departmentId: known ? undefined : (input.departmentId ?? null),
    },
    resources,
  );
  kickEmbedding();
  return id;
}

/** Người đăng sửa tin: cập nhật nội dung, giữ nguyên tệp đính kèm và thời gian gốc. */
export async function editAnnouncement(messageId: string, newText: string, editedTs: number): Promise<boolean> {
  const existing = await getSource(announcementId(messageId));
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
  await saveSource(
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

export async function revokeAnnouncement(messageId: string): Promise<boolean> {
  return markDeleted(announcementId(messageId));
}

// ── Tài liệu công ty ─────────────────────────────────────────────────

export const documentId = (relativePath: string) => `doc:${relativePath.split(path.sep).join('/')}`;

/** Liệt kê tệp tài liệu. Thư mục nào không đọc được thì bỏ qua và báo lượt quét không trọn vẹn. */
async function walk(dir: string, out: string[] = [], state = { complete: true }): Promise<{ files: string[]; complete: boolean }> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (err) {
    console.error(`[docs] không đọc được thư mục ${dir}:`, (err as Error).message);
    state.complete = false;
    return { files: out, complete: false };
  }
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name.startsWith('~$')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(full, out, state);
    else if (entry.isFile() && DOCUMENT_EXT.has(path.extname(entry.name).toLowerCase())) out.push(full);
  }
  return { files: out, complete: state.complete };
}

/** Những gì chỉ mục đã biết về thư mục tài liệu, nạp một lần cho cả lượt quét. */
interface ScanState {
  known: Map<string, DocumentIndexRow>;
  /** Tệp không trích được chữ: id → dấu vết lúc thử, để không đọc lại mỗi lần quét. */
  skips: Map<string, string>;
  departments: Map<string, number | null>;
}

async function newScanState(): Promise<ScanState> {
  const [known, skips] = await Promise.all([listDocumentIndex(), listDocSkips()]);
  return { known, skips, departments: new Map() };
}

/** Thư mục đã cảnh báo "chưa phân loại" trong tiến trình này, để không lặp lại mỗi lượt quét. */
const warnedUnclassified = new Set<string>();

/** Phòng ban của tài liệu do thư mục con quyết định; tra một lần cho mỗi thư mục trong một lượt quét. */
async function departmentFor(relative: string, state: ScanState): Promise<number | null> {
  const top = relative.split(/[\\/]/, 1)[0]!;
  if (top === relative) return null;
  if (!state.departments.has(top)) {
    const departmentId = await departmentIdForDocPath(relative);
    state.departments.set(top, departmentId);
    if (departmentId === UNCLASSIFIED_DEPARTMENT && !warnedUnclassified.has(top)) {
      warnedUnclassified.add(top);
      console.warn(
        `[docs] thư mục "${top}" không trùng phòng ban nào: tài liệu trong đó CHƯA PHÂN LOẠI, chỉ quản trị viên thấy. ` +
          `Tạo phòng ban có tên thư mục là "${top}", chuyển tệp ra thư mục gốc (dùng chung), hoặc đặt DOCS_UNMATCHED_FOLDERS=shared.`,
      );
    }
  }
  return state.departments.get(top)!;
}

export async function ingestDocumentFile(absPath: string, scanState?: ScanState): Promise<'added' | 'unchanged' | 'empty'> {
  const state = scanState ?? (await newScanState());
  const relative = path.relative(config.docsDir, absPath);
  const id = documentId(relative);
  const stat = await fs.promises.stat(absPath);
  const size = stat.size;
  const mtime = Math.floor(stat.mtimeMs);
  // Phòng ban của tài liệu do thư mục con quyết định, kể cả khi phòng ban được tạo sau khi tệp đã nạp.
  const departmentId = await departmentFor(relative, state);
  const existing = state.known.get(id);
  const sameDepartment = async () => {
    if (existing && existing.department_id !== departmentId) await setSourceDepartment(id, departmentId);
  };

  // Kích thước và ngày sửa không đổi thì coi như tệp chưa đổi, không mở tệp ra đọc.
  if (existing && existing.file_size === size && existing.file_mtime === mtime) {
    await sameDepartment();
    return 'unchanged';
  }
  const sig = `${size}:${mtime}`;
  if (state.skips.get(id) === sig) return 'empty';
  const skip = async (why: string) => {
    await setDocSkip(id, sig);
    state.skips.set(id, sig);
    console.warn(`[docs] ${relative}: ${why}. Bỏ qua cho tới khi tệp được sửa.`);
  };

  if (size > config.docsMaxFileBytes) {
    await skip(`nặng ${(size / 1024 / 1024).toFixed(0)} MB, vượt giới hạn DOCS_MAX_FILE_MB=${config.docsMaxFileBytes / 1024 / 1024}`);
    return 'empty';
  }

  const buffer = await fs.promises.readFile(absPath);
  const hash = crypto.createHash('sha1').update(buffer).digest('hex');
  if (existing?.hash === hash) {
    // Nội dung y như cũ (vd tệp được chép lại, hoặc CSDL cũ chưa ghi ngày sửa): chỉ ghi nhận dấu vết mới.
    await touchSourceFile(id, size, mtime);
    await sameDepartment();
    return 'unchanged';
  }

  const fileName = path.basename(absPath);
  let extracted: string;
  try {
    extracted = await extractText(buffer, fileName);
  } catch (err) {
    // Tệp hỏng/khoá mật khẩu: nhớ lại, nếu không mỗi lượt quét (60 giây) lại đọc và phân tích nó lần nữa.
    await skip(`lỗi khi trích chữ (${(err as Error).message})`);
    return 'empty';
  }
  const text = capExtracted(extracted, relative);
  if (!text.trim()) {
    await skip('không trích được chữ (PDF scan hoặc tệp rỗng?)');
    return 'empty';
  }
  const title = path.basename(fileName, path.extname(fileName)).replace(/[_]+/g, ' ').trim();
  const resources: ResourceInput[] = [
    { kind: 'file', url: relative.split(path.sep).join('/'), title: fileName, isForm: looksLikeFormFile(fileName) },
    ...linkResources(text).slice(0, 30),
  ];
  await saveSource(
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
      fileSize: size,
      fileMtime: mtime,
    },
    resources,
  );
  if (state.skips.delete(id)) await clearDocSkip(id);
  return 'added';
}

export interface ScanResult {
  added: number;
  removed: number;
  total: number;
  /** Số tài liệu vắng mặt trong thư mục nhưng được giữ lại trong chỉ mục vì lượt quét không đáng tin (xem scanDocs). */
  keptMissing: number;
}

/** Khoá kv mà tiến trình web (ROLE=web) dùng để nhờ tiến trình worker quét lại thư mục tài liệu ('scan' | 'prune'). */
export const RESCAN_REQUEST_KEY = 'docs_rescan_requested';

/** Gỡ nhiều hơn ngần này tài liệu VÀ quá nửa chỉ mục trong một lượt thì coi là bất thường. */
const MASS_REMOVAL_MIN = 20;

let active: Promise<void> | null = null;
let pending: {
  allow: boolean;
  promise: Promise<ScanResult>;
  resolve: (r: ScanResult) => void;
  reject: (e: unknown) => void;
} | null = null;

async function runScanDocs(opts: { allowMassRemoval: boolean }): Promise<ScanResult> {
  let added = 0;
  let removed = 0;
  let keptMissing = 0;
  const rootExists = fs.existsSync(config.docsDir);
  const { files, complete } = rootExists ? await walk(config.docsDir) : { files: [], complete: false };
  const state = await newScanState();
  const seen = new Set<string>();
  for (const file of files) {
    seen.add(documentId(path.relative(config.docsDir, file)));
    try {
      if ((await ingestDocumentFile(file, state)) === 'added') {
        added++;
        console.log(`[docs] đã nạp ${path.relative(config.docsDir, file)}`);
      }
    } catch (err) {
      console.error(`[docs] lỗi khi nạp ${file}:`, (err as Error).message);
    }
  }

  const missing = [...state.known.keys()].filter((id) => !seen.has(id));
  const massive = missing.length > MASS_REMOVAL_MIN && missing.length * 2 > state.known.size;
  if (missing.length > 0 && (!complete || (massive && !opts.allowMassRemoval))) {
    keptMissing = missing.length;
    const why = !rootExists
      ? `không thấy thư mục ${config.docsDir}`
      : !complete
        ? 'có thư mục con không đọc được'
        : `quá nửa kho (${missing.length}/${state.known.size} tài liệu) vắng mặt cùng lúc`;
    console.warn(
      `[docs] ${why}: GIỮ NGUYÊN ${missing.length} tài liệu trong chỉ mục. ` +
        'Nếu đúng là đã xoá các tệp này, chạy `npm run ingest-docs -- --prune` hoặc gọi POST /api/admin/rescan.',
    );
  } else {
    for (const id of missing) {
      await removeSource(id);
      removed++;
      // Gỡ hàng loạt: nhường event loop định kỳ để câu hỏi đang chờ không bị đứng theo.
      if (removed % 50 === 0) await new Promise((resolve) => setImmediate(resolve));
    }
    // Tệp rỗng đã bị xoá khỏi thư mục thì cũng thôi nhớ.
    for (const id of state.skips.keys()) if (!seen.has(id)) await clearDocSkip(id);
  }
  if (added > 0) kickEmbedding();
  return { added, removed, total: files.length, keptMissing };
}

/**
 * Đồng bộ thư mục tài liệu với chỉ mục: thêm tệp mới/đã sửa, gỡ tệp đã xoá.
 *
 * Nếu có lượt quét đang chạy dở thì xếp hàng chạy thêm một lượt kế tiếp thay vì trả về kết quả
 * cũ (tránh bỏ sót tệp vừa tải lên hoặc bỏ qua `allowMassRemoval`).
 */
export function scanDocs(opts: { allowMassRemoval?: boolean } = {}): Promise<ScanResult> {
  const allow = Boolean(opts.allowMassRemoval);
  if (pending) {
    if (allow) pending.allow = true;
    return pending.promise;
  }
  const { promise, resolve, reject } = Promise.withResolvers<ScanResult>();
  pending = { allow, promise, resolve, reject };
  active ??= (async () => {
    try {
      while (pending) {
        const job = pending;
        pending = null;
        try {
          job.resolve(await runScanDocs({ allowMassRemoval: job.allow }));
        } catch (err) {
          job.reject(err);
        }
      }
    } finally {
      active = null;
    }
  })();
  return promise;
}

export function isSupportedDocument(fileName: string): boolean {
  return DOCUMENT_EXT.has(extensionFor(fileName, null));
}
