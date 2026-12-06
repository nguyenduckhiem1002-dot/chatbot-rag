// Nhật ký thao tác quản trị: ai, lúc nào, làm gì, với đối tượng nào. Chỉ ghi, không sửa/xoá qua ứng dụng.
import { db } from './db.ts';

export interface AuditActor {
  id: number;
  username: string;
}

export interface AuditEntry {
  id: number;
  at: number;
  actor_id: number | null;
  actor: string | null;
  action: string;
  target: string | null;
  detail: string | null;
  ip: string | null;
}

/** Trường nhạy cảm không bao giờ được ghi vào nhật ký, kể cả khi lỡ truyền vào. */
const SECRET_KEYS = /pass|key|token|secret/i;

function scrub(detail: Record<string, unknown> | undefined): string | null {
  if (!detail) return null;
  const clean = Object.fromEntries(Object.entries(detail).map(([k, v]) => [k, SECRET_KEYS.test(k) ? (v ? '[đã ẩn]' : v) : v]));
  return JSON.stringify(clean).slice(0, 4000);
}

/**
 * Ghi một dòng nhật ký. Lỗi ghi nhật ký không được làm hỏng thao tác chính (đã xong), chỉ in cảnh báo.
 */
export async function audit(
  actor: AuditActor | null,
  action: string,
  target: string | number | null,
  detail?: Record<string, unknown>,
  ip?: string | null,
): Promise<void> {
  try {
    await db.run(
      'INSERT INTO audit_log (at, actor_id, actor, action, target, detail, ip) VALUES (?, ?, ?, ?, ?, ?, ?)',
      Math.floor(Date.now() / 1000),
      actor?.id ?? null,
      actor?.username ?? null,
      action,
      target === null ? null : String(target),
      scrub(detail),
      ip ?? null,
    );
  } catch (err) {
    console.error('[audit] không ghi được nhật ký:', (err as Error).message);
  }
}

export async function listAudit(opts: { limit?: number; before?: number; action?: string } = {}): Promise<AuditEntry[]> {
  const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (opts.before) {
    where.push('id < ?');
    params.push(opts.before);
  }
  if (opts.action) {
    where.push('action = ?');
    params.push(opts.action);
  }
  return db.all<AuditEntry>(
    `SELECT * FROM audit_log${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`,
    ...params,
    limit,
  );
}
