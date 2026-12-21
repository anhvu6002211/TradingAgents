# Desk 8795 — Cập nhật (hướng dẫn sử dụng)

Tài liệu này gồm hai phần: **V1 — giao diện/bộ lọc nóng** và **V2 — Desk Runner + gói web cục bộ**. Mỗi phần có phạm vi riêng và điều kiện riêng; không dùng V1 cho những gì chỉ V2 làm được.

> Trên Desk 8795, mục **Cập nhật** (V1) chỉ nạp phần trình bày và bộ lọc của Market Scanner. Mã phiên bản 12 ký tự chỉ đại diện cho hai phần này, không phải toàn bộ Desk.

## V1 — Cập nhật UI và bộ lọc nóng

### Trước khi cập nhật (V1)

- Chỉ dùng **tệp tin cục bộ đáng tin cậy** trên máy. Không tải xuống, không tải lên, không gửi dữ liệu ra ngoài.
- Chỉ áp dụng khi **Auto** và **quản lý vị thế** đã tắt, không còn vị thế hay lệnh chờ của Desk, kết nối đã xác minh và không có khóa an toàn. Nếu đang có lệnh, hãy đợi thời điểm thích hợp; không cần đóng lệnh chỉ để cập nhật.
- Cập nhật **không** đặt lệnh, **không** đóng vị thế và **không** làm mất lịch sử giao dịch.

### Cách thực hiện (V1)

1. Bấm **Kiểm tra** để xem các tệp cập nhật cục bộ có sẵn.
2. Chọn một trong hai:
   - **Cập nhật ngay** — áp dụng ngay sau khi kiểm tra.
   - **Khi rảnh** — áp dụng lúc bàn đang rảnh; có thể **hủy** trước khi bắt đầu.
3. Sau khi giao diện thay đổi, nhấn **F5** để tải lại trang.
4. Nếu cần quay lại, dùng **Khôi phục** bản trước đó — chỉ áp dụng trong **phiên hiện tại**.

### Phạm vi tệp cục bộ (V1)

- `src/forex/web.ts`: chỉ CSS nội tuyến, tiêu đề trang và đoạn hướng dẫn tĩnh dạng `<p class="muted">`. Thay nút, mã JavaScript hoặc tuyến API cần bản dựng và lần mở Desk kế tiếp. Cập nhật giao diện trong bộ nhớ không ghi đè bản dựng; sau lần mở sau, nếu chưa biên dịch lại, dùng **Kiểm tra** để áp dụng lại.
- `tools/desk-scanner-settings.json`: điểm tối thiểu `minScore` (70–100), R/R tối thiểu `minRewardRisk` (1,5–100), số mã `maxCandidates` (1–3), số lượt hiển thị `historyLimit` (1–30). Các bộ lọc này chỉ thu hẹp danh sách V3 đã xác thực. Không sửa hay xóa lịch sử. Lần mở sau đọc lại tệp trên đĩa.
- Nếu tệp thay đổi sau bước kiểm tra, cần kiểm tra lại. Chờ tối đa 15 phút; yêu cầu bị hủy nếu gặp khóa an toàn khi xét áp dụng. **Khôi phục** không sửa tệp gốc.

### Giới hạn V1

- Chỉ áp dụng cho **UI** và **quy tắc quan sát của Scanner** (trong phiên hiện tại).
- **Không** tự khởi động lại desk, **không** bật/tắt Auto Trading.
- **Không** dùng cho xử lý lệnh, rủi ro (risk), MT5 hay backend; không thay thế V2 khi cần cập nhật cả gói.

## V2 — Desk Runner và gói web cục bộ

### Chuẩn bị gói (ngoài Desk)

- Dùng CLI ngoại tuyến đáng tin cậy: `node tools/prepare-desk-v2.mjs`. CLI chạy **biên dịch (build) và kiểm thử (test) trước khi đóng gói/staging**; chỉ gói đã qua build và test mới được đem vào Desk.
- Chỉ dùng gói cục bộ trên máy; không tải xuống, không tải lên, không gửi dữ liệu ra ngoài.

### Lần đầu áp dụng V2

- Lần đầu áp dụng V2 cần **một lần mở lại Desk thủ công** bằng `start-deepseek-real.ps1` với đúng tham số `-Live` và cấu hình hiện có. Không bật thêm quyền. Lần mở thủ công này vẫn theo chế độ khởi động thông thường; trạng thái tạm dừng bên dưới chỉ áp dụng khi mở lại từ giao diện.
- Dùng Node hỗ trợ `module.registerHooks` (đã thử trên Node 24.19.0). Chỉ chuẩn bị gói từ mã nguồn cục bộ đã rà soát. Mã kiểm tra nội dung giúp phát hiện thay đổi, không thay thế chữ ký của nhà phát hành.
- Mỗi lần sau, chuẩn bị gói mới bằng CLI rồi xác nhận trên giao diện. **Khôi phục gói** chỉ khả dụng khi đã có một bản V2 trước đó khởi động thành công. Nếu khởi động bản mới thất bại trước khi xác minh, kiểm tra lỗi rồi mở lại thủ công để dùng bản V2 đã xác minh trước đó.

### Cách thực hiện trong ứng dụng (V2)

1. Bấm **Kiểm tra gói** để xác nhận gói cục bộ hợp lệ.
2. Chọn một trong hai:
   - **Cài và mở lại** — cài gói rồi mở lại Desk sau khi xác nhận.
   - **Khôi phục gói** — quay lại bản dựng trước đó.
3. Có thể chờ tối đa **15 phút** cho phân tích (analysis) và lượt quét (scanner).
4. Trong thời gian chờ, có thể bấm **Hủy chờ** để dừng yêu cầu.

### Điều kiện bắt buộc V2

- Desk phải vừa xác minh **không có vị thế mở**, không có lệnh LIMIT do Desk theo dõi hay khóa an toàn. Không cần mở hoặc đóng vị thế để cập nhật. Desk không xác minh được lệnh chờ tạo bên ngoài Desk; hãy tự kiểm tra trước khi xác nhận.
- Cả hai công tắc **Auto** đều phải **tắt**.
- Khởi động lại trong ứng dụng sẽ **trả desk về trạng thái tạm dừng (paused)**, **Auto tắt** và **mô hình (model) được đặt lại**.
- Chỉ khi khởi động **thành công** mới chuyển con trỏ (pointer) sang bản mới. Khi có lỗi, **không tự động mở lại bản live**; bản dựng cũ vẫn được giữ lại để quay về.
- Giao diện không cập nhật MT5, Risk Engine, launcher, phụ thuộc (dependencies) hay công cụ (tools).

### Sửa lỗi phí

- Bản V2 đi kèm bản sửa lỗi **fee check unavailable** (kiểm tra phí không khả dụng, ví dụ XAUUSDc): cập nhật cùng gói V2.
