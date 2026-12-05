---
name: whatsapp-baileys-ops
description: >-
  Use this skill when modifying WhatsApp integration, Baileys connection handling,
  QR/pairing code login, message history ingestion, message edits/revokes, or
  WhatsApp error-report notifications in src/whatsapp.ts and src/reports.ts.
---

# Vận hành & Phát triển WhatsApp / Baileys (`src/whatsapp.ts`)

## Lưu ý quan trọng

- **Không làm hỏng phiên đang liên kết**: Trong khi test tự động hoặc phát triển cục bộ, luôn đặt `WA_ENABLED=false` và `DATA_DIR` trỏ vào thư mục tạm; không ghi đè hoặc xóa `data/wa-auth/` của môi trường chạy thật.
- **Giữ các bản vá Baileys 7.0.1**:
  - `latestWaVersion()` lấy phiên bản WhatsApp Web mới nhất để tránh bị từ chối khi quét QR.
  - Listener `CB:notification,type:companion_reg_refresh` + `qrWithSecret()` tự xoay `advSecretKey` và dựng lại mã QR.
  - Dùng `Browsers.windows('Desktop')` khi `syncHistory = true` (tránh lỗi 428).
- **Hàng đợi xử lý tuần tự**:
  - Mọi xử lý tin nhắn (`enqueue`) và cập nhật (`messages.update` thu hồi/sửa) phải đi qua `enqueueTask()` để lỗi ở một event không làm kẹt `queue`.
- **Kích thước tệp & Ẩn danh LID**:
  - Luôn dùng `toByteSize(media.fileLength)` thay vì `toSeconds()`.
  - Số điện thoại (`sender_jid`) chỉ dùng nội bộ để `sendDirectMessage()` khi có báo lỗi biểu mẫu (`NOTIFY_COOLDOWN_SECONDS = 6 * 3600`); tên hiển thị qua `publicName()` không bao giờ là số điện thoại.

## Kiểm tra

- Chạy `npm run harness:check` để xác minh `pickGroupByName`, `qrWithSecret`, `toByteSize`, và `submitReport`.
- Khi có môi trường WhatsApp test thật, kiểm tra các mục chưa test tự động được: tin nhắn mới realtime, sửa/thu hồi tin nhắn, và gửi tin nhắn báo lỗi trực tiếp.
