// Tài khoản, vai trò, phòng ban (phân vùng dữ liệu) và API key.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.ts';
import { UNCLASSIFIED_DEPARTMENT, kvGet, kvSet, sql, type Visibility } from './store.ts';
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

sql.run(`CREATE TABLE IF NOT EXISTS departments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  slug TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
)`);
sql.run(`CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('admin', 'manager', 'user')),
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
)`);
sql.run(`CREATE TABLE IF NOT EXISTS user_departments (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  department_id INTEGER NOT NULL REFERENCES departments(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, department_id)
)`);
sql.run(`CREATE TABLE IF NOT EXISTS api_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked INTEGER NOT NULL DEFAULT 0
)`);
sql.run(`CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
)`);
sql.run('CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id)');

// ── Mật khẩu ─────────────────────────────────────────────────────────

const MIN_PASSWORD = 8;

function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 32);
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

function verifyPassword(password: string, stored: string): boolean {
  const [scheme, saltB64, hashB64] = stored.split('$');
  if (scheme !== 'scrypt' || !saltB64 || !hashB64) return false;
  const expected = Buffer.from(hashB64, 'base64');
  const actual = crypto.scryptSync(password, Buffer.from(saltB64, 'base64'), expected.length);
  return crypto.timingSafeEqual(actual, expected);
}

/** Dùng khi tên đăng nhập không tồn tại, để thời gian phản hồi không tiết lộ điều đó. */
const DUMMY_HASH = hashPassword(crypto.randomBytes(8).toString('hex'));

function checkPassword(password: string): void {
  if (password.length < MIN_PASSWORD) throw new AccountError(`Mật khẩu cần ít nhất ${MIN_PASSWORD} ký tự`);
  if (password.length > 200) throw new AccountError('Mật khẩu quá dài');
}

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

export function listDepartments(): DepartmentInfo[] {
  return sql.all<DepartmentInfo>(
    `SELECT d.*,
            (SELECT COUNT(*) FROM user_departments ud WHERE ud.department_id = d.id) AS members,
            (SELECT COUNT(*) FROM sources s WHERE s.department_id = d.id AND s.deleted = 0) AS sources
     FROM departments d ORDER BY d.name COLLATE NOCASE`,
  );
}

export function getDepartment(id: number): Department | undefined {
  return sql.get<Department>('SELECT * FROM departments WHERE id = ?', id);
}

export function getDepartmentBySlug(slug: string): Department | undefined {
  return sql.get<Department>('SELECT * FROM departments WHERE slug = ?', slug);
}

export const departmentDir = (department: Department) => path.join(config.docsDir, department.slug);

export function createDepartment(rawName: unknown): Department {
  const name = cleanName(rawName, 'Tên phòng ban');
  const slug = slugify(name);
  if (!slug) throw new AccountError('Tên phòng ban cần có chữ cái hoặc chữ số');
  if (sql.get('SELECT 1 FROM departments WHERE name = ? OR slug = ?', name, slug)) throw new AccountError('Đã có phòng ban trùng tên');
  const { lastInsertRowid } = sql.run('INSERT INTO departments (name, slug, created_at) VALUES (?, ?, ?)', name, slug, now());
  const department = getDepartment(Number(lastInsertRowid))!;
  fs.mkdirSync(departmentDir(department), { recursive: true });
  return department;
}

export function renameDepartment(id: number, rawName: unknown): Department {
  const department = getDepartment(id);
  if (!department) throw new AccountError('Không tìm thấy phòng ban');
  const name = cleanName(rawName, 'Tên phòng ban');
  if (sql.get('SELECT 1 FROM departments WHERE name = ? AND id <> ?', name, id)) throw new AccountError('Đã có phòng ban trùng tên');
  sql.run('UPDATE departments SET name = ? WHERE id = ?', name, id);
  return getDepartment(id)!;
}

/**
 * Chỉ xoá được phòng ban trống. Nếu tự chuyển dữ liệu của nó sang "chung" thì tài liệu riêng
 * sẽ thành công khai với mọi người, nên bắt quản trị viên chuyển hoặc xoá dữ liệu trước.
 */
export function deleteDepartment(id: number): void {
  const department = getDepartment(id);
  if (!department) throw new AccountError('Không tìm thấy phòng ban');
  const sources = sql.get<{ n: number }>('SELECT COUNT(*) AS n FROM sources WHERE department_id = ?', id)?.n ?? 0;
  if (sources > 0) throw new AccountError(`Phòng ban còn ${sources} thông báo/tài liệu. Hãy chuyển hoặc xoá chúng trước.`);
  if (kvGet('wa_department_id') === String(id)) throw new AccountError('Nhóm WhatsApp đang gắn với phòng ban này. Hãy đổi phân vùng của nhóm trước.');
  const dir = departmentDir(department);
  if (fs.existsSync(dir) && fs.readdirSync(dir).length > 0) throw new AccountError('Thư mục tài liệu của phòng ban còn tệp. Hãy xoá hoặc chuyển tệp trước.');
  sql.transaction(() => {
    sql.run('DELETE FROM user_departments WHERE department_id = ?', id);
    sql.run('DELETE FROM departments WHERE id = ?', id);
  });
  fs.rmSync(dir, { recursive: true, force: true });
}

/** Chỉ id và tên phòng ban, không đếm thành viên/nguồn: dùng ở /api/session (mỗi lần tải trang). */
export function listDepartmentNames(): { id: number; name: string }[] {
  return sql.all<{ id: number; name: string }>('SELECT id, name FROM departments ORDER BY name COLLATE NOCASE');
}

/**
 * Phòng ban của một tài liệu theo đường dẫn tương đối trong thư mục tài liệu:
 * - tệp ở ngay thư mục gốc: dữ liệu chung (null);
 * - nằm trong thư mục cấp 1 trùng slug của một phòng ban: phòng ban đó;
 * - nằm trong thư mục cấp 1 khác: "chưa phân loại", chỉ quản trị viên thấy (mặc định), hoặc dữ liệu chung
 *   nếu đặt DOCS_UNMATCHED_FOLDERS=shared. Mặc định đóng để một thư mục đặt tên tự do (vd "Luong-2026")
 *   không bao giờ tự thành công khai cho mọi tài khoản và cả khách.
 */
export function departmentIdForDocPath(relativePath: string): number | null {
  const parts = relativePath.split(/[\\/]/);
  if (parts.length < 2) return null;
  const department = getDepartmentBySlug(parts[0]!);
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
}

function toUser(record: UserRecord): User {
  return {
    id: record.id,
    username: record.username,
    display_name: record.display_name,
    role: record.role,
    active: Boolean(record.active),
    created_at: record.created_at,
    departments: sql
      .all<{ department_id: number }>('SELECT department_id FROM user_departments WHERE user_id = ? ORDER BY department_id', record.id)
      .map((r) => r.department_id),
  };
}

export function listUsers(): User[] {
  return sql.all<UserRecord>('SELECT * FROM users ORDER BY username COLLATE NOCASE').map(toUser);
}

export function getUser(id: number): User | undefined {
  const record = sql.get<UserRecord>('SELECT * FROM users WHERE id = ?', id);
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

function cleanDepartments(raw: unknown): number[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new AccountError('Danh sách phòng ban không hợp lệ');
  const ids = [...new Set(raw.map(Number))];
  for (const id of ids) if (!Number.isInteger(id) || !getDepartment(id)) throw new AccountError('Phòng ban không tồn tại');
  return ids;
}

function setDepartments(userId: number, ids: number[]): void {
  sql.run('DELETE FROM user_departments WHERE user_id = ?', userId);
  for (const id of ids) sql.run('INSERT INTO user_departments (user_id, department_id) VALUES (?, ?)', userId, id);
}

export function createUser(input: { username: unknown; displayName?: unknown; password: unknown; role?: unknown; departments?: unknown }): User {
  const username = cleanUsername(input.username);
  const password = String(input.password ?? '');
  checkPassword(password);
  const role = cleanRole(input.role ?? 'user');
  const departments = cleanDepartments(input.departments);
  const displayName = input.displayName ? cleanName(input.displayName, 'Tên hiển thị') : username;
  if (sql.get('SELECT 1 FROM users WHERE username = ?', username)) throw new AccountError('Tên đăng nhập đã tồn tại');
  return sql.transaction(() => {
    const { lastInsertRowid } = sql.run(
      'INSERT INTO users (username, display_name, password_hash, role, active, created_at) VALUES (?, ?, ?, ?, 1, ?)',
      username,
      displayName,
      hashPassword(password),
      role,
      now(),
    );
    setDepartments(Number(lastInsertRowid), departments);
    return getUser(Number(lastInsertRowid))!;
  });
}

function activeAdminCount(exceptId?: number): number {
  return (
    sql.get<{ n: number }>("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND active = 1 AND id <> ?", exceptId ?? -1)?.n ?? 0
  );
}

export function updateUser(
  id: number,
  patch: { displayName?: unknown; role?: unknown; active?: unknown; departments?: unknown; password?: unknown },
): User {
  const user = getUser(id);
  if (!user) throw new AccountError('Không tìm thấy tài khoản');
  const role = patch.role === undefined ? user.role : cleanRole(patch.role);
  const active = patch.active === undefined ? user.active : Boolean(patch.active);
  if (user.role === 'admin' && user.active && (role !== 'admin' || !active) && activeAdminCount(id) === 0) {
    throw new AccountError('Phải còn ít nhất một quản trị viên đang hoạt động');
  }
  const displayName = patch.displayName === undefined ? user.display_name : cleanName(patch.displayName, 'Tên hiển thị');
  const departments = patch.departments === undefined ? undefined : cleanDepartments(patch.departments);
  const password = patch.password === undefined || patch.password === '' ? undefined : String(patch.password);
  if (password !== undefined) checkPassword(password);

  return sql.transaction(() => {
    sql.run('UPDATE users SET display_name = ?, role = ?, active = ? WHERE id = ?', displayName, role, active ? 1 : 0, id);
    if (password !== undefined) sql.run('UPDATE users SET password_hash = ? WHERE id = ?', hashPassword(password), id);
    if (departments) setDepartments(id, departments);
    return getUser(id)!;
  });
}

export function deleteUser(id: number): void {
  const user = getUser(id);
  if (!user) throw new AccountError('Không tìm thấy tài khoản');
  if (user.role === 'admin' && user.active && activeAdminCount(id) === 0) {
    throw new AccountError('Phải còn ít nhất một quản trị viên đang hoạt động');
  }
  sql.transaction(() => {
    sql.run('DELETE FROM sessions WHERE user_id = ?', id);
    sql.run('DELETE FROM api_keys WHERE user_id = ?', id);
    sql.run('DELETE FROM user_departments WHERE user_id = ?', id);
    sql.run('DELETE FROM users WHERE id = ?', id);
  });
}

export function changeOwnPassword(id: number, current: string, next: string): void {
  const record = sql.get<UserRecord>('SELECT * FROM users WHERE id = ?', id);
  if (!record || !verifyPassword(current, record.password_hash)) throw new AccountError('Mật khẩu hiện tại không đúng');
  checkPassword(next);
  sql.run('UPDATE users SET password_hash = ? WHERE id = ?', hashPassword(next), id);
}

export function verifyLogin(username: string, password: string): User | null {
  const record = sql.get<UserRecord>('SELECT * FROM users WHERE username = ?', username.trim().toLowerCase());
  const ok = verifyPassword(password, record?.password_hash ?? DUMMY_HASH);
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

// ── Phiên đăng nhập & API key ────────────────────────────────────────

export const SESSION_TTL_SECONDS = 7 * 24 * 3600;
const KEY_PREFIX = 'crk_';
const hashToken = (raw: string) => crypto.createHash('sha256').update(raw).digest('hex');

export function createSession(userId: number): string {
  const ts = now();
  sql.run('DELETE FROM sessions WHERE expires_at <= ?', ts);
  const sid = crypto.randomBytes(24).toString('hex');
  sql.run(
    'INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
    hashToken(sid),
    userId,
    ts,
    ts + SESSION_TTL_SECONDS,
  );
  return sid;
}

export function getSessionUser(sid: string): User | null {
  const tokenHash = hashToken(sid);
  const row = sql.get<{ user_id: number; expires_at: number }>(
    'SELECT user_id, expires_at FROM sessions WHERE token_hash = ?',
    tokenHash,
  );
  if (!row) return null;
  if (row.expires_at <= now()) {
    sql.run('DELETE FROM sessions WHERE token_hash = ?', tokenHash);
    return null;
  }
  const user = getUser(row.user_id);
  if (!user?.active) {
    sql.run('DELETE FROM sessions WHERE token_hash = ?', tokenHash);
    return null;
  }
  return user;
}

export function deleteSession(sid: string): void {
  sql.run('DELETE FROM sessions WHERE token_hash = ?', hashToken(sid));
}

export function dropUserSessions(userId: number, exceptSid?: string): void {
  if (exceptSid) {
    sql.run('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?', userId, hashToken(exceptSid));
  } else {
    sql.run('DELETE FROM sessions WHERE user_id = ?', userId);
  }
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

export function listApiKeys(): ApiKeyInfo[] {
  return sql.all<ApiKeyInfo>(
    `SELECT k.id, k.user_id, u.username, k.name, k.prefix, k.created_at, k.last_used_at, k.revoked
     FROM api_keys k JOIN users u ON u.id = k.user_id ORDER BY k.created_at DESC`,
  );
}

/** Khoá chỉ được trả về một lần lúc tạo; CSDL chỉ giữ bản băm. */
export function createApiKey(userId: number, rawName: unknown): { id: number; key: string; prefix: string } {
  if (!getUser(userId)) throw new AccountError('Không tìm thấy tài khoản');
  const name = cleanName(rawName, 'Tên khoá');
  const key = KEY_PREFIX + crypto.randomBytes(24).toString('base64url');
  const prefix = key.slice(0, 10);
  const { lastInsertRowid } = sql.run(
    'INSERT INTO api_keys (user_id, name, prefix, key_hash, created_at) VALUES (?, ?, ?, ?, ?)',
    userId,
    name,
    prefix,
    hashToken(key),
    now(),
  );
  return { id: Number(lastInsertRowid), key, prefix };
}

export function revokeApiKey(id: number): boolean {
  return Number(sql.run('UPDATE api_keys SET revoked = 1 WHERE id = ?', id).changes) > 0;
}

/** Khoá hợp lệ thì hành động với đúng quyền của tài khoản sở hữu nó. */
export function authenticateApiKey(key: string): { user: User; keyId: number } | null {
  if (!key.startsWith(KEY_PREFIX)) return null;
  const row = sql.get<{ id: number; user_id: number; last_used_at: number | null }>(
    'SELECT id, user_id, last_used_at FROM api_keys WHERE key_hash = ? AND revoked = 0',
    hashToken(key),
  );
  if (!row) return null;
  const user = getUser(row.user_id);
  if (!user?.active) return null;
  if (!row.last_used_at || now() - row.last_used_at > 60) sql.run('UPDATE api_keys SET last_used_at = ? WHERE id = ?', now(), row.id);
  return { user, keyId: row.id };
}

// ── Cài đặt chung ────────────────────────────────────────────────────

/** Khách chưa đăng nhập có được hỏi đáp trên dữ liệu chung không (mặc định: có). */
/**
 * Khách (chưa đăng nhập) được hỏi trên dữ liệu chung hay không. Mặc định TẮT: chỉ bật khi quản trị viên
 * chủ động bật trong tab Quản trị, để máy chủ mở ra mạng nội bộ không vô tình cho người ngoài đọc dữ liệu.
 */
export const guestAccessEnabled = () => kvGet('guest_access') === '1';
export const setGuestAccess = (enabled: boolean) => kvSet('guest_access', enabled ? '1' : '0');

/** Phòng ban nhận các thông báo từ nhóm WhatsApp (null = dữ liệu chung). */
export function whatsappDepartmentId(): number | null {
  const id = Number(kvGet('wa_department_id'));
  return id && getDepartment(id) ? id : null;
}
export function setWhatsappDepartment(id: number | null): void {
  if (id !== null && !getDepartment(id)) throw new AccountError('Phòng ban không tồn tại');
  kvSet('wa_department_id', id === null ? '' : String(id));
}

// ── Tài khoản quản trị đầu tiên ──────────────────────────────────────

export const adminPasswordFile = path.join(config.dataDir, 'admin-code.txt');

/**
 * Lần chạy đầu chưa có tài khoản nào: tạo "admin" với mật khẩu lấy từ ADMIN_CODE,
 * hoặc từ data/admin-code.txt (tự sinh nếu chưa có).
 */
export function ensureBootstrapAdmin(): { created: boolean; passwordSource: 'env' | 'file' | null } {
  if (sql.get('SELECT 1 FROM users LIMIT 1')) return { created: false, passwordSource: null };
  let password = config.web.adminCode;
  let passwordSource: 'env' | 'file' = 'env';
  if (password.length < MIN_PASSWORD) {
    passwordSource = 'file';
    password = readAdminFile() ?? writeAdminFile();
    if (password.length < MIN_PASSWORD) password = writeAdminFile();
  }
  createUser({ username: 'admin', displayName: 'Quản trị viên', password, role: 'admin' });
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
  const password = crypto.randomBytes(12).toString('base64url');
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.writeFileSync(adminPasswordFile, password + '\n', { mode: 0o600 });
  return password;
}

/** Đặt lại mật khẩu của "admin" (tạo lại nếu đã bị xoá) và ghi mật khẩu mới vào data/admin-code.txt. */
export function resetAdminPassword(): void {
  const password = writeAdminFile();
  const existing = sql.get<{ id: number }>("SELECT id FROM users WHERE username = 'admin'");
  if (existing) {
    sql.run("UPDATE users SET password_hash = ?, role = 'admin', active = 1 WHERE id = ?", hashPassword(password), existing.id);
    dropUserSessions(existing.id);
  } else {
    createUser({ username: 'admin', displayName: 'Quản trị viên', password, role: 'admin' });
  }
}
