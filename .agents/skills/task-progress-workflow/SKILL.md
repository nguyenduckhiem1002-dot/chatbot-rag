---
name: task-progress-workflow
description: >-
  Use this skill at the start, during, and at the end of any development task in
  Chatbot-RAG to inspect current progress, log milestones to .agents/progress/,
  update tasks.md, and run the verification gate before concluding.
---

# Quy trình theo dõi tiến độ & xác minh (Task Progress Workflow)

## Khi bắt đầu công việc

1. Chạy lệnh kiểm tra trạng thái hiện tại:
   ```bash
   npm run harness:status
   ```
2. Đọc `.agents/progress/tasks.md` để nắm các việc đang làm (`Đang làm`), hàng đợi (`Backlog`) và rủi ro kỹ thuật.
3. Nếu bắt đầu một task mới hoặc tiếp tục task trong hàng đợi, ghi nhận trạng thái `started`:
   ```bash
   npm run harness:log -- --task <ma-task> --status started --summary "Mô tả ngắn việc bắt đầu"
   ```

## Trong quá trình thực hiện

- Mỗi khi hoàn thành một mốc rõ ràng (hoặc gặp vướng mắc cần dừng), ghi log:
  ```bash
  npm run harness:log -- --task <ma-task> --status progress --summary "Đã xong phần X" --files src/a.ts,src/b.ts
  ```
  Trạng thái hợp lệ: `started`, `progress`, `blocked`, `done`, `verified`.

## Trước khi kết thúc (Verification Gate)

1. Cập nhật `.agents/progress/tasks.md`: chuyển task sang mục `Đã hoàn thành` (kèm ngày và tóm tắt ngắn) hoặc cập nhật mục `Đang làm` nếu còn dở.
2. Chạy cổng kiểm tra toàn diện và tự động ghi mốc `verified`:
   ```bash
   npm run harness:check -- --record
   ```
3. Chỉ báo hoàn tất cho người dùng với đúng các kết quả test/lệnh đã quan sát được.
