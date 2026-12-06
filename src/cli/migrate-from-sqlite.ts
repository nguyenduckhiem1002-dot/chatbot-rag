// Chuyển dữ liệu từ CSDL SQLite cũ (data/app.db) sang Postgres hiện tại (DATABASE_URL hoặc Postgres nhúng).
//   npm run migrate-from-sqlite                 → chuyển từ data/app.db
//   npm run migrate-from-sqlite -- --from x.db  → chuyển từ tệp khác
// Giữ nguyên id phòng ban, tài khoản, tài nguyên, báo lỗi và cả vector đã embed (không phải embed lại).
// Chỉ chạy vào CSDL đích còn trống; chạy lại sau khi lỗi giữa chừng thì xoá CSDL đích rồi chạy lại.
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { config } from '../config.ts';
import { closeDb, db, transaction, type Param } from '../db.ts';
import { normalizeForSearch } from '../text.ts';

const fromArg = process.argv.indexOf('--from');
const sqlitePath = fromArg > 0 ? process.argv[fromArg + 1]! : config.dbPath;
if (!fs.existsSync(sqlitePath)) {
  console.error(`Không thấy tệp SQLite ${sqlitePath}`);
  process.exit(1);
}

const old = new DatabaseSync(sqlitePath, { readOnly: true });
const hasTable = (name: string) => Boolean(old.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
const columns = (table: string) => new Set((old.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name));
const rows = <T>(sql: string) => old.prepare(sql).iterate() as Iterable<T>;

const existing = await db.get<{ n: number }>('SELECT (SELECT COUNT(*) FROM sources) + (SELECT COUNT(*) FROM users) AS n');
if ((existing?.n ?? 0) > 0) {
  console.error('CSDL đích đã có dữ liệu (nguồn hoặc tài khoản). Chỉ chuyển vào CSDL trống để không trộn lẫn hai bộ dữ liệu.');
  await closeDb();
  process.exit(1);
}

const BATCH = 500;

/** Chèn từng lô bằng unnest để không phải gửi hàng trăm nghìn câu lệnh lẻ. */
async function copyTable<T>(label: string, source: Iterable<T>, insert: (batch: T[]) => Promise<void>): Promise<number> {
  let batch: T[] = [];
  let total = 0;
  for (const row of source) {
    batch.push(row);
    if (batch.length >= BATCH) {
      await insert(batch);
      total += batch.length;
      batch = [];
      if (total % 10_000 === 0) console.log(`  ${label}: ${total.toLocaleString('vi-VN')}…`);
    }
  }
  if (batch.length > 0) {
    await insert(batch);
    total += batch.length;
  }
  console.log(`${label}: ${total.toLocaleString('vi-VN')}`);
  return total;
}

const col = <T, K extends keyof T>(batch: T[], key: K) => batch.map((r) => r[key] ?? null) as unknown as Param;
const fromBlob = (blob: Uint8Array) => new Float32Array(blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength));

console.log(`Chuyển ${sqlitePath} → ${config.databaseUrl ? 'Postgres (DATABASE_URL)' : `Postgres nhúng ${config.pgliteDir}`}`);

if (hasTable('kv')) {
  await copyTable('kv', rows<{ key: string; value: string }>('SELECT key, value FROM kv'), (b) =>
    db.run('INSERT INTO kv (key, value) SELECT * FROM unnest(?::text[], ?::text[]) ON CONFLICT (key) DO NOTHING', col(b, 'key'), col(b, 'value')).then(() => {}),
  );
}

if (hasTable('departments')) {
  type D = { id: number; name: string; slug: string; created_at: number };
  await copyTable('phòng ban', rows<D>('SELECT id, name, slug, created_at FROM departments'), (b) =>
    db
      .run(
        'INSERT INTO departments (id, name, slug, created_at) SELECT * FROM unnest(?::int[], ?::text[], ?::text[], ?::bigint[])',
        col(b, 'id'),
        col(b, 'name'),
        col(b, 'slug'),
        col(b, 'created_at'),
      )
      .then(() => {}),
  );
}

if (hasTable('users')) {
  type U = { id: number; username: string; display_name: string; password_hash: string; role: string; active: number; created_at: number };
  await copyTable('tài khoản', rows<U>('SELECT id, lower(username) AS username, display_name, password_hash, role, active, created_at FROM users'), (b) =>
    db
      .run(
        `INSERT INTO users (id, username, display_name, password_hash, role, active, created_at)
         SELECT * FROM unnest(?::int[], ?::text[], ?::text[], ?::text[], ?::text[], ?::smallint[], ?::bigint[])`,
        col(b, 'id'),
        col(b, 'username'),
        col(b, 'display_name'),
        col(b, 'password_hash'),
        col(b, 'role'),
        col(b, 'active'),
        col(b, 'created_at'),
      )
      .then(() => {}),
  );
}

if (hasTable('user_departments')) {
  type UD = { user_id: number; department_id: number };
  await copyTable('thành viên phòng ban', rows<UD>('SELECT user_id, department_id FROM user_departments'), (b) =>
    db.run('INSERT INTO user_departments SELECT * FROM unnest(?::int[], ?::int[]) ON CONFLICT DO NOTHING', col(b, 'user_id'), col(b, 'department_id')).then(() => {}),
  );
}

if (hasTable('api_keys')) {
  type K = { id: number; user_id: number; name: string; prefix: string; key_hash: string; created_at: number; last_used_at: number | null; revoked: number };
  await copyTable('API key', rows<K>('SELECT * FROM api_keys'), (b) =>
    db
      .run(
        `INSERT INTO api_keys (id, user_id, name, prefix, key_hash, created_at, last_used_at, revoked)
         SELECT * FROM unnest(?::int[], ?::int[], ?::text[], ?::text[], ?::text[], ?::bigint[], ?::bigint[], ?::smallint[])`,
        col(b, 'id'),
        col(b, 'user_id'),
        col(b, 'name'),
        col(b, 'prefix'),
        col(b, 'key_hash'),
        col(b, 'created_at'),
        col(b, 'last_used_at'),
        col(b, 'revoked'),
      )
      .then(() => {}),
  );
}

if (hasTable('sessions')) {
  type S = { token_hash: string; user_id: number; created_at: number; expires_at: number };
  const now = Math.floor(Date.now() / 1000);
  await copyTable('phiên đăng nhập', rows<S>(`SELECT * FROM sessions WHERE expires_at > ${now}`), (b) =>
    db
      .run(
        'INSERT INTO sessions SELECT * FROM unnest(?::text[], ?::int[], ?::bigint[], ?::bigint[])',
        col(b, 'token_hash'),
        col(b, 'user_id'),
        col(b, 'created_at'),
        col(b, 'expires_at'),
      )
      .then(() => {}),
  );
}

const sourceCols = columns('sources');
const opt = (name: string) => (sourceCols.has(name) ? name : `NULL AS ${name}`);
type Src = {
  id: string;
  kind: string;
  title: string;
  body: string;
  extracted: string;
  sender_jid: string | null;
  sender_name: string | null;
  ts: number;
  file_path: string | null;
  file_name: string | null;
  file_mime: string | null;
  hash: string | null;
  edited_ts: number | null;
  deleted: number;
  department_id: number | null;
  file_size: number | null;
  file_mtime: number | null;
};
const stripNul = (v: string | null) => (v && v.includes('\u0000') ? v.replaceAll('\u0000', '') : v);
await copyTable(
  'nguồn',
  rows<Src>(
    `SELECT id, kind, title, body, extracted, sender_jid, sender_name, ts, file_path, file_name, file_mime, hash, edited_ts, deleted,
            ${opt('department_id')}, ${opt('file_size')}, ${opt('file_mtime')} FROM sources`,
  ),
  async (b) => {
    for (const r of b) for (const k of ['title', 'body', 'extracted'] as const) r[k] = stripNul(r[k]) ?? '';
    await db.run(
      `INSERT INTO sources (id, kind, title, body, extracted, sender_jid, sender_name, ts, file_path, file_name, file_mime, hash, edited_ts, deleted, department_id, file_size, file_mtime)
       SELECT * FROM unnest(?::text[], ?::text[], ?::text[], ?::text[], ?::text[], ?::text[], ?::text[], ?::bigint[], ?::text[], ?::text[], ?::text[], ?::text[],
                            ?::bigint[], ?::smallint[], ?::int[], ?::bigint[], ?::bigint[])`,
      ...(['id', 'kind', 'title', 'body', 'extracted', 'sender_jid', 'sender_name', 'ts', 'file_path', 'file_name', 'file_mime', 'hash', 'edited_ts', 'deleted', 'department_id', 'file_size', 'file_mtime'] as const).map(
        (k) => col(b, k),
      ),
    );
  },
);

// Đoạn: giữ vector nếu đúng số chiều cấu hình; khác số chiều thì để trống cho worker embed lại.
let wrongDim = 0;
type Chunk = { id: number; source_id: string; idx: number; content: string; embedding: Uint8Array | null; model: string | null; title: string; kind: string; department_id: number | null; deleted: number };
await copyTable(
  'đoạn',
  rows<Chunk>(
    `SELECT c.id, c.source_id, c.idx, c.content, c.embedding, c.model, s.title, s.kind, ${sourceCols.has('department_id') ? 's.department_id' : 'NULL AS department_id'}, s.deleted
     FROM chunks c JOIN sources s ON s.id = c.source_id ORDER BY c.id`,
  ),
  async (b) => {
    const vectors = b.map((r) => {
      if (!r.embedding) return null;
      const vec = fromBlob(r.embedding);
      if (vec.length !== config.embedding.dim) {
        wrongDim++;
        return null;
      }
      return `[${Array.from(vec).join(',')}]`;
    });
    await db.run(
      `INSERT INTO chunks (id, source_id, idx, content, fts, embedding, model, kind, department_id, deleted)
       SELECT t.id, t.source_id, t.idx, t.content, to_tsvector('simple', t.norm), t.e::halfvec, CASE WHEN t.e IS NULL THEN NULL ELSE t.model END,
              t.kind, t.department_id, t.deleted
       FROM unnest(?::bigint[], ?::text[], ?::int[], ?::text[], ?::text[], ?::text[], ?::text[], ?::text[], ?::int[], ?::smallint[])
         AS t(id, source_id, idx, content, norm, e, model, kind, department_id, deleted)`,
      col(b, 'id'),
      col(b, 'source_id'),
      col(b, 'idx'),
      b.map((r) => stripNul(r.content) ?? ''),
      b.map((r) => normalizeForSearch(`${stripNul(r.title)}\n${stripNul(r.content)}`)),
      vectors,
      col(b, 'model'),
      col(b, 'kind'),
      col(b, 'department_id'),
      col(b, 'deleted'),
    );
  },
);
if (wrongDim > 0) console.warn(`  ${wrongDim} vector khác EMBEDDING_DIM=${config.embedding.dim}: để trống, worker sẽ embed lại.`);

type R = { id: number; source_id: string; kind: string; url: string; title: string; is_form: number };
await copyTable('tài nguyên', rows<R>('SELECT r.* FROM resources r JOIN sources s ON s.id = r.source_id'), (b) =>
  db
    .run(
      'INSERT INTO resources (id, source_id, kind, url, title, is_form) SELECT * FROM unnest(?::int[], ?::text[], ?::text[], ?::text[], ?::text[], ?::smallint[])',
      col(b, 'id'),
      col(b, 'source_id'),
      col(b, 'kind'),
      b.map((r) => stripNul(r.url) ?? ''),
      b.map((r) => stripNul(r.title) ?? ''),
      col(b, 'is_form'),
    )
    .then(() => {}),
);

type P = { id: number; source_id: string; resource_id: number | null; description: string; reporter: string | null; created_at: number; notify_status: string; notify_detail: string | null };
await copyTable('báo lỗi', rows<P>('SELECT * FROM reports'), (b) =>
  db
    .run(
      `INSERT INTO reports (id, source_id, resource_id, description, reporter, created_at, notify_status, notify_detail)
       SELECT * FROM unnest(?::int[], ?::text[], ?::int[], ?::text[], ?::text[], ?::bigint[], ?::text[], ?::text[])`,
      col(b, 'id'),
      col(b, 'source_id'),
      col(b, 'resource_id'),
      col(b, 'description'),
      col(b, 'reporter'),
      col(b, 'created_at'),
      col(b, 'notify_status'),
      col(b, 'notify_detail'),
    )
    .then(() => {}),
);

if (hasTable('doc_skips')) {
  await copyTable('tệp bỏ qua', rows<{ id: string; sig: string }>('SELECT id, sig FROM doc_skips'), (b) =>
    db.run('INSERT INTO doc_skips SELECT * FROM unnest(?::text[], ?::text[]) ON CONFLICT DO NOTHING', col(b, 'id'), col(b, 'sig')).then(() => {}),
  );
}

// Bộ đếm id tự tăng phải chạy tiếp từ giá trị lớn nhất đã chép, nếu không bản ghi mới sẽ trùng khoá.
await transaction(async (tx) => {
  for (const table of ['departments', 'users', 'api_keys', 'chunks', 'resources', 'reports']) {
    await tx.run(`SELECT setval(pg_get_serial_sequence('${table}', 'id'), GREATEST((SELECT max(id) FROM ${table}), 1))`);
  }
});
await db.run('ANALYZE');

old.close();
await closeDb();
console.log('Xong. Giữ lại tệp SQLite cũ cho tới khi đã kiểm tra hệ thống mới chạy đúng.');
