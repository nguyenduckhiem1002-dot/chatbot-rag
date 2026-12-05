import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.ts';
import { getEmbedder } from './embeddings.ts';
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
 * có id âm (AUTOINCREMENT bắt đầu từ 1), nên chỉ quản trị viên ('all') thấy được, cho tới khi được chuyển
 * vào phòng ban hoặc dữ liệu chung. Mặc định đóng như vậy để thư mục đặt tên tự do không thành công khai.
 */
export const UNCLASSIFIED_DEPARTMENT = -1;

function visibleSql(visibility: Visibility, alias = 's'): { sql: string; params: number[] } {
  if (visibility === 'all') return { sql: '', params: [] };
  if (visibility.length === 0) return { sql: ` AND ${alias}.department_id IS NULL`, params: [] };
  return {
    sql: ` AND (${alias}.department_id IS NULL OR ${alias}.department_id IN (${visibility.map(() => '?').join(',')}))`,
    params: visibility,
  };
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

const db = new DatabaseSync(config.dbPath);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  -- Tiến trình khác (vd \`npm run ingest-docs\`) đang ghi thì chờ tối đa 5 giây thay vì lỗi "database is locked" ngay.
  PRAGMA busy_timeout = 5000;

  CREATE TABLE IF NOT EXISTS sources (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL DEFAULT '',
    extracted TEXT NOT NULL DEFAULT '',
    sender_jid TEXT,
    sender_name TEXT,
    ts INTEGER NOT NULL,
    file_path TEXT,
    file_name TEXT,
    file_mime TEXT,
    hash TEXT,
    edited_ts INTEGER,
    deleted INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS sources_kind_ts ON sources(kind, ts DESC);

  CREATE TABLE IF NOT EXISTS chunks (
    id INTEGER PRIMARY KEY,
    source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
    idx INTEGER NOT NULL,
    content TEXT NOT NULL,
    embedding BLOB,
    model TEXT
  );
  CREATE INDEX IF NOT EXISTS chunks_source ON chunks(source_id);

  CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(norm, tokenize = 'unicode61');

  CREATE TABLE IF NOT EXISTS resources (
    id INTEGER PRIMARY KEY,
    source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    url TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL DEFAULT '',
    is_form INTEGER NOT NULL DEFAULT 0,
    UNIQUE (source_id, kind, url)
  );

  CREATE TABLE IF NOT EXISTS reports (
    id INTEGER PRIMARY KEY,
    source_id TEXT NOT NULL,
    resource_id INTEGER,
    description TEXT NOT NULL,
    reporter TEXT,
    created_at INTEGER NOT NULL,
    notify_status TEXT NOT NULL DEFAULT 'pending',
    notify_detail TEXT
  );

  CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`);

// Nâng cấp CSDL cũ: thêm cột phòng ban cho nguồn.
if (!db.prepare('PRAGMA table_info(sources)').all().some((c) => (c as { name: string }).name === 'department_id')) {
  db.exec('ALTER TABLE sources ADD COLUMN department_id INTEGER');
}
db.exec('CREATE INDEX IF NOT EXISTS sources_department ON sources(department_id)');

// Nâng cấp CSDL cũ: thêm kích thước và ngày sửa của tệp tài liệu.
if (!db.prepare('PRAGMA table_info(sources)').all().some((c) => (c as { name: string }).name === 'file_size')) {
  db.exec('ALTER TABLE sources ADD COLUMN file_size INTEGER');
  db.exec('ALTER TABLE sources ADD COLUMN file_mtime INTEGER');
}

db.exec(`
  -- Tệp tài liệu không trích được chữ (PDF scan, tệp rỗng): nhớ lại để không đọc lại mỗi lần quét.
  CREATE TABLE IF NOT EXISTS doc_skips (id TEXT PRIMARY KEY, sig TEXT NOT NULL);

  -- Tìm đoạn chờ embedding (model NULL hoặc khác model hiện tại) mà không phải quét cả bảng chunks.
  CREATE INDEX IF NOT EXISTS chunks_model ON chunks(model);
  CREATE INDEX IF NOT EXISTS reports_resource ON reports(resource_id);
`);

// Các cột hash, file_size, file_mtime, department_id nằm SAU cột extracted (có thể dài hàng trăm KB) trong mỗi
// dòng sources, nên đọc chúng từ bảng là phải đi hết chuỗi trang tràn của extracted. Index phủ này cho lượt
// quét tài liệu mỗi phút (listDocumentIndex) đọc thẳng từ index mà không chạm tới văn bản đã lưu.
db.exec('CREATE INDEX IF NOT EXISTS sources_doc_index ON sources(kind, id, hash, file_size, file_mtime, department_id)');

// Dữ liệu cũ từng dùng số điện thoại làm tên người đăng khi chưa biết tên: gỡ đi để không lộ trên web.
db.exec("UPDATE sources SET sender_name = NULL WHERE sender_name GLOB '+[0-9]*' AND sender_name NOT GLOB '*[A-Za-z]*'");

function all<T>(sql: string, ...params: (string | number | null | Uint8Array)[]): T[] {
  return db.prepare(sql).all(...params) as unknown as T[];
}
function get<T>(sql: string, ...params: (string | number | null | Uint8Array)[]): T | undefined {
  return db.prepare(sql).get(...params) as unknown as T | undefined;
}
function run(sql: string, ...params: (string | number | null | Uint8Array)[]) {
  return db.prepare(sql).run(...params);
}
/** Truy vấn thô cho các module khác dùng chung kết nối (tài khoản, phòng ban, API key). */
export const sql = { all, get, run, transaction };

function transaction<T>(fn: () => T): T {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// ── Key-value ────────────────────────────────────────────────────────

export function kvGet(key: string): string | undefined {
  return get<{ value: string }>('SELECT value FROM kv WHERE key = ?', key)?.value;
}
export function kvSet(key: string, value: string): void {
  run('INSERT INTO kv(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value);
}

// ── Nguồn (thông báo / tài liệu) ─────────────────────────────────────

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

function deleteChunks(sourceId: string): void {
  run('DELETE FROM chunks_fts WHERE rowid IN (SELECT id FROM chunks WHERE source_id = ?)', sourceId);
  run('DELETE FROM chunks WHERE source_id = ?', sourceId);
}

/** Ghi (hoặc ghi đè) một nguồn, cắt đoạn lại và đánh dấu chờ embedding. */
export function saveSource(input: SourceInput, resources: ResourceInput[]): void {
  const oldChunks = cachedChunkIds(input.id);
  transaction(() => {
    run(
      `INSERT INTO sources (id, kind, title, body, extracted, sender_jid, sender_name, ts, file_path, file_name, file_mime, hash, edited_ts, file_size, file_mtime, deleted)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
       ON CONFLICT(id) DO UPDATE SET
         kind = excluded.kind, title = excluded.title, body = excluded.body, extracted = excluded.extracted,
         sender_jid = excluded.sender_jid, sender_name = excluded.sender_name, ts = excluded.ts,
         file_path = excluded.file_path, file_name = excluded.file_name, file_mime = excluded.file_mime,
         hash = excluded.hash, edited_ts = excluded.edited_ts,
         file_size = excluded.file_size, file_mtime = excluded.file_mtime, deleted = 0`,
      input.id,
      input.kind,
      input.title,
      input.body,
      input.extracted ?? '',
      input.senderJid ?? null,
      publicName(input.senderName),
      Math.floor(input.ts),
      input.filePath ?? null,
      input.fileName ?? null,
      input.fileMime ?? null,
      input.hash ?? null,
      input.editedTs ?? null,
      input.fileSize ?? null,
      input.fileMtime ?? null,
    );
    if (input.departmentId !== undefined) run('UPDATE sources SET department_id = ? WHERE id = ?', input.departmentId, input.id);

    deleteChunks(input.id);
    const text = indexText({
      kind: input.kind,
      body: input.body,
      extracted: input.extracted ?? '',
      file_name: input.fileName ?? null,
    });
    chunkText(text).forEach((content, idx) => {
      const { lastInsertRowid } = run(
        'INSERT INTO chunks (source_id, idx, content) VALUES (?, ?, ?)',
        input.id,
        idx,
        content,
      );
      // Tiêu đề được đưa vào chỉ mục từ khoá để tìm theo tên tài liệu/biểu mẫu.
      run(
        'INSERT INTO chunks_fts (rowid, norm) VALUES (?, ?)',
        Number(lastInsertRowid),
        normalizeForSearch(`${input.title}\n${content}`),
      );
    });

    // Giữ nguyên id của resource cũ (báo lỗi tham chiếu tới chúng), chỉ xoá cái không còn.
    const keep = new Set(resources.map((r) => `${r.kind}\u0000${r.url}`));
    for (const old of all<ResourceRow>('SELECT * FROM resources WHERE source_id = ?', input.id)) {
      if (!keep.has(`${old.kind}\u0000${old.url}`)) run('DELETE FROM resources WHERE id = ?', old.id);
    }
    for (const r of resources) {
      run(
        `INSERT INTO resources (source_id, kind, url, title, is_form) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(source_id, kind, url) DO UPDATE SET title = excluded.title, is_form = excluded.is_form`,
        input.id,
        r.kind,
        r.url,
        r.title,
        r.isForm ? 1 : 0,
      );
    }
  });
  resyncCache(input.id, oldChunks);
}

export function getSource(id: string): SourceRow | undefined {
  return get<SourceRow>('SELECT * FROM sources WHERE id = ?', id);
}

export function getSources(ids: string[]): Map<string, SourceRow> {
  const map = new Map<string, SourceRow>();
  if (ids.length === 0) return map;
  const rows = all<SourceRow>(
    `SELECT * FROM sources WHERE id IN (${ids.map(() => '?').join(',')})`,
    ...ids,
  );
  for (const row of rows) map.set(row.id, row);
  return map;
}

/** Chuyển một nguồn sang phòng ban khác (null = dữ liệu chung). */
export function setSourceDepartment(id: string, departmentId: number | null): boolean {
  const changed = run('UPDATE sources SET department_id = ? WHERE id = ?', departmentId, id).changes;
  resyncCache(id, cachedChunkIds(id));
  return Number(changed) > 0;
}

/**
 * Chuyển tài liệu sang thư mục/phòng ban mới nhưng giữ nguyên các đoạn, vector đã embed,
 * id tài nguyên và báo lỗi liên quan.
 */
export function moveDocumentSource(
  oldId: string,
  newId: string,
  newFilePath: string,
  newRelativeUrl: string,
  departmentId: number | null,
): boolean {
  const oldChunks = [...cachedChunkIds(oldId), ...(oldId === newId ? [] : cachedChunkIds(newId))];
  const moved = transaction(() => {
    const source = getSource(oldId);
    if (!source || source.kind !== 'document') return false;
    if (oldId === newId) {
      run('UPDATE sources SET file_path = ?, department_id = ? WHERE id = ?', newFilePath, departmentId, oldId);
      return true;
    }
    if (getSource(newId)) {
      deleteChunks(newId);
      run('DELETE FROM resources WHERE source_id = ?', newId);
      run('DELETE FROM doc_skips WHERE id = ?', newId);
      run('DELETE FROM sources WHERE id = ?', newId);
    }
    run(
      `INSERT INTO sources (id, kind, title, body, extracted, sender_jid, sender_name, ts, file_path, file_name, file_mime, hash, edited_ts, deleted, department_id, file_size, file_mtime)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      newId,
      source.kind,
      source.title,
      source.body,
      source.extracted,
      source.sender_jid,
      source.sender_name,
      source.ts,
      newFilePath,
      source.file_name,
      source.file_mime,
      source.hash,
      source.edited_ts,
      source.deleted,
      departmentId,
      source.file_size,
      source.file_mtime,
    );
    run('UPDATE chunks SET source_id = ? WHERE source_id = ?', newId, oldId);
    run('UPDATE resources SET source_id = ? WHERE source_id = ?', newId, oldId);
    run("UPDATE resources SET url = ? WHERE source_id = ? AND kind = 'file'", newRelativeUrl, newId);
    run('UPDATE reports SET source_id = ? WHERE source_id = ?', newId, oldId);
    run('DELETE FROM doc_skips WHERE id = ?', oldId);
    run('DELETE FROM sources WHERE id = ?', oldId);
    return true;
  });
  if (moved) resyncCache(newId, oldChunks);
  return moved;
}

/** Thông báo bị thu hồi: ẩn khỏi tìm kiếm nhưng vẫn giữ bản ghi. */
export function markDeleted(id: string): boolean {
  const changed = run('UPDATE sources SET deleted = 1 WHERE id = ? AND deleted = 0', id).changes;
  resyncCache(id, cachedChunkIds(id));
  return Number(changed) > 0;
}

/** JID người đăng còn ở dạng ẩn danh (@lid) của WhatsApp, để tra lại số điện thoại. */
export function listLidSenders(): string[] {
  return all<{ jid: string }>("SELECT DISTINCT sender_jid AS jid FROM sources WHERE sender_jid LIKE '%@lid'").map((r) => r.jid);
}

/**
 * Thay JID ẩn danh của người đăng bằng JID số điện thoại. Số này chỉ dùng ở server để nhắn báo lỗi,
 * không đưa vào tên hiển thị.
 */
export function resolveSender(lidJid: string, phoneJid: string): number {
  return Number(run('UPDATE sources SET sender_jid = ? WHERE sender_jid = ?', phoneJid, lidJid).changes);
}

/** Khi biết tên hiển thị của người đăng, điền cho các tin cũ của họ đang trống tên. */
export function nameSender(jid: string, name: string): number {
  const shown = publicName(name);
  if (!shown) return 0;
  return Number(run('UPDATE sources SET sender_name = ? WHERE sender_jid = ? AND sender_name IS NULL', shown, jid).changes);
}

/** Tên người đăng được phép hiện trên web và đưa cho LLM: không bao giờ là số điện thoại. */
function publicName(name: string | null | undefined): string | null {
  const trimmed = name?.trim();
  return trimmed && !looksLikePhone(trimmed) ? trimmed : null;
}

export function removeSource(id: string): void {
  const oldChunks = cachedChunkIds(id);
  transaction(() => {
    deleteChunks(id);
    run('DELETE FROM resources WHERE source_id = ?', id);
    run('DELETE FROM sources WHERE id = ?', id);
    run('DELETE FROM doc_skips WHERE id = ?', id);
  });
  resyncCache(id, oldChunks);
}

export function listSources(kind: SourceKind, limit = 50, offset = 0, visibility: Visibility = 'all'): SourceRow[] {
  const vis = visibleSql(visibility);
  return all<SourceRow>(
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
export function listSourcePreviews(kind: SourceKind, limit = 50, offset = 0, visibility: Visibility = 'all'): SourceRow[] {
  const vis = visibleSql(visibility);
  return all<SourceRow>(
    `SELECT s.id, s.kind, s.title, s.body, substr(s.extracted, 1, ${PREVIEW_CHARS}) AS extracted, s.sender_jid, s.sender_name,
            s.ts, s.file_path, s.file_name, s.file_mime, s.hash, s.edited_ts, s.deleted, s.department_id, s.file_size, s.file_mtime
     FROM sources s WHERE s.kind = ? AND s.deleted = 0${vis.sql} ORDER BY s.ts DESC LIMIT ? OFFSET ?`,
    kind,
    ...vis.params,
    limit,
    offset,
  );
}

export function listSourceIds(kind: SourceKind): { id: string; hash: string | null }[] {
  return all('SELECT id, hash FROM sources WHERE kind = ?', kind);
}

export interface DocumentIndexRow {
  id: string;
  hash: string | null;
  file_size: number | null;
  file_mtime: number | null;
  department_id: number | null;
}

/** Bản tóm tắt mọi tài liệu đã nạp (không kèm nội dung) để lượt quét thư mục so sánh mà không đọc tệp. */
export function listDocumentIndex(): Map<string, DocumentIndexRow> {
  const rows = all<DocumentIndexRow>("SELECT id, hash, file_size, file_mtime, department_id FROM sources WHERE kind = 'document'");
  return new Map(rows.map((r) => [r.id, r]));
}

/** Tệp có nội dung y như cũ nhưng ngày sửa/kích thước ghi nhận đã khác: chỉ cập nhật dấu vết, không cắt đoạn lại. */
export function touchSourceFile(id: string, fileSize: number, fileMtime: number): void {
  run('UPDATE sources SET file_size = ?, file_mtime = ? WHERE id = ?', fileSize, fileMtime, id);
}

/** Các tệp tài liệu đã biết là không trích được chữ: id → dấu vết (kích thước:ngày sửa) lúc thử. */
export function listDocSkips(): Map<string, string> {
  return new Map(all<{ id: string; sig: string }>('SELECT id, sig FROM doc_skips').map((r) => [r.id, r.sig]));
}
export function setDocSkip(id: string, sig: string): void {
  run('INSERT INTO doc_skips(id, sig) VALUES(?, ?) ON CONFLICT(id) DO UPDATE SET sig = excluded.sig', id, sig);
}
export function clearDocSkip(id: string): void {
  run('DELETE FROM doc_skips WHERE id = ?', id);
}

export function getChunks(sourceId: string): { idx: number; content: string }[] {
  return all('SELECT idx, content FROM chunks WHERE source_id = ? ORDER BY idx', sourceId);
}

// ── Biểu mẫu, link, tệp ──────────────────────────────────────────────

export function getResources(sourceIds: string[]): Map<string, ResourceRow[]> {
  const map = new Map<string, ResourceRow[]>();
  if (sourceIds.length === 0) return map;
  const rows = all<ResourceRow>(
    `SELECT * FROM resources WHERE source_id IN (${sourceIds.map(() => '?').join(',')}) ORDER BY id`,
    ...sourceIds,
  );
  for (const row of rows) {
    const list = map.get(row.source_id) ?? [];
    list.push(row);
    map.set(row.source_id, list);
  }
  return map;
}

export function getResource(id: number): ResourceRow | undefined {
  return get<ResourceRow>('SELECT * FROM resources WHERE id = ?', id);
}

export interface ResourceListItem extends ResourceRow {
  source_kind: SourceKind;
  source_title: string;
  sender_name: string | null;
  ts: number;
  open_reports: number;
  department_id: number | null;
}

export function listResources(opts: { query?: string; formsOnly?: boolean; limit?: number; visibility?: Visibility }): ResourceListItem[] {
  const where = ['s.deleted = 0'];
  if (opts.formsOnly) where.push('r.is_form = 1');
  const vis = visibleSql(opts.visibility ?? 'all');
  const limit = opts.limit ?? 100;
  const tokens = tokenize(opts.query ?? '');
  const baseSql = `SELECT r.*, s.kind AS source_kind, s.title AS source_title, s.sender_name, s.ts, s.department_id,
            (SELECT COUNT(*) FROM reports p WHERE p.resource_id = r.id) AS open_reports
     FROM resources r JOIN sources s ON s.id = r.source_id
     WHERE ${where.join(' AND ')}${vis.sql}
     ORDER BY s.ts DESC`;
  if (tokens.length === 0) {
    return all<ResourceListItem>(`${baseSql} LIMIT ?`, ...vis.params, limit);
  }
  const filtered: ResourceListItem[] = [];
  for (const raw of db.prepare(baseSql).iterate(...vis.params)) {
    const row = raw as unknown as ResourceListItem;
    const haystack = normalizeForSearch(`${row.title} ${row.url} ${row.source_title}`);
    if (tokens.every((t) => haystack.includes(t))) {
      filtered.push(row);
      if (filtered.length >= limit) break;
    }
  }
  return filtered;
}

// ── Báo lỗi ──────────────────────────────────────────────────────────

export function addReport(input: {
  sourceId: string;
  resourceId: number | null;
  description: string;
  reporter: string | null;
}): number {
  const { lastInsertRowid } = run(
    'INSERT INTO reports (source_id, resource_id, description, reporter, created_at) VALUES (?, ?, ?, ?, ?)',
    input.sourceId,
    input.resourceId,
    input.description,
    input.reporter,
    Math.floor(Date.now() / 1000),
  );
  return Number(lastInsertRowid);
}

export function setReportStatus(id: number, status: ReportRow['notify_status'], detail: string | null): void {
  run('UPDATE reports SET notify_status = ?, notify_detail = ? WHERE id = ?', status, detail, id);
}

/** Đã gửi thông báo cho cùng nguồn/biểu mẫu trong khoảng thời gian gần đây chưa (tránh spam người đăng). */
export function recentlyNotified(sourceId: string, resourceId: number | null, withinSeconds: number): boolean {
  const since = Math.floor(Date.now() / 1000) - withinSeconds;
  const row = get<{ n: number }>(
    `SELECT COUNT(*) AS n FROM reports
     WHERE source_id = ? AND resource_id IS ? AND notify_status = 'sent' AND created_at >= ?`,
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
export function listReports(limit = 100, departments: Visibility = 'all'): ReportListItem[] {
  if (departments !== 'all' && departments.length === 0) return [];
  const filter = departments === 'all' ? '' : `WHERE s.department_id IN (${departments.map(() => '?').join(',')})`;
  return all<ReportListItem>(
    `SELECT p.*, s.title AS source_title, s.sender_name, s.department_id, r.title AS resource_title, r.url AS resource_url
     FROM reports p
     LEFT JOIN sources s ON s.id = p.source_id
     LEFT JOIN resources r ON r.id = p.resource_id
     ${filter}
     ORDER BY p.created_at DESC LIMIT ?`,
    ...(departments === 'all' ? [] : departments),
    limit,
  );
}

// ── Embedding ────────────────────────────────────────────────────────

function toBlob(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
}
function fromBlob(blob: Uint8Array): Float32Array {
  return new Float32Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength));
}

/** Thêm ngữ cảnh (ngày, người gửi, tên tài liệu) vào đoạn trước khi embed để tìm chính xác hơn. */
function embeddingText(row: { kind: SourceKind; title: string; sender_name: string | null; ts: number; content: string }): string {
  const header =
    row.kind === 'announcement'
      ? `Thông báo ngày ${formatDate(row.ts)}${row.sender_name ? ` của ${row.sender_name}` : ''}`
      : `Tài liệu công ty: ${row.title}`;
  return `${header}\n${row.content}`;
}

const EMBED_BATCH = 16;
/**
 * Điều kiện "đoạn chờ embedding": chưa có vector (model NULL) hoặc được embed bằng model khác.
 * Viết thành ba khoảng trên cột model để SQLite dò thẳng vào index chunks_model thay vì quét cả bảng.
 */
const PENDING = '(model IS NULL OR model < ?1 OR model > ?1)';

let embedRun: Promise<number> | null = null;
let embedAgain = false;

/**
 * Embed các đoạn chưa có vector (hoặc được embed bằng model khác).
 * Gọi chồng lên nhau thì dùng chung một lượt chạy; lượt đó sẽ quét thêm vòng nữa
 * nên promise trả về chỉ xong khi không còn đoạn nào đang chờ.
 */
export function embedPending(): Promise<number> {
  if (embedRun) {
    embedAgain = true;
    return embedRun;
  }
  embedRun = runEmbedding();
  return embedRun;
}

async function runEmbedding(): Promise<number> {
  // Nhường một nhịp để embedRun được gán xong trước; nếu không, khi chẳng có gì để embed
  // khối finally bên dưới chạy đồng bộ rồi bị phép gán ghi đè bằng một promise đã xong mãi mãi.
  await Promise.resolve();
  let done = 0;
  try {
    const embedder = getEmbedder();
    do {
      embedAgain = false;
      for (;;) {
        // Hai bước: lấy id qua index chunks_model (không đụng tới các vector đã lưu), rồi mới đọc nội dung.
        const ids = all<{ id: number }>(`SELECT id FROM chunks WHERE ${PENDING} LIMIT ${EMBED_BATCH}`, embedder.id).map((r) => r.id);
        if (ids.length === 0) break;
        const marks = ids.map(() => '?').join(',');
        const batch = all<{
          id: number;
          content: string;
          kind: SourceKind;
          title: string;
          sender_name: string | null;
          ts: number;
        }>(
          `SELECT c.id, c.content, s.kind, s.title, s.sender_name, s.ts
           FROM chunks c JOIN sources s ON s.id = c.source_id
           WHERE c.id IN (${marks})`,
          ...ids,
        );
        if (batch.length === 0) {
          // Đoạn mồ côi (không còn nguồn) thì không bao giờ embed được: gỡ đi để vòng lặp không kẹt.
          run(`DELETE FROM chunks_fts WHERE rowid IN (${marks})`, ...ids);
          run(`DELETE FROM chunks WHERE id IN (${marks})`, ...ids);
          continue;
        }
        const vectors = await embedder.embed(batch.map(embeddingText), 'passage');
        const written: number[] = [];
        transaction(() => {
          batch.forEach((row, i) => {
            // Trong lúc chờ embed, nguồn có thể đã bị sửa và id đoạn được cấp lại cho nội dung khác:
            // chỉ ghi vector khi đoạn vẫn đúng là nội dung đã embed.
            const { changes } = run(
              'UPDATE chunks SET embedding = ?, model = ? WHERE id = ? AND content = ?',
              toBlob(vectors[i]!),
              embedder.id,
              row.id,
              row.content,
            );
            if (Number(changes) > 0) written.push(row.id);
          });
        });
        done += written.length;
        cacheEmbedded(written, embedder.id);
      }
    } while (embedAgain);
  } finally {
    embedRun = null;
  }
  return done;
}

export function pendingEmbeddings(): number {
  const row = get<{ n: number }>(`SELECT COUNT(*) AS n FROM chunks WHERE ${PENDING}`, getEmbedder().id);
  return row?.n ?? 0;
}

// ── Tìm kiếm lai (vector + từ khoá) ──────────────────────────────────

interface CachedVector {
  chunkId: number;
  kind: SourceKind;
  departmentId: number | null;
  vec: Float32Array;
}
/**
 * Toàn bộ vector đang tìm được, giữ trong RAM. Nạp từ CSDL ở lần tìm đầu tiên, sau đó được cập nhật
 * từng phần khi dữ liệu đổi (không nạp lại cả bảng), nên luôn phải khớp với CSDL: mọi chỗ sửa
 * chunks hoặc sources.deleted / department_id đều phải gọi resyncCache hoặc cacheEmbedded.
 */
let vectorCache: CachedVector[] | null = null;
/** Model của các vector đang nằm trong cache; đổi model là cache hết dùng được. */
let vectorCacheModel = '';

/**
 * `PRAGMA data_version` lúc nạp cache. Số này chỉ đổi khi một kết nối KHÁC (tiến trình khác, vd
 * `npm run ingest-docs` chạy song song server) ghi vào CSDL; khi đó cache không còn khớp và phải nạp lại.
 */
let vectorCacheDataVersion = -1;
const dataVersion = () => Number((db.prepare('PRAGMA data_version').get() as { data_version: number }).data_version);

/** Cache nếu đã nạp, còn đúng model và không có tiến trình nào khác ghi CSDL; ngược lại bỏ đi để lần tìm sau nạp lại. */
function liveCache(): CachedVector[] | null {
  if (vectorCache && (vectorCacheModel !== getEmbedder().id || vectorCacheDataVersion !== dataVersion())) vectorCache = null;
  return vectorCache;
}

type VectorRow = { id: number; kind: SourceKind; department_id: number | null; embedding: Uint8Array };
const VECTOR_FROM = `SELECT c.id, s.kind, s.department_id, c.embedding FROM chunks c JOIN sources s ON s.id = c.source_id`;
const VECTOR_SQL = `${VECTOR_FROM} WHERE c.embedding IS NOT NULL AND c.model = ? AND s.deleted = 0`;
/**
 * Vector của một nguồn. Dấu `+` trước c.model ngăn SQLite chọn index chunks_model (gần như mọi đoạn có
 * cùng model, nên đi theo index đó là duyệt cả bảng) và buộc đi theo chunks_source.
 */
const SOURCE_VECTOR_SQL = `${VECTOR_FROM} WHERE c.source_id = ? AND c.embedding IS NOT NULL AND +c.model = ? AND s.deleted = 0`;
const toCached = (r: VectorRow): CachedVector => ({ chunkId: r.id, kind: r.kind, departmentId: r.department_id, vec: fromBlob(r.embedding) });

function loadVectors(): CachedVector[] {
  const live = liveCache();
  if (live) return live;
  const model = getEmbedder().id;
  const version = dataVersion();
  const loaded: CachedVector[] = [];
  // Đọc từng dòng thay vì gom cả bảng vào một mảng rồi mới sao chép, để không tốn gấp đôi RAM.
  for (const row of db.prepare(VECTOR_SQL).iterate(model)) loaded.push(toCached(row as unknown as VectorRow));
  vectorCache = loaded;
  vectorCacheModel = model;
  vectorCacheDataVersion = version;
  return loaded;
}

/** Id các đoạn của một nguồn đang có thể nằm trong cache; gọi TRƯỚC khi sửa/xoá nguồn. Cache chưa nạp thì khỏi cần. */
function cachedChunkIds(sourceId: string): number[] {
  if (!liveCache()) return [];
  return all<{ id: number }>('SELECT id FROM chunks WHERE source_id = ?', sourceId).map((r) => r.id);
}

/** Sau khi một nguồn đổi: bỏ các đoạn cũ của nó khỏi cache rồi nạp lại đúng trạng thái hiện tại trong CSDL. */
function resyncCache(sourceId: string, oldChunkIds: number[]): void {
  let cache = liveCache();
  if (!cache) return;
  if (oldChunkIds.length > 0) {
    const gone = new Set(oldChunkIds);
    cache = vectorCache = cache.filter((v) => !gone.has(v.chunkId));
  }
  const rows = all<VectorRow>(SOURCE_VECTOR_SQL, sourceId, vectorCacheModel);
  for (const row of rows) cache.push(toCached(row));
}

/** Các đoạn vừa embed xong: thêm vào cache với phòng ban/trạng thái đọc lại từ CSDL ngay lúc này. */
function cacheEmbedded(chunkIds: number[], model: string): void {
  const cache = liveCache();
  if (!cache || model !== vectorCacheModel || chunkIds.length === 0) return;
  const rows = all<VectorRow>(`${VECTOR_SQL} AND c.id IN (${chunkIds.map(() => '?').join(',')})`, model, ...chunkIds);
  for (const row of rows) cache.push(toCached(row));
}

/** Dùng trong test: các đoạn đang nằm trong cache ("id|loại|phòng ban"), hoặc null nếu cache chưa nạp. */
export function cachedVectorKeys(): string[] | null {
  return liveCache()?.map((v) => `${v.chunkId}|${v.kind}|${v.departmentId}`).sort() ?? null;
}

function vectorSearch(queryVec: Float32Array, scope: Scope, limit: number, visibility: Visibility): number[] {
  // Chỉ giữ `limit` kết quả tốt nhất (xếp giảm dần) thay vì chấm điểm rồi sắp xếp cả kho.
  const top: { id: number; score: number }[] = [];
  let floor = -Infinity;
  for (const item of loadVectors()) {
    if (scope !== 'all' && item.kind !== scope) continue;
    if (!canSee({ department_id: item.departmentId }, visibility)) continue;
    if (item.vec.length !== queryVec.length) continue;
    const vec = item.vec;
    let dot = 0;
    for (let i = 0; i < queryVec.length; i++) dot += queryVec[i]! * vec[i]!;
    if (top.length === limit && dot <= floor) continue;
    let at = top.length;
    while (at > 0 && top[at - 1]!.score < dot) at--;
    top.splice(at, 0, { id: item.chunkId, score: dot });
    if (top.length > limit) top.pop();
    if (top.length === limit) floor = top[limit - 1]!.score;
  }
  return top.map((s) => s.id);
}

function keywordSearch(query: string, scope: Scope, limit: number, visibility: Visibility): number[] {
  const tokens = [...new Set(tokenize(query))].filter((t) => t.length >= 2).slice(0, 24);
  if (tokens.length === 0) return [];
  const match = tokens.map((t) => `"${t}"`).join(' OR ');
  const scopeSql = scope === 'all' ? '' : 'AND s.kind = ?';
  const vis = visibleSql(visibility);
  const params: (string | number)[] = [match, ...(scope === 'all' ? [] : [scope]), ...vis.params, limit];
  try {
    return all<{ id: number }>(
      `SELECT c.id FROM chunks_fts f
       JOIN chunks c ON c.id = f.rowid
       JOIN sources s ON s.id = c.source_id
       WHERE chunks_fts MATCH ? AND s.deleted = 0 ${scopeSql}${vis.sql}
       ORDER BY bm25(chunks_fts) LIMIT ?`,
      ...params,
    ).map((r) => r.id);
  } catch {
    return [];
  }
}

/** Kết hợp hai bảng xếp hạng bằng Reciprocal Rank Fusion. */
export async function search(
  query: string,
  opts: { scope?: Scope; limit?: number; visibility?: Visibility } = {},
): Promise<SearchHit[]> {
  const scope = opts.scope ?? 'all';
  const visibility = opts.visibility ?? 'all';
  const limit = opts.limit ?? 8;
  const pool = Math.max(limit * 4, 24);

  let vectorIds: number[] = [];
  try {
    const [queryVec] = await getEmbedder().embed([query], 'query');
    if (queryVec) vectorIds = vectorSearch(queryVec, scope, pool, visibility);
  } catch (err) {
    console.error('[search] embedding câu hỏi lỗi, chỉ dùng tìm theo từ khoá:', (err as Error).message);
  }
  const keywordIds = keywordSearch(query, scope, pool, visibility);

  const scores = new Map<number, number>();
  const K = 60;
  vectorIds.forEach((id, rank) => scores.set(id, (scores.get(id) ?? 0) + 1 / (K + rank + 1)));
  keywordIds.forEach((id, rank) => scores.set(id, (scores.get(id) ?? 0) + 1 / (K + rank + 1)));

  // Xếp hạng dư ra một chút: đoạn nào bị loại ở bước kiểm quyền dưới đây thì vẫn đủ `limit` kết quả.
  const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit * 2);
  if (ranked.length === 0) return [];
  // Kiểm quyền lại trên CSDL, không tin bản sao phòng ban trong cache vector: cache có thể cũ (dữ liệu vừa
  // đổi phòng ban, hoặc bị tiến trình khác sửa) và không bao giờ được là thứ duy nhất đứng giữa người hỏi
  // và dữ liệu phòng ban khác.
  const vis = visibleSql(visibility);
  const scopeSql = scope === 'all' ? '' : ' AND s.kind = ?';
  const rows = all<{ id: number; source_id: string; idx: number; content: string }>(
    `SELECT c.id, c.source_id, c.idx, c.content FROM chunks c JOIN sources s ON s.id = c.source_id
     WHERE c.id IN (${ranked.map(() => '?').join(',')}) AND s.deleted = 0${scopeSql}${vis.sql}`,
    ...ranked.map(([id]) => id),
    ...(scope === 'all' ? [] : [scope]),
    ...vis.params,
  );
  const byId = new Map(rows.map((r) => [r.id, r]));
  return ranked.flatMap(([id, score]) => {
    const row = byId.get(id);
    return row ? [{ chunkId: id, sourceId: row.source_id, idx: row.idx, content: row.content, score }] : [];
  }).slice(0, limit);
}

// ── Thống kê ─────────────────────────────────────────────────────────

export function stats() {
  const count = (sql: string) => get<{ n: number }>(sql)?.n ?? 0;
  return {
    announcements: count("SELECT COUNT(*) AS n FROM sources WHERE kind = 'announcement' AND deleted = 0"),
    documents: count("SELECT COUNT(*) AS n FROM sources WHERE kind = 'document' AND deleted = 0"),
    chunks: count('SELECT COUNT(*) AS n FROM chunks'),
    forms: count('SELECT COUNT(*) AS n FROM resources WHERE is_form = 1'),
    reports: count('SELECT COUNT(*) AS n FROM reports'),
    pendingEmbeddings: pendingEmbeddings(),
  };
}

/** Ném lỗi nếu CSDL không đọc được (dùng cho /healthz). */
export function pingDb(): void {
  get('SELECT 1');
}

export function closeDb(): void {
  db.close();
}
