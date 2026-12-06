// Kiểm thử các bản vá sau đợt review khả năng scale: mặc định đóng (khách, thư mục chưa phân loại),
// kiểm quyền lại ở bước cuối của tìm kiếm, nạp tài liệu không đọc lại tệp lỗi/quá lớn, và các lớp bảo vệ web.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatbot-rag-hard-'));
const docsDir = path.join(dataDir, 'docs');
process.env.DATA_DIR = dataDir;
process.env.DOCS_DIR = docsDir;
process.env.WA_ENABLED = 'false';
process.env.IMAGE_OCR = 'false';
process.env.LOGIN_PER_10_MIN = '3';
process.env.CHAT_PER_MINUTE = '2';
process.env.DOCS_MAX_FILE_MB = '0.01'; // ~10 KB
process.env.EMBEDDING_DIM = '64';
delete process.env.DOCS_UNMATCHED_FOLDERS;
delete process.env.ADMIN_CODE;

const { setEmbedder } = await import('../src/embeddings.ts');
const { tokenize } = await import('../src/text.ts');
setEmbedder({
  id: 'fake:bow-64',
  async embed(texts) {
    return texts.map((text) => {
      const vec = new Float32Array(64);
      for (const token of tokenize(text)) {
        let h = 0;
        for (const ch of token) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
        vec[h % 64]! += 1;
      }
      const norm = Math.hypot(...vec) || 1;
      return vec.map((v) => v / norm);
    });
  },
});

const { buildServer } = await import('../src/server.ts');
const accounts = await import('../src/accounts.ts');
const store = await import('../src/store.ts');
const ingest = await import('../src/ingest.ts');
const { db } = await import('../src/db.ts');
const app = await buildServer();

type Auth = { cookies?: Record<string, string> };
const json = (res: { payload: string }) => JSON.parse(res.payload);
const get = (url: string, auth: Auth = {}) => app.inject({ method: 'GET', url, ...auth });
const post = (url: string, payload: object, auth: Auth = {}) => app.inject({ method: 'POST', url, payload, ...auth });

async function login(username: string, password: string) {
  const res = await post('/api/login', { username, password });
  const cookie = res.cookies.find((c) => c.name === 'sid');
  return { status: res.statusCode, auth: (cookie ? { cookies: { sid: cookie.value } } : {}) as Auth };
}

const adminPassword = () => fs.readFileSync(accounts.adminPasswordFile, 'utf8').trim();
const PASSWORD = 'mat-khau-thu-123';
let admin: Auth;

function writeDoc(relative: string, content: string | Buffer) {
  const full = path.join(docsDir, relative);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

before(async () => {
  admin = (await login('admin', adminPassword())).auth;
});

after(async () => {
  await app.close();
  await store.closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('khách bị tắt theo mặc định: chưa đăng nhập không đọc được gì', async () => {
  assert.equal(await accounts.guestAccessEnabled(), false);
  const session = json(await get('/api/session'));
  assert.equal(session.canRead, false);
  assert.equal((await get('/api/announcements')).statusCode, 401);
  assert.equal((await get('/api/v1/search?q=noi+quy')).statusCode, 401);
});

test('/healthz trả 200 mà không cần đăng nhập và không lộ số liệu', async () => {
  const res = await get('/healthz');
  assert.equal(res.statusCode, 200);
  assert.deepEqual(json(res), { ok: true });
});

test('thư mục không trùng phòng ban nào là "chưa phân loại": chỉ quản trị viên thấy cho tới khi có phòng ban khớp', async () => {
  writeDoc('noi-quy.md', 'Nội quy chung: nhân viên đi làm lúc 8 giờ sáng.');
  writeDoc('bi-mat/luong.md', 'Bảng lương bí mật của ban giám đốc năm nay.');
  await ingest.scanDocs();
  await store.embedPending();

  assert.equal((await store.getSource('doc:noi-quy.md'))?.department_id, null, 'tệp ở thư mục gốc là dữ liệu chung');
  assert.equal((await store.getSource('doc:bi-mat/luong.md'))?.department_id, store.UNCLASSIFIED_DEPARTMENT);

  json(await post('/api/admin/users', { username: 'an.nv', name: 'An', password: PASSWORD, role: 'user', departments: [] }, admin));
  const user = (await login('an.nv', PASSWORD)).auth;
  const titles = (res: { payload: string }) => (json(res) as { title: string }[]).map((d) => d.title).sort();
  assert.deepEqual(titles(await get('/api/documents', user)), ['noi-quy'], 'nhân viên không thấy tài liệu chưa phân loại');
  const found = json(await get('/api/v1/search?q=' + encodeURIComponent('bảng lương bí mật'), user)) as { sourceId: string }[];
  assert.ok(found.every((h) => h.sourceId !== 'doc:bi-mat/luong.md'), 'tìm kiếm không trả về tài liệu chưa phân loại');

  const adminDocs = json(await get('/api/documents', admin)) as { title: string; departmentId: number | null }[];
  assert.equal(adminDocs.find((d) => d.title === 'luong')?.departmentId, store.UNCLASSIFIED_DEPARTMENT, 'quản trị viên vẫn thấy');

  // Tạo phòng ban có slug trùng tên thư mục: lượt quét sau gán tài liệu vào phòng ban đó.
  const biMat = json(await post('/api/admin/departments', { name: 'Bí mật' }, admin)).id as number;
  await ingest.scanDocs();
  assert.equal((await store.getSource('doc:bi-mat/luong.md'))?.department_id, biMat);
  const copies = await db.all<{ department_id: number }>("SELECT DISTINCT department_id FROM chunks WHERE source_id = 'doc:bi-mat/luong.md'");
  assert.deepEqual(copies, [{ department_id: biMat }], 'bản sao phòng ban ở bảng chunks (dùng để lọc HNSW) cũng đổi theo');
});

test('tìm kiếm kiểm quyền lại trên bảng sources, không chỉ tin bản sao phòng ban ở chunks', async () => {
  await store.saveSource({ id: 'wa:hop', kind: 'announcement', title: 'Họp', body: 'Lịch họp hội đồng quản trị quý bốn', ts: 2000, departmentId: null }, []);
  await store.embedPending();
  const before = await store.search('lịch họp hội đồng quản trị', { visibility: [] });
  assert.ok(before.some((h) => h.sourceId === 'wa:hop'), 'thấy nguồn chung');

  // Đổi phòng ban thẳng trong bảng sources, bỏ qua setSourceDepartment: bản sao ở chunks giờ đã lệch.
  const dept = json(await post('/api/admin/departments', { name: 'Hội đồng' }, admin)).id as number;
  await db.run('UPDATE sources SET department_id = ? WHERE id = ?', dept, 'wa:hop');
  const after = await store.search('lịch họp hội đồng quản trị', { visibility: [] });
  assert.ok(after.every((h) => h.sourceId !== 'wa:hop'), 'nguồn đã thành riêng phòng ban không được trả cho khách');
  await store.setSourceDepartment('wa:hop', null);
});

test('CSDL nhúng không cho tiến trình thứ hai mở cùng thư mục dữ liệu (tránh hỏng dữ liệu)', async () => {
  await store.pingDb();
  const dbUrl = new URL('../src/db.ts', import.meta.url).href;
  const child = spawnSync(
    process.execPath,
    ['--input-type=module', '-e', `const d = await import(${JSON.stringify(dbUrl)}); await d.initDb();`],
    { env: { ...process.env, DATA_DIR: dataDir, DOCS_DIR: docsDir, DATABASE_URL: '' }, encoding: 'utf8' },
  );
  assert.notEqual(child.status, 0, 'tiến trình thứ hai phải dừng');
  assert.match(child.stderr, /đang được tiến trình \d+ dùng/);
});

test('đổi phòng ban / thu hồi cập nhật cả bản sao cột ở chunks mà chỉ mục HNSW lọc theo', async () => {
  await store.saveSource({ id: 'wa:thuong', kind: 'announcement', title: 'Thưởng', body: 'Danh sách thưởng tết phòng kinh doanh', ts: 3000, departmentId: null }, []);
  await store.embedPending();
  assert.ok((await store.search('danh sách thưởng tết', { visibility: [] })).some((h) => h.sourceId === 'wa:thuong'));
  const dept = json(await post('/api/admin/departments', { name: 'Kinh doanh' }, admin)).id as number;
  await store.setSourceDepartment('wa:thuong', dept);
  const rows = await db.all<{ department_id: number; deleted: number }>("SELECT department_id, deleted FROM chunks WHERE source_id = 'wa:thuong'");
  assert.ok(rows.length > 0 && rows.every((r) => r.department_id === dept));
  assert.ok((await store.search('danh sách thưởng tết', { visibility: [] })).every((h) => h.sourceId !== 'wa:thuong'));
  assert.ok((await store.search('danh sách thưởng tết', { visibility: [dept] })).some((h) => h.sourceId === 'wa:thuong'));
  await store.markDeleted('wa:thuong');
  assert.ok((await db.all<{ deleted: number }>("SELECT deleted FROM chunks WHERE source_id = 'wa:thuong'")).every((r) => r.deleted === 1));
  assert.ok((await store.search('danh sách thưởng tết', {})).every((h) => h.sourceId !== 'wa:thuong'));
});

test('tệp lỗi hoặc quá lớn được ghi nhớ, không bị đọc lại ở mỗi lượt quét', async () => {
  writeDoc('hong.pdf', 'đây không phải PDF');
  writeDoc('qua-lon.md', 'Một dòng rất dài. '.repeat(1000)); // ~19 KB > 10 KB
  await ingest.scanDocs();
  const skips = await store.listDocSkips();
  assert.ok(skips.has('doc:hong.pdf'), 'PDF hỏng được ghi vào doc_skips');
  assert.ok(skips.has('doc:qua-lon.md'), 'tệp quá lớn được ghi vào doc_skips');
  assert.equal(await store.getSource('doc:qua-lon.md'), undefined);
  // Lượt sau trả 'empty' ngay từ dấu vết, không mở tệp.
  assert.equal(await ingest.ingestDocumentFile(path.join(docsDir, 'hong.pdf')), 'empty');
  // Sửa tệp (đổi kích thước) thì được thử lại.
  writeDoc('qua-lon.md', 'Giờ đã nhỏ lại.');
  await ingest.scanDocs();
  assert.ok(await store.getSource('doc:qua-lon.md'));
  assert.ok(!(await store.listDocSkips()).has('doc:qua-lon.md'));
});

test('tệp SVG/HTML luôn tải về kèm CSP sandbox; ảnh thường vẫn mở được', async () => {
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  await ingest.ingestAnnouncement({ messageId: 'SVG1', senderJid: null, senderName: null, ts: 4000, text: 'Ảnh vector', file: { buffer: svg, name: 'x.svg', mime: 'image/svg+xml' } });
  await ingest.ingestAnnouncement({ messageId: 'PNG1', senderJid: null, senderName: null, ts: 4001, text: 'Ảnh thường', file: { buffer: Buffer.from('png'), name: 'x.png', mime: 'image/png' } });

  const svgRes = await get('/api/files/wa:SVG1', admin);
  assert.equal(svgRes.statusCode, 200);
  assert.match(String(svgRes.headers['content-disposition']), /^attachment;/);
  assert.match(String(svgRes.headers['content-security-policy']), /sandbox/);

  const pngRes = await get('/api/files/wa:PNG1', admin);
  assert.match(String(pngRes.headers['content-disposition']), /^inline;/);
  assert.equal(pngRes.headers['content-security-policy'], undefined);
});

test('/api/v1/search có giới hạn tần suất', async () => {
  // CHAT_PER_MINUTE=2 nên tìm kiếm được 6 lần mỗi phút.
  for (let i = 0; i < 6; i++) assert.equal((await get('/api/v1/search?q=noi+quy', admin)).statusCode, 200);
  assert.equal((await get('/api/v1/search?q=noi+quy', admin)).statusCode, 429);
});

test('đăng nhập: chỉ đếm lần sai, khoá theo tên đăng nhập chứ không khoá cả IP', async () => {
  await post('/api/admin/users', { username: 'binh', name: 'Bình', password: PASSWORD, role: 'user', departments: [] }, admin);
  // Đăng nhập đúng nhiều lần không bị tính (LOGIN_PER_10_MIN=3).
  for (let i = 0; i < 5; i++) assert.equal((await login('binh', PASSWORD)).status, 200);
  for (let i = 0; i < 3; i++) assert.equal((await login('binh', 'sai-mat-khau')).status, 401);
  assert.equal((await login('BINH', PASSWORD)).status, 429, 'tên đăng nhập bị khoá tạm, kể cả khi nhập đúng');
  assert.equal((await login('admin', adminPassword())).status, 200, 'người khác cùng IP vẫn đăng nhập được');
});

test('đổi mật khẩu: nhập sai mật khẩu hiện tại nhiều lần thì bị chặn', async () => {
  await post('/api/admin/users', { username: 'chi', name: 'Chi', password: PASSWORD, role: 'user', departments: [] }, admin);
  const chi = (await login('chi', PASSWORD)).auth;
  for (let i = 0; i < 3; i++) assert.equal((await post('/api/account/password', { current: 'sai', next: 'mat-khau-moi-456' }, chi)).statusCode, 400);
  assert.equal((await post('/api/account/password', { current: PASSWORD, next: 'mat-khau-moi-456' }, chi)).statusCode, 429);
});
