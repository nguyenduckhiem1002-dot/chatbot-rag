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

export const config = {
  root,
  dataDir,
  dbPath: path.join(dataDir, 'app.db'),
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
  },
  imageOcr: bool(env.IMAGE_OCR, true),

  embedding: {
    provider: str(env.EMBEDDING_PROVIDER, 'local') as 'local' | 'openai',
    model: str(env.EMBEDDING_MODEL, 'Xenova/bge-m3'),
    dtype: str(env.EMBEDDING_DTYPE, ''),
    baseUrl: str(env.EMBEDDING_BASE_URL, ''),
    apiKey: str(env.EMBEDDING_API_KEY, ''),
  },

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
