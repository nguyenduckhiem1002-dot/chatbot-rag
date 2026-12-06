// Tài khoản, vai trò, phòng ban (phân vùng dữ liệu) và API key.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { config } from './config.ts';
import { db, transaction, type Executor } from './db.ts';
import { UNCLASSIFIED_DEPARTMENT, kvGet, kvSet, type Visibility } from './store.ts';
import { stripDiacritics } from './text.ts';

/**
 * admin   – toàn quyền: tài khoản, phòng ban, WhatsApp, mọi dữ liệu.
 * manager – quản lý phòng ban: thêm/xoá tài liệu và xem báo lỗi của các phòng ban mình thuộc về.
 * user    – chỉ hỏi đáp, xem và báo lỗi trong phạm vi dữ liệu chung + phòng ban của mình.
 */
export type Role = 'admin' | 'manager' | 'user';
export const ROLES: Role[] = ['admin', 'manager', 'user'];

export interface Department {
  id: number;
  name: string;
  /** Tên thư mục con trong thư mục tài liệu; không đổi sau khi tạo. */
  slug: string;
  created_at: number;
}

export interface User {
  id: number;
  username: string;
  display_name: string;
  role: Role;
  active: boolean;
  created_at: number;
  departments: number[];
}

export class AccountError extends Error {}

const now = () => Math.floor(Date.now() / 1000);

/** Lỗi trùng khoá duy nhất của Postgres (hai yêu cầu tạo cùng tên một lúc). */
const isUniqueViolation = (err: unknown) => (err as { code?: string })?.code === '23505';

// ── Mật khẩu ─────────────────────────────────────────────────────────

const MIN_PASSWORD = 8;
const scrypt = promisify(crypto.scrypt) as (password: string, salt: Buffer, keylen: number) => Promise<Buffer>;

/** scrypt chạy trong threadpool của libuv: 5.000 người đăng nhập đầu giờ không làm đứng event loop. */
async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(password, salt, 32);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, saltB64, hashB64] = stored.split('$');
  if (scheme !== 'scrypt' || !saltB64 || !hashB64) return false;
  const expected = Buffer.from(hashB64, 'base64');
  const actual = await scrypt(password, Buffer.from(saltB64, 'base64'), expected.length);
  return crypto.timingSafeEqual(actual, expected);
}

/** Dùng khi tên đăng nhập không tồn tại, để thời gian phản hồi không tiết lộ điều đó. */
const DUMMY_HASH = (() => {
  const salt = crypto.randomBytes(16);
  return `scrypt$${salt.toString('base64')}$${crypto.scryptSync(crypto.randomBytes(8).toString('hex'), salt, 32).toString('base64')}`;
})();

function checkPassword(password: string): void {
  if (password.length < MIN_PASSWORD) throw new AccountError(`Mật khẩu cần ít nhất ${MIN_PASSWORD} ký tự`);
  if (password.length > 200) throw new AccountError('Mật khẩu quá dài');
}

const randomPassword = () => crypto.randomBytes(12).toString('base64url');

// ── Phòng ban ────────────────────────────────────────────────────────

function slugify(name: string): string {
  return stripDiacritics(name)
    .toLowerCase()
    .replace(/đ/g, 'd')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

function cleanName(name: unknown, what: string): string {
  const value = String(name ?? '').replace(/\s+/g, ' ').trim();
  if (value.length < 2 || value.length > 60) throw new AccountError(`${what} cần từ 2 đến 60 ký tự`);
  return value;
}

export interface DepartmentInfo extends Department {
  members: number;
  sources: number;
}

export async function listDepartments(): Promise<DepartmentInfo[]> {
  return db.all<DepartmentInfo>(
    `SELECT d.*,
            (SELECT COUNT(*) FROM user_departments ud WHERE ud.department_id = d.id) AS members,
            (SELECT COUNT(*) FROM sources s WHERE s.department_id = d.id AND s.deleted = 0) AS sources
     FROM departments d ORDER BY lower(d.name)`,
  );
}

export async function getDepartment(id: number, ex: Executor = db): Promise<Department | undefined> {
  if (!Number.isInteger(id)) return undefined;
  return ex.get<Department>('SELECT * FROM departments WHERE id = ?', id);
}

export async function getDepartmentBySlug(slug: string): Promise<Department | undefined> {
  return db.get<Department>('SELECT * FROM departments WHERE slug = ?', slug);
}

export const departmentDir = (department: Department) => path.join(config.docsDir, department.slug);

export async function createDepartment(rawName: unknown): Promise<Department> {
  const name = cleanName(rawName, 'Tên phòng ban');
  const slug = slugify(name);
  if (!slug) throw new AccountError('Tên phòng ban cần có chữ cái hoặc chữ số');
  if (await db.get('SELECT 1 FROM departments WHERE lower(name) = lower(?) OR slug = ?', name, slug)) throw new AccountError('Đã có phòng ban trùng tên');
  let department: Department;
  try {
    department = (await db.get<Department>('INSERT INTO departments (name, slug, created_at) VALUES (?, ?, ?) RETURNING *', name, slug, now()))!;
  } catch (err) {
    if (isUniqueViolation(err)) throw new AccountError('Đã có phòng ban trùng tên');
    throw err;
  }
  await fs.promises.mkdir(departmentDir(department), { recursive: true });
  return department;
}

export async function renameDepartment(id: number, rawName: unknown): Promise<Department> {
  const department = await getDepartment(id);
  if (!department) throw new AccountError('Không tìm thấy phòng ban');
  const name = cleanName(rawName, 'Tên phòng ban');
  if (await db.get('SELECT 1 FROM departments WHERE lower(name) = lower(?) AND id <> ?', name, id)) throw new AccountError('Đã có phòng ban trùng tên');
  try {
    return (await db.get<Department>('UPDATE departments SET name = ? WHERE id = ? RETURNING *', name, id))!;
  } catch (err) {
    if (isUniqueViolation(err)) throw new AccountError('Đã có phòng ban trùng tên');
    throw err;
  }
}

/**
 * Chỉ xoá được phòng ban trống. Nếu tự chuyển dữ liệu của nó sang "chung" thì tài liệu riêng
 * sẽ thành công khai với mọi người, nên bắt quản trị viên chuyển hoặc xoá dữ liệu trước.
 */
export async function deleteDepartment(id: number): Promise<Department> {
  const department = await getDepartment(id);
  if (!department) throw new AccountError('Không tìm thấy phòng ban');
  const sources = (await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM sources WHERE department_id = ?', id))?.n ?? 0;
  if (sources > 0) throw new AccountError(`Phòng ban còn ${sources} thông báo/tài liệu. Hãy chuyển hoặc xoá chúng trước.`);
  if ((await kvGet('wa_department_id')) === String(id)) throw new AccountError('Nhóm WhatsApp đang gắn với phòng ban này. Hãy đổi phân vùng của nhóm trước.');
  const dir = departmentDir(department);
  if (fs.existsSync(dir) && (await fs.promises.readdir(dir)).length > 0) throw new AccountError('Thư mục tài liệu của phòng ban còn tệp. Hãy xoá hoặc chuyển tệp trước.');
  await db.run('DELETE FROM departments WHERE id = ?', id); // user_departments theo khoá ngoại
  await fs.promises.rm(dir, { recursive: true, force: true });
  return department;
}

/** Chỉ id và tên phòng ban, không đếm thành viên/nguồn: dùng ở /api/session (mỗi lần tải trang). */
export async function listDepartmentNames(): Promise<{ id: number; name: string }[]> {
  return db.all<{ id: number; name: string }>('SELECT id, name FROM departments ORDER BY lower(name)');
}

/**
 * Phòng ban của một tài liệu theo đường dẫn tương đối trong thư mục tài liệu:
 * - tệp ở ngay thư mục gốc: dữ liệu chung (null);
 * - nằm trong thư mục cấp 1 trùng slug của một phòng ban: phòng ban đó;
 * - nằm trong thư mục cấp 1 khác: "chưa phân loại", chỉ quản trị viên thấy (mặc định), hoặc dữ liệu chung
 *   nếu đặt DOCS_UNMATCHED_FOLDERS=shared. Mặc định đóng để một thư mục đặt tên tự do (vd "Luong-2026")
 *   không bao giờ tự thành công khai cho mọi tài khoản và cả khách.
 */
export async function departmentIdForDocPath(relativePath: string): Promise<number | null> {
  const parts = relativePath.split(/[\\/]/);
  if (parts.length < 2) return null;
  const department = await getDepartmentBySlug(parts[0]!);
  if (department) return department.id;
  return config.docsUnmatchedFolders === 'shared' ? null : UNCLASSIFIED_DEPARTMENT;
}

// ── Tài khoản ────────────────────────────────────────────────────────

interface UserRecord {
  id: number;
  username: string;
  display_name: string;
  password_hash: string;
  role: Role;
  active: number;
  created_at: number;
  departments: number[] | null;
}

/** Tài khoản kèm danh sách phòng ban trong MỘT truy vấn (không N+1 khi liệt kê hàng nghìn người). */
const USER_SELECT = `SELECT u.*,
    COALESCE((SELECT array_agg(ud.department_id ORDER BY ud.department_id) FROM user_departments ud WHERE ud.user_id = u.id), '{}') AS departments
  FROM users u`;

function toUser(record: UserRecord): User {
  return {
    id: record.id,
    username: record.username,
    display_name: record.display_name,
    role: record.role,
    active: Boolean(record.active),
    created_at: record.created_at,
    departments: (record.departments ?? []).map(Number),
  };
}

export interface UserQuery {
  /** Lọc theo tên đăng nhập hoặc tên hiển thị (không phân biệt hoa thường). */
  query?: string;
  limit?: number;
  offset?: number;
}

/** Danh sách tài khoản có phân trang; `total` là tổng số khớp bộ lọc. */
export async function listUsers(opts: UserQuery = {}): Promise<{ users: User[]; total: number }> {
  const q = (opts.query ?? '').trim().toLowerCase();
  const where = q ? ' WHERE lower(u.username) LIKE ? OR lower(u.display_name) LIKE ?' : '';
  const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const params = q ? [like, like] : [];
  const limit = Math.min(Math.max(opts.limit ?? 1000, 1), 5000);
  const offset = Math.max(opts.offset ?? 0, 0);
  const [rows, total] = await Promise.all([
    db.all<UserRecord>(`${USER_SELECT}${where} ORDER BY u.username LIMIT ? OFFSET ?`, ...params, limit, offset),
    db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM users u${where}`, ...params),
  ]);
  return { users: rows.map(toUser), total: total?.n ?? 0 };
}

export async function getUser(id: number, ex: Executor = db): Promise<User | undefined> {
  if (!Number.isInteger(id)) return undefined;
  const record = await ex.get<UserRecord>(`${USER_SELECT} WHERE u.id = ?`, id);
  return record ? toUser(record) : undefined;
}

function cleanUsername(raw: unknown): string {
  const username = String(raw ?? '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9._-]{2,31}$/.test(username)) {
    throw new AccountError('Tên đăng nhập gồm 3–32 ký tự: chữ không dấu, số, dấu chấm, gạch ngang hoặc gạch dưới');
  }
  return username;
}

function cleanRole(raw: unknown): Role {
  if (!ROLES.includes(raw as Role)) throw new AccountError('Vai trò không hợp lệ');
  return raw as Role;
}

async function cleanDepartments(raw: unknown): Promise<number[]> {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new AccountError('Danh sách phòng ban không hợp lệ');
  const ids = [...new Set(raw.map(Number))];
  if (ids.some((id) => !Number.isInteger(id))) throw new AccountError('Phòng ban không tồn tại');
  if (ids.length === 0) return [];
  const found = await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM departments WHERE id = ANY(?::int[])', ids);
  if ((found?.n ?? 0) !== ids.length) throw new AccountError('Phòng ban không tồn tại');
  return ids;
}

async function setDepartments(tx: Executor, userId: number, ids: number[]): Promise<void> {
  await tx.run('DELETE FROM user_departments WHERE user_id = ?', userId);
  if (ids.length > 0) {
    await tx.run('INSERT INTO user_departments (user_id, department_id) SELECT ?, unnest(?::int[])', userId, ids);
  }
}

export async function createUser(input: { username: unknown; displayName?: unknown; password: unknown; role?: unknown; departments?: unknown }): Promise<User> {
  const username = cleanUsername(input.username);
  const password = String(input.password ?? '');
  checkPassword(password);
  const role = cleanRole(input.role ?? 'user');
  const departments = await cleanDepartments(input.departments);
  const displayName = input.displayName ? cleanName(input.displayName, 'Tên hiển thị') : username;
  if (await db.get('SELECT 1 FROM users WHERE username = ?', username)) throw new AccountError('Tên đăng nhập đã tồn tại');
  const passwordHash = await hashPassword(password);
  try {
    return await transaction(async (tx) => {
      const row = await tx.get<{ id: number }>(
        'INSERT INTO users (username, display_name, password_hash, role, active, created_at) VALUES (?, ?, ?, ?, 1, ?) RETURNING id',
        username,
        displayName,
        passwordHash,
        role,
        now(),
      );
      await setDepartments(tx, row!.id, departments);
      return (await getUser(row!.id, tx))!;
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new AccountError('Tên đăng nhập đã tồn tại');
    throw err;
  }
}

async function activeAdminCount(exceptId: number, ex: Executor = db): Promise<number> {
  return (await ex.get<{ n: number }>("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1 AND id <> ?", exceptId))?.n ?? 0;
}

export async function updateUser(
  id: number,
  patch: { displayName?: unknown; role?: unknown; active?: unknown; departments?: unknown; password?: unknown },
): Promise<User> {
  const user = await getUser(id);
  if (!user) throw new AccountError('Không tìm thấy tài khoản');
  const role = patch.role === undefined ? user.role : cleanRole(patch.role);
  const active = patch.active === undefined ? user.active : Boolean(patch.active);
  const displayName = patch.displayName === undefined ? user.display_name : cleanName(patch.displayName, 'Tên hiển thị');
  const departments = patch.departments === undefined ? undefined : await cleanDepartments(patch.departments);
  const password = patch.password === undefined || patch.password === '' ? undefined : String(patch.password);
  if (password !== undefined) checkPassword(password);
  const passwordHash = password === undefined ? undefined : await hashPassword(password);

  return transaction(async (tx) => {
    // Khoá các quản trị viên lại trong giao dịch: hai yêu cầu hạ quyền cùng lúc không thể cùng thấy "còn 1 admin".
    await tx.run("SELECT id FROM users WHERE role = 'admin' FOR UPDATE");
    if (user.role === 'admin' && user.active && (role !== 'admin' || !active) && (await activeAdminCount(id, tx)) === 0) {
      throw new AccountError('Phải còn ít nhất một quản trị viên đang hoạt động');
    }
    await tx.run('UPDATE users SET display_name = ?, role = ?, active = ? WHERE id = ?', displayName, role, active ? 1 : 0, id);
    if (passwordHash !== undefined) await tx.run('UPDATE users SET password_hash = ? WHERE id = ?', passwordHash, id);
    if (departments) await setDepartments(tx, id, departments);
    return (await getUser(id, tx))!;
  });
}

export async function deleteUser(id: number): Promise<User> {
  return transaction(async (tx) => {
    await tx.run("SELECT id FROM users WHERE role = 'admin' FOR UPDATE");
    const user = await getUser(id, tx);
    if (!user) throw new AccountError('Không tìm thấy tài khoản');
    if (user.role === 'admin' && user.active && (await activeAdminCount(id, tx)) === 0) {
      throw new AccountError('Phải còn ít nhất một quản trị viên đang hoạt động');
    }
    // sessions, api_keys, user_departments bị xoá theo khoá ngoại.
    await tx.run('DELETE FROM users WHERE id = ?', id);
    return user;
  });
}

export async function changeOwnPassword(id: number, current: string, next: string): Promise<void> {
  const record = await db.get<{ password_hash: string }>('SELECT password_hash FROM users WHERE id = ?', id);
  if (!record || !(await verifyPassword(current, record.password_hash))) throw new AccountError('Mật khẩu hiện tại không đúng');
  checkPassword(next);
  await db.run('UPDATE users SET password_hash = ? WHERE id = ?', await hashPassword(next), id);
}

export async function verifyLogin(username: string, password: string): Promise<User | null> {
  const record = await db.get<UserRecord>(`${USER_SELECT} WHERE u.username = ?`, username.trim().toLowerCase());
  const ok = await verifyPassword(password, record?.password_hash ?? DUMMY_HASH);
  return record && ok && record.active ? toUser(record) : null;
}

/** Phạm vi dữ liệu của một người: quản trị viên thấy tất cả, người khác thấy dữ liệu chung + phòng ban mình. */
export function visibilityFor(user: User | null): Visibility {
  if (!user) return [];
  return user.role === 'admin' ? 'all' : user.departments;
}

/** Người này có được thêm/xoá tài liệu của phòng ban (null = dữ liệu chung) không. */
export function canManageDepartment(user: User | null, departmentId: number | null): boolean {
  if (!user) return false;
  if (user.role === 'admin') return true;
  return user.role === 'manager' && departmentId !== null && user.departments.includes(departmentId);
}

// ── Nhập hàng loạt từ CSV ────────────────────────────────────────────

/** Tách một dòng CSV (dấu phẩy hoặc chấm phẩy, giá trị có thể nằm trong ngoặc kép). */
function parseCsvLine(line: string, sep: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cur += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === sep) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out.map((v) => v.trim());
}

export interface ImportResult {
  created: { line: number; username: string; password?: string }[];
  skipped: { line: number; username: string; reason: string }[];
  errors: { line: number; error: string }[];
}

const IMPORT_MAX_ROWS = 10_000;

/**
 * Tạo tài khoản hàng loạt từ CSV có dòng tiêu đề. Cột: username (bắt buộc), name, role (user/manager/admin,
 * mặc định user), departments (slug hoặc tên phòng ban, cách nhau bởi "|"), password (để trống = tự sinh,
 * trả về MỘT lần trong kết quả). Tài khoản đã tồn tại thì bỏ qua, không sửa.
 */
export async function importUsersCsv(csv: string): Promise<ImportResult> {
  const lines = csv.replace(/^﻿/, '').split(/\r?\n/);
  const headerLine = lines.findIndex((l) => l.trim() !== '');
  if (headerLine < 0) throw new AccountError('Tệp CSV trống');
  const sep = (lines[headerLine]!.match(/;/g)?.length ?? 0) > (lines[headerLine]!.match(/,/g)?.length ?? 0) ? ';' : ',';
  const header = parseCsvLine(lines[headerLine]!, sep).map((h) => stripDiacritics(h).toLowerCase().replace(/[^a-z]/g, ''));
  const col = (...names: string[]) => header.findIndex((h) => names.includes(h));
  const cUser = col('username', 'tendangnhap', 'user', 'login');
  if (cUser < 0) throw new AccountError('CSV cần cột "username"');
  const cName = col('name', 'displayname', 'hoten', 'ten', 'tenhienthi');
  const cRole = col('role', 'vaitro');
  const cDept = col('departments', 'department', 'phongban');
  const cPass = col('password', 'matkhau');

  const rows = lines.slice(headerLine + 1).map((l, i) => ({ line: headerLine + i + 2, text: l })).filter((r) => r.text.trim() !== '');
  if (rows.length > IMPORT_MAX_ROWS) throw new AccountError(`Tối đa ${IMPORT_MAX_ROWS} dòng mỗi lần nhập`);

  const departments = await db.all<Department>('SELECT * FROM departments');
  const byKey = new Map<string, number>();
  for (const d of departments) {
    byKey.set(d.slug, d.id);
    byKey.set(d.name.toLowerCase(), d.id);
  }

  const result: ImportResult = { created: [], skipped: [], errors: [] };
  const seen = new Set<string>();
  for (const { line, text } of rows) {
    const cells = parseCsvLine(text, sep);
    const at = (i: number) => (i >= 0 ? (cells[i] ?? '') : '');
    try {
      const username = cleanUsername(at(cUser));
      if (seen.has(username)) {
        result.skipped.push({ line, username, reason: 'trùng dòng phía trên' });
        continue;
      }
      seen.add(username);
      if (await db.get('SELECT 1 FROM users WHERE username = ?', username)) {
        result.skipped.push({ line, username, reason: 'đã có tài khoản' });
        continue;
      }
      const deptIds = at(cDept)
        .split('|')
        .map((d) => d.trim())
        .filter(Boolean)
        .map((d) => {
          const id = byKey.get(d.toLowerCase()) ?? byKey.get(slugify(d));
          if (id === undefined) throw new AccountError(`không có phòng ban "${d}"`);
          return id;
        });
      const given = at(cPass);
      const password = given || randomPassword();
      await createUser({
        username,
        displayName: at(cName) || undefined,
        password,
        role: (at(cRole) || 'user').toLowerCase(),
        departments: deptIds,
      });
      result.created.push(given ? { line, username } : { line, username, password });
    } catch (err) {
      if (!(err instanceof AccountError)) throw err;
      result.errors.push({ line, error: err.message });
    }
  }
  return result;
}

// ── Phiên đăng nhập & API key ────────────────────────────────────────

export const SESSION_TTL_SECONDS = 7 * 24 * 3600;
const KEY_PREFIX = 'crk_';
const hashToken = (raw: string) => crypto.createHash('sha256').update(raw).digest('hex');

export async function createSession(userId: number): Promise<string> {
  const ts = now();
  const sid = crypto.randomBytes(24).toString('hex');
  await db.run('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)', hashToken(sid), userId, ts, ts + SESSION_TTL_SECONDS);
  // Dọn phiên hết hạn thỉnh thoảng thay vì mỗi lần đăng nhập (index sessions_expires giữ việc này rẻ).
  if (Math.random() < 0.05) await db.run('DELETE FROM sessions WHERE expires_at <= ?', ts);
  return sid;
}

/** Tài khoản của phiên, đọc lại mỗi yêu cầu (khoá tài khoản, đổi vai trò có hiệu lực ngay), trong một truy vấn. */
export async function getSessionUser(sid: string): Promise<User | null> {
  const tokenHash = hashToken(sid);
  const row = await db.get<UserRecord & { expires_at: number }>(
    `SELECT x.expires_at, u.*,
       COALESCE((SELECT array_agg(ud.department_id ORDER BY ud.department_id) FROM user_departments ud WHERE ud.user_id = u.id), '{}') AS departments
     FROM sessions x JOIN users u ON u.id = x.user_id WHERE x.token_hash = ?`,
    tokenHash,
  );
  if (!row) return null;
  if (row.expires_at <= now() || !row.active) {
    await db.run('DELETE FROM sessions WHERE token_hash = ?', tokenHash);
    return null;
  }
  return toUser(row);
}

export async function deleteSession(sid: string): Promise<void> {
  await db.run('DELETE FROM sessions WHERE token_hash = ?', hashToken(sid));
}

export async function dropUserSessions(userId: number, exceptSid?: string): Promise<void> {
  if (exceptSid) await db.run('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?', userId, hashToken(exceptSid));
  else await db.run('DELETE FROM sessions WHERE user_id = ?', userId);
}

export interface ApiKeyInfo {
  id: number;
  user_id: number;
  username: string;
  name: string;
  prefix: string;
  created_at: number;
  last_used_at: number | null;
  revoked: number;
}

export async function listApiKeys(): Promise<ApiKeyInfo[]> {
  return db.all<ApiKeyInfo>(
    `SELECT k.id, k.user_id, u.username, k.name, k.prefix, k.created_at, k.last_used_at, k.revoked
     FROM api_keys k JOIN users u ON u.id = k.user_id ORDER BY k.created_at DESC, k.id DESC`,
  );
}

/** Khoá chỉ được trả về một lần lúc tạo; CSDL chỉ giữ bản băm. */
export async function createApiKey(userId: number, rawName: unknown): Promise<{ id: number; key: string; prefix: string }> {
  if (!(await getUser(userId))) throw new AccountError('Không tìm thấy tài khoản');
  const name = cleanName(rawName, 'Tên khoá');
  const key = KEY_PREFIX + crypto.randomBytes(24).toString('base64url');
  const prefix = key.slice(0, 10);
  const row = await db.get<{ id: number }>(
    'INSERT INTO api_keys (user_id, name, prefix, key_hash, created_at) VALUES (?, ?, ?, ?, ?) RETURNING id',
    userId,
    name,
    prefix,
    hashToken(key),
    now(),
  );
  return { id: row!.id, key, prefix };
}

export async function revokeApiKey(id: number): Promise<boolean> {
  if (!Number.isInteger(id)) return false;
  return (await db.run('UPDATE api_keys SET revoked = 1 WHERE id = ?', id)) > 0;
}

/** Khoá hợp lệ thì hành động với đúng quyền của tài khoản sở hữu nó. */
export async function authenticateApiKey(key: string): Promise<{ user: User; keyId: number } | null> {
  if (!key.startsWith(KEY_PREFIX)) return null;
  const row = await db.get<{ id: number; user_id: number; last_used_at: number | null }>(
    'SELECT id, user_id, last_used_at FROM api_keys WHERE key_hash = ? AND revoked = 0',
    hashToken(key),
  );
  if (!row) return null;
  const user = await getUser(row.user_id);
  if (!user?.active) return null;
  if (!row.last_used_at || now() - row.last_used_at > 60) await db.run('UPDATE api_keys SET last_used_at = ? WHERE id = ?', now(), row.id);
  return { user, keyId: row.id };
}

// ── Đếm lần đăng nhập sai (dùng chung cho mọi tiến trình web) ────────

/**
 * Đếm lần THẤT BẠI (đăng nhập sai, nhập sai mật khẩu hiện tại) theo khoá trong một cửa sổ thời gian, lưu trong
 * CSDL để chạy nhiều tiến trình web sau load balancer vẫn chung một bộ đếm. Lần thành công không bị tính,
 * nên cả văn phòng đăng nhập sau một NAT/proxy không tự khoá lẫn nhau.
 */
export function failureCounter(prefix: string, max: number, windowSeconds: number) {
  const key = (k: string) => `${prefix}:${k}`;
  return {
    async blocked(k: string): Promise<boolean> {
      const row = await db.get<{ n: number }>('SELECT COUNT(*) AS n FROM login_failures WHERE key = ? AND at > ?', key(k), now() - windowSeconds);
      return (row?.n ?? 0) >= max;
    },
    async fail(k: string): Promise<void> {
      await db.run('INSERT INTO login_failures (key, at) VALUES (?, ?)', key(k), now());
      if (Math.random() < 0.05) await db.run('DELETE FROM login_failures WHERE at <= ?', now() - 24 * 3600);
    },
    async reset(k: string): Promise<void> {
      await db.run('DELETE FROM login_failures WHERE key = ?', key(k));
    },
  };
}

// ── Cài đặt chung ────────────────────────────────────────────────────

/**
 * Giá trị cài đặt đọc ở MỌI yêu cầu (khách có được vào không…): giữ trong RAM vài giây thay vì hỏi CSDL mỗi
 * lần. Tiến trình đổi cài đặt thấy ngay; tiến trình web khác thấy sau tối đa SETTING_TTL_MS.
 */
const SETTING_TTL_MS = 5000;
const settingCache = new Map<string, { value: string | undefined; at: number }>();
async function setting(key: string): Promise<string | undefined> {
  const hit = settingCache.get(key);
  if (hit && Date.now() - hit.at < SETTING_TTL_MS) return hit.value;
  const value = await kvGet(key);
  settingCache.set(key, { value, at: Date.now() });
  return value;
}
async function setSetting(key: string, value: string): Promise<void> {
  await kvSet(key, value);
  settingCache.set(key, { value, at: Date.now() });
}

/**
 * Khách (chưa đăng nhập) được hỏi trên dữ liệu chung hay không. Mặc định TẮT: chỉ bật khi quản trị viên
 * chủ động bật trong tab Quản trị, để máy chủ mở ra mạng nội bộ không vô tình cho người ngoài đọc dữ liệu.
 */
export const guestAccessEnabled = async () => (await setting('guest_access')) === '1';
export const setGuestAccess = (enabled: boolean) => setSetting('guest_access', enabled ? '1' : '0');

/** Phòng ban nhận các thông báo từ nhóm WhatsApp (null = dữ liệu chung). */
export async function whatsappDepartmentId(): Promise<number | null> {
  const id = Number(await setting('wa_department_id'));
  return id && (await getDepartment(id)) ? id : null;
}
export async function setWhatsappDepartment(id: number | null): Promise<void> {
  if (id !== null && !(await getDepartment(id))) throw new AccountError('Phòng ban không tồn tại');
  await setSetting('wa_department_id', id === null ? '' : String(id));
}

// ── Tài khoản quản trị đầu tiên ──────────────────────────────────────

export const adminPasswordFile = path.join(config.dataDir, 'admin-code.txt');

/**
 * Lần chạy đầu chưa có tài khoản nào: tạo "admin" với mật khẩu lấy từ ADMIN_CODE,
 * hoặc từ data/admin-code.txt (tự sinh nếu chưa có).
 */
export async function ensureBootstrapAdmin(): Promise<{ created: boolean; passwordSource: 'env' | 'file' | null }> {
  if (await db.get('SELECT 1 FROM users LIMIT 1')) return { created: false, passwordSource: null };
  let password = config.web.adminCode;
  let passwordSource: 'env' | 'file' = 'env';
  if (password.length < MIN_PASSWORD) {
    passwordSource = 'file';
    password = readAdminFile() ?? writeAdminFile();
    if (password.length < MIN_PASSWORD) password = writeAdminFile();
  }
  try {
    await createUser({ username: 'admin', displayName: 'Quản trị viên', password, role: 'admin' });
  } catch (err) {
    // Tiến trình web khác vừa tạo trước (khởi động cùng lúc): không phải lỗi.
    if (err instanceof AccountError && (await db.get('SELECT 1 FROM users LIMIT 1'))) return { created: false, passwordSource: null };
    throw err;
  }
  return { created: true, passwordSource };
}

function readAdminFile(): string | null {
  try {
    return fs.readFileSync(adminPasswordFile, 'utf8').trim() || null;
  } catch {
    return null;
  }
}

function writeAdminFile(): string {
  const password = randomPassword();
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.writeFileSync(adminPasswordFile, password + '\n', { mode: 0o600 });
  return password;
}

/** Đặt lại mật khẩu của "admin" (tạo lại nếu đã bị xoá) và ghi mật khẩu mới vào data/admin-code.txt. */
export async function resetAdminPassword(): Promise<void> {
  const password = writeAdminFile();
  const existing = await db.get<{ id: number }>("SELECT id FROM users WHERE username = 'admin'");
  if (existing) {
    await db.run("UPDATE users SET password_hash = ?, role = 'admin', active = 1 WHERE id = ?", await hashPassword(password), existing.id);
    await dropUserSessions(existing.id);
  } else {
    await createUser({ username: 'admin', displayName: 'Quản trị viên', password, role: 'admin' });
  }
}
