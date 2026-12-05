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
  getSessionUser,
  guestAccessEnabled,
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
import { config } from './config.ts';
import { documentId, isSupportedDocument, scanDocs } from './ingest.ts';
import { answer, toSourceView, type ChatTurn } from './rag.ts';
import { submitReport } from './reports.ts';
import {
  canSee,
  getResources,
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
import { getTargetGroup, setTargetGroup, waState } from './whatsapp.ts';

/** Tài khoản quản trị đầu tiên được tạo ngay khi server dựng lên, nếu chưa có tài khoản nào. */
export const bootstrap = ensureBootstrapAdmin();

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

function viewerOf(req: FastifyRequest): Viewer {
  const header = req.headers.authorization;
  if (header) {
    const key = /^Bearer\s+(\S+)$/i.exec(header)?.[1] ?? '';
    const found = authenticateApiKey(key);
    return { user: found?.user ?? null, via: 'api-key', invalidKey: !found, visibility: visibilityFor(found?.user ?? null) };
  }
  const sid = req.cookies.sid;
  if (sid) {
    // Đọc lại tài khoản ở mỗi yêu cầu: khoá tài khoản hay đổi vai trò có hiệu lực ngay.
    const user = getSessionUser(sid);
    if (user) return { user, via: 'session', invalidKey: false, visibility: visibilityFor(user) };
  }
  return { user: null, via: 'guest', invalidKey: false, visibility: [] };
}

const canRead = (viewer: Viewer) => !viewer.invalidKey && (viewer.user !== null || guestAccessEnabled());

/** Trả về người gọi nếu được đọc dữ liệu; nếu không thì đã gửi lỗi 401. */
function requireRead(req: FastifyRequest, reply: FastifyReply): Viewer | null {
  const viewer = viewerOf(req);
  if (canRead(viewer)) return viewer;
  reply.code(401).send({ error: viewer.invalidKey ? 'API key không hợp lệ hoặc đã bị thu hồi' : 'Cần đăng nhập' });
  return null;
}

/** Yêu cầu một tài khoản có vai trò nằm trong danh sách: 401 nếu chưa đăng nhập, 403 nếu không đủ quyền. */
function requireRole(req: FastifyRequest, reply: FastifyReply, roles: User['role'][]): (Viewer & { user: User }) | null {
  const viewer = viewerOf(req);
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

/** Giới hạn tần suất đơn giản (trong RAM), tự dọn mục hết hạn định kỳ. */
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
/**
 * Đếm lần THẤT BẠI (đăng nhập sai, nhập sai mật khẩu hiện tại) theo khoá trong một cửa sổ thời gian.
 * Lần thành công không bị tính, nên cả văn phòng đăng nhập sau một NAT/proxy không tự khoá lẫn nhau.
 */
function failureCounter(max: number, windowMs: number) {
  const fails = new Map<string, number[]>();
  let lastSweep = Date.now();
  const recent = (key: string, now: number) => (fails.get(key) ?? []).filter((t) => now - t < windowMs);
  return {
    blocked(key: string): boolean {
      const now = Date.now();
      if (now - lastSweep >= windowMs) {
        lastSweep = now;
        for (const k of fails.keys()) if (recent(k, now).length === 0) fails.delete(k);
      }
      return recent(key, now).length >= max;
    },
    fail(key: string): void {
      const now = Date.now();
      fails.set(key, [...recent(key, now), now]);
    },
    reset(key: string): void {
      fails.delete(key);
    },
  };
}

const chatLimit = rateLimiter(config.chatPerMinute, 60_000);
/** Tìm kiếm không gọi LLM nhưng vẫn tốn CPU (quét vector + FTS) trên luồng chính, nên cũng phải có trần. */
const searchLimit = rateLimiter(config.chatPerMinute * 3, 60_000);
const reportLimit = rateLimiter(5, 10 * 60_000);
/** Sai quá `loginPer10Min` lần cho một tên đăng nhập, hoặc gấp 10 lần thế từ một IP, thì phải đợi. */
const loginFailsByUser = failureCounter(config.loginPer10Min, 10 * 60_000);
const loginFailsByIp = failureCounter(config.loginPer10Min * 10, 10 * 60_000);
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
function parseDepartmentId(value: unknown): number | null {
  if (value === null || value === undefined || value === '' || value === 'common') return null;
  const id = Number(value);
  if (!Number.isInteger(id) || !getDepartment(id)) throw new AccountError('Phòng ban không tồn tại');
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
      pingDb();
      return { ok: true };
    } catch {
      return reply.code(503).send({ ok: false });
    }
  });

  // ── Phiên đăng nhập ────────────────────────────────────────────────
  const sessionInfo = (viewer: Viewer) => ({
    user: viewer.user ? publicUser(viewer.user) : null,
    canRead: canRead(viewer),
    guestAccess: guestAccessEnabled(),
    // Tên các phòng ban người này được thấy, để giao diện gắn nhãn cho dữ liệu.
    departments: listDepartmentNames()
      .filter((d) => viewer.visibility === 'all' || viewer.visibility.includes(d.id))
      .map((d) => ({ id: d.id, name: d.name })),
  });

  app.get('/api/session', async (req) => sessionInfo(viewerOf(req)));
  app.get('/api/v1/me', async (req, reply) => {
    const viewer = requireRead(req, reply);
    if (!viewer) return;
    return sessionInfo(viewer);
  });

  app.post('/api/login', async (req, reply) => {
    const body = (req.body ?? {}) as { username?: unknown; password?: unknown };
    const username = String(body.username ?? '');
    const userKey = username.trim().toLowerCase().slice(0, 100);
    const ipKey = req.ip;
    if (loginFailsByUser.blocked(userKey) || loginFailsByIp.blocked(ipKey)) {
      return reply.code(429).send({ error: 'Thử quá nhiều lần, vui lòng đợi ít phút' });
    }
    const user = verifyLogin(username, String(body.password ?? ''));
    if (!user) {
      loginFailsByUser.fail(userKey);
      loginFailsByIp.fail(ipKey);
      return reply.code(401).send({ error: 'Tên đăng nhập hoặc mật khẩu không đúng' });
    }
    loginFailsByUser.reset(userKey);
    const sid = createSession(user.id);
    reply.setCookie('sid', sid, { ...cookieOptions(req), maxAge: SESSION_TTL_SECONDS });
    return sessionInfo({ user, via: 'session', invalidKey: false, visibility: visibilityFor(user) });
  });

  app.post('/api/logout', async (req, reply) => {
    if (req.cookies.sid) deleteSession(req.cookies.sid);
    reply.clearCookie('sid', cookieOptions(req));
    return { ok: true };
  });

  app.post('/api/account/password', async (req, reply) => {
    const viewer = requireRole(req, reply, ['admin', 'manager', 'user']);
    if (!viewer) return;
    if (viewer.via !== 'session') return reply.code(403).send({ error: 'Chỉ đổi mật khẩu được khi đăng nhập trên web' });
    const body = (req.body ?? {}) as { current?: unknown; next?: unknown };
    // Phiên bị chiếm không được dò mật khẩu hiện tại không giới hạn để đổi mật khẩu, giữ quyền lâu dài.
    const failKey = `pw${viewer.user.id}`;
    if (loginFailsByUser.blocked(failKey)) return reply.code(429).send({ error: 'Thử quá nhiều lần, vui lòng đợi ít phút' });
    try {
      changeOwnPassword(viewer.user.id, String(body.current ?? ''), String(body.next ?? ''));
    } catch (err) {
      loginFailsByUser.fail(failKey);
      throw err;
    }
    dropUserSessions(viewer.user.id, req.cookies.sid);
    return { ok: true };
  });

  // ── Hỏi đáp ────────────────────────────────────────────────────────
  /** Web: trả lời dạng dòng sự kiện (SSE) để hiện chữ dần. */
  app.post('/api/chat', async (req, reply) => {
    const viewer = requireRead(req, reply);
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
      if (!abort.signal.aborted) {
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
    const viewer = requireRead(req, reply);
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
      console.error('[ask] lỗi:', (err as Error).message);
      return reply.code(502).send({ error: 'Không gọi được mô hình AI' });
    }
    return { answer: text.trim(), sources };
  });

  /** Tích hợp: chỉ tìm các đoạn liên quan, không gọi mô hình AI. */
  app.get('/api/v1/search', async (req, reply) => {
    const viewer = requireRead(req, reply);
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
    const rows = getSources([...new Set(hits.map((h) => h.sourceId))]);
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
    const viewer = requireRead(req, reply);
    if (!viewer) return;
    const { limit = '30', offset = '0' } = req.query as { limit?: string; offset?: string };
    const rows = listSourcePreviews('announcement', Math.min(Number(limit) || 30, 100), Math.max(Number(offset) || 0, 0), viewer.visibility);
    const resources = getResources(rows.map((r) => r.id));
    return rows.map((row, i) => ({ ...toSourceView(row, i + 1, resources.get(row.id) ?? []), body: row.body }));
  });

  both('GET', '/documents', async (req, reply) => {
    const viewer = requireRead(req, reply);
    if (!viewer) return;
    const { limit = '500', offset = '0' } = req.query as { limit?: string; offset?: string };
    const rows = listSourcePreviews('document', Math.min(Number(limit) || 500, 500), Math.max(Number(offset) || 0, 0), viewer.visibility);
    const resources = getResources(rows.map((r) => r.id));
    return rows.map((row, i) => ({
      ...toSourceView(row, i + 1, resources.get(row.id) ?? []),
      canManage: canManageDepartment(viewer.user, row.department_id),
    }));
  });

  both('GET', '/resources', async (req, reply) => {
    const viewer = requireRead(req, reply);
    if (!viewer) return;
    const { q = '', forms = '' } = req.query as { q?: string; forms?: string };
    return listResources({ query: q.slice(0, 200), formsOnly: forms === '1', visibility: viewer.visibility }).map((r) => ({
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
    const viewer = requireRead(req, reply);
    if (!viewer) return;
    const source = getSource((req.params as { id: string }).id);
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
    const viewer = requireRead(req, reply);
    if (!viewer) return;
    if (!reportLimit(limitKey(req, viewer))) return reply.code(429).send({ error: 'Bạn đã gửi nhiều báo lỗi, vui lòng đợi ít phút' });
    const body = (req.body ?? {}) as { sourceId?: unknown; resourceId?: unknown; description?: unknown; reporter?: unknown };
    const description = String(body.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 500);
    if (description.length < 5) return reply.code(400).send({ error: 'Hãy mô tả lỗi cụ thể hơn một chút' });
    const source = getSource(String(body.sourceId ?? ''));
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
    const viewer = requireRole(req, reply, ['admin', 'manager']);
    if (!viewer) return;
    return listReports(100, viewer.user.role === 'admin' ? 'all' : viewer.user.departments).map((r) => ({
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
    const viewer = requireRole(req, reply, ['admin', 'manager']);
    if (!viewer) return;
    const departmentId = parseDepartmentId((req.query as { department?: string }).department);
    if (!canManageDepartment(viewer.user, departmentId)) {
      return reply.code(403).send({ error: 'Bạn chỉ được thêm tài liệu cho phòng ban mình quản lý' });
    }
    const dir = departmentId === null ? config.docsDir : departmentDir(getDepartment(departmentId)!);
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
    const result = await scanDocs();
    return { saved, rejected, ...result };
  });

  both('DELETE', '/documents/:id', async (req, reply) => {
    const viewer = requireRole(req, reply, ['admin', 'manager']);
    if (!viewer) return;
    const source = getSource((req.params as { id: string }).id);
    if (!source || source.kind !== 'document' || !canSee(source, viewer.visibility)) {
      return reply.code(404).send({ error: 'Không tìm thấy tài liệu' });
    }
    if (!canManageDepartment(viewer.user, source.department_id)) {
      return reply.code(403).send({ error: 'Bạn chỉ được xoá tài liệu của phòng ban mình quản lý' });
    }
    const resolved = source.file_path ? resolveWithin(source.file_path, config.docsDir) : null;
    if (resolved) await fs.promises.rm(resolved, { force: true });
    removeSource(source.id);
    return { ok: true };
  });

  // ── Quản trị ───────────────────────────────────────────────────────
  app.get('/api/admin/status', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return {
      stats: stats(),
      llm: { baseUrl: config.llm.baseUrl, model: config.llm.model },
      embedding: { provider: config.embedding.provider, model: config.embedding.model },
      guestAccess: guestAccessEnabled(),
      whatsapp: {
        enabled: waState.enabled,
        connection: waState.connection,
        me: waState.me,
        qr: waState.qr ? await QRCode.toDataURL(waState.qr, { margin: 1, width: 260 }) : null,
        pairingCode: waState.pairingCode,
        lastError: waState.lastError,
        groupJid: getTargetGroup(),
        departmentId: whatsappDepartmentId(),
        groups: waState.groups,
        ingested: waState.ingested,
        lastIngestAt: waState.lastIngestAt,
      },
      docsDir: config.docsDir,
    };
  });

  app.post('/api/admin/settings', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const body = (req.body ?? {}) as { guestAccess?: unknown };
    if (typeof body.guestAccess === 'boolean') setGuestAccess(body.guestAccess);
    return { guestAccess: guestAccessEnabled() };
  });

  app.post('/api/admin/group', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const body = (req.body ?? {}) as { jid?: unknown; departmentId?: unknown };
    const jid = String(body.jid ?? '');
    if (!/^[\w.-]+@g\.us$/.test(jid)) return reply.code(400).send({ error: 'JID nhóm không hợp lệ' });
    if (waState.groups.length > 0 && !waState.groups.some((g) => g.jid === jid)) {
      return reply.code(400).send({ error: 'Tài khoản bot không ở trong nhóm này' });
    }
    // Đặt phòng ban trước khi chọn nhóm, để tin lịch sử được nạp vào đúng phân vùng.
    if (body.departmentId !== undefined) setWhatsappDepartment(parseDepartmentId(body.departmentId));
    if (jid !== getTargetGroup()) setTargetGroup(jid);
    return { ok: true, groupJid: jid, departmentId: whatsappDepartmentId() };
  });

  app.post('/api/admin/rescan', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    // Quản trị viên chủ động quét lại: cho phép gỡ hàng loạt tài liệu đã bị xoá khỏi thư mục.
    return scanDocs({ allowMassRemoval: true });
  });

  /** Chuyển một thông báo hoặc tài liệu sang phòng ban khác (hoặc về dữ liệu chung). */
  app.post('/api/admin/sources/:id/department', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const source = getSource((req.params as { id: string }).id);
    if (!source || source.deleted) return reply.code(404).send({ error: 'Không tìm thấy nguồn' });
    const departmentId = parseDepartmentId((req.body as { departmentId?: unknown } | null)?.departmentId);
    if (source.department_id === departmentId) return { ok: true, id: source.id, departmentId };

    if (source.kind === 'announcement') {
      setSourceDepartment(source.id, departmentId);
      return { ok: true, id: source.id, departmentId };
    }
    // Tài liệu: phòng ban do thư mục quyết định, nên chuyển tệp sang thư mục của phòng ban mới.
    const from = source.file_path ? resolveWithin(source.file_path, config.docsDir) : null;
    if (!from) {
      return reply.code(409).send({ error: 'Không tìm thấy tệp gốc của tài liệu' });
    }
    const dir = departmentId === null ? config.docsDir : departmentDir(getDepartment(departmentId)!);
    const to = path.join(dir, path.basename(from));
    if (fs.existsSync(to)) return reply.code(409).send({ error: 'Phòng ban đích đã có tệp cùng tên' });
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.rename(from, to);
    const relative = path.relative(config.docsDir, to);
    const newId = documentId(relative);
    const newRelativeUrl = relative.split(path.sep).join('/');
    moveDocumentSource(source.id, newId, to, newRelativeUrl, departmentId);
    return { ok: true, id: newId, departmentId };
  });

  // Phòng ban
  app.get('/api/admin/departments', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return listDepartments().map((d) => ({ id: d.id, name: d.name, slug: d.slug, members: d.members, sources: d.sources }));
  });
  app.post('/api/admin/departments', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const department = createDepartment((req.body as { name?: unknown } | null)?.name);
    return { id: department.id, name: department.name, slug: department.slug };
  });
  app.patch('/api/admin/departments/:id', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const department = renameDepartment(Number((req.params as { id: string }).id), (req.body as { name?: unknown } | null)?.name);
    return { id: department.id, name: department.name, slug: department.slug };
  });
  app.delete('/api/admin/departments/:id', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    deleteDepartment(Number((req.params as { id: string }).id));
    return { ok: true };
  });

  // Tài khoản
  app.get('/api/admin/users', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return listUsers().map(publicUser);
  });
  app.post('/api/admin/users', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    return publicUser(
      createUser({ username: body.username, displayName: body.name, password: body.password, role: body.role, departments: body.departments }),
    );
  });
  app.patch('/api/admin/users/:id', async (req, reply) => {
    const viewer = requireAdmin(req, reply);
    if (!viewer) return;
    const id = Number((req.params as { id: string }).id);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const user = updateUser(id, {
      displayName: body.name,
      role: body.role,
      active: body.active,
      departments: body.departments,
      password: body.password,
    });
    // Đổi mật khẩu hoặc khoá tài khoản thì các phiên đang mở của người đó mất hiệu lực.
    if (body.password || body.active === false) dropUserSessions(id, id === viewer.user.id ? req.cookies.sid : undefined);
    return publicUser(user);
  });
  app.delete('/api/admin/users/:id', async (req, reply) => {
    const viewer = requireAdmin(req, reply);
    if (!viewer) return;
    const id = Number((req.params as { id: string }).id);
    if (id === viewer.user.id) return reply.code(400).send({ error: 'Không thể tự xoá tài khoản đang đăng nhập' });
    deleteUser(id);
    dropUserSessions(id);
    return { ok: true };
  });

  // API key
  app.get('/api/admin/api-keys', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return listApiKeys().map((k) => ({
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
    if (!requireAdmin(req, reply)) return;
    const body = (req.body ?? {}) as { userId?: unknown; name?: unknown };
    // Khoá đầy đủ chỉ xuất hiện trong phản hồi này, sau đó không xem lại được.
    return createApiKey(Number(body.userId), body.name);
  });
  app.delete('/api/admin/api-keys/:id', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    if (!revokeApiKey(Number((req.params as { id: string }).id))) return reply.code(404).send({ error: 'Không tìm thấy khoá' });
    return { ok: true };
  });

  return app;
}
