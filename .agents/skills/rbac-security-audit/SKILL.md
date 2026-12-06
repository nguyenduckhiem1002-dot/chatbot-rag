---
name: rbac-security-audit
description: >-
  Use this skill when modifying or auditing authentication, sessions, API
  keys, department visibility, file download paths, rate limiting, XSS escaping,
  or prompt-injection guardrails in src/accounts.ts, src/server.ts, src/store.ts,
  or public/*.js.
---

# Kiểm tra Bảo mật & Phân quyền (RBAC Security Audit)

## Danh mục kiểm tra (Checklist)

1. **Phân vùng dữ liệu trước LLM**:
   - Xác nhận mọi truy vấn ở `store.ts` (`listSources`, `listResources`, `vectorSearch`, `keywordSearch`, `listReports`) đều áp dụng `visibility` (`'all' | number[]`).
   - API key sai hoặc bị thu hồi (`viewer.invalidKey === true`) phải trả `401`, tuyệt đối không hạ xuống quyền khách.
2. **Phiên đăng nhập & Mật khẩu (`src/accounts.ts`)**:
   - Phiên lưu bảng `sessions` dưới dạng SHA-256 (`hashToken`), không lưu token thô. Đếm đăng nhập sai ở bảng `login_failures` (`failureCounter`) để dùng chung giữa nhiều tiến trình web.
   - `importUsersCsv()` chỉ trả mật khẩu tự sinh một lần trong phản hồi; không ghi chúng vào log hay `audit_log`.
   - Đổi mật khẩu, khóa tài khoản (`active = false`), xóa user, hoặc `resetAdminPassword()` phải thu hồi phiên qua `dropUserSessions()`.
   - Không trả `password_hash` hay `sender_jid` ra API hoặc frontend.
3. **Nhật ký quản trị (`src/audit.ts`)**: mọi route `/api/admin/*` có thay đổi phải gọi `audit()`; `scrub()` ẩn khoá chứa pass/key/token/secret, nhưng không được dựa vào đó: đừng truyền bí mật vào `detail`.
4. **Đường dẫn tệp & Cookie (`src/server.ts`)**:
   - Mọi thao tác đọc/xóa/di chuyển tệp trên đĩa phải kiểm tra qua `resolveWithin()` (`fs.realpathSync`) để chặn symlink traversal.
   - Giữ `trustProxy: config.trustProxy` và `cookieOptions(req)` để bật `Secure` cookie đúng khi chạy sau HTTPS proxy.
5. **Chống XSS ở Frontend (`public/app.js`, `public/admin.js`)**:
   - Chỉ gắn dữ liệu từ server qua `textContent` hoặc `escapeHtml()`.
   - `public/admin.js` không được dùng `innerHTML`.
   - `renderInline()` trong `public/app.js` phải bảo vệ inline code trước khi chạy regex link/trích dẫn.
6. **Xác minh**:
   - Bắt buộc chạy `npm run harness:check` (kiểm tra `test/permissions.test.ts`, `test/architecture.test.ts`).
   - Nếu chỉnh sửa `SYSTEM_PROMPT` hoặc `prepare()`, chạy `npm run test:e2e` (`test/e2e/guardrails.e2e.ts`) để xác minh 21 kịch bản prompt injection.
