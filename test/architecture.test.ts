// Kiểm thử các thay đổi kiến trúc để chạy cho ~5.000 người dùng: Postgres + pgvector (HNSW có lọc quyền),
// tìm từ khoá không OR từng âm tiết, dịch vụ embedding chịu lỗi, hàng đợi LLM, nhập tài khoản CSV, nhật ký quản trị.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatbot-rag-arch-'));
process.env.DATA_DIR = dataDir;
process.env.DOCS_DIR = path.join(dataDir, 'docs');
process.env.WA_ENABLED = 'false';
process.env.IMAGE_OCR = 'false';
process.env.EMBEDDING_DIM = '32';
process.env.EMBEDDING_BATCH = '4';
process.env.EMBEDDING_CONCURRENCY = '2';
delete process.env.ADMIN_CODE;
delete process.env.DATABASE_URL;

const embeddings = await import('../src/embeddings.ts');
const { tokenize } = await import('../src/text.ts');
const { EmbeddingError, createOpenAIEmbedder, setEmbedder } = embeddings;

function bow(text: string): Float32Array {
  const vec = new Float32Array(32);
  for (const token of tokenize(text)) {
    let h = 0;
    for (const ch of token) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    vec[h % 32]! += 1;
  }
  const norm = Math.hypot(...vec) || 1;
  return vec.map((v) => v / norm);
}
/** Đoạn chứa chữ "POISON" bị dịch vụ từ chối (lỗi nội dung, không thử lại được). */
setEmbedder({
  id: 'fake:arch',
  async embed(texts) {
    if (texts.some((t) => t.includes('POISON'))) throw new EmbeddingError('Embedding API lỗi 413: input too long', 413, false);
    return texts.map(bow);
  },
});

const { buildServer } = await import('../src/server.ts');
const accounts = await import('../src/accounts.ts');
const store = await import('../src/store.ts');
const { db, toPg } = await import('../src/db.ts');
const { Semaphore, LlmBusyError } = await import('../src/ai.ts');
const app = await buildServer();

type Auth = { cookies?: Record<string, string> };
const json = (res: { payload: string }) => JSON.parse(res.payload);
let admin: Auth;

before(async () => {
  const password = fs.readFileSync(accounts.adminPasswordFile, 'utf8').trim();
  const res = await app.inject({ method: 'POST', url: '/api/login', payload: { username: 'admin', password } });
  admin = { cookies: { sid: res.cookies.find((c) => c.name === 'sid')!.value } };
});

after(async () => {
  await app.close();
  await store.closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('đổi dấu ? sang $n nhưng không đụng tới ? nằm trong chuỗi', () => {
  assert.equal(toPg("SELECT ? , 'a?b', ? WHERE x = ?"), "SELECT $1 , 'a?b', $2 WHERE x = $3");
  assert.equal(toPg("SELECT 'it''s?' , ?"), "SELECT 'it''s?' , $1");
});

test('lược đồ có phiên bản: migration chỉ chạy một lần và được ghi lại', async () => {
  const rows = await db.all<{ version: number }>('SELECT version FROM schema_migrations ORDER BY version');
  assert.deepEqual(rows.map((r) => r.version), [1]);
  const indexes = (await db.all<{ indexname: string }>("SELECT indexname FROM pg_indexes WHERE tablename = 'chunks'")).map((r) => r.indexname);
  for (const name of ['chunks_embedding', 'chunks_fts', 'chunks_model', 'chunks_source']) assert.ok(indexes.includes(name), name);
});

test('tìm theo nghĩa dùng được chỉ mục HNSW với điều kiện quyền nằm ngay trong truy vấn', async () => {
  await store.saveSource({ id: 'wa:hnsw', kind: 'announcement', title: 'HNSW', body: 'Lịch tiêm vắc xin cúm cho nhân viên', ts: 10, departmentId: 7 }, []);
  await store.embedPending();
  const vec = `[${Array.from(bow('vắc xin cúm')).join(',')}]`;
  const explain = await (await import('../src/db.ts')).transaction(async (tx) => {
    await tx.run('SET LOCAL enable_seqscan = off');
    await tx.run('SET LOCAL hnsw.iterative_scan = relaxed_order');
    return tx.all<Record<string, string>>(
      `EXPLAIN SELECT c.id FROM chunks c
       WHERE coalesce(c.model, '') = ? AND c.deleted = 0 AND c.embedding IS NOT NULL AND (c.department_id IS NULL OR c.department_id = ANY(?::int[]))
       ORDER BY c.embedding <#> ?::halfvec LIMIT 10`,
      'fake:arch',
      [7],
      vec,
    );
  });
  const text = explain.map((r) => Object.values(r)[0]).join('\n');
  assert.match(text, /chunks_embedding/, `kế hoạch truy vấn phải dùng chỉ mục HNSW:\n${text}`);
  assert.equal((await store.search('vắc xin cúm', { visibility: [7] }))[0]?.sourceId, 'wa:hnsw');
  assert.ok((await store.search('vắc xin cúm', { visibility: [8] })).every((h) => h.sourceId !== 'wa:hnsw'));
});

test('tìm từ khoá: câu hỏi có từ để hỏi vẫn khớp, và không trả cả kho chỉ vì trùng một âm tiết', async () => {
  await store.saveSource({ id: 'wa:kw1', kind: 'announcement', title: 'Gửi xe', body: 'Hạn nộp đơn đăng ký thẻ gửi xe là thứ Sáu', ts: 20 }, []);
  await store.saveSource({ id: 'wa:kw2', kind: 'announcement', title: 'Khác', body: 'Thứ Sáu này công ty tổ chức liên hoan', ts: 21 }, []);
  // Không embed: chỉ còn tìm theo từ khoá.
  setEmbedder({ id: 'fake:none', embed: async () => [] });
  try {
    const hits = await store.search('hạn nộp đơn thẻ gửi xe là khi nào?');
    assert.equal(hits[0]?.sourceId, 'wa:kw1');
    assert.ok(hits.every((h) => h.sourceId !== 'wa:kw2'), 'chỉ trùng "thứ" / "là" thì không được kéo vào');
    // Thiếu một âm tiết (không khớp tất cả) thì vẫn tìm được nhờ cụm hai âm tiết liền nhau.
    const pair = await store.search('đăng ký thẻ gửi xe ô tô điện');
    assert.equal(pair[0]?.sourceId, 'wa:kw1');
  } finally {
    setEmbedder({
      id: 'fake:arch',
      async embed(texts) {
        if (texts.some((t) => t.includes('POISON'))) throw new EmbeddingError('Embedding API lỗi 413: input too long', 413, false);
        return texts.map(bow);
      },
    });
  }
});

test('đoạn bị dịch vụ embedding từ chối không làm kẹt hàng chờ, các đoạn khác vẫn được embed', async () => {
  await store.saveSource({ id: 'wa:poison', kind: 'announcement', title: 'P', body: 'POISON nội dung lạ', ts: 30 }, []);
  await store.saveSource({ id: 'wa:healthy', kind: 'announcement', title: 'H', body: 'Nội dung bình thường về bảo hiểm', ts: 31 }, []);
  await store.embedPending();
  assert.equal(await store.pendingEmbeddings(), 0, 'không còn đoạn chờ (đoạn hỏng được đánh dấu)');
  const rows = await db.all<{ source_id: string; has: boolean }>(
    "SELECT source_id, embedding IS NOT NULL AS has FROM chunks WHERE source_id IN ('wa:poison', 'wa:healthy') ORDER BY source_id",
  );
  assert.deepEqual(rows, [
    { source_id: 'wa:healthy', has: true },
    { source_id: 'wa:poison', has: false },
  ]);
  assert.equal((await store.search('POISON nội dung lạ'))[0]?.sourceId, 'wa:poison', 'đoạn hỏng vẫn tìm được theo từ khoá');
});

test('client embedding: thử lại lỗi tạm thời theo Retry-After, ném ngay lỗi do nội dung', async () => {
  const calls: number[] = [];
  const responses = [
    new Response(JSON.stringify({ error: { message: 'overloaded' } }), { status: 503, headers: { 'retry-after': '0' } }),
    new Response(JSON.stringify({ error: 'rate' }), { status: 429, headers: { 'retry-after': '0' } }),
    new Response(JSON.stringify({ data: [{ index: 1, embedding: [0, 2] }, { index: 0, embedding: [3, 4] }] }), { status: 200 }),
  ];
  const flaky = createOpenAIEmbedder('BAAI/bge-m3', 'http://gpu:8080/v1', '', {
    retries: 3,
    backoffMs: 1,
    fetch: (async () => {
      calls.push(Date.now());
      return responses.shift()!;
    }) as typeof fetch,
  });
  const vectors = await flaky.embed(['a', 'b'], 'passage');
  assert.equal(calls.length, 3);
  assert.deepEqual(vectors.map((v) => [...v].map((x) => Math.round(x * 10) / 10)), [[0.6, 0.8], [0, 1]], 'đúng thứ tự index, đã chuẩn hoá');

  let hits = 0;
  const rejecting = createOpenAIEmbedder('m', 'http://gpu/v1', '', {
    retries: 3,
    backoffMs: 1,
    fetch: (async () => {
      hits++;
      return new Response(JSON.stringify({ error: { message: 'input too long' } }), { status: 413 });
    }) as typeof fetch,
  });
  await assert.rejects(() => rejecting.embed(['x'], 'passage'), (err: unknown) => err instanceof EmbeddingError && !err.retryable && err.status === 413);
  assert.equal(hits, 1, 'lỗi do nội dung không thử lại');

  const down = createOpenAIEmbedder('m', 'http://gpu/v1', '', {
    retries: 2,
    backoffMs: 1,
    fetch: (async () => {
      throw new TypeError('fetch failed');
    }) as typeof fetch,
  });
  await assert.rejects(() => down.embed(['x'], 'query'), (err: unknown) => err instanceof EmbeddingError && err.retryable);
});

test('hàng đợi LLM: vượt trần thì xếp hàng, hàng đầy thì từ chối ngay, chờ lâu thì hết hạn', async () => {
  const sem = new Semaphore(2, 1, 50);
  const r1 = await sem.acquire();
  const r2 = await sem.acquire();
  assert.deepEqual(sem.stats, { active: 2, queued: 0, max: 2, queueMax: 1 });
  let third = false;
  const p3 = sem.acquire().then((release) => {
    third = true;
    return release;
  });
  await assert.rejects(() => sem.acquire(), LlmBusyError, 'hàng chờ đầy');
  r1();
  const r3 = await p3;
  assert.ok(third, 'người chờ được nhận chỗ khi có người xong');
  await assert.rejects(() => sem.acquire(), LlmBusyError);
  r2();
  r3();
  assert.equal(sem.stats.active, 0);

  const slow = new Semaphore(1, 5, 20);
  const hold = await slow.acquire();
  await assert.rejects(() => slow.acquire(), /chờ quá lâu/);
  hold();
  const ctrl = new AbortController();
  const busy = await slow.acquire();
  const waiting = slow.acquire(ctrl.signal);
  ctrl.abort();
  await assert.rejects(() => waiting);
  assert.equal(slow.stats.queued, 0, 'người huỷ được gỡ khỏi hàng');
  busy();
});

test('nhập tài khoản CSV qua API: tạo mới, bỏ qua trùng, báo lỗi từng dòng, mật khẩu tự sinh trả một lần', async () => {
  await app.inject({ method: 'POST', url: '/api/admin/departments', payload: { name: 'Kế toán' }, ...admin });
  const csv = [
    'Tên đăng nhập;Họ tên;Vai trò;Phòng ban;Mật khẩu',
    'thu.nt;Nguyễn Thu;user;ke-toan;',
    'hai.lv;"Lê Văn; Hải";manager;Kế toán;mat-khau-rieng-1',
    'admin;Trùng;user;;',
    'sai vai tro;X;user;;',
    'tam.pt;Tâm;sep;;',
  ].join('\n');
  const res = await app.inject({ method: 'POST', url: '/api/admin/users/import', payload: csv, headers: { 'content-type': 'text/csv' }, ...admin });
  assert.equal(res.statusCode, 200, res.payload);
  const result = json(res);
  assert.deepEqual(result.created.map((c: { username: string }) => c.username), ['thu.nt', 'hai.lv']);
  assert.ok(result.created[0].password.length >= 12, 'mật khẩu tự sinh trả về cho quản trị viên');
  assert.equal(result.created[1].password, undefined, 'mật khẩu do quản trị viên đặt không bị trả lại');
  assert.deepEqual(result.skipped.map((s: { username: string }) => s.username), ['admin']);
  assert.equal(result.errors.length, 2);

  const login = await app.inject({ method: 'POST', url: '/api/login', payload: { username: 'thu.nt', password: result.created[0].password } });
  assert.equal(login.statusCode, 200);
  assert.equal(json(login).departments[0].name, 'Kế toán');
  const hai = (await accounts.listUsers({ query: 'hải' })).users[0]!;
  assert.equal(hai.display_name, 'Lê Văn; Hải');
  assert.equal(hai.role, 'manager');

  // Danh sách tài khoản có phân trang + tìm kiếm.
  const page = await app.inject({ method: 'GET', url: '/api/admin/users?q=nt&limit=1', ...admin });
  assert.equal(page.headers['x-total-count'], '1');
  assert.deepEqual(json(page).map((u: { username: string }) => u.username), ['thu.nt']);
});

test('nhật ký quản trị ghi lại thao tác, không bao giờ chứa mật khẩu', async () => {
  const created = json(await app.inject({ method: 'POST', url: '/api/admin/users', payload: { username: 'kiem.toan', password: 'mat-khau-bi-mat-9', role: 'user' }, ...admin }));
  await app.inject({ method: 'PATCH', url: `/api/admin/users/${created.id}`, payload: { password: 'mat-khau-moi-bi-mat-10' }, ...admin });
  await app.inject({ method: 'POST', url: '/api/admin/settings', payload: { guestAccess: true }, ...admin });
  const res = await app.inject({ method: 'GET', url: '/api/admin/audit', ...admin });
  assert.equal(res.statusCode, 200);
  const entries = json(res) as { actor: string; action: string; target: string; detail: string }[];
  const actions = entries.map((e) => e.action);
  for (const a of ['user.create', 'user.update', 'user.import', 'settings.guest_access', 'department.create']) assert.ok(actions.includes(a), a);
  assert.ok(entries.every((e) => e.actor === 'admin'));
  assert.ok(!res.payload.includes('mat-khau-bi-mat') && !res.payload.includes('mat-khau-rieng'), 'không lộ mật khẩu');
  assert.equal((await app.inject({ method: 'GET', url: '/api/admin/audit' })).statusCode, 401);
});
