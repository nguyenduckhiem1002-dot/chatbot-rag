import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import makeWASocket, {
  Browsers,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestWaWebVersion,
  getBinaryNodeChild,
  jidNormalizedUser,
  getContentType,
  normalizeMessageContent,
  useMultiFileAuthState,
  WAMessageStubType,
  type BinaryNode,
  type WAMessage,
  type WASocket,
} from 'baileys';
import pino from 'pino';
import qrcodeTerminal from 'qrcode-terminal';
import { whatsappDepartmentId } from './accounts.ts';
import { config } from './config.ts';
import { normalizeForSearch } from './text.ts';
import { extensionFor } from './extract.ts';
import { editAnnouncement, ingestAnnouncement, revokeAnnouncement } from './ingest.ts';
import { kvGet, kvSet, listLidSenders, nameSender, resolveSender } from './store.ts';

const MAX_MEDIA_BYTES = 25 * 1024 * 1024;
const HISTORY_BUFFER_LIMIT = 5000;

export interface GroupInfo {
  jid: string;
  name: string;
  size: number;
  /** Chỉ admin được nhắn. */
  announce: boolean;
  /** Là nhóm thông báo của một Community. */
  communityAnnounce: boolean;
  /** Là nhóm gốc của Community (chỉ chứa danh sách nhóm con, không có tin nhắn). */
  community?: boolean;
}

/**
 * Tìm nhóm theo tên (không phân biệt hoa thường, dấu, khoảng trắng thừa).
 * Community và nhóm thông báo của nó thường trùng tên, nên ưu tiên nhóm thông báo.
 * Trả về null khi không có hoặc có nhiều nhóm trùng tên mà không phân định được.
 */
export function pickGroupByName(groups: GroupInfo[], name: string): GroupInfo | null {
  const wanted = normalizeForSearch(name).replace(/\s+/g, ' ').trim();
  if (!wanted) return null;
  const matches = groups.filter((g) => !g.community && normalizeForSearch(g.name).replace(/\s+/g, ' ').trim() === wanted);
  const announce = matches.filter((g) => g.communityAnnounce);
  if (announce.length === 1) return announce[0]!;
  return matches.length === 1 ? matches[0]! : null;
}

export const waState = {
  enabled: config.wa.enabled,
  connection: (config.wa.enabled ? 'connecting' : 'disabled') as 'disabled' | 'connecting' | 'open' | 'close',
  qr: null as string | null,
  pairingCode: null as string | null,
  me: null as string | null,
  groups: [] as GroupInfo[],
  lastError: null as string | null,
  lastIngestAt: null as number | null,
  ingested: 0,
};

const logger = pino({ level: config.wa.logLevel });
let sock: WASocket | null = null;
let reconnectDelay = 2000;
let stopped = false;
let queue: Promise<void> = Promise.resolve();

/** Tin lịch sử của các nhóm, giữ tạm trong RAM để nạp lại khi quản trị viên chọn nhóm sau khi đã quét QR. */
const historyBuffer = new Map<string, WAMessage[]>();
let historyBuffered = 0;

/**
 * Nhóm đang nghe. Lưu trong CSDL (kv `wa_group_jid`) để tiến trình web (ROLE=web) chọn nhóm được cho tiến trình
 * worker; tiến trình chạy WhatsApp giữ bản sao trong RAM và dò thay đổi định kỳ (xem watchSharedState).
 */
let targetGroup = config.wa.groupJid;

export async function readTargetGroup(): Promise<string> {
  return (await kvGet('wa_group_jid')) || config.wa.groupJid;
}

export function getTargetGroup(): string {
  return targetGroup;
}

export async function setTargetGroup(jid: string): Promise<void> {
  await kvSet('wa_group_jid', jid);
  applyTargetGroup(jid);
}

function applyTargetGroup(jid: string): void {
  targetGroup = jid;
  const buffered = historyBuffer.get(jid) ?? [];
  historyBuffer.clear();
  historyBuffered = 0;
  if (buffered.length > 0) {
    console.log(`[whatsapp] nạp ${buffered.length} tin lịch sử của nhóm vừa chọn…`);
    for (const msg of buffered) enqueue(msg);
  }
}

function enqueueTask(fn: () => void | Promise<void>, label: string): void {
  queue = queue
    .then(fn)
    .catch((err) => console.error(`[whatsapp] ${label}:`, (err as Error).message));
}

function enqueue(msg: WAMessage): void {
  enqueueTask(() => handleMessage(msg), 'lỗi xử lý tin nhắn');
}

export function toByteSize(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
  if (value && typeof (value as { toNumber?: unknown }).toNumber === 'function') {
    const n = (value as { toNumber(): number }).toNumber();
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return 0;
    const n = Number(trimmed);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
  }
  return 0;
}

function toSeconds(value: unknown): number {
  if (typeof value === 'number') return value;
  if (value && typeof (value as { toNumber?: unknown }).toNumber === 'function') {
    return (value as { toNumber(): number }).toNumber();
  }
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : Math.floor(Date.now() / 1000);
}

/**
 * Nhóm kiểu mới chỉ cho biết mã ẩn danh (LID) của người gửi. Phiên WhatsApp có lưu bảng ánh xạ
 * LID → số điện thoại; tra ở đó để biết người đăng là ai và nhắn được cho họ khi có báo lỗi.
 */
async function phoneJidFor(jid: string | null | undefined): Promise<string | null> {
  if (!jid) return null;
  if (jid.endsWith('@s.whatsapp.net')) return jidNormalizedUser(jid);
  if (!jid.endsWith('@lid') || !sock) return null;
  try {
    const pn = await sock.signalRepository.lidMapping.getPNForLID(jid);
    return pn ? jidNormalizedUser(pn) : null;
  } catch {
    return null;
  }
}

/** Tra lại số điện thoại cho những tin đã nạp mà người đăng còn ở dạng mã ẩn danh. */
async function backfillSenders(): Promise<void> {
  let fixed = 0;
  for (const lid of await listLidSenders()) {
    const pnJid = await phoneJidFor(lid);
    if (pnJid) fixed += await resolveSender(lid, pnJid);
  }
  if (fixed > 0) console.log(`[whatsapp] đã tra được số điện thoại người đăng cho ${fixed} thông báo`);
}

function extractText(content: NonNullable<ReturnType<typeof normalizeMessageContent>>): string {
  if (content.conversation) return content.conversation;
  if (content.extendedTextMessage?.text) return content.extendedTextMessage.text;
  if (content.imageMessage?.caption) return content.imageMessage.caption;
  if (content.videoMessage?.caption) return content.videoMessage.caption;
  if (content.documentMessage?.caption) return content.documentMessage.caption;
  const poll = content.pollCreationMessage ?? content.pollCreationMessageV2 ?? content.pollCreationMessageV3;
  if (poll?.name) {
    const options = (poll.options ?? []).map((o) => `- ${o.optionName ?? ''}`).join('\n');
    return `Bình chọn: ${poll.name}\n${options}`;
  }
  const event = content.eventMessage;
  if (event?.name) {
    const when = event.startTime ? new Date(toSeconds(event.startTime) * 1000).toLocaleString('vi-VN', { timeZone: config.timezone }) : '';
    return [`Sự kiện: ${event.name}`, when && `Thời gian: ${when}`, event.location?.name && `Địa điểm: ${event.location.name}`, event.description]
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

async function handleMessage(msg: WAMessage): Promise<void> {
  const groupJid = getTargetGroup();
  const remoteJid = msg.key.remoteJid;
  if (!remoteJid || !msg.key.id) return;

  if (!groupJid) {
    // Chưa chọn nhóm: giữ tạm tin của các nhóm để nạp sau.
    if (remoteJid.endsWith('@g.us') && historyBuffered < HISTORY_BUFFER_LIMIT) {
      const list = historyBuffer.get(remoteJid) ?? [];
      list.push(msg);
      historyBuffer.set(remoteJid, list);
      historyBuffered++;
    }
    return;
  }
  if (remoteJid !== groupJid) return;

  const content = normalizeMessageContent(msg.message);
  if (!content) return;
  const type = getContentType(content);
  if (!type || type === 'protocolMessage' || type === 'reactionMessage' || type === 'senderKeyDistributionMessage') return;

  const text = extractText(content);
  const media = content.imageMessage ?? content.documentMessage ?? null;
  let file: { buffer: Buffer; name: string; mime: string } | null = null;

  if (media && sock) {
    const mime = (media.mimetype ?? 'application/octet-stream').split(';')[0]!.trim();
    const size = toByteSize(media.fileLength);
    const declaredName = content.documentMessage?.fileName ?? content.documentMessage?.title ?? null;
    const name = declaredName || `anh-${msg.key.id}${extensionFor(null, mime) || '.jpg'}`;
    if (size > MAX_MEDIA_BYTES) {
      console.warn(`[whatsapp] bỏ qua tệp quá lớn (${(size / 1e6).toFixed(1)}MB): ${name}`);
    } else {
      try {
        const buffer = await downloadMediaMessage(msg, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
        file = { buffer, name, mime };
      } catch (err) {
        console.warn(`[whatsapp] không tải được tệp ${name}:`, (err as Error).message);
      }
    }
  }
  if (!text.trim() && !file) return;

  // Nhóm kiểu mới dùng LID ẩn danh; ưu tiên số điện thoại thật nếu WhatsApp có gửi kèm.
  const participant = msg.key.participant ?? null;
  const participantAlt = msg.key.participantAlt ?? null;
  const pnJid = (await phoneJidFor(participantAlt)) ?? (await phoneJidFor(participant));
  const senderJid = msg.key.fromMe ? (sock?.user?.id ?? null) : (pnJid ?? participant);
  // Số điện thoại chỉ lưu ở sender_jid để nhắn báo lỗi; tên hiển thị không bao giờ là số điện thoại.
  const senderName = msg.pushName || (msg.key.fromMe ? 'Bot' : null);
  // Tin lịch sử không kèm tên hiển thị; khi người đó đăng tin mới thì điền tên cho cả các tin cũ.
  if (msg.pushName && senderJid && !msg.key.fromMe) await nameSender(senderJid, msg.pushName);

  const id = await ingestAnnouncement({
    messageId: msg.key.id,
    senderJid,
    senderName,
    ts: toSeconds(msg.messageTimestamp),
    text,
    file,
    departmentId: await whatsappDepartmentId(),
  });
  if (id) {
    waState.ingested++;
    waState.lastIngestAt = Date.now();
  }
}

async function refreshGroups(): Promise<void> {
  if (!sock) return;
  try {
    const all = await sock.groupFetchAllParticipating();
    waState.groups = Object.values(all)
      .map((g) => ({
        jid: g.id,
        name: g.subject,
        size: g.size ?? g.participants?.length ?? 0,
        announce: Boolean(g.announce),
        communityAnnounce: Boolean(g.isCommunityAnnounce),
        community: Boolean(g.isCommunity),
      }))
      .sort((a, b) => Number(b.communityAnnounce) - Number(a.communityAnnounce) || a.name.localeCompare(b.name, 'vi'));

    // Chưa chọn nhóm nhưng đã biết tên (WA_GROUP_NAME): tự chọn, để tin lịch sử lúc liên kết không bị bỏ lỡ.
    if (!getTargetGroup() && config.wa.groupName) {
      const picked = pickGroupByName(waState.groups, config.wa.groupName);
      if (picked) {
        console.log(`[whatsapp] tự chọn nhóm "${picked.name}" theo WA_GROUP_NAME`);
        await setTargetGroup(picked.jid);
      } else {
        console.log(`[whatsapp] không tìm được đúng một nhóm tên "${config.wa.groupName}" (WA_GROUP_NAME), cần chọn tay trong tab Quản trị`);
      }
    }

    const target = getTargetGroup();
    if (!target) {
      console.log('\n[whatsapp] Chưa chọn nhóm cần nghe. Mở tab "Quản trị" trên web để chọn, hoặc đặt WA_GROUP_JID trong .env:');
      for (const g of waState.groups) {
        console.log(`  ${g.communityAnnounce ? '📢' : g.announce ? '🔒' : '  '} ${g.name}  →  ${g.jid}`);
      }
      console.log('');
    } else {
      const found = waState.groups.find((g) => g.jid === target);
      console.log(`[whatsapp] đang nghe nhóm: ${found ? found.name : target + ' (tài khoản này không ở trong nhóm!)'}`);
    }
  } catch (err) {
    console.error('[whatsapp] không lấy được danh sách nhóm:', (err as Error).message);
  }
}

/**
 * Chuỗi QR ghép nối có dạng "...#ref,noiseKey,identityKey,advSecret,platform".
 * Baileys 7.0.1 chốt advSecret một lần cho cả lượt QR, nên khi khoá này đổi giữa chừng
 * (xem companion_reg_refresh bên dưới) phải tự thay vào chuỗi trước khi hiển thị.
 */
export function qrWithSecret(qr: string, advSecretKey: string): string {
  const parts = qr.split(',');
  if (parts.length < 5) return qr;
  parts[parts.length - 2] = advSecretKey;
  return parts.join(',');
}

/**
 * Phiên bản WhatsApp Web gắn sẵn trong Baileys cũ dần, và máy chủ từ chối liên kết thiết bị mới
 * từ bản cũ (điện thoại báo "không thể liên kết thiết bị"). Lấy phiên bản đang chạy thật mỗi lần kết nối.
 */
let waVersion: [number, number, number] | undefined;
async function latestWaVersion(): Promise<[number, number, number] | undefined> {
  try {
    const { version, isLatest } = await fetchLatestWaWebVersion({ signal: AbortSignal.timeout(8000) });
    if (isLatest) waVersion = version;
  } catch {
    // Không lấy được thì dùng bản đã biết gần nhất, hoặc bản gắn sẵn trong thư viện.
  }
  return waVersion;
}

async function connect(): Promise<void> {
  if (stopped) return;
  const { state, saveCreds } = await useMultiFileAuthState(config.authDir);
  const version = await latestWaVersion();
  let pairingRequested = false;
  let lastQr: string | null = null;

  const socket = makeWASocket({
    auth: state,
    logger,
    ...(version ? { version } : {}),
    // Kiểu "Desktop" mới được WhatsApp gửi lịch sử đầy đủ. Không dùng Browsers.macOS('Desktop'):
    // với baileys 7.0.1, tổ hợp đó bị máy chủ ngắt ngay sau bước bắt tay (lỗi 428), đã thử thực tế.
    browser: config.wa.syncHistory ? Browsers.windows('Desktop') : Browsers.macOS('Chrome'),
    syncFullHistory: config.wa.syncHistory,
    markOnlineOnConnect: false,
    generateHighQualityLinkPreview: false,
  });
  sock = socket;

  socket.ev.on('creds.update', saveCreds);

  const showQr = () => {
    if (!lastQr) return;
    const qr = qrWithSecret(lastQr, state.creds.advSecretKey);
    waState.qr = qr;
    console.log('\n[whatsapp] Quét mã QR bằng số WhatsApp của bot (Thiết bị đã liên kết → Liên kết thiết bị). Mã cũng hiện trong tab Quản trị trên web:');
    qrcodeTerminal.generate(qr, { small: true });
  };

  // Nhật ký cho bước liên kết, để biết điện thoại quét xong thì máy chủ trả về gì.
  socket.ws.on('CB:notification', (node: BinaryNode) => {
    if (!state.creds.me) console.log(`[whatsapp] (chưa liên kết) máy chủ gửi thông báo loại "${node.attrs.type ?? '?'}"`);
  });
  socket.ws.on('CB:iq,,pair-success', () => console.log('[whatsapp] điện thoại đã quét, đang hoàn tất liên kết…'));

  // Trước khi ghép nối xong, máy chủ có thể yêu cầu thiết bị đổi khoá bí mật dùng trong mã QR.
  // Baileys 7.0.1 không xử lý (và cũng không gửi được xác nhận vì chưa có creds.me), nên mã QR tiếp tục
  // mang khoá đã bị huỷ: điện thoại quét xong báo lỗi kết nối và không bao giờ liên kết được.
  // Cách xử lý theo WhatsApp Web và bản vá WhiskeySockets/Baileys#2765: tạo khoá mới rồi hiện lại mã QR.
  socket.ws.on('CB:notification,type:companion_reg_refresh', (node: BinaryNode) => {
    if (state.creds.me) return;
    if (!getBinaryNodeChild(node, 'companion_reg_refresh') && !getBinaryNodeChild(node, 'pair-device-rotate-qr')) return;
    state.creds.advSecretKey = randomBytes(32).toString('base64');
    void saveCreds();
    const attrs: Record<string, string> = { class: 'notification', type: 'companion_reg_refresh' };
    if (node.attrs.id) attrs.id = node.attrs.id;
    if (node.attrs.from) attrs.to = node.attrs.from;
    socket.sendNode({ tag: 'ack', attrs }).catch(() => {});
    console.log('[whatsapp] máy chủ vừa yêu cầu đổi khoá ghép nối: mã QR đã được làm mới, hãy quét lại mã đang hiện');
    showQr();
  });

  socket.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      lastQr = qr;
      waState.qr = qrWithSecret(qr, state.creds.advSecretKey);
      if (config.wa.pairingPhone && !state.creds.registered) {
        if (!pairingRequested) {
          pairingRequested = true;
          try {
            const code = await socket.requestPairingCode(config.wa.pairingPhone);
            waState.pairingCode = code;
            console.log(`\n[whatsapp] Mã ghép nối: ${code}\n  WhatsApp → Thiết bị đã liên kết → Liên kết thiết bị → Liên kết bằng số điện thoại.\n`);
          } catch (err) {
            console.error('[whatsapp] không lấy được mã ghép nối:', (err as Error).message);
          }
        }
      } else {
        showQr();
      }
    }

    if (connection === 'connecting') waState.connection = 'connecting';

    if (connection === 'open') {
      waState.connection = 'open';
      lastQr = null;
      waState.qr = null;
      waState.pairingCode = null;
      waState.lastError = null;
      waState.me = socket.user?.id?.split(':')[0]?.split('@')[0] ?? null;
      reconnectDelay = 2000;
      console.log(`[whatsapp] đã kết nối với số +${waState.me}`);
      await refreshGroups();
      await backfillSenders().catch((err) => console.error('[whatsapp] không tra được người đăng:', (err as Error).message));
    }

    if (connection === 'close') {
      waState.connection = 'close';
      const error = lastDisconnect?.error as { output?: { statusCode?: number }; message?: string } | undefined;
      const statusCode = error?.output?.statusCode;
      waState.lastError = error?.message ?? null;
      // Mã QR / mã ghép nối của phiên vừa đóng không còn dùng được: gỡ đi để web không hiện mã chết.
      waState.qr = null;
      waState.pairingCode = null;
      if (stopped) return;

      if (statusCode === DisconnectReason.loggedOut) {
        console.warn('[whatsapp] thiết bị đã bị đăng xuất. Xoá phiên cũ, cần quét QR lại.');
        await fs.promises.rm(config.authDir, { recursive: true, force: true });
        waState.me = null;
        reconnectDelay = 2000;
      } else if (statusCode !== DisconnectReason.restartRequired) {
        console.warn(`[whatsapp] mất kết nối (${statusCode ?? '?'}: ${error?.message ?? 'không rõ'}), thử lại sau ${reconnectDelay / 1000}s`);
      }
      // Hết lượt QR mà chưa ai quét (408 khi chưa liên kết) không phải lỗi mạng: lấy mã mới ngay, không giãn thời gian chờ.
      const qrExpired = statusCode === DisconnectReason.timedOut && !state.creds.registered;
      if (qrExpired) reconnectDelay = 2000;
      const delay = statusCode === DisconnectReason.restartRequired ? 0 : reconnectDelay;
      if (!qrExpired) reconnectDelay = Math.min(reconnectDelay * 2, 60_000);
      setTimeout(() => {
        connect().catch((err) => console.error('[whatsapp] không kết nối lại được:', (err as Error).message));
      }, delay);
    }
  });

  socket.ev.on('messages.upsert', ({ messages }) => {
    for (const msg of messages) enqueue(msg);
  });

  socket.ev.on('messaging-history.set', ({ messages }) => {
    for (const msg of messages) enqueue(msg);
  });

  socket.ev.on('messages.update', (updates) => {
    const groupJid = getTargetGroup();
    for (const { key, update } of updates) {
      if (!key.id || !groupJid || key.remoteJid !== groupJid) continue;
      const id = key.id;

      if (update.messageStubType === WAMessageStubType.REVOKE || update.message === null) {
        enqueueTask(async () => {
          if (await revokeAnnouncement(id)) console.log(`[whatsapp] thông báo ${id} đã bị thu hồi, gỡ khỏi chỉ mục`);
        }, 'lỗi thu hồi thông báo');
        continue;
      }

      const edited = normalizeMessageContent(update.message?.editedMessage?.message ?? undefined);
      if (edited) {
        const text = extractText(edited);
        enqueueTask(async () => {
          if (await editAnnouncement(id, text, toSeconds(update.messageTimestamp))) {
            console.log(`[whatsapp] thông báo ${id} đã được sửa, cập nhật chỉ mục`);
          }
        }, 'lỗi cập nhật thông báo');
      }
    }
  });

  socket.ev.on('groups.upsert', () => void refreshGroups());
  socket.ev.on('groups.update', (updates) => {
    for (const u of updates) {
      const group = waState.groups.find((g) => g.jid === u.id);
      if (group && u.subject) group.name = u.subject;
    }
  });
}

// ── Trạng thái dùng chung giữa tiến trình worker và các tiến trình web ──

export type SharedWaState = Omit<typeof waState, 'enabled'> & { enabled: boolean; groupJid: string; updatedAt: number };

let sharedTimer: NodeJS.Timeout | null = null;
let lastPublished = '';

/**
 * Tiến trình chạy WhatsApp ghi trạng thái (mã QR, kết nối, danh sách nhóm) vào CSDL để tab Quản trị trên
 * tiến trình web khác đọc được, và dò nhóm được chọn từ tiến trình web.
 */
async function syncSharedState(): Promise<void> {
  const jid = await readTargetGroup();
  if (jid && jid !== targetGroup) applyTargetGroup(jid);
  const snapshot = JSON.stringify({ ...waState, groupJid: targetGroup });
  if (snapshot === lastPublished) return;
  lastPublished = snapshot;
  await kvSet('wa_state', JSON.stringify({ ...JSON.parse(snapshot), updatedAt: Date.now() }));
}

/** Đọc trạng thái WhatsApp do tiến trình worker ghi (dùng ở tiến trình web, ROLE=web). */
export async function readSharedWaState(): Promise<SharedWaState | null> {
  const raw = await kvGet('wa_state');
  if (!raw) return null;
  try {
    return JSON.parse(raw) as SharedWaState;
  } catch {
    return null;
  }
}

export async function startWhatsApp(): Promise<void> {
  if (!config.wa.enabled) {
    console.log('[whatsapp] đang tắt (WA_ENABLED=false)');
    await kvSet('wa_state', JSON.stringify({ ...waState, groupJid: '', updatedAt: Date.now() })).catch(() => {});
    return;
  }
  stopped = false;
  targetGroup = await readTargetGroup();
  sharedTimer ??= setInterval(() => {
    syncSharedState().catch((err) => console.error('[whatsapp] không đồng bộ được trạng thái:', (err as Error).message));
  }, 3000);
  await connect();
}

export function stopWhatsApp(): void {
  stopped = true;
  if (sharedTimer) clearInterval(sharedTimer);
  sharedTimer = null;
  try {
    sock?.end(undefined);
  } catch {
    // socket đã đóng
  }
  sock = null;
}

/** Gửi tin nhắn riêng (dùng để báo lỗi biểu mẫu cho người đăng). */
export async function sendDirectMessage(jid: string, text: string): Promise<void> {
  if (!sock || waState.connection !== 'open') throw new Error('WhatsApp chưa kết nối');
  await sock.sendMessage(jid, { text });
}
