import { config } from './config.ts';
import { addReport, getResource, getSource, recentlyNotified, setReportStatus, type ReportRow } from './store.ts';
import { formatDateTime, truncate } from './text.ts';
import { sendDirectMessage, waState } from './whatsapp.ts';

/** Không nhắn lại người đăng về cùng một biểu mẫu trong khoảng này (báo lỗi vẫn được lưu). */
const NOTIFY_COOLDOWN_SECONDS = 6 * 3600;

export interface ReportResult {
  id: number;
  status: ReportRow['notify_status'];
  message: string;
}

export async function submitReport(input: {
  sourceId: string;
  resourceId: number | null;
  description: string;
  reporter: string | null;
}): Promise<ReportResult> {
  const source = await getSource(input.sourceId);
  if (!source || source.deleted) throw new Error('Không tìm thấy nguồn cần báo lỗi');
  const resource = input.resourceId ? await getResource(input.resourceId) : undefined;
  if (input.resourceId && (!resource || resource.source_id !== source.id)) {
    throw new Error('Biểu mẫu không thuộc nguồn này');
  }

  const id = await addReport({
    sourceId: source.id,
    resourceId: resource?.id ?? null,
    description: input.description,
    reporter: input.reporter,
  });
  const finish = async (status: ReportRow['notify_status'], message: string): Promise<ReportResult> => {
    await setReportStatus(id, status, message);
    return { id, status, message };
  };

  if (!config.reports.notifyWhatsapp) {
    return finish('stored', 'Đã ghi nhận. Quản trị viên sẽ xem trong trang quản trị.');
  }

  // Thông báo WhatsApp: nhắn người đã đăng. Tài liệu công ty: nhắn người phụ trách được cấu hình.
  const creatorJid = source.kind === 'announcement' ? source.sender_jid : null;
  const target = creatorJid || config.reports.fallbackJid;
  if (!target) {
    return finish('stored', 'Đã ghi nhận. Chưa xác định được người phụ trách nên quản trị viên sẽ xử lý.');
  }
  if (await recentlyNotified(source.id, resource?.id ?? null, NOTIFY_COOLDOWN_SECONDS)) {
    return finish('skipped', 'Đã ghi nhận. Người phụ trách đã được báo về lỗi này gần đây.');
  }
  if (waState.connection !== 'open') {
    return finish('failed', 'Đã ghi nhận, nhưng WhatsApp đang mất kết nối nên chưa nhắn được người phụ trách.');
  }

  const subject = resource
    ? `${resource.title}${resource.kind === 'link' ? `\n${resource.url}` : ''}`
    : source.file_name || source.title;
  const text = [
    '⚠️ *Báo lỗi biểu mẫu* (gửi tự động từ chatbot nội bộ)',
    '',
    source.kind === 'announcement'
      ? `Thông báo bạn đăng lúc ${formatDateTime(source.ts)}: "${truncate(source.title, 100)}"`
      : `Tài liệu công ty: "${truncate(source.title, 100)}"`,
    `Mục bị lỗi: ${subject}`,
    '',
    `Mô tả: ${input.description}`,
    input.reporter ? `Người báo: ${input.reporter}` : null,
  ]
    .filter((line) => line !== null)
    .join('\n');

  try {
    await sendDirectMessage(target, text);
    return finish('sent', creatorJid ? 'Đã gửi báo lỗi tới người đăng thông báo qua WhatsApp.' : 'Đã gửi báo lỗi tới người phụ trách qua WhatsApp.');
  } catch (err) {
    return finish('failed', `Đã ghi nhận, nhưng gửi WhatsApp thất bại: ${(err as Error).message}`);
  }
}
