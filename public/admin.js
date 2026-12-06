// Trang Quản trị: WhatsApp, phân vùng dữ liệu theo phòng ban, tài khoản, API key, báo lỗi.
// Tệp này tự đứng một mình (không import gì từ app.js). Nó vẽ vào `#view-admin .page`
// mỗi khi tab Quản trị được mở. Quyền thật luôn do server kiểm tra; ở đây chỉ ẩn/hiện.
// Mọi dữ liệu từ server đi vào DOM qua textContent, không qua innerHTML.

const $ = (sel, root = document) => root.querySelector(sel);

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

/** Biểu tượng lấy từ bộ sprite SVG trong index.html (symbol #i-<tên>). */
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  svg.append(use);
  return svg;
}

function fill(node, ...children) {
  node.replaceChildren(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
}

async function api(path, options = {}) {
  const init = { ...options, headers: { ...(options.headers ?? {}) } };
  if (init.body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(init.body);
  }
  const res = await fetch(path, init);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Lỗi ${res.status}`);
  if (options.withTotal) return { data, total: Number(res.headers.get('X-Total-Count') ?? data.length) };
  return data;
}

let toastTimer;
function toast(message) {
  const node = $('#toast');
  if (!node) return;
  node.textContent = message;
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (node.hidden = true), 4500);
}

/** Chạy một thao tác, báo lỗi bằng toast, rồi tải lại phần liên quan. */
async function act(work, done) {
  try {
    const result = await work();
    if (done) toast(done);
    return result;
  } catch (err) {
    toast(err.message);
    return undefined;
  }
}

const ROLE_LABEL = { admin: 'Quản trị viên', manager: 'Quản lý phòng ban', user: 'Nhân viên' };
const ROLE_HINT = {
  admin: 'Thấy và quản lý mọi dữ liệu, tài khoản, phòng ban.',
  manager: 'Thấy dữ liệu chung và phòng ban mình; thêm, xoá tài liệu và xem báo lỗi của phòng ban mình.',
  user: 'Hỏi đáp và xem dữ liệu chung cùng dữ liệu của phòng ban mình.',
};
const CONNECTION_LABEL = { open: 'Đã kết nối', connecting: 'Đang kết nối…', close: 'Mất kết nối', disabled: 'Đang tắt' };
const REPORT_STATUS = { sent: 'Đã nhắn người đăng', skipped: 'Đã báo gần đây', failed: 'Gửi thất bại', stored: 'Chỉ lưu', pending: 'Đang xử lý' };
const COMMON = 'Dùng chung';
/** Phân vùng của tài liệu nằm trong thư mục không trùng phòng ban nào (UNCLASSIFIED_DEPARTMENT ở src/store.ts). */
const UNCLASSIFIED = -1;
const UNCLASSIFIED_NAME = 'Chưa phân loại';

// ── Trạng thái ───────────────────────────────────────────────────────

const view = $('#view-admin');
let me = null; // tài khoản đang đăng nhập
let departments = []; // [{ id, name, slug, members, sources }] (quản trị) hoặc [{ id, name }] (quản lý)
let users = [];
let pollTimer = null;
let groupDirty = false;
let dataKind = 'announcement';
const USER_PAGE = 50;
let userQuery = '';
let userTotal = 0;
let auditAction = '';
let auditEntries = [];
const AUDIT_PAGE = 50;

const departmentName = (id) =>
  id === null || id === undefined
    ? COMMON
    : id === UNCLASSIFIED
      ? UNCLASSIFIED_NAME
      : (departments.find((d) => d.id === id)?.name ?? `Phòng ban #${id}`);

function departmentOptions(selected, { common = true } = {}) {
  return [
    // Chỉ hiện để ô chọn đúng trạng thái hiện tại; không chuyển chủ động vào đây được.
    selected === UNCLASSIFIED &&
      el('option', { value: String(UNCLASSIFIED), selected: true, disabled: true, text: `${UNCLASSIFIED_NAME} (chỉ quản trị viên thấy)` }),
    common && el('option', { value: '', selected: selected === null || selected === undefined, text: `${COMMON} (mọi người đều thấy)` }),
    departments.map((d) => el('option', { value: d.id, selected: d.id === selected, text: d.name })),
  ];
}

// ── Hộp thoại dùng riêng cho trang này ───────────────────────────────

function openDialog(title, build) {
  const dialog = el('dialog', { class: 'adm-dialog', 'aria-label': title });
  const form = el('form', { method: 'dialog' });
  const error = el('p', { class: 'error', role: 'alert', hidden: true });
  const close = () => dialog.close();
  const fail = (message) => {
    error.textContent = message;
    error.hidden = false;
  };
  fill(form, el('h3', { text: title }), build({ close, fail, form }), error);
  // Lỗi nằm ngay trên hàng nút.
  const actions = $('.dialog-actions', form);
  if (actions) form.insertBefore(error, actions);
  dialog.append(form);
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}

function confirmAction(title, text, okLabel = 'Xoá') {
  return new Promise((resolve) => {
    let answer = false;
    const dialog = openDialog(title, ({ close }) => [
      el('p', { class: 'muted', text }),
      el(
        'div',
        { class: 'dialog-actions' },
        el('button', { class: 'btn', type: 'button', text: 'Huỷ', onclick: close }),
        el('button', {
          class: 'btn danger',
          type: 'button',
          text: okLabel,
          onclick: () => {
            answer = true;
            close();
          },
        }),
      ),
    ]);
    dialog.addEventListener('close', () => resolve(answer));
  });
}

// ── Khung trang ──────────────────────────────────────────────────────

function section(id, title, hint) {
  return el(
    'section',
    { class: 'adm-section', id },
    el('h3', { class: 'section-title', text: title }),
    hint && el('p', { class: 'muted adm-hint', text: hint }),
    el('div', { class: 'adm-body' }),
  );
}
const body = (id) => $(`#${id} .adm-body`);

function renderShell() {
  const page = $('.page', view);
  if (!page) return;
  const admin = me?.role === 'admin';
  fill(
    page,
    el(
      'div',
      { class: 'page-head' },
      el('h2', { text: admin ? 'Quản trị' : 'Quản lý phòng ban' }),
      el('p', {
        text: admin
          ? 'Kết nối WhatsApp, chia dữ liệu theo phòng ban, quản lý tài khoản, quyền và khoá API.'
          : 'Theo dõi báo lỗi của phòng ban bạn quản lý. Tài liệu của phòng ban được thêm và xoá ở tab Tài liệu.',
      }),
    ),
    admin && [
      el('div', { class: 'grid' }, el('div', { class: 'card panel', id: 'adm-wa' }), el('div', { class: 'card panel', id: 'adm-stats' })),
      section('adm-departments', 'Phòng ban', 'Mỗi phòng ban là một phân vùng dữ liệu riêng. Dữ liệu "Dùng chung" thì ai cũng thấy; dữ liệu của phòng ban chỉ thành viên phòng ban đó và quản trị viên thấy, kể cả khi hỏi trợ lý.'),
      section('adm-users', 'Tài khoản và phân quyền'),
      section('adm-keys', 'Khoá API', 'Dành cho hệ thống khác gọi vào trợ lý. Mỗi khoá gắn với một tài khoản và chỉ thấy đúng dữ liệu tài khoản đó được thấy.'),
      section('adm-data', 'Phân vùng dữ liệu', 'Chuyển một thông báo hoặc tài liệu sang phòng ban khác, hoặc đưa về dữ liệu dùng chung.'),
      section('adm-audit', 'Nhật ký quản trị', 'Ai đã làm gì, lúc nào: tạo/sửa/xoá tài khoản, khoá API, phòng ban, tài liệu và cài đặt. Mật khẩu và khoá không bao giờ được ghi vào đây.'),
    ],
    !admin && el('div', { class: 'card panel', id: 'adm-mine' }),
    section('adm-reports', 'Báo lỗi biểu mẫu'),
  );
}

// ── WhatsApp và số liệu (tự làm mới vài giây một lần) ────────────────

async function loadStatus() {
  const status = await api('/api/admin/status');
  renderWhatsapp(status);
  renderStats(status);
}

function renderWhatsapp(status) {
  const box = $('#adm-wa');
  if (!box) return;
  // Đang chọn dở nhóm hoặc phân vùng thì không vẽ lại, kẻo mất lựa chọn.
  if (groupDirty && $('#adm-group', box)) return;
  const wa = status.whatsapp;
  const linked = wa.connection === 'open';
  const listening = wa.groups.find((g) => g.jid === wa.groupJid);

  fill(
    box,
    el('h4', {}, icon('message'), 'WhatsApp'),
    el(
      'dl',
      { class: 'kv' },
      el('dt', { text: 'Trạng thái' }),
      el('dd', {}, el('span', { class: 'status' }, el('span', { class: `status-dot ${wa.connection}` }), CONNECTION_LABEL[wa.connection] ?? wa.connection)),
      wa.groupJid && [el('dt', { text: 'Đang nghe' }), el('dd', { text: listening?.name ?? 'Nhóm đã chọn' })],
      wa.groupJid && [el('dt', { text: 'Phân vùng' }), el('dd', { text: departmentName(wa.departmentId) })],
      [el('dt', { text: 'Đã nhận' }), el('dd', { text: `${wa.ingested} tin từ lúc khởi động` })],
      wa.lastError && !linked && [el('dt', { text: 'Lỗi gần nhất' }), el('dd', { text: wa.lastError })],
    ),
    wa.qr &&
      el(
        'div',
        { class: 'pair' },
        el('p', { class: 'small', text: 'Mở WhatsApp trên điện thoại của bot → Thiết bị đã liên kết → Liên kết thiết bị, rồi quét mã:' }),
        el('img', { class: 'qr', alt: 'Mã QR liên kết WhatsApp', src: wa.qr }),
      ),
    wa.pairingCode && el('div', { class: 'pair' }, el('p', { class: 'small', text: 'Mã ghép nối:' }), el('p', { class: 'pair-code', text: wa.pairingCode })),
    wa.groups.length > 0
      ? el(
          'div',
          { class: 'field' },
          el('label', { for: 'adm-group', text: 'Nhóm thông báo cần nghe' }),
          el(
            'select',
            { id: 'adm-group', onchange: () => (groupDirty = true) },
            el('option', { value: '', text: '— Chọn nhóm —' }),
            wa.groups.map((g) =>
              el('option', { value: g.jid, selected: g.jid === wa.groupJid, text: `${g.name} (${g.size} người)${g.communityAnnounce ? ' · thông báo Community' : g.announce ? ' · chỉ admin nhắn' : ''}` }),
            ),
          ),
          el('label', { for: 'adm-group-dept', text: 'Thông báo từ nhóm này thuộc về' }),
          el('select', { id: 'adm-group-dept', onchange: () => (groupDirty = true) }, departmentOptions(wa.departmentId)),
          el('button', { class: 'btn small', type: 'button', text: 'Lưu nhóm và phân vùng', onclick: saveGroup }),
        )
      : linked && el('p', { class: 'small muted adm-gap', text: 'Tài khoản này chưa ở trong nhóm nào.' }),
  );
}

async function saveGroup() {
  const jid = $('#adm-group').value;
  if (!jid) return toast('Hãy chọn một nhóm');
  const departmentId = $('#adm-group-dept').value === '' ? null : Number($('#adm-group-dept').value);
  const saved = await act(() => api('/api/admin/group', { method: 'POST', body: { jid, departmentId } }), 'Đã lưu. Thông báo mới từ nhóm sẽ vào đúng phân vùng đã chọn.');
  if (!saved) return;
  groupDirty = false;
  await loadStatus().catch(() => {});
}

function renderStats(status) {
  const box = $('#adm-stats');
  if (!box) return;
  const s = status.stats;
  fill(
    box,
    el('h4', {}, icon('database'), 'Dữ liệu và quyền truy cập'),
    el(
      'dl',
      { class: 'kv' },
      el('dt', { text: 'Thông báo' }), el('dd', { text: s.announcements }),
      el('dt', { text: 'Tài liệu công ty' }), el('dd', { text: s.documents }),
      el('dt', { text: 'Biểu mẫu' }), el('dd', { text: s.forms }),
      el('dt', { text: 'Đoạn đã đánh chỉ mục' }), el('dd', { text: s.pendingEmbeddings ? `${s.chunks - s.pendingEmbeddings}/${s.chunks} (đang xử lý…)` : s.chunks }),
      el('dt', { text: 'Mô hình trả lời' }), el('dd', { text: status.llm.model }),
      el('dt', { text: 'Embedding' }), el('dd', { text: `${status.embedding.model} (${status.embedding.provider === 'local' ? 'chạy trên máy' : 'API'})` }),
      status.llm.max !== undefined && [
        el('dt', { text: 'Đang trả lời' }),
        el('dd', { text: `${status.llm.active}/${status.llm.max} câu${status.llm.queued ? ` · ${status.llm.queued} câu đang chờ (tối đa ${status.llm.queueMax})` : ''}` }),
      ],
      status.role && status.role !== 'all' && [el('dt', { text: 'Tiến trình này' }), el('dd', { text: status.role === 'web' ? 'Web (quét tài liệu và WhatsApp do worker lo)' : status.role })],
    ),
    el(
      'div',
      { class: 'field' },
      el(
        'label',
        { class: 'adm-check' },
        el('input', {
          type: 'checkbox',
          checked: status.guestAccess,
          onchange: async (e) => {
            const guestAccess = e.target.checked;
            const saved = await act(
              () => api('/api/admin/settings', { method: 'POST', body: { guestAccess } }),
              guestAccess ? 'Khách đã được hỏi và xem dữ liệu dùng chung.' : 'Đã tắt: ai cũng phải đăng nhập mới dùng được.',
            );
            if (!saved) e.target.checked = !guestAccess;
          },
        }),
        el('span', { text: 'Cho người chưa đăng nhập hỏi và xem dữ liệu dùng chung' }),
      ),
      el('p', { class: 'small muted', text: 'Tắt đi thì mọi người phải có tài khoản. Dữ liệu của phòng ban luôn cần đăng nhập, dù bật hay tắt.' }),
    ),
  );
}

// ── Phòng ban ────────────────────────────────────────────────────────

async function loadDepartments() {
  departments = await api('/api/admin/departments');
  const box = body('adm-departments');
  if (!box) return;
  const nameInput = el('input', { class: 'adm-input', type: 'text', maxlength: 60, placeholder: 'Tên phòng ban mới, ví dụ: Kế toán', 'aria-label': 'Tên phòng ban mới', required: true });
  fill(
    box,
    el(
      'form',
      {
        class: 'adm-inline',
        onsubmit: async (e) => {
          e.preventDefault();
          const created = await act(() => api('/api/admin/departments', { method: 'POST', body: { name: nameInput.value } }), 'Đã thêm phòng ban');
          if (created) await refreshAfterDepartmentChange();
        },
      },
      nameInput,
      el('button', { class: 'btn', type: 'submit', text: 'Thêm phòng ban' }),
    ),
    el(
      'div',
      { class: 'list' },
      departments.length
        ? departments.map((d) =>
            el(
              'article',
              { class: 'card adm-row' },
              el(
                'div',
                { class: 'adm-main' },
                el('div', { class: 'card-title', text: d.name }),
                el('div', { class: 'card-meta', text: `${d.members} thành viên · ${d.sources} thông báo/tài liệu · thư mục tài liệu: ${d.slug}/` }),
              ),
              el(
                'div',
                { class: 'adm-actions' },
                el('button', { class: 'btn small', type: 'button', text: 'Đổi tên', onclick: () => renameDepartment(d) }),
                el('button', { class: 'btn small danger', type: 'button', text: 'Xoá', onclick: () => removeDepartment(d) }),
              ),
            ),
          )
        : el('div', { class: 'placeholder', text: 'Chưa có phòng ban nào. Khi chưa chia phòng ban, mọi dữ liệu đều là dữ liệu dùng chung.' }),
    ),
  );
}

async function refreshAfterDepartmentChange() {
  await loadDepartments();
  groupDirty = false;
  await Promise.all([loadUsers(), loadData(), loadStatus()]).catch((err) => toast(err.message));
  document.dispatchEvent(new CustomEvent('casla:departments'));
}

function renameDepartment(department) {
  openDialog('Đổi tên phòng ban', ({ close, fail, form }) => {
    const input = el('input', { type: 'text', maxlength: 60, value: department.name, required: true });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        await api(`/api/admin/departments/${department.id}`, { method: 'PATCH', body: { name: input.value } });
        close();
        toast('Đã đổi tên phòng ban');
        await refreshAfterDepartmentChange();
      } catch (err) {
        fail(err.message);
      }
    });
    return [
      el('label', {}, el('span', { text: 'Tên phòng ban' }), input),
      el('p', { class: 'note', text: 'Thư mục tài liệu của phòng ban giữ nguyên tên cũ, nên tài liệu đã nạp không bị ảnh hưởng.' }),
      el('div', { class: 'dialog-actions' }, el('button', { class: 'btn', type: 'button', text: 'Huỷ', onclick: close }), el('button', { class: 'btn primary', type: 'submit', text: 'Lưu' })),
    ];
  });
}

async function removeDepartment(department) {
  const ok = await confirmAction(`Xoá phòng ban "${department.name}"?`, 'Thành viên sẽ không còn thuộc phòng ban này. Chỉ xoá được khi phòng ban không còn thông báo hay tài liệu nào.');
  if (!ok) return;
  const removed = await act(() => api(`/api/admin/departments/${department.id}`, { method: 'DELETE' }), 'Đã xoá phòng ban');
  if (removed) await refreshAfterDepartmentChange();
}

// ── Tài khoản ────────────────────────────────────────────────────────

/** Thanh công cụ chỉ dựng một lần để ô tìm kiếm không mất con trỏ khi danh sách vẽ lại. */
function renderUserToolbar(box) {
  if ($('#adm-user-list', box)) return;
  let timer;
  const search = el('input', {
    class: 'adm-input',
    type: 'search',
    maxlength: 100,
    placeholder: 'Tìm theo tên đăng nhập hoặc tên hiển thị',
    'aria-label': 'Tìm tài khoản',
    value: userQuery,
    oninput: (e) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        userQuery = e.target.value.trim();
        loadUsers().catch((err) => toast(err.message));
      }, 300);
    },
  });
  fill(
    box,
    el(
      'div',
      { class: 'adm-inline' },
      search,
      el('button', { class: 'btn primary', type: 'button', onclick: () => editUser(null) }, icon('user-plus'), 'Thêm tài khoản'),
      el('button', { class: 'btn', type: 'button', text: 'Nhập từ CSV', onclick: importUsers }),
    ),
    el('p', { class: 'small muted', id: 'adm-user-count', 'aria-live': 'polite' }),
    el('div', { class: 'list', id: 'adm-user-list' }),
    el('div', { class: 'adm-inline', id: 'adm-user-more' }),
  );
}

/** Tải trang đầu (append = false) hoặc trang kế tiếp của danh sách tài khoản theo ô tìm kiếm. */
async function loadUsers({ append = false } = {}) {
  const offset = append ? users.length : 0;
  const params = new URLSearchParams({ limit: String(USER_PAGE), offset: String(offset) });
  if (userQuery) params.set('q', userQuery);
  const { data, total } = await api(`/api/admin/users?${params}`, { withTotal: true });
  users = append ? [...users, ...data] : data;
  userTotal = total;
  const box = body('adm-users');
  if (!box) return;
  renderUserToolbar(box);
  $('#adm-user-count', box).textContent = userQuery
    ? `${userTotal} tài khoản khớp "${userQuery}"`
    : `${userTotal} tài khoản`;
  fill(
    $('#adm-user-more', box),
    users.length < userTotal &&
      el('button', {
        class: 'btn',
        type: 'button',
        text: `Tải thêm (${users.length}/${userTotal})`,
        onclick: () => loadUsers({ append: true }).catch((err) => toast(err.message)),
      }),
  );
  fill(
    $('#adm-user-list', box),
    users.length === 0 && el('div', { class: 'placeholder', text: userQuery ? 'Không có tài khoản nào khớp.' : 'Chưa có tài khoản nào.' }),
    users.map((u) =>
        el(
          'article',
          { class: 'card adm-row' },
          el(
            'div',
            { class: 'adm-main' },
            el(
              'div',
              { class: 'adm-title' },
              el('span', { class: 'card-title', text: u.name }),
              el('span', { class: `badge ${u.role === 'admin' ? 'form' : u.role === 'manager' ? 'announcement' : 'neutral'}`, text: ROLE_LABEL[u.role] }),
              !u.active && el('span', { class: 'badge danger', text: 'Đã khoá' }),
              u.id === me.id && el('span', { class: 'badge neutral', text: 'Bạn' }),
            ),
            el('div', {
              class: 'card-meta',
              text: `${u.username} · ${u.role === 'admin' ? 'thấy mọi phòng ban' : u.departments.length ? u.departments.map(departmentName).join(', ') : 'chỉ dữ liệu dùng chung'}`,
            }),
          ),
          el(
            'div',
            { class: 'adm-actions' },
            el('button', { class: 'btn small', type: 'button', text: 'Sửa', onclick: () => editUser(u) }),
            u.id !== me.id && el('button', { class: 'btn small danger', type: 'button', text: 'Xoá', onclick: () => removeUser(u) }),
          ),
        ),
      ),
  );
  renderKeyForm();
}

const csvCell = (value) => (/[",;\n\r]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value);

/** Hộp thoại nhập tài khoản hàng loạt từ tệp CSV (hoặc dán nội dung). */
function importUsers() {
  openDialog('Nhập tài khoản từ CSV', ({ close, fail, form }) => {
    const file = el('input', { type: 'file', accept: '.csv,text/csv,text/plain' });
    const text = el('textarea', { rows: 6, spellcheck: 'false', placeholder: 'username,name,role,departments,password\nlan.nguyen,Nguyễn Lan,user,ke-toan,\nminh.tran,Trần Minh,manager,ke-toan|nhan-su,' });
    const submit = el('button', { class: 'btn primary', type: 'submit', text: 'Nhập' });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const csv = file.files?.[0] ? await file.files[0].text() : text.value;
      if (!csv.trim()) return fail('Hãy chọn tệp CSV hoặc dán nội dung vào ô bên dưới.');
      submit.disabled = true;
      try {
        const result = await api('/api/admin/users/import', { method: 'POST', body: { csv } });
        close();
        showImportResult(result);
        await Promise.all([loadUsers(), loadDepartments(), loadAudit()]);
      } catch (err) {
        fail(err.message);
      } finally {
        submit.disabled = false;
      }
    });
    return [
      el(
        'p',
        { class: 'small muted' },
        'Dòng đầu là tiêu đề cột. Bắt buộc có cột username; tuỳ chọn: name, role (user, manager, admin), departments (slug hoặc tên phòng ban, nhiều phòng ban cách nhau bằng dấu |), password. ',
        'Để trống mật khẩu thì hệ thống tự sinh và chỉ hiện một lần sau khi nhập. Tài khoản đã tồn tại được bỏ qua, không bị sửa. Tối đa 10.000 dòng mỗi lần.',
      ),
      el('label', {}, el('span', { text: 'Tệp CSV' }), file),
      el('label', {}, el('span', {}, 'Hoặc dán nội dung ', el('span', { class: 'optional', text: '(dùng khi không chọn tệp)' })), text),
      el('div', { class: 'dialog-actions' }, el('button', { class: 'btn', type: 'button', text: 'Huỷ', onclick: close }), submit),
    ];
  });
}

function showImportResult(result) {
  const withPassword = result.created.filter((c) => c.password);
  const download = () => {
    const rows = ['username,password', ...withPassword.map((c) => `${csvCell(c.username)},${csvCell(c.password)}`)];
    const url = URL.createObjectURL(new Blob([`${rows.join('\r\n')}\r\n`], { type: 'text/csv;charset=utf-8' }));
    const link = el('a', { href: url, download: 'mat-khau-tai-khoan-moi.csv' });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const lineList = (items, describe) =>
    el('ul', { class: 'small adm-import-list' }, items.slice(0, 200).map((item) => el('li', { text: describe(item) })), items.length > 200 && el('li', { text: `… và ${items.length - 200} dòng nữa` }));
  openDialog('Kết quả nhập tài khoản', ({ close }) => [
    el('p', { text: `Đã tạo ${result.created.length} tài khoản · bỏ qua ${result.skipped.length} · lỗi ${result.errors.length}.` }),
    withPassword.length > 0 && [
      el('p', { class: 'muted', text: `${withPassword.length} tài khoản được tự sinh mật khẩu. Hãy tải danh sách ngay: đóng hộp thoại này là không xem lại được, chỉ có thể đặt lại mật khẩu.` }),
      el('button', { class: 'btn', type: 'button', text: 'Tải danh sách mật khẩu (CSV)', onclick: download }),
    ],
    result.skipped.length > 0 && [el('h4', { text: 'Bỏ qua' }), lineList(result.skipped, (s) => `Dòng ${s.line}: ${s.username} (${s.reason})`)],
    result.errors.length > 0 && [el('h4', { text: 'Lỗi' }), lineList(result.errors, (e) => `Dòng ${e.line}: ${e.error}`)],
    el('div', { class: 'dialog-actions' }, el('button', { class: 'btn primary', type: 'button', text: withPassword.length ? 'Đã lưu mật khẩu' : 'Đóng', onclick: close })),
  ]);
}

function editUser(user) {
  const creating = user === null;
  openDialog(creating ? 'Thêm tài khoản' : `Sửa tài khoản ${user.username}`, ({ close, fail, form }) => {
    const username = el('input', { type: 'text', maxlength: 32, autocomplete: 'off', autocapitalize: 'none', spellcheck: 'false', placeholder: 'vd: lan.nguyen', required: true });
    const name = el('input', { type: 'text', maxlength: 60, autocomplete: 'off', value: user?.name ?? '', required: true });
    const password = el('input', { type: 'password', minlength: 8, maxlength: 200, autocomplete: 'new-password', required: creating });
    const role = el('select', {}, Object.entries(ROLE_LABEL).map(([value, label]) => el('option', { value, selected: (user?.role ?? 'user') === value, text: label })));
    const roleHint = el('span', { class: 'hint' });
    const active = el('input', { type: 'checkbox', checked: user?.active ?? true });
    const boxes = departments.map((d) => ({ id: d.id, input: el('input', { type: 'checkbox', checked: user?.departments.includes(d.id) ?? false }), name: d.name }));
    const departmentField = el(
      'fieldset',
      { class: 'adm-fieldset' },
      el('legend', { text: 'Phòng ban' }),
      boxes.length ? boxes.map((b) => el('label', { class: 'adm-check' }, b.input, el('span', { text: b.name }))) : el('p', { class: 'hint', text: 'Chưa có phòng ban nào. Hãy thêm phòng ban trước nếu muốn chia dữ liệu.' }),
    );
    const sync = () => {
      roleHint.textContent = ROLE_HINT[role.value];
      departmentField.hidden = role.value === 'admin';
    };
    role.addEventListener('change', sync);
    sync();

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const picked = role.value === 'admin' ? [] : boxes.filter((b) => b.input.checked).map((b) => b.id);
      if (role.value === 'manager' && picked.length === 0) return fail('Quản lý phòng ban cần thuộc ít nhất một phòng ban.');
      const payload = { name: name.value, role: role.value, departments: picked };
      if (password.value) payload.password = password.value;
      try {
        if (creating) await api('/api/admin/users', { method: 'POST', body: { ...payload, username: username.value } });
        else await api(`/api/admin/users/${user.id}`, { method: 'PATCH', body: { ...payload, active: active.checked } });
        close();
        toast(creating ? 'Đã tạo tài khoản' : 'Đã lưu tài khoản');
        await Promise.all([loadUsers(), loadDepartments()]);
        if (!creating && user.id === me.id) document.dispatchEvent(new CustomEvent('casla:account'));
      } catch (err) {
        fail(err.message);
      }
    });

    return [
      creating && el('label', {}, el('span', { text: 'Tên đăng nhập' }), username, el('span', { class: 'hint', text: '3–32 ký tự: chữ không dấu, số, dấu chấm, gạch ngang hoặc gạch dưới.' })),
      el('label', {}, el('span', { text: 'Tên hiển thị' }), name),
      el('label', {}, el('span', { text: 'Vai trò' }), role, roleHint),
      departmentField,
      el(
        'label',
        {},
        el('span', {}, creating ? 'Mật khẩu' : 'Đặt lại mật khẩu ', !creating && el('span', { class: 'optional', text: '(để trống nếu giữ nguyên)' })),
        password,
        el('span', { class: 'hint', text: creating ? 'Ít nhất 8 ký tự. Người dùng tự đổi lại được sau khi đăng nhập.' : 'Đặt mật khẩu mới sẽ đăng xuất người này khỏi mọi thiết bị.' }),
      ),
      !creating && el('label', { class: 'adm-check' }, active, el('span', { text: 'Tài khoản đang hoạt động (bỏ chọn để khoá)' })),
      el('div', { class: 'dialog-actions' }, el('button', { class: 'btn', type: 'button', text: 'Huỷ', onclick: close }), el('button', { class: 'btn primary', type: 'submit', text: creating ? 'Tạo tài khoản' : 'Lưu' })),
    ];
  });
}

async function removeUser(user) {
  const ok = await confirmAction(`Xoá tài khoản "${user.username}"?`, 'Người này sẽ bị đăng xuất và mọi khoá API của tài khoản cũng mất hiệu lực. Nếu chỉ muốn tạm ngưng, hãy khoá tài khoản thay vì xoá.');
  if (!ok) return;
  const removed = await act(() => api(`/api/admin/users/${user.id}`, { method: 'DELETE' }), 'Đã xoá tài khoản');
  if (removed) await Promise.all([loadUsers(), loadDepartments(), loadKeys()]).catch((err) => toast(err.message));
}

// ── Khoá API ─────────────────────────────────────────────────────────

function renderKeyForm() {
  const slot = $('#adm-key-form');
  if (!slot) return;
  // Chỉ liệt kê tài khoản đang hiện ở mục Tài khoản (kho lớn thì tìm ở đó trước), luôn kèm chính mình.
  const candidates = users.filter((u) => u.active);
  if (!candidates.some((u) => u.id === me.id)) candidates.unshift({ id: me.id, name: me.name ?? me.username, role: me.role });
  const owner = el(
    'select',
    { 'aria-label': 'Tài khoản sở hữu khoá (tìm ở mục Tài khoản nếu không thấy)' },
    candidates.map((u) => el('option', { value: u.id, selected: u.id === me.id, text: `${u.name} (${ROLE_LABEL[u.role]})` })),
  );
  const label = el('input', { class: 'adm-input', type: 'text', maxlength: 60, placeholder: 'Dùng cho việc gì, ví dụ: Cổng nhân sự', 'aria-label': 'Tên gợi nhớ của khoá', required: true });
  fill(
    slot,
    el(
      'form',
      {
        class: 'adm-inline',
        onsubmit: async (e) => {
          e.preventDefault();
          const created = await act(() => api('/api/admin/api-keys', { method: 'POST', body: { userId: Number(owner.value), name: label.value } }));
          if (!created) return;
          label.value = '';
          await loadKeys();
          showNewKey(created.key);
        },
      },
      label,
      owner,
      el('button', { class: 'btn', type: 'submit', text: 'Tạo khoá' }),
    ),
  );
}

async function loadKeys() {
  const keys = await api('/api/admin/api-keys');
  const box = body('adm-keys');
  if (!box) return;
  const example = `curl ${location.origin}/api/v1/ask \\\n  -H "Authorization: Bearer <khoá API>" \\\n  -H "Content-Type: application/json" \\\n  -d '{"question": "Giờ làm việc của công ty?"}'`;
  fill(
    box,
    el('div', { id: 'adm-key-form' }),
    el(
      'div',
      { class: 'list' },
      keys.length
        ? keys.map((k) =>
            el(
              'article',
              { class: 'card adm-row' },
              el(
                'div',
                { class: 'adm-main' },
                el('div', { class: 'adm-title' }, el('span', { class: 'card-title', text: k.name }), k.revoked && el('span', { class: 'badge danger', text: 'Đã thu hồi' })),
                el('div', { class: 'card-meta', text: `${k.prefix}… · của ${k.username} · tạo ${k.created} · ${k.lastUsed ? `dùng gần nhất ${k.lastUsed}` : 'chưa dùng lần nào'}` }),
              ),
              el('div', { class: 'adm-actions' }, !k.revoked && el('button', { class: 'btn small danger', type: 'button', text: 'Thu hồi', onclick: () => revokeKey(k) })),
            ),
          )
        : el('div', { class: 'placeholder', text: 'Chưa có khoá API nào.' }),
    ),
    el(
      'details',
      { class: 'adm-details' },
      el('summary', { text: 'Cách gọi API' }),
      el('p', { class: 'small muted', text: 'Gửi khoá trong tiêu đề Authorization. Các đường chính: POST /api/v1/ask (hỏi, trả về câu trả lời kèm nguồn), GET /api/v1/search?q=… (tìm đoạn liên quan), GET /api/v1/announcements, /api/v1/documents, /api/v1/resources và GET /api/v1/me.' }),
      el('pre', { class: 'adm-code', text: example }),
    ),
  );
  renderKeyForm();
}

function showNewKey(key) {
  openDialog('Khoá API mới', ({ close }) => {
    const field = el('input', { type: 'text', readonly: true, value: key, 'aria-label': 'Khoá API', onfocus: (e) => e.target.select() });
    return [
      el('p', { class: 'muted', text: 'Hãy sao chép và cất khoá ngay. Hệ thống chỉ lưu dấu vết đã băm nên sau khi đóng hộp thoại này sẽ không xem lại được.' }),
      field,
      el(
        'div',
        { class: 'dialog-actions' },
        el('button', {
          class: 'btn',
          type: 'button',
          text: 'Sao chép',
          onclick: () => navigator.clipboard.writeText(key).then(() => toast('Đã sao chép khoá'), () => field.select()),
        }),
        el('button', { class: 'btn primary', type: 'button', text: 'Đã lưu khoá', onclick: close }),
      ),
    ];
  });
}

async function revokeKey(key) {
  const ok = await confirmAction(`Thu hồi khoá "${key.name}"?`, 'Hệ thống đang dùng khoá này sẽ bị từ chối ngay. Không khôi phục được, chỉ có thể tạo khoá mới.', 'Thu hồi');
  if (!ok) return;
  const revoked = await act(() => api(`/api/admin/api-keys/${key.id}`, { method: 'DELETE' }), 'Đã thu hồi khoá');
  if (revoked) await loadKeys();
}

// ── Chuyển dữ liệu giữa các phân vùng ────────────────────────────────

async function loadData() {
  const box = body('adm-data');
  if (!box) return;
  const items = await api(dataKind === 'announcement' ? '/api/announcements?limit=100' : '/api/documents');
  const tab = (kind, label) =>
    el('button', {
      class: `chip${dataKind === kind ? ' active' : ''}`,
      type: 'button',
      role: 'radio',
      'aria-checked': String(dataKind === kind),
      text: label,
      onclick: () => {
        dataKind = kind;
        loadData().catch((err) => toast(err.message));
      },
    });
  fill(
    box,
    el('div', { class: 'adm-inline', role: 'radiogroup', 'aria-label': 'Loại dữ liệu' }, tab('announcement', 'Thông báo'), tab('document', 'Tài liệu')),
    departments.length === 0 && el('p', { class: 'small muted', text: 'Chưa có phòng ban nào nên mọi dữ liệu đang là dữ liệu dùng chung.' }),
    el(
      'div',
      { class: 'list' },
      items.length
        ? items.map((item) =>
            el(
              'article',
              { class: 'card adm-row' },
              el('div', { class: 'adm-main' }, el('div', { class: 'card-title', text: item.title }), el('div', { class: 'card-meta', text: [item.date, item.sender].filter(Boolean).join(' · ') })),
              el(
                'div',
                { class: 'adm-actions' },
                el(
                  'select',
                  {
                    class: 'adm-select',
                    'aria-label': `Phân vùng của "${item.title}"`,
                    disabled: departments.length === 0,
                    onchange: async (e) => {
                      const departmentId = e.target.value === '' ? null : Number(e.target.value);
                      const moved = await act(
                        () => api(`/api/admin/sources/${encodeURIComponent(item.id)}/department`, { method: 'POST', body: { departmentId } }),
                        `Đã chuyển sang: ${departmentName(departmentId)}`,
                      );
                      if (!moved) e.target.value = item.departmentId ?? '';
                      else {
                        if (moved.id) item.id = moved.id;
                        item.departmentId = departmentId;
                        loadDepartments().catch(() => {});
                      }
                    },
                  },
                  departmentOptions(item.departmentId),
                ),
              ),
            ),
          )
        : el('div', { class: 'placeholder', text: dataKind === 'announcement' ? 'Chưa có thông báo nào.' : 'Chưa có tài liệu nào.' }),
    ),
  );
}

// ── Báo lỗi ──────────────────────────────────────────────────────────

async function loadReports() {
  const reports = await api('/api/reports');
  const box = body('adm-reports');
  if (!box) return;
  fill(
    box,
    el(
      'div',
      { class: 'list' },
      reports.length
        ? reports.map((r) =>
            el(
              'article',
              { class: 'card' },
              el(
                'div',
                { class: 'adm-title' },
                el('span', { class: `badge ${r.status === 'sent' ? 'announcement' : r.status === 'failed' ? 'danger' : 'neutral'}`, text: REPORT_STATUS[r.status] ?? r.status }),
                r.departmentId !== null && el('span', { class: 'badge neutral', text: departmentName(r.departmentId) }),
                el('span', { class: 'card-title', text: r.resourceTitle ?? r.sourceTitle ?? '(nguồn đã xoá)' }),
              ),
              el('div', { class: 'card-meta', text: [r.date, r.reporter && `người báo: ${r.reporter}`, r.creator && `người đăng: ${r.creator}`].filter(Boolean).join(' · ') }),
              el('div', { class: 'card-body', text: r.description }),
              r.resourceUrl && el('div', { class: 'card-actions' }, el('a', { class: 'pill', href: r.resourceUrl, target: '_blank', rel: 'noopener noreferrer' }, icon('link'), el('span', { text: r.resourceUrl }))),
            ),
          )
        : el('div', { class: 'placeholder', text: 'Chưa có báo lỗi nào.' }),
    ),
  );
}

// ── Nhật ký quản trị ─────────────────────────────────────────────────

const AUDIT_LABEL = {
  'user.create': 'Tạo tài khoản',
  'user.update': 'Sửa tài khoản',
  'user.delete': 'Xoá tài khoản',
  'user.import': 'Nhập tài khoản từ CSV',
  'api_key.create': 'Tạo khoá API',
  'api_key.revoke': 'Thu hồi khoá API',
  'department.create': 'Thêm phòng ban',
  'department.rename': 'Đổi tên phòng ban',
  'department.delete': 'Xoá phòng ban',
  'document.upload': 'Tải tài liệu lên',
  'document.delete': 'Xoá tài liệu',
  'documents.rescan': 'Quét lại tài liệu',
  'source.department': 'Chuyển phân vùng dữ liệu',
  'settings.guest_access': 'Đổi quyền truy cập của khách',
  'whatsapp.group': 'Đổi nhóm WhatsApp',
};

/** Chi tiết lưu dạng JSON; hiện thành "khoá: giá trị" ngắn gọn, mảng dài thì cắt bớt. */
function auditDetail(detail) {
  if (!detail) return '';
  let parsed;
  try {
    parsed = JSON.parse(detail);
  } catch {
    return detail;
  }
  if (!parsed || typeof parsed !== 'object') return String(parsed);
  return Object.entries(parsed)
    .map(([key, value]) => {
      const shown = Array.isArray(value) ? (value.length > 10 ? `${value.slice(0, 10).join(', ')} … (+${value.length - 10})` : value.join(', ')) : value === null ? '—' : String(value);
      return `${key}: ${shown}`;
    })
    .join(' · ');
}

async function loadAudit({ append = false } = {}) {
  const box = body('adm-audit');
  if (!box) return;
  const params = new URLSearchParams({ limit: String(AUDIT_PAGE) });
  if (auditAction) params.set('action', auditAction);
  if (append && auditEntries.length) params.set('before', String(auditEntries.at(-1).id));
  const page = await api(`/api/admin/audit?${params}`);
  auditEntries = append ? [...auditEntries, ...page] : page;
  fill(
    box,
    el(
      'div',
      { class: 'adm-inline' },
      el(
        'select',
        {
          'aria-label': 'Lọc theo thao tác',
          onchange: (e) => {
            auditAction = e.target.value;
            loadAudit().catch((err) => toast(err.message));
          },
        },
        el('option', { value: '', selected: auditAction === '', text: 'Mọi thao tác' }),
        Object.entries(AUDIT_LABEL).map(([value, label]) => el('option', { value, selected: auditAction === value, text: label })),
      ),
      el('button', { class: 'btn', type: 'button', text: 'Làm mới', onclick: () => loadAudit().catch((err) => toast(err.message)) }),
    ),
    el(
      'div',
      { class: 'list' },
      auditEntries.length
        ? auditEntries.map((entry) =>
            el(
              'article',
              { class: 'card adm-row' },
              el(
                'div',
                { class: 'adm-main' },
                el('div', { class: 'adm-title' }, el('span', { class: 'card-title', text: AUDIT_LABEL[entry.action] ?? entry.action }), entry.target && el('span', { class: 'badge neutral', text: `#${entry.target}` })),
                el('div', { class: 'card-meta', text: [entry.date, entry.actor ? `bởi ${entry.actor}` : 'hệ thống', entry.ip].filter(Boolean).join(' · ') }),
                entry.detail && el('div', { class: 'small muted', text: auditDetail(entry.detail) }),
              ),
            ),
          )
        : el('div', { class: 'placeholder', text: 'Chưa có thao tác nào được ghi lại.' }),
    ),
    page.length === AUDIT_PAGE &&
      el('div', { class: 'adm-inline' }, el('button', { class: 'btn', type: 'button', text: 'Xem cũ hơn', onclick: () => loadAudit({ append: true }).catch((err) => toast(err.message)) })),
  );
}

function renderMine() {
  const box = $('#adm-mine');
  if (!box) return;
  fill(
    box,
    el('h4', {}, icon('shield'), 'Phòng ban bạn quản lý'),
    el('div', { class: 'adm-title' }, me.departments.length ? me.departments.map((id) => el('span', { class: 'badge announcement', text: departmentName(id) })) : el('span', { class: 'muted', text: 'Chưa được gán phòng ban nào. Hãy nhờ quản trị viên gán.' })),
  );
}

// ── Nạp trang ────────────────────────────────────────────────────────

let loading = null;

async function load() {
  const info = await api('/api/session');
  me = info.user;
  clearInterval(pollTimer);
  const page = $('.page', view);
  if (!page) return;
  if (!me || (me.role !== 'admin' && me.role !== 'manager')) {
    fill(page, el('div', { class: 'placeholder', text: 'Mục này dành cho quản trị viên và quản lý phòng ban. Hãy đăng nhập bằng tài khoản có quyền.' }));
    return;
  }
  groupDirty = false;
  renderShell();
  if (me.role === 'admin') {
    await loadDepartments();
    await Promise.all([loadStatus(), loadUsers(), loadKeys(), loadData(), loadReports(), loadAudit()]);
    pollTimer = setInterval(() => {
      if (view.classList.contains('active') && !document.hidden) loadStatus().catch(() => {});
    }, 5000);
  } else {
    departments = info.departments;
    renderMine();
    await loadReports();
  }
}

function refresh() {
  if (!view.classList.contains('active')) {
    clearInterval(pollTimer);
    return;
  }
  loading ??= load()
    .catch((err) => toast(err.message))
    .finally(() => (loading = null));
}

if (view) {
  // app.js bật/tắt class `active` khi chuyển tab; theo dõi để tự nạp.
  let wasActive = view.classList.contains('active');
  new MutationObserver(() => {
    const active = view.classList.contains('active');
    if (active !== wasActive) {
      wasActive = active;
      refresh();
    }
  }).observe(view, { attributes: true, attributeFilter: ['class'] });
  document.addEventListener('casla:session', refresh);
  refresh();
}
