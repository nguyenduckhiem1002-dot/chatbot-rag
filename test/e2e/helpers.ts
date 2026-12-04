import type { FastifyInstance } from 'fastify';

/** Đăng nhập để gọi /api/chat trong test E2E. Hiện người dùng thường không cần đăng nhập. */
export async function loginForTest(_app: FastifyInstance): Promise<Record<string, string> | undefined> {
  return undefined;
}
