// Mỗi họ model embedding có quy ước riêng; cắm sai quy ước thì vẫn chạy nhưng tìm kém đi.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

// Thư mục dữ liệu tạm, để test không đụng vào data/ thật.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatbot-rag-embed-'));
process.env.DATA_DIR = dataDir;
process.env.DOCS_DIR = path.join(dataDir, 'docs');
process.env.WA_ENABLED = 'false';

const { profileFor } = await import('../src/embeddings.ts');
const { pickGroupByName, qrWithSecret, toByteSize } = await import('../src/whatsapp.ts');
const store = await import('../src/store.ts');
const { closeDb } = store;
const { looksLikePhone } = await import('../src/text.ts');

after(async () => {
  await closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test('họ E5 dùng tiền tố query/passage và gộp trung bình', () => {
  for (const model of ['Xenova/multilingual-e5-small', 'Xenova/multilingual-e5-large', 'intfloat/e5-base-v2']) {
    const p = profileFor(model);
    assert.equal(p.pooling, 'mean', model);
    assert.equal(p.query('giờ làm việc'), 'query: giờ làm việc');
    assert.equal(p.passage('Giờ làm từ 8h30'), 'passage: Giờ làm từ 8h30');
  }
});

test('họ BGE không thêm tiền tố và lấy vector của token đầu', () => {
  const p = profileFor('Xenova/bge-m3');
  assert.equal(p.pooling, 'cls');
  assert.equal(p.query('giờ làm việc'), 'giờ làm việc');
  assert.equal(p.passage('Giờ làm từ 8h30'), 'Giờ làm từ 8h30');
});

test('Qwen3-Embedding thêm câu mô tả nhiệm vụ cho câu hỏi và lấy token cuối', () => {
  const p = profileFor('onnx-community/Qwen3-Embedding-0.6B-ONNX');
  assert.equal(p.pooling, 'last_token');
  assert.match(p.query('giờ làm việc'), /^Instruct: .+\nQuery:giờ làm việc$/);
  assert.equal(p.passage('Giờ làm từ 8h30'), 'Giờ làm từ 8h30');
});

test('model lạ dùng mặc định an toàn: không tiền tố, gộp trung bình', () => {
  const p = profileFor('ai-do/model-moi');
  assert.equal(p.pooling, 'mean');
  assert.equal(p.query('abc'), 'abc');
});

// Tự chọn nhóm WhatsApp theo tên (WA_GROUP_NAME).
const group = (jid: string, name: string, extra: object = {}) => ({ jid, name, size: 10, announce: false, communityAnnounce: false, ...extra });

test('chọn nhóm theo tên, không phân biệt hoa thường và dấu', () => {
  const groups = [group('1@g.us', 'Casla Family'), group('2@g.us', 'Phòng Kế toán')];
  assert.equal(pickGroupByName(groups, 'casla  family')?.jid, '1@g.us');
  assert.equal(pickGroupByName(groups, 'phong ke toan')?.jid, '2@g.us');
  assert.equal(pickGroupByName(groups, 'không có'), null);
  assert.equal(pickGroupByName(groups, ''), null);
});

test('Community trùng tên với nhóm thông báo thì lấy nhóm thông báo', () => {
  const groups = [
    group('goc@g.us', 'casla Family', { community: true }),
    group('tb@g.us', 'casla Family', { communityAnnounce: true, announce: true }),
    group('chat@g.us', 'casla Family'),
  ];
  assert.equal(pickGroupByName(groups, 'casla Family')?.jid, 'tb@g.us');
});

test('nhiều nhóm thường trùng tên thì không tự chọn', () => {
  const groups = [group('a@g.us', 'casla Family'), group('b@g.us', 'CASLA FAMILY')];
  assert.equal(pickGroupByName(groups, 'casla Family'), null);
});

test('mã QR được dựng lại với khoá ghép nối mới, các phần khác giữ nguyên', () => {
  const qr = 'https://wa.me/settings/linked_devices#2@ref,noiseKey==,identityKey==,khoaCu==,1';
  assert.equal(qrWithSecret(qr, 'khoaMoi=='), 'https://wa.me/settings/linked_devices#2@ref,noiseKey==,identityKey==,khoaMoi==,1');
  assert.equal(qrWithSecret(qr, 'khoaCu=='), qr);
  assert.equal(qrWithSecret('chuoi-la', 'khoaMoi=='), 'chuoi-la');
});

test('số điện thoại không bao giờ thành tên hiển thị của người đăng', async () => {
  assert.equal(looksLikePhone('+84 912 345 678'), true);
  assert.equal(looksLikePhone('0912.345.678'), true);
  assert.equal(looksLikePhone('Chị Lan Nhân sự'), false);
  assert.equal(looksLikePhone('Phòng 301'), false);

  const base = { kind: 'announcement' as const, title: 'Thông báo', body: 'Nội dung', extracted: '', ts: 1 };
  await store.saveSource({ ...base, id: 'wa:a', senderJid: '111@lid', senderName: '+84912345678' }, []);
  await store.saveSource({ ...base, id: 'wa:b', senderJid: '111@lid', senderName: null }, []);
  assert.equal((await store.getSource('wa:a'))?.sender_name, null, 'tên là số điện thoại thì bỏ');

  // Tra được số điện thoại: chỉ đổi JID (để nhắn báo lỗi), tên vẫn trống.
  assert.deepEqual(await store.listLidSenders(), ['111@lid']);
  assert.equal(await store.resolveSender('111@lid', '84912345678@s.whatsapp.net'), 2);
  assert.equal((await store.getSource('wa:a'))?.sender_jid, '84912345678@s.whatsapp.net');
  assert.equal((await store.getSource('wa:a'))?.sender_name, null);
  assert.deepEqual(await store.listLidSenders(), []);

  // Người đó đăng tin mới kèm tên hiển thị: điền cho tin cũ; tên là số điện thoại thì không điền.
  assert.equal(await store.nameSender('84912345678@s.whatsapp.net', '+84 912 345 678'), 0);
  assert.equal(await store.nameSender('84912345678@s.whatsapp.net', 'Chị Lan'), 2);
  assert.equal((await store.getSource('wa:b'))?.sender_name, 'Chị Lan');
});

test('toByteSize đọc kích thước tệp an toàn, không rơi về timestamp', () => {
  assert.equal(toByteSize(12345), 12345);
  assert.equal(toByteSize({ toNumber: () => 2048 }), 2048);
  assert.equal(toByteSize('0'), 0);
  assert.equal(toByteSize('4096'), 4096);
  assert.equal(toByteSize(undefined), 0);
  assert.equal(toByteSize(null), 0);
  assert.equal(toByteSize(-5), 0);
  assert.equal(toByteSize(Number.NaN), 0);
});
