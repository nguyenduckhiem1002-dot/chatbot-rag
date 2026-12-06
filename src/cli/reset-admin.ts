// Đặt lại mật khẩu tài khoản "admin" khi quên: npm run reset-admin
// Mật khẩu mới được ghi vào data/admin-code.txt (không in ra màn hình).
import { adminPasswordFile, resetAdminPassword } from '../accounts.ts';
import { closeDb } from '../store.ts';

await resetAdminPassword();
await closeDb();
console.log(`Đã đặt lại mật khẩu cho tài khoản "admin". Mật khẩu mới nằm trong tệp ${adminPasswordFile}`);
console.log('Các phiên đăng nhập cũ của tài khoản "admin" đã bị thu hồi ngay lập tức.');
