import path from 'node:path';

const env = process.env;

function bool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === '') return fallback;
  return /^(1|true|yes|on)$/i.test(value.trim());
}

function str(value: string | undefined, fallback: string): string {
  return value === undefined || value.trim() === '' ? fallback : value.trim();
}

const root = path.resolve(import.meta.dirname, '..');
const dataDir = path.resolve(root, str(env.DATA_DIR, 'data'));

function int(value: string | undefined, fallback: number, min = 1): number {
  const n = Math.floor(Number(str(value, String(fallback))));
  return Number.isFinite(n) && n >= min ? n : fallback;
}

const role = str(env.ROLE, 'all').toLowerCase();

export const config = {
  root,
  dataDir,
  /** CSDL SQLite cũ (trước khi chuyển sang Postgres), chỉ dùng cho `npm run migrate-from-sqlite`. */
  dbPath: path.join(dataDir, 'app.db'),
  /**
   * Postgres cho production (vd postgres://user:pass@host:5432/chatbot). Để trống = Postgres nhúng (PGlite)
   * lưu ở data/pgdata: tiện cho chạy thử và test, không dành cho tải thật.
   */
  databaseUrl: str(env.DATABASE_URL, ''),
  pgliteDir: path.join(dataDir, 'pgdata'),
  /** Số kết nối tối đa tới Postgres của MỖI tiến trình. */
  dbPoolMax: int(env.DB_POOL_MAX, 10),
  /**
   * Vai trò tiến trình: all = web + nạp tài liệu + embedding + WhatsApp (một máy);
   * web = chỉ phục vụ web/API (chạy nhiều bản sau load balancer); worker = chỉ nạp tài liệu, embedding, WhatsApp.
   */
  role: (role === 'web' || role === 'worker' ? role : 'all') as 'all' | 'web' | 'worker',
  mediaDir: path.join(dataDir, 'media'),
  docsDir: env.DOCS_DIR?.trim() ? path.resolve(root, env.DOCS_DIR.trim()) : path.join(dataDir, 'docs'),
  authDir: path.join(dataDir, 'wa-auth'),
  modelsDir: env.MODELS_DIR?.trim() ? path.resolve(root, env.MODELS_DIR.trim()) : path.join(dataDir, 'models'),
  publicDir: path.join(root, 'public'),
  timezone: str(env.TIMEZONE, 'Asia/Ho_Chi_Minh'),
  /**
   * Tài liệu trong thư mục cấp 1 không trùng slug phòng ban nào: 'private' (mặc định) = chưa phân loại,
   * chỉ quản trị viên thấy; 'shared' = dữ liệu chung như trước đây.
   */
  docsUnmatchedFolders: (str(env.DOCS_UNMATCHED_FOLDERS, 'private').toLowerCase() === 'shared' ? 'shared' : 'private') as 'private' | 'shared',
  /** Tệp tài liệu lớn hơn ngần này MB thì bỏ qua, không đọc vào RAM. */
  docsMaxFileBytes: (Number(str(env.DOCS_MAX_FILE_MB, '100')) || 100) * 1024 * 1024,
  /** Mức log JSON của Fastify (vd info, warn). Để trống = tắt. */
  logLevel: str(env.LOG_LEVEL, ''),

  port: Number(str(env.PORT, '3000')),
  /** Số câu hỏi tối đa mỗi phút từ một địa chỉ IP. */
  chatPerMinute: Number(str(env.CHAT_PER_MINUTE, '20')) || 20,
  /**
   * Số lần đăng nhập SAI tối đa trong 10 phút cho một tên đăng nhập. Một địa chỉ IP được sai gấp 10 lần
   * con số này (cả văn phòng sau NAT/proxy dùng chung một IP).
   */
  loginPer10Min: Number(str(env.LOGIN_PER_10_MIN, '10')) || 10,
  host: str(env.HOST, '127.0.0.1'),
  trustProxy: bool(env.TRUST_PROXY, false),

  web: {
    /** Mật khẩu cho tài khoản "admin" được tạo ở lần chạy đầu tiên (xem accounts.ts). */
    adminCode: str(env.ADMIN_CODE, ''),
    /** null = tự nhận diện theo HTTPS của yêu cầu (req.protocol === 'https'). */
    cookieSecure: env.COOKIE_SECURE?.trim() ? bool(env.COOKIE_SECURE, false) : null,
  },

  llm: {
    baseUrl: str(env.LLM_BASE_URL, 'http://localhost:20128/v1'),
    apiKey: str(env.LLM_API_KEY, str(env.NINEROUTER_API_KEY, 'none')),
    model: str(env.LLM_MODEL, 'ag/gemini-4-hydrogen'),
    /** Số câu trả lời được sinh cùng lúc trên MỖI tiến trình web; vượt thì xếp hàng. */
    maxConcurrent: int(env.LLM_MAX_CONCURRENT, 8),
    /** Số câu hỏi được xếp hàng chờ tối đa; đầy thì trả 503 kèm Retry-After. */
    queueMax: int(env.LLM_QUEUE_MAX, 100, 0),
    /** Chờ trong hàng quá ngần này giây thì bỏ, trả 503. */
    queueTimeoutMs: int(env.LLM_QUEUE_TIMEOUT_SECONDS, 60) * 1000,
    /** Trần độ dài một câu trả lời (token). */
    maxTokens: int(env.LLM_MAX_TOKENS, 1500),
  },
  imageOcr: bool(env.IMAGE_OCR, true),

  embedding: {
    provider: str(env.EMBEDDING_PROVIDER, 'local') as 'local' | 'openai',
    model: str(env.EMBEDDING_MODEL, 'Xenova/bge-m3'),
    dtype: str(env.EMBEDDING_DTYPE, ''),
    baseUrl: str(env.EMBEDDING_BASE_URL, ''),
    apiKey: str(env.EMBEDDING_API_KEY, ''),
    /** Số chiều vector của model (bge-m3 = 1024). Cố định khi tạo CSDL; đổi model khác số chiều cần CSDL mới. */
    dim: int(env.EMBEDDING_DIM, 1024),
    /** Số đoạn mỗi lần gọi embedding và số lần gọi song song (dịch vụ GPU chịu được nhiều hơn CPU). */
    batch: int(env.EMBEDDING_BATCH, 16),
    concurrency: int(env.EMBEDDING_CONCURRENCY, 1),
    /** Số lần thử lại một lô khi dịch vụ embedding lỗi tạm thời (5xx, 429, mạng). */
    retries: int(env.EMBEDDING_RETRIES, 4, 0),
    timeoutMs: int(env.EMBEDDING_TIMEOUT_SECONDS, 60) * 1000,
  },
  /** Độ rộng tìm kiếm của chỉ mục HNSW: lớn hơn = chính xác hơn, chậm hơn. */
  hnswEfSearch: int(env.HNSW_EF_SEARCH, 100),

  wa: {
    enabled: bool(env.WA_ENABLED, true),
    groupJid: str(env.WA_GROUP_JID, ''),
    groupName: str(env.WA_GROUP_NAME, ''),
    pairingPhone: str(env.WA_PAIRING_PHONE, '').replace(/\D/g, ''),
    syncHistory: bool(env.WA_SYNC_HISTORY, true),
    logLevel: str(env.WA_LOG_LEVEL, 'silent'),
  },

  reports: {
    notifyWhatsapp: bool(env.REPORT_NOTIFY_WHATSAPP, true),
    fallbackJid: str(env.REPORT_FALLBACK_JID, ''),
  },
};
