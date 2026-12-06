// Nạp dữ liệu mẫu để thử hỏi đáp khi chưa liên kết WhatsApp.
//   npm run seed-demo            → thêm dữ liệu mẫu
//   npm run seed-demo -- --clear → gỡ dữ liệu mẫu
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import { announcementId, ingestAnnouncement, scanDocs } from '../ingest.ts';
import { closeDb, embedPending, listSourceIds, removeSource, stats } from '../store.ts';

const DEMO_PREFIX = 'demo-';
const DEMO_DOC = path.join(config.docsDir, 'DEMO - So tay nhan vien moi.md');
const DAY = 86_400;
const now = Math.floor(Date.now() / 1000);

if (process.argv.includes('--clear')) {
  let removed = 0;
  for (const { id } of await listSourceIds('announcement')) {
    if (id.startsWith(announcementId(DEMO_PREFIX))) {
      await removeSource(id);
      removed++;
    }
  }
  fs.rmSync(DEMO_DOC, { force: true });
  await scanDocs();
  console.log(`Đã gỡ ${removed} thông báo mẫu và tài liệu mẫu.`);
  await closeDb();
  process.exit(0);
}

const announcements = [
  {
    id: 1,
    daysAgo: 12,
    sender: 'Lan (Nhân sự) [DEMO]',
    text: `📌 *ĐĂNG KÝ NGHỈ PHÉP TẾT 2027*
Cả nhà điền form đăng ký lịch nghỉ Tết trước *17h ngày 20/12* để các trưởng nhóm sắp xếp công việc nhé.
👉 https://docs.google.com/forms/d/e/DEMO-nghi-phep-tet/viewform
Lưu ý: nghỉ quá 3 ngày phép liên tục cần trưởng bộ phận duyệt trước khi điền form.`,
  },
  {
    id: 2,
    daysAgo: 9,
    sender: 'Minh (Hành chính) [DEMO]',
    text: `Thông báo: từ thứ Hai tuần sau, thẻ gửi xe tầng hầm B1 đổi sang thẻ từ mới.
Mọi người mang thẻ cũ lên quầy lễ tân tầng 5 để đổi, hạn chót 15/12. Sau ngày này thẻ cũ không quẹt được nữa.`,
  },
  {
    id: 3,
    daysAgo: 6,
    sender: 'Lan (Nhân sự) [DEMO]',
    text: `Gửi mọi người *mẫu đề nghị thanh toán* bản cập nhật tháng 12 (thêm mục mã dự án). Từ 01/01 kế toán chỉ nhận mẫu mới này.
Điền xong gửi về ke-toan@congty.example kèm hoá đơn bản scan.`,
    file: {
      name: 'Mau-de-nghi-thanh-toan-2027.txt',
      mime: 'text/plain',
      content: `MẪU ĐỀ NGHỊ THANH TOÁN (bản 12/2026)

Họ và tên: ............................   Bộ phận: ....................
Mã dự án: .............................   Ngày đề nghị: ...../...../........
Nội dung chi: .........................................................
Số tiền: ................... VNĐ  (Bằng chữ: ..........................)
Hình thức nhận: [ ] Chuyển khoản   [ ] Tiền mặt
Chứng từ kèm theo: hoá đơn VAT, biên nhận.

Quy trình: Người đề nghị ký → Trưởng bộ phận duyệt → Kế toán kiểm tra → Giám đốc duyệt (nếu trên 10 triệu).
Thời gian xử lý: 5 ngày làm việc kể từ khi nhận đủ chứng từ.`,
    },
  },
  {
    id: 4,
    daysAgo: 3,
    sender: 'Minh (Hành chính) [DEMO]',
    text: `🎉 *TIỆC TẤT NIÊN CÔNG TY*
Thời gian: 18h00 thứ Sáu, 15/01/2027
Địa điểm: Nhà hàng Sen Hồng, 12 Lê Lợi
Dress code: trắng - xanh
Đăng ký tham dự và tiết mục văn nghệ tại: https://forms.office.com/r/DEMO-tat-nien (hạn 05/01)`,
  },
  {
    id: 5,
    daysAgo: 1,
    sender: 'Lan (Nhân sự) [DEMO]',
    text: `Cập nhật: hạn điền form đăng ký nghỉ phép Tết lùi sang *17h ngày 23/12* do nhiều bạn đang đi công tác.
Link form vẫn như cũ. Bạn nào điền rồi không cần điền lại.`,
  },
];

for (const a of announcements) {
  await ingestAnnouncement({
    messageId: `${DEMO_PREFIX}${a.id}`,
    senderJid: null, // dữ liệu mẫu không có người thật để nhận báo lỗi
    senderName: a.sender,
    ts: now - a.daysAgo * DAY,
    text: a.text,
    file: a.file ? { buffer: Buffer.from(a.file.content), name: a.file.name, mime: a.file.mime } : null,
  });
}

fs.mkdirSync(config.docsDir, { recursive: true });
fs.writeFileSync(
  DEMO_DOC,
  `# Sổ tay nhân viên mới (TÀI LIỆU MẪU)

## 1. Tuần đầu tiên
- Ngày 1: nhận laptop và tài khoản email tại phòng IT (tầng 4), ký hợp đồng thử việc ở phòng Nhân sự.
- Ngày 2-3: đọc tài liệu sản phẩm, gặp mentor được phân công.
- Cuối tuần 1: trao đổi mục tiêu thử việc với trưởng nhóm.

## 2. Giờ làm việc
Giờ làm việc từ 8h30 đến 17h30, thứ Hai đến thứ Sáu, nghỉ trưa 12h00-13h30.
Mỗi tuần được làm việc từ xa tối đa 2 ngày, cần báo trưởng nhóm trước 17h hôm trước.

## 3. Thử việc và lương
Thời gian thử việc là 2 tháng, hưởng 85% lương chính thức. Lương được trả vào ngày 5 hằng tháng qua chuyển khoản.
Kết thúc thử việc, trưởng nhóm và Nhân sự đánh giá, kết quả được thông báo trong vòng 3 ngày làm việc.

## 4. Nghỉ phép
Nhân viên chính thức có 12 ngày phép năm, cộng thêm 1 ngày cho mỗi 3 năm làm việc.
Nghỉ từ 1-2 ngày: báo trưởng nhóm trước 1 ngày. Nghỉ từ 3 ngày trở lên: báo trước 1 tuần và cần trưởng bộ phận duyệt.
Nghỉ ốm cần báo trước 9h sáng, nghỉ quá 2 ngày cần giấy của cơ sở y tế.

## 5. Bảo hiểm và phúc lợi
Công ty đóng BHXH, BHYT, BHTN đầy đủ theo luật từ tháng đầu tiên sau thử việc.
Bảo hiểm sức khoẻ bổ sung áp dụng sau 6 tháng làm việc. Trợ cấp ăn trưa 730.000 đ/tháng.

## 6. Thanh toán chi phí
Chi phí công tác, tiếp khách được hoàn trong 5 ngày làm việc sau khi nộp đề nghị thanh toán kèm hoá đơn hợp lệ.
Khoản trên 10 triệu đồng cần Giám đốc duyệt.

## 7. Liên hệ
- Nhân sự: nhan-su@congty.example
- IT hỗ trợ: it@congty.example, máy lẻ 104
- Hành chính (thẻ xe, văn phòng phẩm): hanh-chinh@congty.example
`,
);
await scanDocs();
const embedded = await embedPending();
console.log(`Đã nạp ${announcements.length} thông báo mẫu và 1 tài liệu mẫu (${embedded} đoạn được embed).`, await stats());
await closeDb();
