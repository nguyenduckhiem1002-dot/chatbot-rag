import fs from 'node:fs';
import { config } from './config.ts';
import { closeDb as closeConnection, db, transaction, type Executor } from './db.ts';
import { EmbeddingError, getEmbedder } from './embeddings.ts';
import { chunkText, formatDate, looksLikePhone, normalizeForSearch, tokenize } from './text.ts';

export type SourceKind = 'announcement' | 'document';
export type Scope = 'all' | SourceKind;

/**
 * Phạm vi dữ liệu một người được thấy. Mỗi nguồn thuộc một phòng ban (department_id) hoặc là dữ liệu
 * chung (NULL) mà ai cũng thấy. 'all' = mọi phòng ban (quản trị viên); mảng = các phòng ban được thấy thêm.
 */
export type Visibility = 'all' | number[];

/**
 * Phân vùng "chưa phân loại": tài liệu nằm trong thư mục không khớp phòng ban nào. Không phòng ban nào
 * có id âm (identity bắt đầu từ 1), nên chỉ quản trị viên ('all') thấy được, cho tới khi được chuyển
 * vào phòng ban hoặc dữ liệu chung. Mặc định đóng như vậy để thư mục đặt tên tự do không thành công khai.
 */
export const UNCLASSIFIED_DEPARTMENT = -1;

/**
 * Điều kiện phân quyền viết thẳng vào câu SQL (bảng `sources` hoặc bản sao cột ở `chunks`), để dữ liệu
 * ngoài phạm vi không bao giờ ra khỏi CSDL, chứ không lọc sau.
 */
function visibleSql(visibility: Visibility, alias = 's'): { sql: string; params: (number[] | number)[] } {
  if (visibility === 'all') return { sql: '', params: [] };
  if (visibility.length === 0) return { sql: ` AND ${alias}.department_id IS NULL`, params: [] };
  return { sql: ` AND (${alias}.department_id IS NULL OR ${alias}.department_id = ANY(?::int[]))`, params: [visibility] };
}

export function canSee(source: { department_id: number | null }, visibility: Visibility): boolean {
  return visibility === 'all' || source.department_id === null || visibility.includes(source.department_id);
}

export interface SourceRow {
  id: string;
  kind: SourceKind;
  title: string;
  /** Nội dung gốc (tin nhắn / caption). */
  body: string;
  /** Văn bản trích từ tệp đính kèm hoặc tài liệu. */
  extracted: string;
  sender_jid: string | null;
  sender_name: string | null;
  /** Unix giây. */
  ts: number;
  file_path: string | null;
  file_name: string | null;
  file_mime: string | null;
  hash: string | null;
  edited_ts: number | null;
  deleted: number;
  /** Phòng ban sở hữu nguồn này; NULL = dữ liệu chung. */
  department_id: number | null;
  /** Kích thước (byte) và ngày sửa (ms) của tệp tài liệu lúc nạp, để lần quét sau khỏi đọc lại tệp chưa đổi. */
  file_size: number | null;
  file_mtime: number | null;
}

export interface ResourceRow {
  id: number;
  source_id: string;
  kind: 'link' | 'file';
  url: string;
  title: string;
  is_form: number;
}

export interface ReportRow {
  id: number;
  source_id: string;
  resource_id: number | null;
  description: string;
  reporter: string | null;
  created_at: number;
  notify_status: 'pending' | 'sent' | 'skipped' | 'failed' | 'stored';
  notify_detail: string | null;
}

export interface SourceInput {
  id: string;
  kind: SourceKind;
  title: string;
  body: string;
  extracted?: string;
  senderJid?: string | null;
  senderName?: string | null;
  ts: number;
  filePath?: string | null;
  fileName?: string | null;
  fileMime?: string | null;
  hash?: string | null;
  editedTs?: number | null;
  /** Bỏ trống (undefined) = giữ nguyên phòng ban hiện có; null = dữ liệu chung. */
  departmentId?: number | null;
  fileSize?: number | null;
  fileMtime?: number | null;
}

export interface ResourceInput {
  kind: 'link' | 'file';
  url: string;
  title: string;
  isForm: boolean;
}

export interface SearchHit {
  chunkId: number;
  sourceId: string;
  idx: number;
  content: string;
  score: number;
}

fs.mkdirSync(config.dataDir, { recursive: true });
fs.mkdirSync(config.mediaDir, { recursive: true });
fs.mkdirSync(config.docsDir, { recursive: true });

// ── Key-value ────────────────────────────────────────────────────────

export async function kvGet(key: string): Promise<string | undefined> {
  return (await db.get<{ value: string }>('SELECT value FROM kv WHERE key = ?', key))?.value;
}
export async function kvSet(key: string, value: string): Promise<void> {
  await db.run('INSERT INTO kv(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value);
}

// ── Nguồn (thông báo / tài liệu) ─────────────────────────────────────

const stripNul = (text: string) => (text.includes('\u0000') ? text.replaceAll('\u0000', '') : text);

/** Văn bản dùng để đánh chỉ mục: nội dung tin + chữ trích từ tệp đính kèm. */
export function indexText(source: Pick<SourceRow, 'kind' | 'body' | 'extracted' | 'file_name'>): string {
  const parts: string[] = [];
  if (source.body.trim()) parts.push(source.body.trim());
  if (source.extracted.trim()) {
    const label = source.kind === 'announcement' && source.file_name ? `[Tệp đính kèm: ${source.file_name}]\n` : '';
    parts.push(label + source.extracted.trim());
  } else if (source.kind === 'announcement' && source.file_name) {
    parts.push(`[Tệp đính kèm: ${source.file_name}]`);
  }
  return parts.join('\n\n');
}

/**
 * Ghi (hoặc ghi đè) một nguồn và cắt đoạn lại. Đoạn nào giữ nguyên nội dung (vd tài liệu sửa một trang,
 * thông báo sửa một dòng) được giữ vector cũ; chỉ đoạn mới phải chờ embedding.
 */
export async function saveSource(raw: SourceInput, resources: ResourceInput[]): Promise<void> {
  // Postgres không nhận ký tự NUL trong TEXT (PDF/DOCX hỏng đôi khi có): bỏ đi thay vì làm hỏng cả lần nạp.
  const input = { ...raw, title: stripNul(raw.title), body: stripNul(raw.body), extracted: stripNul(raw.extracted ?? '') };
  const title = input.title;
  const senderName = publicName(input.senderName);
  const ts = Math.floor(input.ts);
  const text = indexText({ kind: input.kind, body: input.body, extracted: input.extracted ?? '', file_name: input.fileName ?? null });
  const pieces = chunkText(text);

  await transaction(async (tx) => {
    const old = await tx.get<{ title: string; sender_name: string | null; ts: number; max_chunk: number | null }>(
      'SELECT s.title, s.sender_name, s.ts, (SELECT max(id) FROM chunks WHERE source_id = s.id) AS max_chunk FROM sources s WHERE s.id = ?',
      input.id,
    );
    await tx.run(
      `INSERT INTO sources (id, kind, title, body, extracted, sender_jid, sender_name, ts, file_path, file_name, file_mime, hash, edited_ts, file_size, file_mtime, deleted, department_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
       ON CONFLICT(id) DO UPDATE SET
         kind = excluded.kind, title = excluded.title, body = excluded.body, extracted = excluded.extracted,
         sender_jid = excluded.sender_jid, sender_name = excluded.sender_name, ts = excluded.ts,
         file_path = excluded.file_path, file_name = excluded.file_name, file_mime = excluded.file_mime,
         hash = excluded.hash, edited_ts = excluded.edited_ts,
         file_size = excluded.file_size, file_mtime = excluded.file_mtime, deleted = 0`,
      input.id,
      input.kind,
      title,
      input.body,
      input.extracted ?? '',
      input.senderJid ?? null,
      senderName,
      ts,
      input.filePath ?? null,
      input.fileName ?? null,
      input.fileMime ?? null,
      input.hash ?? null,
      input.editedTs ?? null,
      input.fileSize ?? null,
      input.fileMtime ?? null,
      input.departmentId ?? null,
    );
    if (input.departmentId !== undefined) await tx.run('UPDATE sources SET department_id = ? WHERE id = ?', input.departmentId, input.id);
    const departmentId = (await tx.get<{ department_id: number | null }>('SELECT department_id FROM sources WHERE id = ?', input.id))!.department_id;

    if (pieces.length > 0) {
      // Tiêu đề được đưa vào chỉ mục từ khoá để tìm theo tên tài liệu/biểu mẫu.
      await tx.run(
        `INSERT INTO chunks (source_id, idx, content, fts, kind, department_id, deleted)
         SELECT ?, t.idx, t.content, to_tsvector('simple', t.norm), ?, ?, 0
         FROM unnest(?::int[], ?::text[], ?::text[]) AS t(idx, content, norm)`,
        input.id,
        input.kind,
        departmentId,
        pieces.map((_, i) => i),
        pieces,
        pieces.map((content) => normalizeForSearch(`${title}\n${content}`)),
      );
    }
    if (old?.max_chunk != null) {
      // Vector được embed kèm tiêu đề/người gửi/ngày (embeddingText), nên chỉ dùng lại khi những thứ đó không đổi.
      if (old.title === title && old.sender_name === senderName && old.ts === ts) {
        await tx.run(
          `UPDATE chunks n SET embedding = o.embedding, model = o.model
           FROM chunks o
           WHERE n.source_id = ? AND n.id > ? AND o.source_id = ? AND o.id <= ?
             AND o.content = n.content AND o.embedding IS NOT NULL`,
          input.id,
          old.max_chunk,
          input.id,
          old.max_chunk,
        );
      }
      await tx.run('DELETE FROM chunks WHERE source_id = ? AND id <= ?', input.id, old.max_chunk);
    }

    // Giữ nguyên id của resource cũ (báo lỗi tham chiếu tới chúng), chỉ xoá cái không còn.
    const keep = new Set(resources.map((r) => `${r.kind}\n${stripNul(r.url)}`));
    for (const row of await tx.all<{ id: number; kind: string; url: string }>('SELECT id, kind, url FROM resources WHERE source_id = ?', input.id)) {
      if (!keep.has(`${row.kind}\n${row.url}`)) await tx.run('DELETE FROM resources WHERE id = ?', row.id);
    }
    for (const r of resources) {
      await tx.run(
        `INSERT INTO resources (source_id, kind, url, title, is_form) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(source_id, kind, url) DO UPDATE SET title = excluded.title, is_form = excluded.is_form`,
        input.id,
        r.kind,
        stripNul(r.url),
        stripNul(r.title),
        r.isForm ? 1 : 0,
      );
    }
  });
}

export async function getSource(id: string, ex: Executor = db): Promise<SourceRow | undefined> {
  return ex.get<SourceRow>('SELECT * FROM sources WHERE id = ?', id);
}

export async function getSources(ids: string[]): Promise<Map<string, SourceRow>> {
  const map = new Map<string, SourceRow>();
  if (ids.length === 0) return map;
  for (const row of await db.all<SourceRow>('SELECT * FROM sources WHERE id = ANY(?::text[])', ids)) map.set(row.id, row);
  return map;
}

/** Chuyển một nguồn sang phòng ban khác (null = dữ liệu chung). */
export async function setSourceDepartment(id: string, departmentId: number | null): Promise<boolean> {
  return transaction(async (tx) => {
    const changed = await tx.run('UPDATE sources SET department_id = ? WHERE id = ?', departmentId, id);
    await tx.run('UPDATE chunks SET department_id = ? WHERE source_id = ?', departmentId, id);
    return changed > 0;
  });
}

/**
 * Chuyển tài liệu sang thư mục/phòng ban mới nhưng giữ nguyên các đoạn, vector đã embed,
 * id tài nguyên và báo lỗi liên quan.
 */
export async function moveDocumentSource(
  oldId: string,
  newId: string,
  newFilePath: string,
  newRelativeUrl: string,
  departmentId: number | null,
): Promise<boolean> {
  return transaction(async (tx) => {
    const source = await getSource(oldId, tx);
    if (!source || source.kind !== 'document') return false;
    if (oldId !== newId && (await getSource(newId, tx))) {
      // Bản ghi cũ còn sót ở id đích: gỡ đi (đoạn và tài nguyên theo khoá ngoại).
      await tx.run('DELETE FROM sources WHERE id = ?', newId);
      await tx.run('DELETE FROM doc_skips WHERE id = ?', newId);
    }
    // Đổi khoá chính: chunks và resources đi theo nhờ ON UPDATE CASCADE.
    await tx.run('UPDATE sources SET id = ?, file_path = ?, department_id = ? WHERE id = ?', newId, newFilePath, departmentId, oldId);
    await tx.run('UPDATE chunks SET department_id = ? WHERE source_id = ?', departmentId, newId);
    if (oldId !== newId) {
      await tx.run("UPDATE resources SET url = ? WHERE source_id = ? AND kind = 'file'", newRelativeUrl, newId);
      await tx.run('UPDATE reports SET source_id = ? WHERE source_id = ?', newId, oldId);
      await tx.run('DELETE FROM doc_skips WHERE id = ?', oldId);
    }
    return true;
  });
}

/** Thông báo bị thu hồi: ẩn khỏi tìm kiếm nhưng vẫn giữ bản ghi. */
export async function markDeleted(id: string): Promise<boolean> {
  return transaction(async (tx) => {
    const changed = await tx.run('UPDATE sources SET deleted = 1 WHERE id = ? AND deleted = 0', id);
    await tx.run('UPDATE chunks SET deleted = 1 WHERE source_id = ?', id);
    return changed > 0;
  });
}

/** JID người đăng còn ở dạng ẩn danh (@lid) của WhatsApp, để tra lại số điện thoại. */
export async function listLidSenders(): Promise<string[]> {
  return (await db.all<{ jid: string }>("SELECT DISTINCT sender_jid AS jid FROM sources WHERE sender_jid LIKE '%@lid'")).map((r) => r.jid);
}

/**
 * Thay JID ẩn danh của người đăng bằng JID số điện thoại. Số này chỉ dùng ở server để nhắn báo lỗi,
 * không đưa vào tên hiển thị.
 */
export async function resolveSender(lidJid: string, phoneJid: string): Promise<number> {
  return db.run('UPDATE sources SET sender_jid = ? WHERE sender_jid = ?', phoneJid, lidJid);
}

/** Khi biết tên hiển thị của người đăng, điền cho các tin cũ của họ đang trống tên. */
export async function nameSender(jid: string, name: string): Promise<number> {
  const shown = publicName(name);
  if (!shown) return 0;
  return db.run('UPDATE sources SET sender_name = ? WHERE sender_jid = ? AND sender_name IS NULL', shown, jid);
}

/** Tên người đăng được phép hiện trên web và đưa cho LLM: không bao giờ là số điện thoại. */
function publicName(name: string | null | undefined): string | null {
  const trimmed = name?.trim();
  return trimmed && !looksLikePhone(trimmed) ? trimmed : null;
}

export async function removeSource(id: string): Promise<void> {
  await transaction(async (tx) => {
    // chunks và resources bị xoá theo khoá ngoại ON DELETE CASCADE.
    await tx.run('DELETE FROM sources WHERE id = ?', id);
    await tx.run('DELETE FROM doc_skips WHERE id = ?', id);
  });
}

export async function listSources(kind: SourceKind, limit = 50, offset = 0, visibility: Visibility = 'all'): Promise<SourceRow[]> {
  const vis = visibleSql(visibility);
  return db.all<SourceRow>(
    `SELECT s.* FROM sources s WHERE s.kind = ? AND s.deleted = 0${vis.sql} ORDER BY s.ts DESC LIMIT ? OFFSET ?`,
    kind,
    ...vis.params,
    limit,
    offset,
  );
}

/** Đủ dài cho đoạn trích 280 ký tự ở danh sách, nhưng không kéo toàn văn (tới 400.000 ký tự) mỗi tài liệu. */
const PREVIEW_CHARS = 2000;

/** Như listSources nhưng cột extracted chỉ còn phần đầu: dùng cho các trang danh sách. */
export async function listSourcePreviews(kind: SourceKind, limit = 50, offset = 0, visibility: Visibility = 'all'): Promise<SourceRow[]> {
  const vis = visibleSql(visibility);
  return db.all<SourceRow>(
    `SELECT s.id, s.kind, s.title, s.body, left(s.extracted, ${PREVIEW_CHARS}) AS extracted, s.sender_jid, s.sender_name,
            s.ts, s.file_path, s.file_name, s.file_mime, s.hash, s.edited_ts, s.deleted, s.department_id, s.file_size, s.file_mtime
     FROM sources s WHERE s.kind = ? AND s.deleted = 0${vis.sql} ORDER BY s.ts DESC LIMIT ? OFFSET ?`,
    kind,
    ...vis.params,
    limit,
    offset,
  );
}

export async function listSourceIds(kind: SourceKind): Promise<{ id: string; hash: string | null }[]> {
  return db.all('SELECT id, hash FROM sources WHERE kind = ?', kind);
}

export interface DocumentIndexRow {
  id: string;
  hash: string | null;
  file_size: number | null;
  file_mtime: number | null;
  department_id: number | null;
}

/** Bản tóm tắt mọi tài liệu đã nạp (không kèm nội dung) để lượt quét thư mục so sánh mà không đọc tệp. */
export async function listDocumentIndex(): Promise<Map<string, DocumentIndexRow>> {
  const rows = await db.all<DocumentIndexRow>("SELECT id, hash, file_size, file_mtime, department_id FROM sources WHERE kind = 'document'");
  return new Map(rows.map((r) => [r.id, r]));
}

/** Tệp có nội dung y như cũ nhưng ngày sửa/kích thước ghi nhận đã khác: chỉ cập nhật dấu vết, không cắt đoạn lại. */
export async function touchSourceFile(id: string, fileSize: number, fileMtime: number): Promise<void> {
  await db.run('UPDATE sources SET file_size = ?, file_mtime = ? WHERE id = ?', fileSize, fileMtime, id);
}

/** Các tệp tài liệu đã biết là không trích được chữ: id → dấu vết (kích thước:ngày sửa) lúc thử. */
export async function listDocSkips(): Promise<Map<string, string>> {
  return new Map((await db.all<{ id: string; sig: string }>('SELECT id, sig FROM doc_skips')).map((r) => [r.id, r.sig]));
}
export async function setDocSkip(id: string, sig: string): Promise<void> {
  await db.run('INSERT INTO doc_skips(id, sig) VALUES(?, ?) ON CONFLICT(id) DO UPDATE SET sig = excluded.sig', id, sig);
}
export async function clearDocSkip(id: string): Promise<void> {
  await db.run('DELETE FROM doc_skips WHERE id = ?', id);
}

export async function getChunks(sourceId: string): Promise<{ idx: number; content: string }[]> {
  return db.all('SELECT idx, content FROM chunks WHERE source_id = ? ORDER BY idx', sourceId);
}

// ── Biểu mẫu, link, tệp ──────────────────────────────────────────────

export async function getResources(sourceIds: string[]): Promise<Map<string, ResourceRow[]>> {
  const map = new Map<string, ResourceRow[]>();
  if (sourceIds.length === 0) return map;
  const rows = await db.all<ResourceRow>('SELECT * FROM resources WHERE source_id = ANY(?::text[]) ORDER BY id', sourceIds);
  for (const row of rows) {
    const list = map.get(row.source_id) ?? [];
    list.push(row);
    map.set(row.source_id, list);
  }
  return map;
}

export async function getResource(id: number): Promise<ResourceRow | undefined> {
  return db.get<ResourceRow>('SELECT * FROM resources WHERE id = ?', id);
}

export interface ResourceListItem extends ResourceRow {
  source_kind: SourceKind;
  source_title: string;
  sender_name: string | null;
  ts: number;
  open_reports: number;
  department_id: number | null;
}

export async function listResources(opts: { query?: string; formsOnly?: boolean; limit?: number; visibility?: Visibility }): Promise<ResourceListItem[]> {
  const where = ['s.deleted = 0'];
  if (opts.formsOnly) where.push('r.is_form = 1');
  const vis = visibleSql(opts.visibility ?? 'all');
  const limit = opts.limit ?? 100;
  const tokens = tokenize(opts.query ?? '');
  const baseSql = `SELECT r.*, s.kind AS source_kind, s.title AS source_title, s.sender_name, s.ts, s.department_id,
            (SELECT COUNT(*) FROM reports p WHERE p.resource_id = r.id) AS open_reports
     FROM resources r JOIN sources s ON s.id = r.source_id
     WHERE ${where.join(' AND ')}${vis.sql}
     ORDER BY s.ts DESC, r.id`;
  if (tokens.length === 0) return db.all<ResourceListItem>(`${baseSql} LIMIT ?`, ...vis.params, limit);

  // Lọc theo từ khoá không dấu ở phía ứng dụng (cùng cách chuẩn hoá với ô tìm), đọc dần từng trang.
  const PAGE = 500;
  const filtered: ResourceListItem[] = [];
  for (let offset = 0; filtered.length < limit; offset += PAGE) {
    const page = await db.all<ResourceListItem>(`${baseSql} LIMIT ? OFFSET ?`, ...vis.params, PAGE, offset);
    for (const row of page) {
      const haystack = normalizeForSearch(`${row.title} ${row.url} ${row.source_title}`);
      if (tokens.every((t) => haystack.includes(t))) {
        filtered.push(row);
        if (filtered.length >= limit) break;
      }
    }
    if (page.length < PAGE) break;
  }
  return filtered;
}

// ── Báo lỗi ──────────────────────────────────────────────────────────

export async function addReport(input: { sourceId: string; resourceId: number | null; description: string; reporter: string | null }): Promise<number> {
  const row = await db.get<{ id: number }>(
    'INSERT INTO reports (source_id, resource_id, description, reporter, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id',
    input.sourceId,
    input.resourceId,
    input.description,
    input.reporter,
    Math.floor(Date.now() / 1000),
  );
  return row!.id;
}

export async function setReportStatus(id: number, status: ReportRow['notify_status'], detail: string | null): Promise<void> {
  await db.run('UPDATE reports SET notify_status = ?, notify_detail = ? WHERE id = ?', status, detail, id);
}

/** Đã gửi thông báo cho cùng nguồn/biểu mẫu trong khoảng thời gian gần đây chưa (tránh spam người đăng). */
export async function recentlyNotified(sourceId: string, resourceId: number | null, withinSeconds: number): Promise<boolean> {
  const since = Math.floor(Date.now() / 1000) - withinSeconds;
  const row = await db.get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM reports
     WHERE source_id = ? AND resource_id IS NOT DISTINCT FROM ?::int AND notify_status = 'sent' AND created_at >= ?`,
    sourceId,
    resourceId,
    since,
  );
  return (row?.n ?? 0) > 0;
}

export interface ReportListItem extends ReportRow {
  source_title: string | null;
  sender_name: string | null;
  resource_title: string | null;
  resource_url: string | null;
  department_id: number | null;
}

/**
 * Báo lỗi theo phạm vi: quản trị viên ('all') thấy tất cả; quản lý phòng ban chỉ thấy báo lỗi của
 * nguồn thuộc phòng ban mình (không gồm dữ liệu chung, phần đó do quản trị viên xử lý).
 */
export async function listReports(limit = 100, departments: Visibility = 'all'): Promise<ReportListItem[]> {
  if (departments !== 'all' && departments.length === 0) return [];
  const filter = departments === 'all' ? '' : 'WHERE s.department_id = ANY(?::int[])';
  return db.all<ReportListItem>(
    `SELECT p.*, s.title AS source_title, s.sender_name, s.department_id, r.title AS resource_title, r.url AS resource_url
     FROM reports p
     LEFT JOIN sources s ON s.id = p.source_id
     LEFT JOIN resources r ON r.id = p.resource_id
     ${filter}
     ORDER BY p.created_at DESC, p.id DESC LIMIT ?`,
    ...(departments === 'all' ? [] : [departments]),
    limit,
  );
}

// ── Embedding ────────────────────────────────────────────────────────

/** Vector dạng chữ '[0.1,0.2,…]' mà pgvector nhận; kiểm số chiều trước để lỗi cấu hình hiện rõ. */
function vectorLiteral(vec: Float32Array): string {
  if (vec.length !== config.embedding.dim) {
    throw new Error(
      `Model embedding trả vector ${vec.length} chiều nhưng CSDL cấu hình EMBEDDING_DIM=${config.embedding.dim}. ` +
        'Sửa EMBEDDING_DIM cho đúng model (bge-m3 = 1024).',
    );
  }
  return `[${Array.from(vec).join(',')}]`;
}

/** Thêm ngữ cảnh (ngày, người gửi, tên tài liệu) vào đoạn trước khi embed để tìm chính xác hơn. */
function embeddingText(row: { kind: SourceKind; title: string; sender_name: string | null; ts: number; content: string }): string {
  const header =
    row.kind === 'announcement'
      ? `Thông báo ngày ${formatDate(row.ts)}${row.sender_name ? ` của ${row.sender_name}` : ''}`
      : `Tài liệu công ty: ${row.title}`;
  return `${header}\n${row.content}`;
}

/**
 * Điều kiện "đoạn chờ embedding": chưa có model (NULL) hoặc được embed bằng model khác. Viết thành ba khoảng
 * trên cột model để Postgres dò bằng index chunks_model thay vì quét cả bảng.
 */
const PENDING = '(model IS NULL OR model < ? OR model > ?)';

type PendingRow = { id: number; content: string; kind: SourceKind; title: string; sender_name: string | null; ts: number };

let embedRun: Promise<number> | null = null;
let embedAgain = false;

/**
 * Embed các đoạn chưa có vector (hoặc được embed bằng model khác).
 * Gọi chồng lên nhau thì dùng chung một lượt chạy; lượt đó sẽ quét thêm vòng nữa
 * nên promise trả về chỉ xong khi không còn đoạn nào đang chờ.
 * Chỉ nên có MỘT tiến trình chạy việc này (ROLE=worker hoặc all).
 */
export function embedPending(): Promise<number> {
  if (embedRun) {
    embedAgain = true;
    return embedRun;
  }
  embedRun = runEmbedding();
  return embedRun;
}

/** Embed một lô; dịch vụ từ chối vì nội dung thì embed từng đoạn để chỉ bỏ đúng đoạn hỏng (trả null ở đó). */
async function embedBatch(texts: string[]): Promise<(Float32Array | null)[]> {
  const embedder = getEmbedder();
  try {
    return await embedder.embed(texts, 'passage');
  } catch (err) {
    if (!(err instanceof EmbeddingError) || err.retryable) throw err;
    const out: (Float32Array | null)[] = [];
    for (const text of texts) {
      try {
        out.push((await embedder.embed([text], 'passage'))[0] ?? null);
      } catch (inner) {
        if (!(inner instanceof EmbeddingError) || inner.retryable) throw inner;
        console.warn(`[embedding] bỏ qua một đoạn bị dịch vụ từ chối (${inner.message}); đoạn vẫn tìm được theo từ khoá`);
        out.push(null);
      }
    }
    return out;
  }
}

async function writeVectors(batch: PendingRow[], vectors: (Float32Array | null)[], model: string): Promise<number> {
  const ok = batch.flatMap((row, i) => (vectors[i] ? [{ row, vec: vectorLiteral(vectors[i]!) }] : []));
  const bad = batch.filter((_, i) => !vectors[i]);
  let written = 0;
  if (ok.length > 0) {
    // Trong lúc chờ embed, nguồn có thể đã bị sửa và đoạn bị thay bằng nội dung khác:
    // chỉ ghi vector khi đoạn vẫn đúng là nội dung đã embed (điều kiện id + content).
    written = await db.run(
      `UPDATE chunks c SET embedding = v.e::halfvec, model = ?
       FROM unnest(?::bigint[], ?::text[], ?::text[]) AS v(id, content, e)
       WHERE c.id = v.id AND c.content = v.content`,
      model,
      ok.map((o) => o.row.id),
      ok.map((o) => o.row.content),
      ok.map((o) => o.vec),
    );
  }
  if (bad.length > 0) {
    // Đoạn hỏng: ghi model hiện tại, vector để trống, để vòng embed không lặp lại nó mãi.
    await db.run('UPDATE chunks SET model = ?, embedding = NULL WHERE id = ANY(?::bigint[])', model, bad.map((r) => r.id));
  }
  return written;
}

async function runEmbedding(): Promise<number> {
  // Nhường một nhịp để embedRun được gán xong trước; nếu không, khi chẳng có gì để embed
  // khối finally bên dưới chạy đồng bộ rồi bị phép gán ghi đè bằng một promise đã xong mãi mãi.
  await Promise.resolve();
  let done = 0;
  const { batch: batchSize, concurrency } = config.embedding;
  try {
    do {
      embedAgain = false;
      for (;;) {
        const model = getEmbedder().id;
        // Hai bước: lấy id qua index chunks_model (không đụng tới các vector đã lưu), rồi mới đọc nội dung.
        const ids = (await db.all<{ id: number }>(`SELECT id FROM chunks WHERE ${PENDING} ORDER BY id LIMIT ?`, model, model, batchSize * concurrency)).map(
          (r) => r.id,
        );
        if (ids.length === 0) break;
        const rows = await db.all<PendingRow>(
          `SELECT c.id, c.content, s.kind, s.title, s.sender_name, s.ts
           FROM chunks c JOIN sources s ON s.id = c.source_id
           WHERE c.id = ANY(?::bigint[]) ORDER BY c.id`,
          ids,
        );
        if (rows.length === 0) continue;
        const groups: PendingRow[][] = [];
        for (let i = 0; i < rows.length; i += batchSize) groups.push(rows.slice(i, i + batchSize));
        // Gọi dịch vụ embedding song song theo EMBEDDING_CONCURRENCY lô; ghi CSDL ngay khi từng lô xong.
        const counts = await Promise.all(
          groups.map(async (group) => writeVectors(group, await embedBatch(group.map(embeddingText)), model)),
        );
        done += counts.reduce((a, b) => a + b, 0);
      }
    } while (embedAgain);
  } finally {
    embedRun = null;
  }
  return done;
}

export async function pendingEmbeddings(): Promise<number> {
  const model = getEmbedder().id;
  const row = await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM chunks WHERE ${PENDING}`, model, model);
  return row?.n ?? 0;
}

// ── Tìm kiếm lai (vector + từ khoá) ──────────────────────────────────

/**
 * Tìm theo nghĩa bằng chỉ mục HNSW. Điều kiện quyền/loại/model nằm ngay trong câu truy vấn; nhờ
 * `hnsw.iterative_scan` Postgres quét tiếp chỉ mục cho tới khi đủ kết quả thoả điều kiện, nên người thuộc
 * phòng ban nhỏ vẫn nhận đủ kết quả thay vì bị lọc mất sau khi lấy top-K chung.
 */
async function vectorSearch(queryVec: Float32Array, scope: Scope, limit: number, visibility: Visibility): Promise<number[]> {
  const vec = vectorLiteral(queryVec);
  const vis = visibleSql(visibility, 'c');
  const scopeSql = scope === 'all' ? '' : ' AND c.kind = ?';
  const rows = await transaction(async (tx) => {
    await tx.run(`SET LOCAL hnsw.ef_search = ${Math.max(config.hnswEfSearch, limit)}`);
    await tx.run('SET LOCAL hnsw.iterative_scan = relaxed_order');
    return tx.all<{ id: number; d: number }>(
      // coalesce(model) cố ý để Postgres KHÔNG dùng index chunks_model cho điều kiện này: dùng nó thì phải đọc
      // mọi đoạn cùng model rồi sắp xếp cả kho, thay vì đi theo chỉ mục HNSW.
      `SELECT c.id, c.embedding <#> ?::halfvec AS d FROM chunks c
       WHERE coalesce(c.model, '') = ? AND c.deleted = 0 AND c.embedding IS NOT NULL${scopeSql}${vis.sql}
       ORDER BY c.embedding <#> ?::halfvec LIMIT ?`,
      vec,
      getEmbedder().id,
      ...(scope === 'all' ? [] : [scope]),
      ...vis.params,
      vec,
      limit,
    );
  });
  // relaxed_order có thể trả lệch thứ tự một chút: xếp lại theo khoảng cách thật.
  return rows.sort((a, b) => a.d - b.d).map((r) => r.id);
}

/**
 * Âm tiết quá phổ biến trong câu hỏi tiếng Việt (không dấu). Bỏ khỏi bước khớp-tất-cả để "hạn nộp form là
 * khi nào" vẫn tìm được đoạn có "hạn nộp form"; chúng vẫn được dùng trong bước khớp cụm hai âm tiết.
 */
const QUESTION_WORDS = new Set(
  'la khi nao gi co khong the nhu bao nhieu o dau cua va cho toi minh ban duoc can phai ai vay a nhe oi voi cac nhung mot nay do thi ma se da dang ve tu den trong hay hoac em anh chi'.split(' '),
);

const tsQuote = (token: string) => `'${token}'`;

async function keywordQuery(tsquery: string, scope: Scope, limit: number, visibility: Visibility, exclude: number[]): Promise<number[]> {
  const vis = visibleSql(visibility, 'c');
  const scopeSql = scope === 'all' ? '' : ' AND c.kind = ?';
  const excludeSql = exclude.length > 0 ? ' AND NOT (c.id = ANY(?::bigint[]))' : '';
  const rows = await db.all<{ id: number }>(
    `SELECT c.id FROM chunks c
     WHERE c.fts @@ to_tsquery('simple', ?) AND c.deleted = 0${scopeSql}${vis.sql}${excludeSql}
     ORDER BY ts_rank_cd(c.fts, to_tsquery('simple', ?)) DESC, c.id DESC LIMIT ?`,
    tsquery,
    ...(scope === 'all' ? [] : [scope]),
    ...vis.params,
    ...(exclude.length > 0 ? [exclude] : []),
    tsquery,
    limit,
  );
  return rows.map((r) => r.id);
}

/**
 * Tìm theo từ khoá (đã bỏ dấu) bằng chỉ mục GIN. Không OR từng âm tiết (với tiếng Việt, câu nào cũng khớp
 * gần cả kho rồi phải chấm điểm hàng triệu đoạn): trước hết khớp TẤT CẢ âm tiết có nghĩa; thiếu kết quả thì
 * khớp thêm các cụm hai âm tiết liền nhau ("hop dong", "lao dong"), vốn hiếm và đúng ý hơn nhiều.
 */
async function keywordSearch(query: string, scope: Scope, limit: number, visibility: Visibility): Promise<number[]> {
  const tokens = tokenize(query).slice(0, 32);
  if (tokens.length === 0) return [];
  const meaningful = [...new Set(tokens.filter((t) => !QUESTION_WORDS.has(t)))].slice(0, 12);
  const found: number[] = [];
  if (meaningful.length > 0) found.push(...(await keywordQuery(meaningful.map(tsQuote).join(' & '), scope, limit, visibility, [])));
  if (found.length < limit && tokens.length > 1) {
    const pairs = new Set<string>();
    for (let i = 0; i + 1 < tokens.length && pairs.size < 16; i++) {
      if (QUESTION_WORDS.has(tokens[i]!) && QUESTION_WORDS.has(tokens[i + 1]!)) continue;
      pairs.add(`(${tsQuote(tokens[i]!)} <-> ${tsQuote(tokens[i + 1]!)})`);
    }
    if (pairs.size > 0) found.push(...(await keywordQuery([...pairs].join(' | '), scope, limit - found.length, visibility, found)));
  }
  return found;
}

/** Kết hợp hai bảng xếp hạng bằng Reciprocal Rank Fusion. */
export async function search(query: string, opts: { scope?: Scope; limit?: number; visibility?: Visibility } = {}): Promise<SearchHit[]> {
  const scope = opts.scope ?? 'all';
  const visibility = opts.visibility ?? 'all';
  const limit = opts.limit ?? 8;
  const pool = Math.max(limit * 4, 24);

  const vectorPart = (async () => {
    try {
      const [queryVec] = await getEmbedder().embed([query], 'query');
      return queryVec ? await vectorSearch(queryVec, scope, pool, visibility) : [];
    } catch (err) {
      console.error('[search] tìm theo nghĩa lỗi, chỉ dùng tìm theo từ khoá:', (err as Error).message);
      return [];
    }
  })();
  const [vectorIds, keywordIds] = await Promise.all([vectorPart, keywordSearch(query, scope, pool, visibility)]);

  const scores = new Map<number, number>();
  const K = 60;
  vectorIds.forEach((id, rank) => scores.set(id, (scores.get(id) ?? 0) + 1 / (K + rank + 1)));
  keywordIds.forEach((id, rank) => scores.set(id, (scores.get(id) ?? 0) + 1 / (K + rank + 1)));

  // Xếp hạng dư ra một chút: đoạn nào bị loại ở bước kiểm quyền dưới đây thì vẫn đủ `limit` kết quả.
  const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit * 2);
  if (ranked.length === 0) return [];
  // Kiểm quyền lại trên bảng sources (nguồn gốc của phân quyền), không chỉ tin bản sao cột ở chunks:
  // không bao giờ để một bản sao lệch là thứ duy nhất đứng giữa người hỏi và dữ liệu phòng ban khác.
  const vis = visibleSql(visibility);
  const scopeSql = scope === 'all' ? '' : ' AND s.kind = ?';
  const rows = await db.all<{ id: number; source_id: string; idx: number; content: string }>(
    `SELECT c.id, c.source_id, c.idx, c.content FROM chunks c JOIN sources s ON s.id = c.source_id
     WHERE c.id = ANY(?::bigint[]) AND s.deleted = 0${scopeSql}${vis.sql}`,
    ranked.map(([id]) => id),
    ...(scope === 'all' ? [] : [scope]),
    ...vis.params,
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  return ranked
    .flatMap(([id, score]) => {
      const row = byId.get(id);
      return row ? [{ chunkId: id, sourceId: row.source_id, idx: row.idx, content: row.content, score }] : [];
    })
    .slice(0, limit);
}

// ── Thống kê ─────────────────────────────────────────────────────────

/** Đếm chính xác bảng lớn (hàng chục triệu đoạn) mất vài giây; khi đó dùng số ước lượng của Postgres. */
async function approxCount(table: 'chunks'): Promise<number> {
  const estimate = (await db.get<{ n: number }>('SELECT reltuples::bigint AS n FROM pg_class WHERE relname = ?', table))?.n ?? -1;
  if (estimate > 1_000_000) return estimate;
  return (await db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`))?.n ?? 0;
}

export async function stats() {
  const count = async (sql: string) => (await db.get<{ n: number }>(sql))?.n ?? 0;
  const [announcements, documents, chunks, forms, reports, pending] = await Promise.all([
    count("SELECT COUNT(*) AS n FROM sources WHERE kind = 'announcement' AND deleted = 0"),
    count("SELECT COUNT(*) AS n FROM sources WHERE kind = 'document' AND deleted = 0"),
    approxCount('chunks'),
    count('SELECT COUNT(*) AS n FROM resources WHERE is_form = 1'),
    count('SELECT COUNT(*) AS n FROM reports'),
    pendingEmbeddings(),
  ]);
  return { announcements, documents, chunks, forms, reports, pendingEmbeddings: pending };
}

/** Ném lỗi nếu CSDL không đọc được (dùng cho /healthz). */
export async function pingDb(): Promise<void> {
  await db.get('SELECT 1');
}

export const closeDb = closeConnection;
