// Kiểm thử tài khoản, vai trò, phân vùng dữ liệu theo phòng ban và API key.
// Fastify inject() giả lập yêu cầu đến từ 127.0.0.1, nên bài test này cũng xác nhận
// rằng truy cập từ localhost KHÔNG tự động có quyền gì.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatbot-rag-perm-'));
const docsDir = path.join(dataDir, 'docs');
process.env.DATA_DIR = dataDir;
process.env.DOCS_DIR = docsDir;
process.env.WA_ENABLED = 'false';
process.env.IMAGE_OCR = 'false';
process.env.LOGIN_PER_10_MIN = '1000';
delete process.env.ADMIN_CODE; // để server tự sinh mật khẩu quản trị vào tệp
process.env.EMBEDDING_DIM = '256';

const { setEmbedder } = await import('../src/embeddings.ts');
const { tokenize } = await import('../src/text.ts');
// Embedding "túi từ": đủ để kiểm tra việc lọc theo phòng ban mà không cần tải model.
setEmbedder({
  id: 'fake:bow-256',
  async embed(texts) {
    return texts.map((text) => {
      const vec = new Float32Array(256);
      for (const token of tokenize(text)) {
        let h = 0;
        for (const ch of token) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
        vec[h % 256]! += 1;
      }
      const norm = Math.hypot(...vec) || 1;
      return vec.map((v) => v / norm);
    });
  },
});

const { buildServer } = await import('../src/server.ts');
const accounts = await import('../src/accounts.ts');
const store = await import('../src/store.ts');
const { prepare } = await import('../src/rag.ts');
const { db } = await import('../src/db.ts');
const app = await buildServer();

type Cookies = Record<string, string>;
type Auth = { cookies?: Cookies; headers?: Record<string, string> };
const json = (res: { payload: string }) => JSON.parse(res.payload);
const get = (url: string, auth: Auth = {}) => app.inject({ method: 'GET', url, ...auth });
const post = (url: string, payload: object, auth: Auth = {}) => app.inject({ method: 'POST', url, payload, ...auth });
const patch = (url: string, payload: object, auth: Auth = {}) => app.inject({ method: 'PATCH', url, payload, ...auth });
const del = (url: string, auth: Auth = {}) => app.inject({ method: 'DELETE', url, ...auth });

async function login(username: string, password: string): Promise<{ status: number; auth: Auth }> {
  const res = await post('/api/login', { username, password });
  const cookie = res.cookies.find((c) => c.name === 'sid');
  return { status: res.statusCode, auth: cookie ? { cookies: { sid: cookie.value } } : {} };
}

async function upload(url: string, fileName: string, content: string, auth: Auth) {
  const form = new FormData();
  form.append('file', new Blob([content], { type: 'text/markdown' }), fileName);
  const encoded = new Response(form);
  return app.inject({
    method: 'POST',
    url,
    payload: Buffer.from(await encoded.arrayBuffer()),
    headers: { ...auth.headers, 'content-type': encoded.headers.get('content-type')! },
    cookies: auth.cookies,
  });
}

const titles = (res: { payload: string }) => (json(res) as { title: string }[]).map((s) => s.title).sort();
const adminPassword = () => fs.readFileSync(accounts.adminPasswordFile, 'utf8').trim();

const PASSWORD = 'mat-khau-thu-123';
let admin: Auth;
let nhanSu: number; // phòng Nhân sự
let keToan: number; // phòng Kế toán
let userNS: Auth; // nhân viên phòng Nhân sự
let managerNS: Auth; // quản lý phòng Nhân sự
let userNSId: number;

before(async () => {
  admin = (await login('admin', adminPassword())).auth;
  // Khách mặc định bị tắt; các bài dưới đây kiểm tra quyền của khách nên bật lên trước.
  assert.equal(await accounts.guestAccessEnabled(), false, 'CSDL mới: khách phải bị tắt theo mặc định');
  await post('/api/admin/settings', { guestAccess: true }, admin);
  nhanSu =json(await post('/api/admin/departments', { name: 'Nhân sự' }, admin)).id;
  keToan = json(await post('/api/admin/departments', { name: 'Kế toán' }, admin)).id;

  const base = { kind: 'announcement' as const, extracted: '', ts: 1000 };
  await store.saveSource({ ...base, id: 'wa:chung', title: 'Lịch nghỉ lễ', body: 'Toàn công ty nghỉ lễ ngày 2 tháng 9', departmentId: null }, []);
  await store.saveSource({ ...base, id: 'wa:ns', title: 'Bảng lương thưởng', body: 'Bảng lương thưởng quý 4 của phòng nhân sự', departmentId: nhanSu }, [
    { kind: 'link', url: 'https://forms.gle/luong-ns', title: 'Form xác nhận lương', isForm: true },
  ]);
  await store.saveSource({ ...base, id: 'wa:kt', title: 'Quyết toán thuế', body: 'Hồ sơ quyết toán thuế và bảng lương thưởng kế toán', departmentId: keToan }, []);
  await store.embedPending();

  userNSId = json(await post('/api/admin/users', { username: 'lan.ns', name: 'Lan', password: PASSWORD, role: 'user', departments: [nhanSu] }, admin)).id;
  await post('/api/admin/users', { username: 'minh.ql', name: 'Minh', password: PASSWORD, role: 'manager', departments: [nhanSu] }, admin);
  userNS = (await login('lan.ns', PASSWORD)).auth;
  managerNS = (await login('minh.ql', PASSWORD)).auth;
});

after(async () => {
  await app.close();
  await store.closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('tài khoản quản trị đầu tiên: mật khẩu tự sinh nằm trong tệp chỉ chủ máy đọc được', async () => {
  assert.ok(adminPassword().length >= 16);
  assert.equal(fs.statSync(accounts.adminPasswordFile).mode & 0o077, 0);
  assert.equal((await login('admin', 'sai-mat-khau')).status, 401);
  assert.equal((await login('khong-ton-tai', adminPassword())).status, 401);
  const session = json(await get('/api/session', admin));
  assert.equal(session.user.role, 'admin');
  assert.equal(session.departments.length, 2);
});

test('khách chỉ thấy dữ liệu chung và không có quyền quản lý nào', async () => {
  const session = json(await get('/api/session'));
  assert.deepEqual({ user: session.user, canRead: session.canRead, departments: session.departments }, { user: null, canRead: true, departments: [] });
  assert.deepEqual(titles(await get('/api/announcements')), ['Lịch nghỉ lễ']);
  assert.deepEqual(json(await get('/api/resources')), []);
  const found = json(await get('/api/v1/search?q=' + encodeURIComponent('bảng lương thưởng'))) as { sourceId: string }[];
  assert.ok(found.every((h) => h.sourceId === 'wa:chung'), 'tìm kiếm của khách không được trả về dữ liệu phòng ban');
  assert.equal((await post('/api/reports', { sourceId: 'wa:ns', description: 'link bị hỏng rồi' })).statusCode, 400);

  for (const url of ['/api/admin/status', '/api/admin/users', '/api/admin/departments', '/api/admin/api-keys', '/api/reports']) {
    assert.equal((await get(url)).statusCode, 401, url);
  }
  assert.equal((await post('/api/admin/users', { username: 'hacker', password: PASSWORD, role: 'admin' })).statusCode, 401);
  assert.equal((await upload('/api/documents', 'a.md', 'nội dung', {})).statusCode, 401);
  assert.equal((await del('/api/documents/doc:a.md')).statusCode, 401);
});

test('tắt quyền khách thì chưa đăng nhập không xem được gì', async () => {
  assert.deepEqual(json(await post('/api/admin/settings', { guestAccess: false }, admin)), { guestAccess: false });
  assert.equal(json(await get('/api/session')).canRead, false);
  for (const url of ['/api/announcements', '/api/documents', '/api/resources', '/api/v1/search?q=abc']) {
    assert.equal((await get(url)).statusCode, 401, url);
  }
  assert.equal((await post('/api/chat', { message: 'xin chào' })).statusCode, 401);
  assert.equal((await get('/api/announcements', userNS)).statusCode, 200, 'người đã đăng nhập vẫn dùng bình thường');
  await post('/api/admin/settings', { guestAccess: true }, admin);
});

test('nhân viên thấy dữ liệu chung và phòng ban mình, không thấy phòng ban khác', async () => {
  assert.deepEqual(titles(await get('/api/announcements', userNS)), ['Bảng lương thưởng', 'Lịch nghỉ lễ']);
  assert.equal(json(await get('/api/resources', userNS)).length, 1);
  assert.deepEqual(json(await get('/api/session', userNS)).departments, [{ id: nhanSu, name: 'Nhân sự' }]);

  const found = json(await get('/api/v1/search?q=' + encodeURIComponent('bảng lương thưởng'), userNS)) as { sourceId: string }[];
  assert.ok(found.some((h) => h.sourceId === 'wa:ns'));
  assert.ok(found.every((h) => h.sourceId !== 'wa:kt'), 'không được lẫn dữ liệu phòng Kế toán');

  // Ngữ cảnh đưa cho mô hình AI cũng chỉ gồm nguồn trong phạm vi của người hỏi.
  const forUser = await prepare('bảng lương thưởng và quyết toán thuế', [], 'all', [nhanSu]);
  assert.ok(forUser.sources.every((s) => s.id !== 'wa:kt'));
  assert.ok(!String(forUser.messages[0]!.content).includes('quyết toán thuế'));
  const forGuest = await prepare('bảng lương thưởng và quyết toán thuế', [], 'all', []);
  assert.deepEqual(forGuest.sources.map((s) => s.id), ['wa:chung']);

  assert.equal((await post('/api/reports', { sourceId: 'wa:kt', description: 'thử báo lỗi nguồn không thấy' }, userNS)).statusCode, 400);
});

test('nhân viên không chỉnh sửa được gì', async () => {
  for (const url of ['/api/admin/status', '/api/admin/users', '/api/admin/departments', '/api/admin/api-keys', '/api/reports']) {
    assert.equal((await get(url, userNS)).statusCode, 403, url);
  }
  assert.equal((await post('/api/admin/users', { username: 'ban.toi', password: PASSWORD, role: 'admin' }, userNS)).statusCode, 403);
  assert.equal((await patch(`/api/admin/users/${userNSId}`, { role: 'admin' }, userNS)).statusCode, 403, 'không tự nâng quyền được');
  assert.equal((await post('/api/admin/sources/wa:kt/department', { departmentId: nhanSu }, userNS)).statusCode, 403);
  assert.equal((await post('/api/admin/settings', { guestAccess: false }, userNS)).statusCode, 403);
  assert.equal((await upload(`/api/documents?department=${nhanSu}`, 'a.md', 'nội dung', userNS)).statusCode, 403);
});

test('quản lý phòng ban chỉ thêm/xoá tài liệu và xem báo lỗi của phòng ban mình', async () => {
  const ok = await upload(`/api/documents?department=${nhanSu}`, 'Quy trinh tuyen dung.md', '# Quy trình tuyển dụng\nPhỏng vấn hai vòng.', managerNS);
  assert.equal(ok.statusCode, 200, ok.payload);
  assert.ok(fs.existsSync(path.join(docsDir, 'nhan-su', 'Quy trinh tuyen dung.md')), 'tệp nằm trong thư mục của phòng ban');
  assert.equal((await store.getSource('doc:nhan-su/Quy trinh tuyen dung.md'))?.department_id, nhanSu);

  assert.equal((await upload(`/api/documents?department=${keToan}`, 'b.md', 'nội dung', managerNS)).statusCode, 403, 'phòng ban khác');
  assert.equal((await upload('/api/documents', 'c.md', 'nội dung', managerNS)).statusCode, 403, 'dữ liệu chung');

  // Quản trị viên thêm một tài liệu chung và một tài liệu Kế toán.
  assert.equal((await upload('/api/documents', 'Noi quy chung.md', '# Nội quy\nĐi làm đúng giờ.', admin)).statusCode, 200);
  assert.equal((await upload(`/api/documents?department=${keToan}`, 'So cai.md', '# Sổ cái\nSố liệu kế toán.', admin)).statusCode, 200);

  assert.deepEqual(titles(await get('/api/documents', managerNS)), ['Noi quy chung', 'Quy trinh tuyen dung']);
  assert.deepEqual(titles(await get('/api/documents')), ['Noi quy chung'], 'khách chỉ thấy tài liệu chung');
  assert.equal((await get('/api/files/' + encodeURIComponent('doc:ke-toan/So cai.md'), managerNS)).statusCode, 404, 'không tải được tệp phòng khác');
  assert.equal((await get('/api/files/' + encodeURIComponent('doc:ke-toan/So cai.md'), admin)).statusCode, 200);

  assert.equal((await del('/api/documents/' + encodeURIComponent('doc:Noi quy chung.md'), managerNS)).statusCode, 403, 'không xoá được tài liệu chung');
  assert.equal((await del('/api/documents/' + encodeURIComponent('doc:ke-toan/So cai.md'), managerNS)).statusCode, 404, 'không thấy tài liệu phòng khác');
  assert.equal((await del('/api/documents/' + encodeURIComponent('doc:nhan-su/Quy trinh tuyen dung.md'), managerNS)).statusCode, 200);
  assert.equal(await store.getSource('doc:nhan-su/Quy trinh tuyen dung.md'), undefined);

  // Báo lỗi: quản lý chỉ thấy của phòng mình, quản trị viên thấy tất cả.
  assert.equal((await post('/api/reports', { sourceId: 'wa:ns', description: 'form lương không mở được' }, userNS)).statusCode, 200);
  assert.equal((await post('/api/reports', { sourceId: 'wa:kt', description: 'thiếu tệp đính kèm' }, admin)).statusCode, 200);
  const mine = json(await get('/api/reports', managerNS)) as { sourceTitle: string; reporter: string }[];
  assert.deepEqual(mine.map((r) => r.sourceTitle), ['Bảng lương thưởng']);
  assert.equal(mine[0]!.reporter, 'Lan', 'người báo lấy theo tài khoản đăng nhập');
  assert.equal(json(await get('/api/reports', admin)).length, 2);
});

test('quản trị viên chuyển dữ liệu giữa các phân vùng', async () => {
  assert.equal(titles(await get('/api/announcements', admin)).length, 3);
  // Thông báo: chỉ đổi phòng ban.
  assert.equal((await post('/api/admin/sources/wa:kt/department', { departmentId: nhanSu }, admin)).statusCode, 200);
  assert.ok(titles(await get('/api/announcements', userNS)).includes('Quyết toán thuế'));
  await post('/api/admin/sources/wa:kt/department', { departmentId: keToan }, admin);
  assert.ok(!titles(await get('/api/announcements', userNS)).includes('Quyết toán thuế'));

  // Tài liệu: tệp được chuyển sang thư mục của phòng ban mới.
  const moved = await post('/api/admin/sources/' + encodeURIComponent('doc:Noi quy chung.md') + '/department', { departmentId: keToan }, admin);
  assert.equal(moved.statusCode, 200, moved.payload);
  assert.ok(fs.existsSync(path.join(docsDir, 'ke-toan', 'Noi quy chung.md')));
  assert.deepEqual(titles(await get('/api/documents')), [], 'khách không còn thấy tài liệu đã chuyển vào phòng ban');
  assert.equal((await post('/api/admin/sources/wa:chung/department', { departmentId: 9999 }, admin)).statusCode, 400);

  // Không xoá được phòng ban còn dữ liệu, tránh làm tài liệu riêng thành công khai.
  const refused = await del(`/api/admin/departments/${keToan}`, admin);
  assert.equal(refused.statusCode, 400);
  assert.match(json(refused).error, /còn \d+ thông báo\/tài liệu/);
  assert.equal((await post('/api/admin/departments', { name: 'nhân sự' }, admin)).statusCode, 400, 'trùng tên');
});

test('API key hành động đúng quyền của tài khoản sở hữu', async () => {
  const created = json(await post('/api/admin/api-keys', { userId: userNSId, name: 'Tích hợp cổng nội bộ' }, admin));
  assert.match(created.key, /^crk_/);
  const bearer: Auth = { headers: { authorization: `Bearer ${created.key}` } };

  assert.equal(json(await get('/api/v1/me', bearer)).user.username, 'lan.ns');
  assert.deepEqual(titles(await get('/api/v1/announcements', bearer)), ['Bảng lương thưởng', 'Lịch nghỉ lễ']);
  assert.equal((await get('/api/admin/users', bearer)).statusCode, 403);

  const listed = json(await get('/api/admin/api-keys', admin)) as { id: number; prefix: string }[];
  assert.equal(listed.length, 1);
  assert.ok(!JSON.stringify(listed).includes(created.key), 'danh sách không bao giờ chứa khoá đầy đủ');
  assert.ok(!JSON.stringify(await db.all('SELECT * FROM api_keys')).includes(created.key), 'CSDL chỉ lưu bản băm');

  // Khoá sai bị từ chối hẳn, không được hạ xuống quyền khách dù khách đang được phép xem.
  assert.equal((await get('/api/v1/announcements', { headers: { authorization: 'Bearer crk_khong-ton-tai' } })).statusCode, 401);

  assert.equal((await del(`/api/admin/api-keys/${created.id}`, admin)).statusCode, 200);
  assert.equal((await get('/api/v1/announcements', bearer)).statusCode, 401, 'khoá đã thu hồi');
});

test('quản lý tài khoản: khoá, đổi mật khẩu, bảo vệ quản trị viên cuối cùng', async () => {
  assert.equal((await post('/api/admin/users', { username: 'ngan', password: '123', role: 'user' }, admin)).statusCode, 400, 'mật khẩu quá ngắn');
  assert.equal((await post('/api/admin/users', { username: 'LAN.NS', password: PASSWORD, role: 'user' }, admin)).statusCode, 400, 'trùng tên đăng nhập');
  assert.equal((await post('/api/admin/users', { username: 'x', password: PASSWORD, role: 'sep' }, admin)).statusCode, 400, 'vai trò lạ');
  assert.ok(!JSON.stringify(json(await get('/api/admin/users', admin))).includes('scrypt'), 'không trả về bản băm mật khẩu');

  // Người dùng tự đổi mật khẩu.
  assert.equal((await post('/api/account/password', { current: 'sai', next: 'mat-khau-moi-456' }, userNS)).statusCode, 400);
  assert.equal((await post('/api/account/password', { current: PASSWORD, next: 'mat-khau-moi-456' }, userNS)).statusCode, 200);
  assert.equal((await login('lan.ns', PASSWORD)).status, 401);
  assert.equal((await login('lan.ns', 'mat-khau-moi-456')).status, 200);

  // Khoá tài khoản: phiên đang mở mất hiệu lực ngay, đăng nhập lại cũng không được.
  assert.equal((await patch(`/api/admin/users/${userNSId}`, { active: false }, admin)).statusCode, 200);
  assert.deepEqual(titles(await get('/api/announcements', userNS)), ['Lịch nghỉ lễ'], 'phiên cũ chỉ còn quyền khách');
  assert.equal(json(await get('/api/session', userNS)).user, null);
  assert.equal((await login('lan.ns', 'mat-khau-moi-456')).status, 401);

  // Đổi phòng ban có hiệu lực ngay với phiên đang mở.
  const managerId = (json(await get('/api/admin/users', admin)) as { id: number; username: string }[]).find((u) => u.username === 'minh.ql')!.id;
  await patch(`/api/admin/users/${managerId}`, { departments: [keToan] }, admin);
  assert.ok(titles(await get('/api/announcements', managerNS)).includes('Quyết toán thuế'));
  assert.ok(!titles(await get('/api/announcements', managerNS)).includes('Bảng lương thưởng'));

  // Luôn phải còn một quản trị viên.
  const adminId = json(await get('/api/session', admin)).user.id;
  assert.equal((await patch(`/api/admin/users/${adminId}`, { role: 'user' }, admin)).statusCode, 400);
  assert.equal((await patch(`/api/admin/users/${adminId}`, { active: false }, admin)).statusCode, 400);
  assert.equal((await del(`/api/admin/users/${adminId}`, admin)).statusCode, 400);

  assert.equal((await del(`/api/admin/users/${managerId}`, admin)).statusCode, 200);
  assert.equal(json(await get('/api/session', managerNS)).user, null, 'xoá tài khoản thì phiên cũng mất');
});

test('phiên đăng nhập lưu trong CSDL vẫn còn hiệu lực qua lần dựng server mới', async () => {
  const secondApp = await buildServer();
  try {
    const res = await secondApp.inject({ method: 'GET', url: '/api/session', cookies: admin.cookies });
    assert.equal(res.statusCode, 200);
    assert.equal(json(res).user?.username, 'admin');
  } finally {
    await secondApp.close();
  }
});

test('chuyển phòng ban tài liệu giữ nguyên vector, báo lỗi và trả về id mới', async () => {
  await post('/api/admin/users', { username: 'ha.ns', name: 'Hà', password: PASSWORD, role: 'user', departments: [nhanSu] }, admin);
  const haNS = (await login('ha.ns', PASSWORD)).auth;

  // Đưa tài liệu Kế toán "Noi quy chung.md" đã có từ bài test trước về phòng Nhân sự rồi về lại dữ liệu chung.
  const idKeToan = 'doc:ke-toan/Noi quy chung.md';
  await store.embedPending();
  assert.equal((await store.stats()).pendingEmbeddings, 0);

  const rep = await post('/api/reports', { sourceId: idKeToan, description: 'Tài liệu bị mờ trang 2' }, admin);
  assert.equal(rep.statusCode, 200);

  const moved1 = await post(`/api/admin/sources/${encodeURIComponent(idKeToan)}/department`, { departmentId: nhanSu }, admin);
  assert.equal(moved1.statusCode, 200, moved1.payload);
  const body1 = json(moved1) as { ok: boolean; id: string; departmentId: number | null };
  assert.equal(body1.id, 'doc:nhan-su/Noi quy chung.md');
  assert.equal((await store.stats()).pendingEmbeddings, 0, 'không phải embed lại khi chuyển phòng ban');

  const foundNS = json(await get('/api/v1/search?q=' + encodeURIComponent('Đi làm đúng giờ'), haNS)) as { sourceId: string }[];
  assert.ok(foundNS.some((h) => h.sourceId === body1.id));
  const foundGuest = json(await get('/api/v1/search?q=' + encodeURIComponent('Đi làm đúng giờ'))) as { sourceId: string }[];
  assert.ok(foundGuest.every((h) => h.sourceId !== body1.id));

  const reports = json(await get('/api/reports', admin)) as { sourceTitle: string; departmentId: number | null }[];
  assert.ok(reports.some((r) => r.sourceTitle === 'Noi quy chung' && r.departmentId === nhanSu), 'báo lỗi vẫn gắn với nguồn mới');

  // Chuyển tiếp lần 2 bằng id mới trả về.
  const moved2 = await post(`/api/admin/sources/${encodeURIComponent(body1.id)}/department`, { departmentId: null }, admin);
  assert.equal(moved2.statusCode, 200, moved2.payload);
  assert.equal(json(moved2).id, 'doc:Noi quy chung.md');
});

test('từ chối symlink trỏ ra ngoài thư mục tài liệu', async () => {
  const outsideFile = path.join(os.tmpdir(), `outside-secret-${Date.now()}.txt`);
  const linkPath = path.join(docsDir, 'secret-link.txt');
  fs.writeFileSync(outsideFile, 'bí mật ngoài thư mục');
  fs.symlinkSync(outsideFile, linkPath);
  try {
    await store.saveSource(
      {
        id: 'doc:secret-link.txt',
        kind: 'document',
        title: 'secret-link',
        body: '',
        extracted: 'bí mật ngoài thư mục',
        ts: 1000,
        filePath: linkPath,
        fileName: 'secret-link.txt',
        fileMime: 'text/plain',
      },
      [],
    );
    const res = await get('/api/files/' + encodeURIComponent('doc:secret-link.txt'), admin);
    assert.equal(res.statusCode, 404);
  } finally {
    await store.removeSource('doc:secret-link.txt');
    fs.rmSync(linkPath, { force: true });
    fs.rmSync(outsideFile, { force: true });
  }
});
