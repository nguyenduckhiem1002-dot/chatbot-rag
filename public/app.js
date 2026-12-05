// Giao diện web của trợ lý nội bộ. Không dùng framework: mọi nội dung từ server
// đều đi qua textContent hoặc escapeHtml() trước khi vào DOM.

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') node.className = value;
    else if (key === 'text') node.textContent = value;
    else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
    else node.setAttribute(key, value === true ? '' : value);
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

/** Thay toàn bộ con của node; nhận mảng lồng nhau và bỏ qua null/false giống el(). */
function fill(node, ...children) {
  node.replaceChildren(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
}

function escapeHtml(text) {
  return text.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

const isHttpUrl = (url) => /^https?:\/\//i.test(url);

async function api(path, options = {}) {
  const { quiet401 = false, ...rest } = options;
  const init = { ...rest, headers: { ...(rest.headers ?? {}) } };
  if (init.body && !(init.body instanceof FormData)) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(init.body);
  }
  const res = await fetch(path, init);
  const data = await res.json().catch(() => ({}));
  // quiet401: nơi gọi tự xử lý (ví dụ đăng nhập sai mật khẩu).
  if (res.status === 401 && !quiet401) handleUnauthorized();
  if (!res.ok) throw new Error(data.error || (res.status === 401 ? 'Cần đăng nhập' : `Lỗi ${res.status}`));
  return data;
}

let toastTimer;
function toast(message) {
  const node = $('#toast');
  node.textContent = message;
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (node.hidden = true), 4500);
}

const SVG_NS = 'http://www.w3.org/2000/svg';
/** Biểu tượng lấy từ sprite trong index.html (#i-tên) hoặc ngôi sao của logo (#casla-spark). */
function icon(name, ref = `#i-${name}`) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', ref);
  svg.append(use);
  return svg;
}
const setIcon = (button, name) => $('use', button).setAttribute('href', `#i-${name}`);

/** Trạng thái rỗng của một danh sách. */
function emptyState(iconName, text) {
  return el('div', { class: 'placeholder' }, icon(iconName), el('p', { text }));
}

/** Khung chờ, chỉ hiện ở lần tải đầu khi danh sách chưa có gì. */
function showSkeleton(list, count = 3) {
  if (!list || list.children.length > 0) return;
  list.replaceChildren(...Array.from({ length: count }, () => el('div', { class: 'skel', 'aria-hidden': 'true' }, el('i'), el('i'), el('i'))));
}

/** Hộp xác nhận cho thao tác không hoàn tác được; trả về true nếu người dùng đồng ý. */
function confirmDialog({ title, text, okLabel = 'Xoá' }) {
  const dialog = $('#confirm-dialog');
  $('#confirm-title').textContent = title;
  $('#confirm-text').textContent = text;
  $('#confirm-ok').textContent = okLabel;
  dialog.returnValue = '';
  dialog.showModal();
  $('#confirm-cancel').focus();
  return new Promise((resolve) => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok'), { once: true }));
}
$('#confirm-cancel').addEventListener('click', () => $('#confirm-dialog').close(''));

// ── Markdown tối giản và an toàn ─────────────────────────────────────

function renderInline(raw, validCites) {
  let html = escapeHtml(raw);
  const codes = [];
  html = html.replace(/`([^`]+)`/g, (_, code) => {
    codes.push(code);
    return `\u0000CODE${codes.length - 1}\u0000`;
  });
  html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  // [chữ](url) — giữ chỗ trước khi bắt URL trần để tránh tạo thẻ <a> lồng nhau.
  const links = [];
  html = html.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => {
    links.push(`<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`);
    return `\u0000LINK${links.length - 1}\u0000`;
  });
  // URL trần (không nằm trong thẻ a vừa tạo)
  html = html.replace(/(^|[\s(])(https?:\/\/[^\s<)]+[^\s<).,;:!?])/g, (_, pre, url) => `${pre}<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`);
  // Trích dẫn [1], [2][3], [1, 2]
  html = html.replace(/\[(\d+(?:\s*,\s*\d+)*)\]/g, (whole, nums) => {
    const parts = nums.split(',').map((n) => Number(n.trim()));
    if (!parts.every((n) => validCites.has(n))) return whole;
    return parts.map((n) => `<button type="button" class="cite" data-cite="${n}" title="Xem nguồn ${n}">${n}</button>`).join('');
  });
  html = html.replace(/\u0000LINK(\d+)\u0000/g, (_, i) => links[Number(i)]);
  return html.replace(/\u0000CODE(\d+)\u0000/g, (_, i) => `<code>${codes[Number(i)]}</code>`);
}

const TABLE_SEP = /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)+\|?$/;
const splitTableRow = (row) =>
  row
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());

function renderMarkdown(text, validCites) {
  const out = [];
  let list = null;
  let para = [];
  let codeBlock = null;
  const flushPara = () => {
    if (para.length) out.push(`<p>${para.join('<br>')}</p>`);
    para = [];
  };
  const flushList = () => {
    if (list) out.push(`<${list.tag}>${list.items.map((i) => `<li>${i}</li>`).join('')}</${list.tag}>`);
    list = null;
  };
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) {
      if (codeBlock !== null) {
        out.push(`<pre><code>${escapeHtml(codeBlock.join('\n'))}</code></pre>`);
        codeBlock = null;
      } else {
        flushPara();
        flushList();
        codeBlock = [];
      }
      continue;
    }
    if (codeBlock !== null) {
      codeBlock.push(line);
      continue;
    }
    if (trimmed.includes('|') && i + 1 < lines.length && TABLE_SEP.test(lines[i + 1].trim())) {
      flushPara();
      flushList();
      const headers = splitTableRow(trimmed);
      i += 2;
      const bodyRows = [];
      while (i < lines.length) {
        const rowTrimmed = lines[i].trim();
        if (!rowTrimmed || !rowTrimmed.includes('|') || rowTrimmed.startsWith('```')) break;
        bodyRows.push(splitTableRow(rowTrimmed));
        i++;
      }
      i--;
      const headHtml = `<thead><tr>${headers.map((h) => `<th>${renderInline(h, validCites)}</th>`).join('')}</tr></thead>`;
      const bodyHtml = bodyRows.length
        ? `<tbody>${bodyRows.map((r) => `<tr>${headers.map((_, ci) => `<td>${renderInline(r[ci] ?? '', validCites)}</td>`).join('')}</tr>`).join('')}</tbody>`
        : '';
      out.push(`<div class="table-wrap"><table>${headHtml}${bodyHtml}</table></div>`);
      continue;
    }
    const bullet = trimmed.match(/^[-*•]\s+(.*)$/);
    const numbered = trimmed.match(/^\d+[.)]\s+(.*)$/);
    const heading = trimmed.match(/^#{1,4}\s+(.*)$/);
    if (!trimmed) {
      flushPara();
      flushList();
    } else if (heading) {
      flushPara();
      flushList();
      out.push(`<h4>${renderInline(heading[1], validCites)}</h4>`);
    } else if (bullet || numbered) {
      flushPara();
      const tag = bullet ? 'ul' : 'ol';
      if (list && list.tag !== tag) flushList();
      list ??= { tag, items: [] };
      list.items.push(renderInline((bullet ?? numbered)[1], validCites));
    } else if (list && /^\s{2,}\S/.test(line)) {
      list.items[list.items.length - 1] += '<br>' + renderInline(trimmed, validCites);
    } else {
      flushList();
      para.push(renderInline(trimmed, validCites));
    }
  }
  if (codeBlock !== null) out.push(`<pre><code>${escapeHtml(codeBlock.join('\n'))}</code></pre>`);
  flushPara();
  flushList();
  return out.join('');
}

// ── Thẻ nguồn ────────────────────────────────────────────────────────

const KIND_LABEL = { announcement: 'Thông báo', document: 'Tài liệu' };

function resourcePill(source, resource) {
  if (resource.kind === 'link') {
    if (!isHttpUrl(resource.url)) return null;
    return el('a', { class: 'pill', href: resource.url, target: '_blank', rel: 'noopener noreferrer', title: resource.url }, icon('link'), el('span', { text: resource.title }));
  }
  return el('a', { class: 'pill', href: `/api/files/${encodeURIComponent(source.id)}`, target: '_blank', rel: 'noopener', title: 'Mở / tải tệp' }, icon('file'), el('span', { text: resource.title }));
}

function sourceCard(source, { numbered = false, fullBody = null } = {}) {
  const pills = source.resources.map((r) => resourcePill(source, r)).filter(Boolean);
  const hasForm = source.resources.some((r) => r.isForm);
  const meta = [source.date, source.sender].filter(Boolean).join(' · ');
  const card = el(
    'article',
    { class: 'card', 'data-source': source.id, ...(numbered ? { 'data-n': source.n } : {}) },
    el(
      'div',
      { class: 'card-top' },
      numbered && el('span', { class: 'num', text: source.n, 'aria-label': `Nguồn ${source.n}` }),
      el('span', { class: `badge ${source.kind}`, text: KIND_LABEL[source.kind] }),
      hasForm && el('span', { class: 'badge form', text: 'Có biểu mẫu' }),
      departmentBadge(source.departmentId),
      meta && el('span', { class: 'card-meta', text: meta }),
    ),
    el('div', { class: 'card-title', text: source.title }),
    el('div', { class: fullBody ? 'card-body' : 'card-body clamp', text: fullBody ?? source.snippet }),
    source.isImage && el('a', { href: `/api/files/${encodeURIComponent(source.id)}`, target: '_blank', rel: 'noopener' }, el('img', { class: 'thumb', loading: 'lazy', alt: 'Ảnh đính kèm', src: `/api/files/${encodeURIComponent(source.id)}` })),
    el(
      'div',
      { class: 'card-actions' },
      pills,
      (pills.length > 0 || source.hasFile) && el('button', { class: 'btn small ghost push', type: 'button', onclick: () => openReport(source) }, icon('flag'), 'Báo lỗi'),
    ),
  );
  return card;
}

// ── Chuyển tab ───────────────────────────────────────────────────────

// Trang Quản trị do admin.js tự vẽ và tự nạp khi #view-admin có class `active`.
const loaders = { forms: loadForms, announcements: loadAnnouncements, documents: loadDocuments };
let currentView = 'chat';

function showView(name) {
  currentView = name;
  $$('.tab').forEach((t) => {
    const active = t.dataset.view === name;
    t.classList.toggle('active', active);
    if (active) t.setAttribute('aria-current', 'page');
    else t.removeAttribute('aria-current');
  });
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === `view-${name}`));
  showSkeleton($(`#${name}-list`));
  loaders[name]?.().catch((err) => toast(err.message));
  if (name === 'chat') $('#input').focus();
}
$$('.tab').forEach((tab) => tab.addEventListener('click', () => showView(tab.dataset.view)));

// ── Hỏi đáp ──────────────────────────────────────────────────────────

const history = [];
let scope = 'all';
let busy = false;

$$('.chip[data-scope]').forEach((chip) =>
  chip.addEventListener('click', () => {
    scope = chip.dataset.scope;
    $$('.chip[data-scope]').forEach((c) => {
      c.classList.toggle('active', c === chip);
      c.setAttribute('aria-checked', String(c === chip));
    });
  }),
);

const input = $('#input');
function autosize() {
  input.style.height = 'auto';
  input.style.height = Math.min(input.scrollHeight, 160) + 'px';
}
input.addEventListener('input', autosize);
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $('#composer').requestSubmit();
  }
});
$('#suggestions').addEventListener('click', (e) => {
  const button = e.target.closest('button');
  if (button) ask(button.textContent);
});
$('#composer').addEventListener('submit', (e) => {
  e.preventDefault();
  ask(input.value);
});
function clearChat() {
  history.length = 0;
  $$('#messages .msg').forEach((m) => m.remove());
  $('#chat-empty').hidden = false;
  $('#new-chat').hidden = true;
}
$('#new-chat').addEventListener('click', () => {
  if (busy) return;
  clearChat();
  input.focus();
});

function scrollChat() {
  const scroller = $('#chat-scroll');
  scroller.scrollTop = scroller.scrollHeight;
}

async function ask(raw) {
  const question = raw.trim();
  if (!question || busy) return;
  busy = true;
  $('#send').disabled = true;
  $('#chat-empty').hidden = true;
  $('#new-chat').hidden = false;
  input.value = '';
  autosize();

  const messages = $('#messages');
  messages.append(el('div', { class: 'msg user' }, el('div', { class: 'bubble', text: question })));
  const bubble = el('div', { class: 'bubble' }, el('span', { class: 'typing' }, el('i'), el('i'), el('i')));
  const botMsg = el('div', { class: 'msg bot' }, el('div', { class: 'msg-who' }, icon('spark', '#casla-spark'), 'Trợ lý Casla'), bubble);
  messages.append(botMsg);
  scrollChat();

  let sources = [];
  let text = '';
  let failed = null;
  let frame = 0;
  const paint = () => {
    frame = 0;
    const scroller = $('#chat-scroll');
    const pinned = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
    bubble.innerHTML = renderMarkdown(text, new Set(sources.map((s) => s.n)));
    if (pinned) scrollChat();
  };

  try {
    const res = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: question, history: history.slice(-8), scope }),
    });
    if (res.status === 401) {
      handleUnauthorized();
      throw new Error('Cần đăng nhập để hỏi tiếp');
    }
    if (!res.ok || !res.body) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || `Lỗi ${res.status}`);
    }

    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      let cut;
      while ((cut = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        const event = block.match(/^event: (.+)$/m)?.[1];
        const dataLine = block.match(/^data: (.*)$/m)?.[1];
        if (!event || dataLine === undefined) continue;
        const data = JSON.parse(dataLine);
        if (event === 'sources') sources = data;
        else if (event === 'delta') {
          text += data;
          frame ||= requestAnimationFrame(paint);
        } else if (event === 'error') failed = data.error;
      }
    }
  } catch (err) {
    failed = err.message;
  }

  cancelAnimationFrame(frame);
  if (failed && !text) {
    bubble.replaceChildren(el('p', { class: 'error', text: failed }));
  } else {
    paint();
    if (failed) bubble.append(el('p', { class: 'error', text: failed }));
    history.push({ role: 'user', content: question }, { role: 'assistant', content: text });

    // Chỉ hiện các nguồn mà câu trả lời thực sự trích dẫn.
    const cited = new Set($$('.cite', bubble).map((c) => Number(c.dataset.cite)));
    const shown = sources.filter((s) => cited.has(s.n));
    if (shown.length > 0) {
      botMsg.append(
        el('div', { class: 'sources-label', text: 'Nguồn' }),
        el('div', { class: 'sources' }, shown.map((s) => sourceCard(s, { numbered: true }))),
      );
    }
  }
  bubble.addEventListener('click', (e) => {
    const cite = e.target.closest('.cite');
    if (!cite) return;
    const card = $(`.card[data-n="${cite.dataset.cite}"]`, botMsg);
    if (!card) return;
    card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    card.classList.remove('flash');
    void card.offsetWidth;
    card.classList.add('flash');
  });

  busy = false;
  $('#send').disabled = false;
  scrollChat();
  input.focus();
}

// ── Biểu mẫu & tệp ───────────────────────────────────────────────────

let formsTimer;
$('#forms-q').addEventListener('input', () => {
  clearTimeout(formsTimer);
  formsTimer = setTimeout(() => loadForms().catch((err) => toast(err.message)), 200);
});
$('#forms-only').addEventListener('change', () => loadForms().catch((err) => toast(err.message)));

async function loadForms() {
  const q = $('#forms-q').value.trim();
  const formsOnly = $('#forms-only').checked;
  const items = await api(`/api/resources?q=${encodeURIComponent(q)}&forms=${formsOnly ? 1 : 0}`);
  const list = $('#forms-list');
  if (items.length === 0) {
    list.replaceChildren(
      emptyState(q ? 'search' : 'inbox', q ? 'Không tìm thấy mục nào khớp. Thử từ khoá ngắn hơn.' : formsOnly ? 'Chưa có biểu mẫu nào. Tắt "Chỉ biểu mẫu" để xem mọi link và tệp.' : 'Chưa có link hay tệp nào.'),
    );
    return;
  }
  list.replaceChildren(
    ...items.map((item) => {
      const source = { id: item.sourceId, kind: item.sourceKind, title: item.sourceTitle, resources: [item] };
      const href = item.kind === 'link' ? (isHttpUrl(item.url) ? item.url : null) : `/api/files/${encodeURIComponent(item.sourceId)}`;
      return el(
        'article',
        { class: 'card row' },
        el('span', { class: `tile ${item.isForm ? 'form' : ''}` }, icon(item.kind === 'link' ? 'link' : 'file')),
        el(
          'div',
          { class: 'card-main' },
          el(
            'div',
            { class: 'card-top' },
            el('span', { class: `badge ${item.isForm ? 'form' : 'neutral'}`, text: item.isForm ? 'Biểu mẫu' : item.kind === 'link' ? 'Link' : 'Tệp' }),
            departmentBadge(item.departmentId),
            item.reports > 0 && el('span', { class: 'badge danger', text: `${item.reports} báo lỗi` }),
          ),
          el('div', { class: 'card-title', text: item.title }),
          el('div', { class: 'card-meta', text: [`Trong ${KIND_LABEL[item.sourceKind].toLowerCase()}: ${item.sourceTitle}`, item.date, item.sender].filter(Boolean).join(' · ') }),
        ),
        el(
          'div',
          { class: 'card-actions' },
          href && el('a', { class: 'btn small primary', href, target: '_blank', rel: 'noopener noreferrer' }, icon('open'), item.kind === 'link' ? 'Mở link' : 'Mở tệp'),
          item.kind === 'link' && href && el('button', { class: 'btn small', type: 'button', 'aria-label': 'Sao chép link', title: 'Sao chép link', onclick: () => navigator.clipboard.writeText(item.url).then(() => toast('Đã sao chép link'), () => toast('Không sao chép được, hãy mở link rồi chép từ thanh địa chỉ')) }, icon('copy')),
          el('button', { class: 'btn small ghost', type: 'button', 'aria-label': 'Báo lỗi', title: 'Báo lỗi', onclick: () => openReport(source, item.id) }, icon('flag')),
        ),
      );
    }),
  );
}

// ── Thông báo, tài liệu ──────────────────────────────────────────────

async function loadAnnouncements() {
  const items = await api('/api/announcements?limit=50');
  $('#announcements-list').replaceChildren(
    ...(items.length
      ? items.map((s) => sourceCard(s, { fullBody: s.body || s.snippet }))
      : [emptyState('megaphone', 'Chưa có thông báo nào. Quản trị viên cần kết nối WhatsApp và chọn nhóm trong mục Quản trị.')]),
  );
}

// Phiên hiện tại, theo GET /api/session. user = null mà canRead = true là khách.
let session = { user: null, canRead: false, guestAccess: false, departments: [] };
const role = () => session.user?.role ?? null;
const canManage = () => role() === 'admin' || role() === 'manager';

/** Nhãn tên phòng ban cho dữ liệu riêng; dữ liệu chung (null) không có nhãn. */
function departmentBadge(departmentId) {
  if (departmentId === null || departmentId === undefined) return null;
  // -1: tài liệu trong thư mục không trùng phòng ban nào, chỉ quản trị viên thấy (xem src/store.ts).
  const name = departmentId === -1 ? 'Chưa phân loại' : session.departments.find((d) => d.id === departmentId)?.name;
  return name ? el('span', { class: 'badge dept', text: name }) : null;
}

/** Nơi người này được lưu tài liệu: quản trị viên chọn dùng chung hoặc mọi phòng ban, quản lý chỉ phòng ban mình. */
function uploadTargets() {
  if (role() === 'admin') return [{ id: '', name: 'Dùng chung' }, ...session.departments];
  if (role() === 'manager') return session.departments.filter((d) => session.user.departments.includes(d.id));
  return [];
}

function paintUploadBox() {
  const targets = uploadTargets();
  $('#upload-box').hidden = targets.length === 0;
  const select = $('#upload-dept');
  const previous = select.value;
  select.replaceChildren(...targets.map((d) => el('option', { value: d.id, text: d.name })));
  if (targets.some((d) => String(d.id) === previous)) select.value = previous;
}

async function loadDocuments() {
  paintUploadBox();
  const items = await api('/api/documents');
  $('#documents-list').replaceChildren(
    ...(items.length
      ? items.map((doc) =>
          el(
            'article',
            { class: 'card' },
            el('div', { class: 'card-top' }, el('span', { class: 'badge document', text: 'Tài liệu' }), departmentBadge(doc.departmentId), el('span', { class: 'card-meta', text: `Cập nhật ${doc.date}` })),
            el('div', { class: 'card-title', text: doc.title }),
            doc.fileName && el('div', { class: 'card-meta', text: doc.fileName }),
            el('div', { class: 'card-body clamp', text: doc.snippet }),
            el(
              'div',
              { class: 'card-actions' },
              el('a', { class: 'btn small', href: `/api/files/${encodeURIComponent(doc.id)}`, target: '_blank', rel: 'noopener' }, icon('open'), 'Mở tệp'),
              doc.canManage && el('button', { class: 'btn small ghost danger push', type: 'button', onclick: () => deleteDocument(doc) }, icon('trash'), 'Xoá'),
            ),
          ),
        )
      : [emptyState('book', canManage() ? 'Chưa có tài liệu. Tải lên ở trên để trợ lý dùng khi trả lời.' : 'Chưa có tài liệu nào.')]),
  );
}

async function deleteDocument(doc) {
  const ok = await confirmDialog({ title: 'Xoá tài liệu này?', text: `"${doc.title}" sẽ bị gỡ khỏi hệ thống, tệp gốc trong thư mục tài liệu cũng bị xoá. Không hoàn tác được.`, okLabel: 'Xoá tài liệu' });
  if (!ok) return;
  try {
    await api(`/api/documents/${encodeURIComponent(doc.id)}`, { method: 'DELETE' });
    toast('Đã xoá tài liệu');
    await loadDocuments();
  } catch (err) {
    toast(err.message);
  }
}

$('#upload-btn').addEventListener('click', () => $('#upload-input').click());
async function uploadFiles(files) {
  if (files.length === 0 || $('#upload-btn').disabled) return;
  const form = new FormData();
  files.forEach((f) => form.append('files', f, f.name));
  $('#upload-status').textContent = `Đang tải ${files.length} tệp và đánh chỉ mục…`;
  $('#upload-btn').disabled = true;
  try {
    const result = await api(`/api/documents?department=${encodeURIComponent($('#upload-dept').value)}`, { method: 'POST', body: form });
    const notes = [`Đã nạp ${result.added} tài liệu`];
    if (result.rejected.length) notes.push(`bỏ qua (định dạng không hỗ trợ): ${result.rejected.join(', ')}`);
    if (result.saved.length > result.added) notes.push('một số tệp không trích được chữ hoặc không đổi');
    $('#upload-status').textContent = notes.join(' · ');
    await loadDocuments();
  } catch (err) {
    $('#upload-status').textContent = err.message;
  } finally {
    $('#upload-btn').disabled = false;
    $('#upload-input').value = '';
  }
}
$('#upload-input').addEventListener('change', (e) => uploadFiles([...e.target.files]));

const uploadBox = $('#upload-box');
for (const type of ['dragenter', 'dragover']) {
  uploadBox.addEventListener(type, (e) => {
    e.preventDefault();
    uploadBox.classList.add('dragover');
  });
}
uploadBox.addEventListener('dragleave', (e) => {
  if (!uploadBox.contains(e.relatedTarget)) uploadBox.classList.remove('dragover');
});
uploadBox.addEventListener('drop', (e) => {
  e.preventDefault();
  uploadBox.classList.remove('dragover');
  uploadFiles([...(e.dataTransfer?.files ?? [])]);
});

// ── Báo lỗi ──────────────────────────────────────────────────────────

let reportSource = null;
const reportDialog = $('#report-dialog');

function openReport(source, resourceId = null) {
  reportSource = source;
  $('#report-target').textContent = `${KIND_LABEL[source.kind]}: ${source.title}`;
  const select = $('#report-item');
  select.replaceChildren(...source.resources.map((r) => el('option', { value: r.id, text: r.title })));
  if (resourceId) select.value = String(resourceId);
  $('#report-item-label').hidden = source.resources.length < 2 || Boolean(resourceId);
  $('#report-desc').value = '';
  $('#report-name-label').hidden = Boolean(session.user);
  $('#report-name').value = localStorage.getItem('reporterName') ?? '';
  $('#report-error').hidden = true;
  reportDialog.showModal();
  $('#report-desc').focus();
}
$('#report-cancel').addEventListener('click', () => reportDialog.close());
$('#report-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const submit = $('#report-submit');
  submit.disabled = true;
  try {
    const reporter = session.user ? '' : $('#report-name').value.trim();
    if (!session.user) localStorage.setItem('reporterName', reporter);
    const result = await api('/api/reports', {
      method: 'POST',
      body: {
        sourceId: reportSource.id,
        resourceId: Number($('#report-item').value) || null,
        description: $('#report-desc').value,
        reporter,
      },
    });
    reportDialog.close();
    toast(result.message);
    if (currentView === 'forms') loadForms().catch(() => {});
  } catch (err) {
    $('#report-error').textContent = err.message;
    $('#report-error').hidden = false;
  } finally {
    submit.disabled = false;
  }
});

// ── Tài khoản ────────────────────────────────────────────────────────

// Ba vai trò: quản trị viên, quản lý phòng ban, nhân viên. Chưa đăng nhập là khách, chỉ dùng được
// khi server bật cho khách xem (canRead). Giao diện chỉ ẩn/hiện nút; quyền thật do server kiểm tra.
const ROLE_LABEL = { admin: 'Quản trị viên', manager: 'Quản lý phòng ban', user: 'Nhân viên' };
const loginDialog = $('#login-dialog');
const accountDialog = $('#account-dialog');
const authBtn = $('#auth-btn');
const displayName = (user) => user.name || user.username;

function paintAccount() {
  const user = session.user;
  $('.who-name', authBtn).textContent = user ? displayName(user) : 'Đăng nhập';
  $('.who-role', authBtn).textContent = user ? (ROLE_LABEL[user.role] ?? '') : '';
  const label = user ? `Tài khoản: ${displayName(user)}` : 'Đăng nhập';
  authBtn.setAttribute('aria-label', label);
  authBtn.title = label;
  setIcon(authBtn, user ? 'user' : 'login');
  authBtn.hidden = false;
  $('.tab[data-view="admin"]').hidden = !canManage();
}

async function refreshSession() {
  const res = await fetch('/api/session');
  if (!res.ok) throw new Error(`Lỗi ${res.status}`);
  session = await res.json();
  paintAccount();
}

/** Sau khi đăng nhập/đăng xuất: báo cho admin.js rồi nạp lại màn hình đang mở theo quyền mới. */
function applySession() {
  paintAccount();
  document.dispatchEvent(new CustomEvent('casla:session'));
  if (!canManage() && currentView === 'admin') currentView = 'chat';
  if (!session.canRead) return showLogin();
  showView(currentView);
}

let unauthorized = null;
/** Server trả 401: phiên hết hạn hoặc khách không còn được xem. Hỏi lại phiên rồi mở hộp đăng nhập. */
function handleUnauthorized() {
  unauthorized ??= refreshSession()
    .catch(() => {})
    .then(() => {
      if (!canManage() && currentView === 'admin') {
        currentView = 'chat';
        if (session.canRead) showView('chat');
      }
      showLogin();
    })
    .finally(() => (unauthorized = null));
}

function showLogin() {
  if (loginDialog.open) return;
  if (accountDialog.open) accountDialog.close();
  $('#login-hint').textContent = session.canRead ? 'Đăng nhập để xem thêm dữ liệu của phòng ban bạn.' : 'Trang này chỉ dành cho nội bộ công ty.';
  $('#login-password').value = '';
  $('#login-cancel').hidden = !session.canRead;
  $('#login-error').hidden = true;
  loginDialog.showModal();
  ($('#login-username').value ? $('#login-password') : $('#login-username')).focus();
}
// Chỉ đóng được hộp đăng nhập khi khách vẫn được xem.
loginDialog.addEventListener('cancel', (e) => {
  if (!session.canRead) e.preventDefault();
});
$('#login-cancel').addEventListener('click', () => loginDialog.close());
$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const submit = $('#login-submit');
  submit.disabled = true;
  try {
    session = await api('/api/login', {
      method: 'POST',
      quiet401: true,
      body: { username: $('#login-username').value.trim(), password: $('#login-password').value },
    });
    loginDialog.close();
    $('#login-password').value = '';
    applySession();
    toast(`Xin chào, ${displayName(session.user)}`);
  } catch (err) {
    $('#login-error').textContent = err.message;
    $('#login-error').hidden = false;
    $('#login-password').select();
  } finally {
    submit.disabled = false;
  }
});

function openAccount() {
  const user = session.user;
  const scope =
    user.role === 'admin'
      ? 'Toàn bộ dữ liệu'
      : session.departments.filter((d) => user.departments.includes(d.id)).map((d) => d.name).join(', ') || 'Chỉ dữ liệu chung';
  $('#account-name').textContent = displayName(user);
  $('#account-meta').textContent = [`Tên đăng nhập: ${user.username}`, ROLE_LABEL[user.role], scope].filter(Boolean).join(' · ');
  $('#pw-current').value = '';
  $('#pw-next').value = '';
  $('#account-error').hidden = true;
  accountDialog.showModal();
  $('#account-close').focus();
}
$('#account-close').addEventListener('click', () => accountDialog.close());
$('#account-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const submit = $('#account-submit');
  submit.disabled = true;
  try {
    await api('/api/account/password', { method: 'POST', body: { current: $('#pw-current').value, next: $('#pw-next').value } });
    accountDialog.close();
    toast('Đã đổi mật khẩu');
  } catch (err) {
    $('#account-error').textContent = err.message;
    $('#account-error').hidden = false;
  } finally {
    submit.disabled = false;
  }
});
$('#account-logout').addEventListener('click', async () => {
  await fetch('/api/logout', { method: 'POST' }).catch(() => {});
  accountDialog.close();
  // Câu trả lời cũ có thể chứa dữ liệu riêng của phòng ban, không để lại cho người dùng sau.
  clearChat();
  await refreshSession().catch(() => {
    session = { user: null, canRead: false, guestAccess: false, departments: [] };
    paintAccount();
  });
  applySession();
  toast('Đã đăng xuất');
});

authBtn.addEventListener('click', () => (session.user ? openAccount() : showLogin()));

// admin.js báo khi quản trị viên đổi phòng ban hoặc sửa chính tài khoản mình: lấy lại phiên.
for (const type of ['casla:departments', 'casla:account']) {
  document.addEventListener(type, () =>
    refreshSession()
      .then(() => {
        if (!canManage() && currentView === 'admin') showView('chat');
      })
      .catch(() => {}),
  );
}

// ── Giao diện sáng / tối ─────────────────────────────────────────────

// Mặc định theo hệ điều hành; khi người dùng bấm nút thì ghi nhớ lựa chọn trên máy này.
const themeBtn = $('#theme-btn');
const darkQuery = matchMedia('(prefers-color-scheme: dark)');
const currentTheme = () => document.documentElement.dataset.theme || (darkQuery.matches ? 'dark' : 'light');
function paintThemeBtn() {
  const dark = currentTheme() === 'dark';
  const label = dark ? 'Giao diện sáng' : 'Giao diện tối';
  $('span', themeBtn).textContent = label;
  themeBtn.setAttribute('aria-label', label);
  themeBtn.title = label;
  setIcon(themeBtn, dark ? 'sun' : 'moon');
  $('meta[name="theme-color"]').content = dark ? '#0d1a30' : '#243b74';
}
themeBtn.addEventListener('click', () => {
  const next = currentTheme() === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try {
    localStorage.setItem('theme', next);
  } catch {}
  paintThemeBtn();
});
darkQuery.addEventListener('change', paintThemeBtn);
paintThemeBtn();

async function init() {
  await refreshSession();
  if (!session.canRead) return showLogin();
  showView(currentView);
}
init().catch(() => toast('Không kết nối được máy chủ. Tải lại trang để thử lại.'));
