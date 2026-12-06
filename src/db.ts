// Kết nối CSDL: Postgres thật (DATABASE_URL, dùng cho production) hoặc Postgres nhúng PGlite (để trống, cho
// chạy thử và test). Cả hai cùng một lược đồ, cùng pgvector, nên mã truy vấn chỉ viết một lần.
import fs from 'node:fs';
import path from 'node:path';
import type { Pool, PoolClient } from 'pg';
import { config } from './config.ts';

/** Tham số truy vấn. Mảng dùng với `= ANY(?)`. */
export type Param = string | number | bigint | boolean | null | readonly (string | number | null)[];

/** Truy vấn viết với dấu `?` như trước, được đổi sang `$1, $2…` của Postgres. */
export interface Executor {
  all<T>(sql: string, ...params: Param[]): Promise<T[]>;
  get<T>(sql: string, ...params: Param[]): Promise<T | undefined>;
  /** Trả về số dòng bị ảnh hưởng. */
  run(sql: string, ...params: Param[]): Promise<number>;
}

type RawQuery = (sql: string, params: Param[]) => Promise<{ rows: unknown[]; count: number }>;

interface Driver {
  kind: 'postgres' | 'pglite';
  query: RawQuery;
  /** Chạy nhiều câu lệnh không tham số trong một giao dịch (dùng cho migration). */
  transaction<T>(fn: (query: RawQuery, script: (sql: string) => Promise<void>) => Promise<T>): Promise<T>;
  close(): Promise<void>;
  /** Chỉ PGlite: bản sao toàn bộ thư mục dữ liệu dạng .tar.gz. */
  dump?(): Promise<Blob>;
}

const placeholderCache = new Map<string, string>();

/** Đổi `?` (ngoài chuỗi '...') thành `$n`. */
export function toPg(sql: string): string {
  const cached = placeholderCache.get(sql);
  if (cached) return cached;
  let n = 0;
  let inString = false;
  let out = '';
  for (const ch of sql) {
    if (ch === "'") inString = !inString;
    out += ch === '?' && !inString ? `$${++n}` : ch;
  }
  if (placeholderCache.size < 2000) placeholderCache.set(sql, out);
  return out;
}

function executor(query: RawQuery): Executor {
  return {
    all: async <T>(sql: string, ...params: Param[]) => (await query(toPg(sql), params)).rows as T[],
    get: async <T>(sql: string, ...params: Param[]) => (await query(toPg(sql), params)).rows[0] as T | undefined,
    run: async (sql: string, ...params: Param[]) => (await query(toPg(sql), params)).count,
  };
}

// ── Postgres thật ────────────────────────────────────────────────────

async function openPostgres(): Promise<Driver> {
  const { default: pg } = await import('pg');
  // BIGINT (id đoạn, thời gian, COUNT) trả về số JS thay vì chuỗi; mọi giá trị ở đây đều dưới 2^53.
  const getTypeParser = ((oid: number, format?: 'text' | 'binary') =>
    oid === 20 ? (v: string) => Number(v) : pg.types.getTypeParser(oid, format as 'text')) as typeof pg.types.getTypeParser;
  const pool = new pg.Pool({
    connectionString: config.databaseUrl,
    max: config.dbPoolMax,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    // Một truy vấn lỗi/khoá không được giữ kết nối mãi.
    statement_timeout: 60_000,
    types: { getTypeParser },
  });
  pool.on('error', (err) => console.error('[db] kết nối Postgres lỗi:', err.message));
  const query = (client: Pool | PoolClient): RawQuery => async (sql, params) => {
    const res = await client.query(sql, params.length > 0 ? (params as unknown[]) : undefined);
    return { rows: res.rows, count: res.rowCount ?? 0 };
  };
  return {
    kind: 'postgres',
    query: query(pool),
    async transaction(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(query(client), async (sql) => {
          await client.query(sql);
        });
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

// ── Postgres nhúng (PGlite) ──────────────────────────────────────────

/**
 * PGlite chạy trong chính tiến trình và không chịu được hai tiến trình cùng mở một thư mục dữ liệu.
 * Giữ một tệp khoá ghi pid; tiến trình kia còn sống thì từ chối mở thay vì làm hỏng CSDL.
 */
function lockPglite(dir: string): () => void {
  fs.mkdirSync(dir, { recursive: true });
  const lockFile = path.join(dir, '.chatbot-rag.lock');
  try {
    const pid = Number(fs.readFileSync(lockFile, 'utf8'));
    if (pid && pid !== process.pid) {
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
      }
      if (alive) {
        throw new Error(
          `CSDL nhúng ở ${dir} đang được tiến trình ${pid} dùng. Dừng tiến trình đó trước, ` +
            'hoặc đặt DATABASE_URL tới một Postgres thật để chạy nhiều tiến trình cùng lúc. ' +
            `(Nếu chắc chắn không còn tiến trình nào dùng, vd vừa khôi phục bản sao lưu, xoá tệp ${lockFile}.)`,
        );
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  fs.writeFileSync(lockFile, String(process.pid));
  return () => fs.rmSync(lockFile, { force: true });
}

async function openPglite(): Promise<Driver> {
  const unlock = lockPglite(config.pgliteDir);
  try {
    const { PGlite, types } = await import('@electric-sql/pglite');
    const { vector } = await import('@electric-sql/pglite-pgvector');
    const db = await PGlite.create({
      dataDir: config.pgliteDir,
      extensions: { vector },
      parsers: { [types.INT8]: (v: string) => Number(v) },
    });
    type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; affectedRows?: number }> };
    const query = (target: Q): RawQuery => async (sql, params) => {
      const res = await target.query(sql, params as unknown[]);
      return { rows: res.rows, count: res.affectedRows ?? 0 };
    };
    return {
      kind: 'pglite',
      query: query(db),
      dump: () => db.dumpDataDir('gzip'),
      transaction: (fn) =>
        db.transaction((tx) =>
          fn(query(tx), async (sql) => {
            await tx.exec(sql);
          }),
        ),
      async close() {
        await db.close();
        unlock();
      },
    };
  } catch (err) {
    unlock();
    throw err;
  }
}

// ── Lược đồ có phiên bản ─────────────────────────────────────────────

/**
 * Mỗi migration chạy đúng một lần, theo thứ tự, trong một giao dịch. KHÔNG sửa migration đã phát hành:
 * thêm migration mới ở cuối danh sách.
 */
const MIGRATIONS: { version: number; name: string; sql: (dim: number) => string }[] = [
  {
    version: 1,
    name: 'lược đồ ban đầu',
    sql: (dim) => `
      CREATE EXTENSION IF NOT EXISTS vector;

      CREATE TABLE kv (key TEXT PRIMARY KEY, value TEXT NOT NULL);

      CREATE TABLE departments (
        id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        name TEXT NOT NULL,
        slug TEXT NOT NULL UNIQUE,
        created_at BIGINT NOT NULL
      );
      CREATE UNIQUE INDEX departments_name ON departments (lower(name));

      CREATE TABLE users (
        id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        display_name TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        role TEXT NOT NULL CHECK (role IN ('admin', 'manager', 'user')),
        active SMALLINT NOT NULL DEFAULT 1,
        created_at BIGINT NOT NULL
      );

      CREATE TABLE user_departments (
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        department_id INTEGER NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
        PRIMARY KEY (user_id, department_id)
      );
      CREATE INDEX user_departments_department ON user_departments(department_id);

      CREATE TABLE api_keys (
        id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        prefix TEXT NOT NULL,
        key_hash TEXT NOT NULL UNIQUE,
        created_at BIGINT NOT NULL,
        last_used_at BIGINT,
        revoked SMALLINT NOT NULL DEFAULT 0
      );

      CREATE TABLE sessions (
        token_hash TEXT PRIMARY KEY,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at BIGINT NOT NULL,
        expires_at BIGINT NOT NULL
      );
      CREATE INDEX sessions_user ON sessions(user_id);
      CREATE INDEX sessions_expires ON sessions(expires_at);

      -- Lần đăng nhập sai, dùng chung cho mọi tiến trình web.
      CREATE TABLE login_failures (key TEXT NOT NULL, at BIGINT NOT NULL);
      CREATE INDEX login_failures_key ON login_failures(key, at);
      CREATE INDEX login_failures_at ON login_failures(at);

      CREATE TABLE sources (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL DEFAULT '',
        extracted TEXT NOT NULL DEFAULT '',
        sender_jid TEXT,
        sender_name TEXT,
        ts BIGINT NOT NULL,
        file_path TEXT,
        file_name TEXT,
        file_mime TEXT,
        hash TEXT,
        edited_ts BIGINT,
        deleted SMALLINT NOT NULL DEFAULT 0,
        department_id INTEGER,
        file_size BIGINT,
        file_mtime BIGINT
      );
      CREATE INDEX sources_kind_ts ON sources(kind, ts DESC);
      CREATE INDEX sources_department ON sources(department_id);
      CREATE INDEX sources_sender ON sources(sender_jid);

      CREATE TABLE chunks (
        id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE ON UPDATE CASCADE,
        idx INTEGER NOT NULL,
        content TEXT NOT NULL,
        -- Chỉ mục từ khoá trên văn bản đã bỏ dấu (normalizeForSearch) kèm tiêu đề nguồn.
        fts TSVECTOR NOT NULL,
        embedding HALFVEC(${dim}),
        model TEXT,
        -- Bản sao từ sources để HNSW và GIN lọc quyền ngay trong lúc tìm. Mọi chỗ đổi kind / department_id /
        -- deleted của sources phải đổi cả ở đây (xem store.ts).
        kind TEXT NOT NULL,
        department_id INTEGER,
        deleted SMALLINT NOT NULL DEFAULT 0
      );
      CREATE INDEX chunks_source ON chunks(source_id, idx);
      CREATE INDEX chunks_model ON chunks(model);
      CREATE INDEX chunks_fts ON chunks USING gin (fts);
      CREATE INDEX chunks_embedding ON chunks USING hnsw (embedding halfvec_ip_ops) WITH (m = 16, ef_construction = 64);

      CREATE TABLE resources (
        id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE ON UPDATE CASCADE,
        kind TEXT NOT NULL,
        url TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '',
        is_form SMALLINT NOT NULL DEFAULT 0,
        UNIQUE (source_id, kind, url)
      );

      CREATE TABLE reports (
        id INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        source_id TEXT NOT NULL,
        resource_id INTEGER,
        description TEXT NOT NULL,
        reporter TEXT,
        created_at BIGINT NOT NULL,
        notify_status TEXT NOT NULL DEFAULT 'pending',
        notify_detail TEXT
      );
      CREATE INDEX reports_source ON reports(source_id, created_at);
      CREATE INDEX reports_resource ON reports(resource_id);
      CREATE INDEX reports_created ON reports(created_at DESC);

      -- Tệp tài liệu không trích được chữ: nhớ lại để không đọc lại mỗi lượt quét.
      CREATE TABLE doc_skips (id TEXT PRIMARY KEY, sig TEXT NOT NULL);

      -- Nhật ký thao tác quản trị.
      CREATE TABLE audit_log (
        id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY,
        at BIGINT NOT NULL,
        actor_id INTEGER,
        actor TEXT,
        action TEXT NOT NULL,
        target TEXT,
        detail TEXT,
        ip TEXT
      );
      CREATE INDEX audit_log_at ON audit_log(at DESC);
    `,
  },
];

async function migrate(d: Driver): Promise<void> {
  await d.transaction(async (query, script) => {
    // Nhiều tiến trình khởi động cùng lúc: chỉ một tiến trình chạy migration, các tiến trình khác chờ.
    await query('SELECT pg_advisory_xact_lock(727274)', []);
    await script('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at BIGINT NOT NULL)');
    const applied = new Set((await query('SELECT version FROM schema_migrations', [])).rows.map((r) => (r as { version: number }).version));
    for (const m of MIGRATIONS) {
      if (applied.has(m.version)) continue;
      await script(m.sql(config.embedding.dim));
      await query('INSERT INTO schema_migrations (version, name, applied_at) VALUES ($1, $2, $3)', [m.version, m.name, Math.floor(Date.now() / 1000)]);
      console.log(`[db] đã áp dụng migration ${m.version}: ${m.name}`);
    }
  });
  // Số chiều vector được chốt lúc tạo bảng; model embedding khác số chiều thì báo rõ thay vì lỗi lúc ghi.
  const { rows } = await d.query("SELECT atttypmod AS dim FROM pg_attribute WHERE attrelid = 'chunks'::regclass AND attname = 'embedding'", []);
  const dim = (rows[0] as { dim: number } | undefined)?.dim;
  if (dim && dim > 0 && dim !== config.embedding.dim) {
    throw new Error(
      `CSDL đang lưu vector ${dim} chiều nhưng EMBEDDING_DIM=${config.embedding.dim}. ` +
        'Đặt EMBEDDING_DIM đúng với CSDL, hoặc dùng CSDL mới khi đổi sang model khác số chiều.',
    );
  }
}

// ── Kết nối dùng chung ───────────────────────────────────────────────

let driverPromise: Promise<Driver> | null = null;

function driver(): Promise<Driver> {
  driverPromise ??= (async () => {
    const d = config.databaseUrl ? await openPostgres() : await openPglite();
    try {
      await migrate(d);
    } catch (err) {
      await d.close().catch(() => {});
      throw err;
    }
    return d;
  })().catch((err) => {
    driverPromise = null;
    throw err;
  });
  return driverPromise;
}

const rootQuery: RawQuery = async (sql, params) => (await driver()).query(sql, params);

/** Truy vấn dùng chung. KHÔNG gọi `db.*` bên trong `transaction()`: dùng executor được truyền vào. */
export const db: Executor = executor(rootQuery);

/**
 * Chạy `fn` trong một giao dịch; lỗi thì huỷ toàn bộ. Với PGlite, mọi truy vấn khác phải chờ giao dịch xong,
 * nên gọi `db.*` (thay vì `tx.*`) bên trong sẽ treo vĩnh viễn.
 */
export async function transaction<T>(fn: (tx: Executor) => Promise<T>): Promise<T> {
  const d = await driver();
  return d.transaction((query) => fn(executor(query)));
}

/** Sao lưu CSDL nhúng (PGlite) thành tệp .tar.gz; Postgres thật dùng pg_dump (xem src/cli/backup.ts). */
export async function dumpEmbedded(): Promise<Blob> {
  const d = await driver();
  if (!d.dump) throw new Error('Chỉ CSDL nhúng mới sao lưu theo cách này; Postgres thật dùng pg_dump.');
  return d.dump();
}

/** Mở kết nối và chạy migration ngay (thay vì đợi truy vấn đầu tiên). */
export async function initDb(): Promise<'postgres' | 'pglite'> {
  return (await driver()).kind;
}

export async function closeDb(): Promise<void> {
  const pending = driverPromise;
  driverPromise = null;
  if (pending) await (await pending.catch(() => null))?.close();
}
