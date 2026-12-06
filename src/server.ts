import fs from 'node:fs';
import path from 'node:path';
import fastifyCookie from '@fastify/cookie';
import fastifyMultipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import QRCode from 'qrcode';
import {
  AccountError,
  SESSION_TTL_SECONDS,
  authenticateApiKey,
  canManageDepartment,
  changeOwnPassword,
  createApiKey,
  createDepartment,
  createSession,
  createUser,
  deleteDepartment,
  deleteSession,
  deleteUser,
  departmentDir,
  dropUserSessions,
  ensureBootstrapAdmin,
  getDepartment,
  failureCounter,
  getSessionUser,
  guestAccessEnabled,
  importUsersCsv,
  listApiKeys,
  listDepartmentNames,
  listDepartments,
  listUsers,
  renameDepartment,
  revokeApiKey,
  setGuestAccess,
  setWhatsappDepartment,
  updateUser,
  verifyLogin,
  visibilityFor,
  whatsappDepartmentId,
  type User,
} from './accounts.ts';
import { LlmBusyError, llmSlots } from './ai.ts';
import { audit, listAudit } from './audit.ts';
import { config } from './config.ts';
import { RESCAN_REQUEST_KEY, documentId, isSupportedDocument, scanDocs, type ScanResult } from './ingest.ts';
import { answer, toSourceView, type ChatTurn } from './rag.ts';
import { submitReport } from './reports.ts';
import {
  canSee,
  getResources,
  kvSet,
  getSource,
  getSources,
  listReports,
  listResources,
  listSourcePreviews,
  moveDocumentSource,
  pingDb,
  removeSource,
  search,
  setSourceDepartment,
  stats,
  type Scope,
  type Visibility,
} from './store.ts';
import { formatDateTime, safeFileName } from './text.ts';
import { getTargetGroup, readSharedWaState, readTargetGroup, setTargetGroup, waState } from './whatsapp.ts';

/** Kết quả tạo tài khoản quản trị đầu tiên ở lần buildServer() gần nhất (index.ts in ra hướng dẫn). */
export let bootstrap: { created: boolean; passwordSource: 'env' | 'file' | null } = { created: false, passwordSource: null };

/**
 * Quét lại thư mục tài liệu. Tiến trình web không tự nạp/embed (ROLE=web): ghi yêu cầu để worker làm ở lượt
 * kế tiếp (tối đa vài giây), trả về ngay.
 */
async function rescan(allowMassRemoval: boolean): Promise<ScanResult & { queued?: boolean }> {
  if (config.role === 'web') {
    await kvSet(RESCAN_REQUEST_KEY, allowMassRemoval ? 'prune' : 'scan');
    return { added: 0, removed: 0, total: 0, keptMissing: 0, queued: true };
  }
  return scanDocs({ allowMassRemoval });
}

// ── Phiên đăng nhập và danh tính ─────────────────────────────────────

function cookieOptions(req: FastifyRequest) {
  return {
    httpOnly: true,
    sameSite: 'lax' as const,
    path: '/',
    secure: config.web.cookieSecure ?? req.protocol === 'https',
  };
}

/** Người đang gọi: tài khoản (qua phiên web hoặc API key) hoặc khách. */
interface Viewer {
  user: User | null;
  via: 'session' | 'api-key' | 'guest';
  /** API key sai hoặc đã thu hồi: từ chối luôn, không hạ xuống quyền khách. */
  invalidKey: boolean;
  visibility: Visibility;
}

async function viewerOf(req: FastifyRequest): Promise<Viewer> {
  const header = req.headers.authorization;
  if (header) {
    const key = /^Bearer\s+(\S+)$/i.exec(header)?.[1] ?? '';
    const found = await authenticateApiKey(key);
    return { user: found?.user ?? null, via: 'api-key', invalidKey: !found, visibility: visibilityFor(found?.user ?? null) };
  }
  const sid = req.cookies.sid;
  if (sid) {
    // Đọc lại tài khoản ở mỗi yêu cầu: khoá tài khoản hay đổi vai trò có hiệu lực ngay.
    const user = await getSessionUser(sid);
    if (user) return { user, via: 'session', invalidKey: false, visibility: visibilityFor(user) };
  }
  return { user: null, via: 'guest', invalidKey: false, visibility: [] };
}

const canRead = async (viewer: Viewer) => !viewer.invalidKey && (viewer.user !== null || (await guestAccessEnabled()));

/** Trả về người gọi nếu được đọc dữ liệu; nếu không thì đã gửi lỗi 401. */
async function requireRead(req: FastifyRequest, reply: FastifyReply): Promise<Viewer | null> {
  const viewer = await viewerOf(req);
  if (await canRead(viewer)) return viewer;
  reply.code(401).send({ error: viewer.invalidKey ? 'API key không hợp lệ hoặc đã bị thu hồi' : 'Cần đăng nhập' });
  return null;
}

/** Yêu cầu một tài khoản có vai trò nằm trong danh sách: 401 nếu chưa đăng nhập, 403 nếu không đủ quyền. */
async function requireRole(req: FastifyRequest, reply: FastifyReply, roles: User['role'][]): Promise<(Viewer & { user: User }) | null> {
  const viewer = await viewerOf(req);
  if (!viewer.user) {
    reply.code(401).send({ error: viewer.invalidKey ? 'API key không hợp lệ hoặc đã bị thu hồi' : 'Cần đăng nhập' });
    return null;
  }
  if (!roles.includes(viewer.user.role)) {
    reply.code(403).send({ error: 'Tài khoản của bạn không có quyền thực hiện việc này' });
    return null;
  }
  return viewer as Viewer & { user: User };
}

const requireAdmin = (req: FastifyRequest, reply: FastifyReply) => requireRole(req, reply, ['admin']);

function publicUser(user: User) {
  return {
    id: user.id,
    username: user.username,
    name: user.display_name,
    role: user.role,
    active: user.active,
    departments: user.departments,
  };
}

/**
 * Giới hạn tần suất đơn giản (trong RAM của từng tiến trình web), tự dọn mục hết hạn định kỳ. Chạy N tiến trình
 * web thì trần thực tế là N lần (chấp nhận được cho chống lạm dụng); riêng đăng nhập sai đếm chung trong CSDL.
 */
function rateLimiter(max: number, windowMs: number) {
  const hits = new Map<string, number[]>();
  let lastSweep = Date.now();
  return (key: string): boolean => {
    const now = Date.now();
    if (now - lastSweep >= windowMs) {
      lastSweep = now;
      for (const [k, times] of hits) {
        const alive = times.filter((t) => now - t < windowMs);
        if (alive.length === 0) hits.delete(k);
        else hits.set(k, alive);
      }
    }
    const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
    if (recent.length >= max) {
      hits.set(key, recent);
      return false;
    }
    recent.push(now);
    hits.set(key, recent);
    return true;
  };
}
const chatLimit = rateLimiter(config.chatPerMinute, 60_000);
/** Tìm kiếm không gọi LLM nhưng vẫn tốn CPU (quét vector + FTS) trên luồng chính, nên cũng phải có trần. */
const searchLimit = rateLimiter(config.chatPerMinute * 3, 60_000);
const reportLimit = rateLimiter(5, 10 * 60_000);
/** Sai quá `loginPer10Min` lần cho một tên đăng nhập, hoặc gấp 10 lần thế từ một IP, thì phải đợi. */
const loginFailsByUser = failureCounter('user', config.loginPer10Min, 10 * 60);
const loginFailsByIp = failureCounter('ip', config.loginPer10Min * 10, 10 * 60);
const limitKey = (req: FastifyRequest, viewer: Viewer) => (viewer.user ? `u${viewer.user.id}` : `ip${req.ip}`);

function parseScope(value: unknown): Scope {
  return value === 'announcement' || value === 'document' ? value : 'all';
}

function parseHistory(value: unknown): ChatTurn[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((t): t is ChatTurn => (t?.role === 'user' || t?.role === 'assistant') && typeof t?.content === 'string')
    .slice(-8)
    .map((t) => ({ role: t.role, content: t.content.slice(0, 4000) }));
}

/** null/'' = dữ liệu chung. Ném lỗi nếu phòng ban không tồn tại. */
async function parseDepartmentId(value: unknown): Promise<number | null> {
  if (value === null || value === undefined || value === '' || value === 'common') return null;
  const id = Number(value);
  if (!Number.isInteger(id) || !(await getDepartment(id))) throw new AccountError('Phòng ban không tồn tại');
  return id;
}

/** Loại tệp được mở thẳng trong trình duyệt (không chạy được script); còn lại luôn tải về. */
const INLINE_MIME = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'application/pdf']);

/** Kiểm tra đường dẫn thật (giải quyết symlink) phải nằm trong một trong các thư mục cho phép. */
function resolveWithin(filePath: string, ...allowedDirs: string[]): string | null {
  try {
    const target = fs.realpathSync(filePath);
    for (const dir of allowedDirs) {
      if (!fs.existsSync(dir)) continue;
      const root = fs.realpathSync(dir);
      if (target === root || target.startsWith(root + path.sep)) return target;
    }
    return null;
  } catch {
    return null;
  }
}

export async function buildServer() {
  const app = Fastify({
    logger: config.logLevel ? { level: config.logLevel } : false,
    bodyLimit: 1024 * 1024,
    trustProxy: config.trustProxy,
  });
  await app.register(fastifyCookie);
  await app.register(fastifyMultipart, { limits: { fileSize: 30 * 1024 * 1024, files: 10 } });
  await app.register(fastifyStatic, { root: config.publicDir, index: 'index.html' });
  // Nhập tài khoản: cho phép gửi thẳng nội dung tệp CSV.
  app.addContentTypeParser(['text/csv', 'text/plain'], { parseAs: 'string', bodyLimit: 5 * 1024 * 1024 }, (_req, body, done) => done(null, body));
  bootstrap = await ensureBootstrapAdmin();

  // Lỗi nghiệp vụ (tên trùng, mật khẩu ngắn…) trả 400 kèm lời giải thích; lỗi khác không lộ chi tiết.
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof AccountError) return reply.code(400).send({ error: err.message });
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) return reply.code(status).send({ error: (err as Error).message });
    console.error('[server] lỗi:', err);
    return reply.code(500).send({ error: 'Lỗi máy chủ' });
  });

  /** Đăng ký cùng một xử lý ở cả /api/... (web) và /api/v1/... (tích hợp bằng API key). */
  type Handler = (req: FastifyRequest, reply: FastifyReply) => unknown;
  const both = (method: 'GET' | 'POST' | 'DELETE', route: string, handler: Handler) => {
    app.route({ method, url: `/api${route}`, handler });
    app.route({ method, url: `/api/v1${route}`, handler });
  };

  /** Cho load balancer / giám sát: không cần đăng nhập, không lộ số liệu, chỉ báo CSDL còn đọc được. */
  app.get('/healthz', async (_req, reply) => {
    try {
      await pingDb();
      return { ok: true };
    } catch {
      return reply.code(503).send({ ok: false });
    }
  });

  // ── Phiên đăng nhập ────────────────────────────────────────────────
  const sessionInfo = async (viewer: Viewer) => ({
    user: viewer.user ? publicUser(viewer.user) : null,
    canRead: await canRead(viewer),
    guestAccess: await guestAccessEnabled(),
    // Tên các phòng ban người này được thấy, để giao diện gắn nhãn cho dữ liệu.
    departments: (await listDepartmentNames())
      .filter((d) => viewer.visibility === 'all' || viewer.visibility.includes(d.id))
      .map((d) => ({ id: d.id, name: d.name })),
  });

  app.get('/api/session', async (req) => sessionInfo(await viewerOf(req)));
  app.get('/api/v1/me', async (req, reply) => {
    const viewer = await requireRead(req, reply);
    if (!viewer) return;
    return sessionInfo(viewer);
  });

  app.post('/api/login', async (req, reply) => {
    const body = (req.body ?? {}) as { username?: unknown; password?: unknown };
    const username = String(body.username ?? '');
    const userKey = username.trim().toLowerCase().slice(0, 100);
    const ipKey = req.ip;
    if ((await loginFailsByUser.blocked(userKey)) || (await loginFailsByIp.blocked(ipKey))) {
      return reply.code(429).send({ error: 'Thử quá nhiều lần, vui lòng đợi ít phút' });
    }
    const user = await verifyLogin(username, String(body.password ?? ''));
    if (!user) {
      await loginFailsByUser.fail(userKey);
      await loginFailsByIp.fail(ipKey);
      return reply.code(401).send({ error: 'Tên đăng nhập hoặc mật khẩu không đúng' });
    }
    await loginFailsByUser.reset(userKey);
    const sid = await createSession(user.id);
    reply.setCookie('sid', sid, { ...cookieOptions(req), maxAge: SESSION_TTL_SECONDS });
    return sessionInfo({ user, via: 'session', invalidKey: false, visibility: visibilityFor(user) });
  });

  app.post('/api/logout', async (req, reply) => {
    if (req.cookies.sid) await deleteSession(req.cookies.sid);
    reply.clearCookie('sid', cookieOptions(req));
    return { ok: true };
  });

  app.post('/api/account/password', async (req, reply) => {
    const viewer = await requireRole(req, reply, ['admin', 'manager', 'user']);
    if (!viewer) return;
    if (viewer.via !== 'session') return reply.code(403).send({ error: 'Chỉ đổi mật khẩu được khi đăng nhập trên web' });
    const body = (req.body ?? {}) as { current?: unknown; next?: unknown };
    // Phiên bị chiếm không được dò mật khẩu hiện tại không giới hạn để đổi mật khẩu, giữ quyền lâu dài.
    const failKey = `pw${viewer.user.id}`;
    if (await loginFailsByUser.blocked(failKey)) return reply.code(429).send({ error: 'Thử quá nhiều lần, vui lòng đợi ít phút' });
    try {
      await changeOwnPassword(viewer.user.id, String(body.current ?? ''), String(body.next ?? ''));
    } catch (err) {
      await loginFailsByUser.fail(failKey);
      throw err;
    }
    await dropUserSessions(viewer.user.id, req.cookies.sid);
    return { ok: true };
  });

  // ── Hỏi đáp ────────────────────────────────────────────────────────
  /** Web: trả lời dạng dòng sự kiện (SSE) để hiện chữ dần. */
  app.post('/api/chat', async (req, reply) => {
    const viewer = await requireRead(req, reply);
    if (!viewer) return;
    if (!chatLimit(limitKey(req, viewer))) return reply.code(429).send({ error: 'Bạn hỏi hơi nhanh, đợi một chút nhé' });

    const body = (req.body ?? {}) as { message?: unknown; history?: unknown; scope?: unknown };
    const message = String(body.message ?? '').trim().slice(0, 2000);
    if (!message) return reply.code(400).send({ error: 'Câu hỏi trống' });
    const history = parseHistory(body.history);

    const abort = new AbortController();
    reply.hijack();
    const res = reply.raw;
    res.on('close', () => {
      if (!res.writableEnded) abort.abort();
    });
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    // Dòng chú thích giữ kết nối: proxy (Nginx mặc định 60 giây) không cắt luồng trong lúc chờ tìm kiếm/LLM.
    const keepAlive = setInterval(() => res.write(': ping\n\n'), 15_000);

    try {
      for await (const part of answer(message, history, parseScope(body.scope), abort.signal, viewer.visibility)) {
        if (part.type === 'sources') send('sources', part.sources);
        else send('delta', part.text);
      }
      send('done', {});
    } catch (err) {
      if (err instanceof LlmBusyError) {
        send('error', { error: err.message, retryAfter: err.retryAfterSeconds });
      } else if (!abort.signal.aborted) {
        console.error('[chat] lỗi:', (err as Error).message);
        send('error', { error: 'Không gọi được mô hình AI. Kiểm tra 9router/LLM đang chạy rồi thử lại.' });
      }
    } finally {
      clearInterval(keepAlive);
      res.end();
    }
  });

  /** Tích hợp: hỏi và nhận trọn câu trả lời cùng danh sách nguồn dưới dạng JSON. */
  app.post('/api/v1/ask', async (req, reply) => {
    const viewer = await requireRead(req, reply);
    if (!viewer) return;
    if (!chatLimit(limitKey(req, viewer))) return reply.code(429).send({ error: 'Vượt giới hạn số câu hỏi mỗi phút' });
    const body = (req.body ?? {}) as { question?: unknown; message?: unknown; history?: unknown; scope?: unknown };
    const question = String(body.question ?? body.message ?? '').trim().slice(0, 2000);
    if (!question) return reply.code(400).send({ error: 'Thiếu trường "question"' });

    let text = '';
    let sources: unknown[] = [];
    try {
      const signal = AbortSignal.timeout(120_000);
      for await (const part of answer(question, parseHistory(body.history), parseScope(body.scope), signal, viewer.visibility)) {
        if (part.type === 'sources') sources = part.sources;
        else text += part.text;
      }
    } catch (err) {
      if (err instanceof LlmBusyError) {
        return reply.code(503).header('Retry-After', String(err.retryAfterSeconds)).send({ error: err.message });
      }
      console.error('[ask] lỗi:', (err as Error).message);
      return reply.code(502).send({ error: 'Không gọi được mô hình AI' });
    }
    return { answer: text.trim(), sources };
  });

  /** Tích hợp: chỉ tìm các đoạn liên quan, không gọi mô hình AI. */
  app.get('/api/v1/search', async (req, reply) => {
    const viewer = await requireRead(req, reply);
    if (!viewer) return;
    if (!searchLimit(limitKey(req, viewer))) return reply.code(429).send({ error: 'Vượt giới hạn số lần tìm mỗi phút' });
    const { q = '', scope, limit = '8' } = req.query as { q?: string; scope?: string; limit?: string };
    const query = q.trim().slice(0, 500);
    if (!query) return reply.code(400).send({ error: 'Thiếu tham số "q"' });
    const hits = await search(query, {
      scope: parseScope(scope),
      limit: Math.min(Math.max(Number(limit) || 8, 1), 20),
      visibility: viewer.visibility,
    });
    const rows = await getSources([...new Set(hits.map((h) => h.sourceId))]);
    return hits.flatMap((hit) => {
      const source = rows.get(hit.sourceId);
      if (!source || source.deleted) return [];
      return [
        {
          sourceId: source.id,
          kind: source.kind,
          title: source.title,
          date: formatDateTime(source.ts),
          departmentId: source.department_id,
          content: hit.content,
          score: Number(hit.score.toFixed(5)),
        },
      ];
    });
  });

  // ── Dữ liệu để duyệt ───────────────────────────────────────────────
  both('GET', '/announcements', async (req, reply) => {
    const viewer = await requireRead(req, reply);
    if (!viewer) return;
    const { limit = '30', offset = '0' } = req.query as { limit?: string; offset?: string };
    const rows = await listSourcePreviews('announcement', Math.min(Number(limit) || 30, 100), Math.max(Number(offset) || 0, 0), viewer.visibility);
    const resources = await getResources(rows.map((r) => r.id));
    return rows.map((row, i) => ({ ...toSourceView(row, i + 1, resources.get(row.id) ?? []), body: row.body }));
  });

  both('GET', '/documents', async (req, reply) => {
    const viewer = await requireRead(req, reply);
    if (!viewer) return;
    const { limit = '500', offset = '0' } = req.query as { limit?: string; offset?: string };
    const rows = await listSourcePreviews('document', Math.min(Number(limit) || 500, 500), Math.max(Number(offset) || 0, 0), viewer.visibility);
    const resources = await getResources(rows.map((r) => r.id));
    return rows.map((row, i) => ({
      ...toSourceView(row, i + 1, resources.get(row.id) ?? []),
      canManage: canManageDepartment(viewer.user, row.department_id),
    }));
  });

  both('GET', '/resources', async (req, reply) => {
    const viewer = await requireRead(req, reply);
    if (!viewer) return;
    const { q = '', forms = '' } = req.query as { q?: string; forms?: string };
    return (await listResources({ query: q.slice(0, 200), formsOnly: forms === '1', visibility: viewer.visibility })).map((r) => ({
      id: r.id,
      sourceId: r.source_id,
      sourceKind: r.source_kind,
      sourceTitle: r.source_title,
      kind: r.kind,
      title: r.title,
      url: r.kind === 'link' ? r.url : '',
      isForm: Boolean(r.is_form),
      sender: r.sender_name,
      departmentId: r.department_id,
      date: formatDateTime(r.ts),
      reports: r.open_reports,
    }));
  });

  /** Tải tệp đính kèm của thông báo hoặc tài liệu công ty. */
  both('GET', '/files/:id', async (req, reply) => {
    const viewer = await requireRead(req, reply);
    if (!viewer) return;
    const source = await getSource((req.params as { id: string }).id);
    // Nguồn ngoài phạm vi trả về y như không tồn tại, để không lộ là có tệp đó.
    if (!source || source.deleted || !source.file_path || !canSee(source, viewer.visibility)) {
      return reply.code(404).send({ error: 'Không có tệp' });
    }
    const resolved = resolveWithin(source.file_path, config.mediaDir, config.docsDir);
    if (!resolved) return reply.code(404).send({ error: 'Không có tệp' });

    const name = source.file_name ?? path.basename(resolved);
    // Chỉ mở ngay trong trình duyệt các loại không chạy được mã. SVG, HTML… (mime lấy từ tin WhatsApp, ai trong
    // nhóm cũng gửi được) mà mở inline cùng origin là chạy được script với phiên của người xem.
    const mime = (source.file_mime ?? '').split(';')[0]!.trim().toLowerCase();
    const inline = INLINE_MIME.has(mime);
    reply
      .header('Content-Type', source.file_mime ?? 'application/octet-stream')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(name)}`);
    if (!inline) reply.header('Content-Security-Policy', "sandbox; default-src 'none'");
    return reply.send(fs.createReadStream(resolved));
  });

  // ── Báo lỗi biểu mẫu ───────────────────────────────────────────────
  both('POST', '/reports', async (req, reply) => {
    const viewer = await requireRead(req, reply);
    if (!viewer) return;
    if (!reportLimit(limitKey(req, viewer))) return reply.code(429).send({ error: 'Bạn đã gửi nhiều báo lỗi, vui lòng đợi ít phút' });
    const body = (req.body ?? {}) as { sourceId?: unknown; resourceId?: unknown; description?: unknown; reporter?: unknown };
    const description = String(body.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 500);
    if (description.length < 5) return reply.code(400).send({ error: 'Hãy mô tả lỗi cụ thể hơn một chút' });
    const source = await getSource(String(body.sourceId ?? ''));
    if (!source || !canSee(source, viewer.visibility)) return reply.code(400).send({ error: 'Không tìm thấy nguồn cần báo lỗi' });
    try {
      return await submitReport({
        sourceId: source.id,
        resourceId: Number(body.resourceId) || null,
        description,
        reporter: (viewer.user?.display_name ?? String(body.reporter ?? '').replace(/\s+/g, ' ').trim().slice(0, 80)) || null,
      });
    } catch (err) {
      return reply.code(400).send({ error: (err as Error).message });
    }
  });

  /** Quản trị viên thấy mọi báo lỗi; quản lý phòng ban thấy báo lỗi của phòng ban mình. */
  both('GET', '/reports', async (req, reply) => {
    const viewer = await requireRole(req, reply, ['admin', 'manager']);
    if (!viewer) return;
    return (await listReports(100, viewer.user.role === 'admin' ? 'all' : viewer.user.departments)).map((r) => ({
      id: r.id,
      date: formatDateTime(r.created_at),
      description: r.description,
      reporter: r.reporter,
      status: r.notify_status,
      detail: r.notify_detail,
      sourceTitle: r.source_title,
      departmentId: r.department_id,
      creator: r.sender_name,
      resourceTitle: r.resource_title,
      resourceUrl: r.resource_url && /^https?:/.test(r.resource_url) ? r.resource_url : null,
    }));
  });

  // ── Tài liệu: quản trị viên, hoặc quản lý của đúng phòng ban ───────
  both('POST', '/documents', async (req, reply) => {
    const viewer = await requireRole(req, reply, ['admin', 'manager']);
    if (!viewer) return;
    const departmentId = await parseDepartmentId((req.query as { department?: string }).department);
    if (!canManageDepartment(viewer.user, departmentId)) {
      return reply.code(403).send({ error: 'Bạn chỉ được thêm tài liệu cho phòng ban mình quản lý' });
    }
    const dir = departmentId === null ? config.docsDir : departmentDir((await getDepartment(departmentId))!);
    await fs.promises.mkdir(dir, { recursive: true });
    const saved: string[] = [];
    const rejected: string[] = [];
    for await (const part of req.files()) {
      const name = safeFileName(part.filename);
      if (!isSupportedDocument(name)) {
        rejected.push(name);
        part.file.resume();
        continue;
      }
      await fs.promises.writeFile(path.join(dir, name), await part.toBuffer());
      saved.push(name);
    }
    await audit(viewer.user, 'document.upload', departmentId, { files: saved }, req.ip);
    const result = await rescan(false);
    return { saved, rejected, ...result };
  });

  both('DELETE', '/documents/:id', async (req, reply) => {
    const viewer = await requireRole(req, reply, ['admin', 'manager']);
    if (!viewer) return;
    const source = await getSource((req.params as { id: string }).id);
    if (!source || source.kind !== 'document' || !canSee(source, viewer.visibility)) {
      return reply.code(404).send({ error: 'Không tìm thấy tài liệu' });
    }
    if (!canManageDepartment(viewer.user, source.department_id)) {
      return reply.code(403).send({ error: 'Bạn chỉ được xoá tài liệu của phòng ban mình quản lý' });
    }
    const resolved = source.file_path ? resolveWithin(source.file_path, config.docsDir) : null;
    if (resolved) await fs.promises.rm(resolved, { force: true });
    await removeSource(source.id);
    await audit(viewer.user, 'document.delete', source.id, { title: source.title, departmentId: source.department_id }, req.ip);
    return { ok: true };
  });

  // ── Quản trị ───────────────────────────────────────────────────────
  /** Trạng thái WhatsApp: của chính tiến trình này, hoặc (ROLE=web) bản do tiến trình worker ghi vào CSDL. */
  const whatsappStatus = async () => {
    const shared = config.role === 'web' ? await readSharedWaState() : null;
    const state = shared ?? { ...waState, groupJid: getTargetGroup() || (await readTargetGroup()) };
    return {
      enabled: state.enabled,
      connection: state.connection,
      me: state.me,
      qr: state.qr ? await QRCode.toDataURL(state.qr, { margin: 1, width: 260 }) : null,
      pairingCode: state.pairingCode,
      lastError: state.lastError,
      groupJid: state.groupJid,
      departmentId: await whatsappDepartmentId(),
      groups: state.groups,
      ingested: state.ingested,
      lastIngestAt: state.lastIngestAt,
      /** Thời điểm tiến trình worker cập nhật trạng thái (chỉ có khi ROLE=web). */
      updatedAt: shared?.updatedAt ?? null,
    };
  };

  app.get('/api/admin/status', async (req, reply) => {
    const viewer = await requireAdmin(req, reply);
    if (!viewer) return;
    return {
      stats: await stats(),
      llm: { baseUrl: config.llm.baseUrl, model: config.llm.model, ...llmSlots.stats },
      embedding: { provider: config.embedding.provider, model: config.embedding.model },
      role: config.role,
      guestAccess: await guestAccessEnabled(),
      whatsapp: await whatsappStatus(),
      docsDir: config.docsDir,
    };
  });

  app.post('/api/admin/settings', async (req, reply) => {
    const viewer = await requireAdmin(req, reply);
    if (!viewer) return;
    const body = (req.body ?? {}) as { guestAccess?: unknown };
    if (typeof body.guestAccess === 'boolean') {
      await setGuestAccess(body.guestAccess);
      await audit(viewer.user, 'settings.guest_access', null, { enabled: body.guestAccess }, req.ip);
    }
    return { guestAccess: await guestAccessEnabled() };
  });

  app.post('/api/admin/group', async (req, reply) => {
    const viewer = await requireAdmin(req, reply);
    if (!viewer) return;
    const body = (req.body ?? {}) as { jid?: unknown; departmentId?: unknown };
    const jid = String(body.jid ?? '');
    if (!/^[\w.-]+@g\.us$/.test(jid)) return reply.code(400).send({ error: 'JID nhóm không hợp lệ' });
    const { groups } = await whatsappStatus();
    if (groups.length > 0 && !groups.some((g) => g.jid === jid)) {
      return reply.code(400).send({ error: 'Tài khoản bot không ở trong nhóm này' });
    }
    // Đặt phòng ban trước khi chọn nhóm, để tin lịch sử được nạp vào đúng phân vùng.
    if (body.departmentId !== undefined) await setWhatsappDepartment(await parseDepartmentId(body.departmentId));
    if (jid !== (await readTargetGroup())) await setTargetGroup(jid);
    await audit(viewer.user, 'whatsapp.group', jid, { departmentId: await whatsappDepartmentId() }, req.ip);
    return { ok: true, groupJid: jid, departmentId: await whatsappDepartmentId() };
  });

  app.post('/api/admin/rescan', async (req, reply) => {
    const viewer = await requireAdmin(req, reply);
    if (!viewer) return;
    await audit(viewer.user, 'documents.rescan', null, undefined, req.ip);
    // Quản trị viên chủ động quét lại: cho phép gỡ hàng loạt tài liệu đã bị xoá khỏi thư mục.
    return rescan(true);
  });

  /** Chuyển một thông báo hoặc tài liệu sang phòng ban khác (hoặc về dữ liệu chung). */
  app.post('/api/admin/sources/:id/department', async (req, reply) => {
    const viewer = await requireAdmin(req, reply);
    if (!viewer) return;
    const source = await getSource((req.params as { id: string }).id);
    if (!source || source.deleted) return reply.code(404).send({ error: 'Không tìm thấy nguồn' });
    const departmentId = await parseDepartmentId((req.body as { departmentId?: unknown } | null)?.departmentId);
    if (source.department_id === departmentId) return { ok: true, id: source.id, departmentId };

    if (source.kind === 'announcement') {
      await setSourceDepartment(source.id, departmentId);
      await audit(viewer.user, 'source.department', source.id, { from: source.department_id, to: departmentId }, req.ip);
      return { ok: true, id: source.id, departmentId };
    }
    // Tài liệu: phòng ban do thư mục quyết định, nên chuyển tệp sang thư mục của phòng ban mới.
    const from = source.file_path ? resolveWithin(source.file_path, config.docsDir) : null;
    if (!from) {
      return reply.code(409).send({ error: 'Không tìm thấy tệp gốc của tài liệu' });
    }
    const dir = departmentId === null ? config.docsDir : departmentDir((await getDepartment(departmentId))!);
    const to = path.join(dir, path.basename(from));
    if (fs.existsSync(to)) return reply.code(409).send({ error: 'Phòng ban đích đã có tệp cùng tên' });
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.rename(from, to);
    const relative = path.relative(config.docsDir, to);
    const newId = documentId(relative);
    const newRelativeUrl = relative.split(path.sep).join('/');
    await moveDocumentSource(source.id, newId, to, newRelativeUrl, departmentId);
    await audit(viewer.user, 'source.department', source.id, { from: source.department_id, to: departmentId, newId }, req.ip);
    return { ok: true, id: newId, departmentId };
  });

  // Phòng ban
  app.get('/api/admin/departments', async (req, reply) => {
    const viewer = await requireAdmin(req, reply);
    if (!viewer) return;
    return (await listDepartments()).map((d) => ({ id: d.id, name: d.name, slug: d.slug, members: d.members, sources: d.sources }));
  });
  app.post('/api/admin/departments', async (req, reply) => {
    const viewer = await requireAdmin(req, reply);
    if (!viewer) return;
    const department = await createDepartment((req.body as { name?: unknown } | null)?.name);
    await audit(viewer.user, 'department.create', department.id, { name: department.name, slug: department.slug }, req.ip);
    return { id: department.id, name: department.name, slug: department.slug };
  });
  app.patch('/api/admin/departments/:id', async (req, reply) => {
    const viewer = await requireAdmin(req, reply);
    if (!viewer) return;
    const department = await renameDepartment(Number((req.params as { id: string }).id), (req.body as { name?: unknown } | null)?.name);
    await audit(viewer.user, 'department.rename', department.id, { name: department.name }, req.ip);
    return { id: department.id, name: department.name, slug: department.slug };
  });
  app.delete('/api/admin/departments/:id', async (req, reply) => {
    const viewer = await requireAdmin(req, reply);
    if (!viewer) return;
    const department = await deleteDepartment(Number((req.params as { id: string }).id));
    await audit(viewer.user, 'department.delete', department.id, { name: department.name }, req.ip);
    return { ok: true };
  });

  // Tài khoản
  /**
   * Không có tham số: trả cả danh sách (giao diện cũ). Có `q`/`limit`/`offset`: trả trang tài khoản khớp bộ lọc;
   * tổng số nằm ở header X-Total-Count.
   */
  app.get('/api/admin/users', async (req, reply) => {
    const viewer = await requireAdmin(req, reply);
    if (!viewer) return;
    const { q, limit, offset } = req.query as { q?: string; limit?: string; offset?: string };
    const { users, total } = await listUsers({
      query: q?.slice(0, 100),
      limit: limit ? Number(limit) || 100 : 5000,
      offset: Number(offset) || 0,
    });
    reply.header('X-Total-Count', String(total));
    return users.map(publicUser);
  });
  app.post('/api/admin/users', async (req, reply) => {
    const viewer = await requireAdmin(req, reply);
    if (!viewer) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    const user = await createUser({ username: body.username, displayName: body.name, password: body.password, role: body.role, departments: body.departments });
    await audit(viewer.user, 'user.create', user.id, { username: user.username, role: user.role, departments: user.departments }, req.ip);
    return publicUser(user);
  });
  /** Tạo tài khoản hàng loạt từ CSV (gửi dạng text/csv hoặc JSON { csv }). Mật khẩu tự sinh chỉ trả về một lần. */
  app.post('/api/admin/users/import', { bodyLimit: 5 * 1024 * 1024 }, async (req, reply) => {
    const viewer = await requireAdmin(req, reply);
    if (!viewer) return;
    const csv = typeof req.body === 'string' ? req.body : String((req.body as { csv?: unknown } | null)?.csv ?? '');
    const result = await importUsersCsv(csv);
    await audit(
      viewer.user,
      'user.import',
      null,
      { created: result.created.map((c) => c.username), skipped: result.skipped.length, errors: result.errors.length },
      req.ip,
    );
    return result;
  });
  app.patch('/api/admin/users/:id', async (req, reply) => {
    const viewer = await requireAdmin(req, reply);
    if (!viewer) return;
    const id = Number((req.params as { id: string }).id);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const user = await updateUser(id, {
      displayName: body.name,
      role: body.role,
      active: body.active,
      departments: body.departments,
      password: body.password,
    });
    // Đổi mật khẩu hoặc khoá tài khoản thì các phiên đang mở của người đó mất hiệu lực.
    if (body.password || body.active === false) await dropUserSessions(id, id === viewer.user.id ? req.cookies.sid : undefined);
    await audit(
      viewer.user,
      'user.update',
      id,
      { username: user.username, role: user.role, active: user.active, departments: user.departments, passwordChanged: Boolean(body.password) },
      req.ip,
    );
    return publicUser(user);
  });
  app.delete('/api/admin/users/:id', async (req, reply) => {
    const viewer = await requireAdmin(req, reply);
    if (!viewer) return;
    const id = Number((req.params as { id: string }).id);
    if (id === viewer.user.id) return reply.code(400).send({ error: 'Không thể tự xoá tài khoản đang đăng nhập' });
    const user = await deleteUser(id);
    await audit(viewer.user, 'user.delete', id, { username: user.username }, req.ip);
    return { ok: true };
  });

  // API key
  app.get('/api/admin/api-keys', async (req, reply) => {
    const viewer = await requireAdmin(req, reply);
    if (!viewer) return;
    return (await listApiKeys()).map((k) => ({
      id: k.id,
      userId: k.user_id,
      username: k.username,
      name: k.name,
      prefix: k.prefix,
      created: formatDateTime(k.created_at),
      lastUsed: k.last_used_at ? formatDateTime(k.last_used_at) : null,
      revoked: Boolean(k.revoked),
    }));
  });
  app.post('/api/admin/api-keys', async (req, reply) => {
    const viewer = await requireAdmin(req, reply);
    if (!viewer) return;
    const body = (req.body ?? {}) as { userId?: unknown; name?: unknown };
    // Khoá đầy đủ chỉ xuất hiện trong phản hồi này, sau đó không xem lại được.
    const created = await createApiKey(Number(body.userId), body.name);
    await audit(viewer.user, 'api_key.create', created.id, { userId: Number(body.userId), prefix: created.prefix }, req.ip);
    return created;
  });
  app.delete('/api/admin/api-keys/:id', async (req, reply) => {
    const viewer = await requireAdmin(req, reply);
    if (!viewer) return;
    const id = Number((req.params as { id: string }).id);
    if (!(await revokeApiKey(id))) return reply.code(404).send({ error: 'Không tìm thấy khoá' });
    await audit(viewer.user, 'api_key.revoke', id, undefined, req.ip);
    return { ok: true };
  });

  // Nhật ký thao tác quản trị
  app.get('/api/admin/audit', async (req, reply) => {
    const viewer = await requireAdmin(req, reply);
    if (!viewer) return;
    const { limit, before, action } = req.query as { limit?: string; before?: string; action?: string };
    return (await listAudit({ limit: Number(limit) || 100, before: Number(before) || undefined, action: action || undefined })).map((e) => ({
      id: e.id,
      date: formatDateTime(e.at),
      actor: e.actor,
      action: e.action,
      target: e.target,
      detail: e.detail,
      ip: e.ip,
    }));
  });

  return app;
}
