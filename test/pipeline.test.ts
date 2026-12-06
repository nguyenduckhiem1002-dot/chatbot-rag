// Kiểm thử pipeline ingest → chỉ mục → tìm kiếm → sửa/thu hồi → báo lỗi,
// dùng embedder giả để không cần tải model hay gọi API.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatbot-rag-test-'));
process.env.DATA_DIR = dataDir;
process.env.DOCS_DIR = path.join(dataDir, 'docs');
process.env.WA_ENABLED = 'false';
process.env.IMAGE_OCR = 'false';
process.env.REPORT_FALLBACK_JID = '';
process.env.EMBEDDING_DIM = '256';

const { setEmbedder } = await import('../src/embeddings.ts');
const { tokenize, chunkText, extractUrls, looksLikeFormUrl, stripDiacritics } = await import('../src/text.ts');
const store = await import('../src/store.ts');
const ingest = await import('../src/ingest.ts');
const { prepare } = await import('../src/rag.ts');
const { submitReport } = await import('../src/reports.ts');

/** Embedding "túi từ" băm vào 256 chiều: đủ để kiểm tra luồng xử lý. */
setEmbedder({
  id: 'fake:bow-256',
  async embed(texts) {
    return texts.map((text) => {
      const vec = new Float32Array(256);
      for (const token of tokenize(text)) {
        let h = 0;
        for (const ch of token) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
        vec[h % 256]! += 1;
      }
      const norm = Math.hypot(...vec) || 1;
      return vec.map((v) => v / norm);
    });
  },
});

const DAY = 86_400;
const now = Math.floor(Date.now() / 1000);

before(async () => {
  await ingest.ingestAnnouncement({
    messageId: 'MSG1',
    senderJid: '84900000001@s.whatsapp.net',
    senderName: 'Chị Lan (Nhân sự)',
    ts: now - 3 * DAY,
    text: '📌 Đăng ký nghỉ phép Tết\nMọi người điền form trước 20/12 nhé: https://forms.gle/abc123XYZ.\nAi vướng thì nhắn chị.',
  });
  await ingest.ingestAnnouncement({
    messageId: 'MSG2',
    senderJid: '84900000002@s.whatsapp.net',
    senderName: 'Anh Minh (Hành chính)',
    ts: now - DAY,
    text: 'Lịch liên hoan cuối năm: 18h thứ Sáu tại nhà hàng Sen Hồng. Xem sơ đồ chỗ ngồi tại https://example.com/so-do',
  });
  await ingest.ingestAnnouncement({
    messageId: 'MSG3',
    senderJid: '84900000001@s.whatsapp.net',
    senderName: 'Chị Lan (Nhân sự)',
    ts: now - 2 * DAY,
    text: 'Gửi mọi người mẫu đề nghị thanh toán mới',
    file: { buffer: Buffer.from('MẪU ĐỀ NGHỊ THANH TOÁN\nHọ tên: ....\nSố tiền: ....\nLý do chi: ....'), name: 'Mau-de-nghi-thanh-toan.txt', mime: 'text/plain' },
  });

  fs.mkdirSync(process.env.DOCS_DIR!, { recursive: true });
  fs.writeFileSync(
    path.join(process.env.DOCS_DIR!, 'So tay nhan vien moi.md'),
    '# Sổ tay nhân viên mới\n\n## Giờ làm việc\nGiờ làm việc từ 8h30 đến 17h30, thứ Hai đến thứ Sáu.\n\n## Thử việc\nThời gian thử việc là 2 tháng, hưởng 85% lương.\n\n## Thiết bị\nLiên hệ phòng IT để nhận laptop và tài khoản email trong ngày đầu tiên.',
  );
  await ingest.scanDocs();
  await store.embedPending();
});

after(async () => {
  await store.closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('tiện ích văn bản', () => {
  assert.equal(stripDiacritics('Đơn xin nghỉ phép'), 'Don xin nghi phep');
  assert.deepEqual(extractUrls('xem https://forms.gle/abc. và (https://a.vn/x?y=1)'), ['https://forms.gle/abc', 'https://a.vn/x?y=1']);
  assert.equal(looksLikeFormUrl('https://docs.google.com/forms/d/e/xyz/viewform'), true);
  assert.equal(looksLikeFormUrl('https://example.com/so-do', 'Xem sơ đồ chỗ ngồi'), false);
  const chunks = chunkText('Câu một. '.repeat(400));
  assert.ok(chunks.length > 2);
  assert.ok(chunks.every((c) => c.length <= 900));
});

test('thống kê sau khi nạp', async () => {
  const s = await store.stats();
  assert.equal(s.announcements, 3);
  assert.equal(s.documents, 1);
  assert.equal(s.pendingEmbeddings, 0);
  assert.ok(s.forms >= 2, 'link form và tệp mẫu phải được nhận là biểu mẫu');
});

test('tìm thông báo, kể cả khi gõ không dấu', async () => {
  const hits = await store.search('dang ky nghi phep tet');
  assert.equal(hits[0]?.sourceId, 'wa:MSG1');
});

test('tìm trong nội dung tệp đính kèm', async () => {
  const hits = await store.search('mẫu đề nghị thanh toán số tiền lý do chi');
  assert.equal(hits[0]?.sourceId, 'wa:MSG3');
});

test('giới hạn phạm vi theo tài liệu công ty', async () => {
  const hits = await store.search('thời gian thử việc bao lâu', { scope: 'document' });
  assert.ok(hits.length > 0);
  assert.ok(hits.every((h) => h.sourceId.startsWith('doc:')));
  const onlyAnnouncements = await store.search('thời gian thử việc bao lâu', { scope: 'announcement' });
  assert.ok(onlyAnnouncements.every((h) => h.sourceId.startsWith('wa:')));
});

test('danh sách biểu mẫu có link, tiêu đề và lọc được', async () => {
  const forms = await store.listResources({ formsOnly: true });
  const form = forms.find((f) => f.url === 'https://forms.gle/abc123XYZ');
  assert.ok(form, 'URL phải được cắt bỏ dấu chấm cuối câu');
  assert.match(form.title, /form trước 20\/12|Đăng ký nghỉ phép/);
  assert.equal((await store.listResources({ query: 'thanh toan' })).some((r) => r.kind === 'file'), true);
  assert.equal((await store.listResources({ query: 'khong-ton-tai' })).length, 0);
});

test('ngữ cảnh gửi cho LLM có nguồn đánh số, link và thông báo mới nhất', async () => {
  const { sources, messages } = await prepare('form nghỉ phép tết ở đâu?', [], 'all');
  const system = String(messages[0]!.content);
  assert.equal(sources[0]!.id, 'wa:MSG1');
  assert.match(system, /\[1\] THÔNG BÁO WhatsApp/);
  assert.match(system, /https:\/\/forms\.gle\/abc123XYZ/);
  assert.ok(sources.some((s) => s.id === 'wa:MSG2'), 'thông báo mới nhất luôn được kèm theo');
  assert.equal(messages.at(-1)!.content, 'form nghỉ phép tết ở đâu?');
});

test('sửa thông báo cập nhật chỉ mục và giữ id biểu mẫu', async () => {
  const before = (await store.listResources({})).find((r) => r.url === 'https://forms.gle/abc123XYZ')!;
  assert.equal(await ingest.editAnnouncement('MSG1', 'Đăng ký nghỉ phép Tết, hạn mới là 25/12: https://forms.gle/abc123XYZ', now), true);
  await store.embedPending();
  const afterEdit = (await store.listResources({})).find((r) => r.url === 'https://forms.gle/abc123XYZ')!;
  assert.equal(afterEdit.id, before.id);
  assert.match((await store.getSource('wa:MSG1'))!.body, /25\/12/);
  assert.equal((await store.stats()).pendingEmbeddings, 0, 'embedPending phải chờ cả lượt embedding đang chạy nền');
  const hits = await store.search('đăng ký nghỉ phép Tết hạn mới 25/12');
  assert.equal(hits[0]?.sourceId, 'wa:MSG1');
  assert.match(hits[0]!.content, /25\/12/);
});

test('báo lỗi được lưu khi WhatsApp chưa kết nối', async () => {
  const form = (await store.listResources({})).find((r) => r.url === 'https://forms.gle/abc123XYZ')!;
  const result = await submitReport({ sourceId: 'wa:MSG1', resourceId: form.id, description: 'Link báo không có quyền truy cập', reporter: 'Hùng' });
  assert.equal(result.status, 'failed');
  assert.match(result.message, /mất kết nối/);
  const saved = (await store.listReports())[0]!;
  assert.equal(saved.resource_url, 'https://forms.gle/abc123XYZ');
  assert.equal(saved.sender_name, 'Chị Lan (Nhân sự)');
  await assert.rejects(() => submitReport({ sourceId: 'wa:MSG2', resourceId: form.id, description: 'sai nguồn', reporter: null }));
});

test('thu hồi thông báo thì không còn tìm thấy', async () => {
  assert.equal(await ingest.revokeAnnouncement('MSG2'), true);
  const hits = await store.search('liên hoan cuối năm nhà hàng Sen Hồng');
  assert.ok(hits.every((h) => h.sourceId !== 'wa:MSG2'));
  assert.equal((await store.stats()).announcements, 2);
});

test('xoá tệp tài liệu thì gỡ khỏi chỉ mục ở lần quét sau', async () => {
  fs.rmSync(path.join(process.env.DOCS_DIR!, 'So tay nhan vien moi.md'));
  const result = await ingest.scanDocs();
  assert.equal(result.removed, 1);
  assert.equal((await store.stats()).documents, 0);
});

test('tài liệu dài được mở rộng thêm đoạn liền kề để không đứt ngữ cảnh', async () => {
  const longDoc = [
    '# Quy chế công tác phí',
    'Đoạn mở đầu: quy chế áp dụng cho toàn bộ nhân viên chính thức khi đi công tác trong nước. ' + 'Chi tiết nền tảng. '.repeat(45),
    'Đoạn giữa: mức phụ cấp lưu trú tối đa là 1.200.000 đồng mỗi đêm tại thành phố trực thuộc trung ương. ' + 'Chi tiết phụ cấp. '.repeat(45),
    'Đoạn cuối: hồ sơ hoàn ứng gồm vé máy bay, hoá đơn khách sạn và bảng kê chi phí gửi kế toán trong 5 ngày. ' + 'Chi tiết chứng từ. '.repeat(45),
  ].join('\n\n');
  fs.writeFileSync(path.join(process.env.DOCS_DIR!, 'Quy che cong tac phi.md'), longDoc);
  await ingest.scanDocs();
  await store.embedPending();

  const { sources, messages } = await prepare('mức phụ cấp lưu trú tối đa bao nhiêu?', [], 'document');
  const docSource = sources.find((s) => s.id === 'doc:Quy che cong tac phi.md');
  assert.ok(docSource, 'phải tìm thấy tài liệu dài');
  const system = String(messages[0]!.content);
  assert.match(system, /1\.200\.000 đồng/);
  assert.match(system, /Đoạn mở đầu|hồ sơ hoàn ứng/, 'phải kèm ít nhất một đoạn liền kề');

  fs.rmSync(path.join(process.env.DOCS_DIR!, 'Quy che cong tac phi.md'));
  await ingest.scanDocs();
});
