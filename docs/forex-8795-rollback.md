# Desk 8795 — sao lưu và khôi phục trước khi đổi giao diện

Đây là kế hoạch ngoại tuyến, chưa phải bản sao lưu. Không chạy Desk, kết nối MT5, gọi API hay thay đổi công tắc để kiểm tra.

## Vì sao cần hai bản sao riêng?

Trên nhánh `upgrade/desk-8795-health`, commit `8477284` không chứa các sửa đổi chưa commit, các tệp mới chưa được Git theo dõi hay toàn bộ bản dựng cục bộ. Ví dụ tại thời điểm kiểm tra, `src/forex/web.ts` dùng `cycle_id` để giữ phần phân tích đang mở khi làm mới, còn `.forex-desk/deepseek-live-build/forex/web.js` thay nội dung danh sách mỗi lần. Không thể suy ra phiên 8795 đã nạp bản nào chỉ từ tệp trên đĩa.

## 1. Chuẩn bị hai bản sao chỉ đọc ngoài thư mục dự án

- **A — mã nguồn đang làm việc:** chọn cả tệp đã sửa và tệp mới cần cho bản dựng, kiểm thử và khởi chạy. Gồm mã TypeScript, công cụ, bộ kiểm thử, mã Python của bridge, script khởi chạy, `package.json`, `package-lock.json`, cấu hình biên dịch và danh sách phụ thuộc Python liên quan. Ghi lại nhánh, commit và phiên bản công cụ. Không dùng riêng `git diff` hoặc `git archive HEAD`.
- **B — bộ mã trên đĩa trước cập nhật:** giữ nguyên đường dẫn tương đối của `start-deepseek-real.ps1`, `tools/deepseek-live-main.mjs` và các mô-đun cục bộ mà nó nạp, mã chạy trong `.forex-desk/deepseek-live-build/` và mã Python liên quan trong `mt5-bridge/`. Trình khởi chạy kiểm tra cả `.forex-desk/historical-smoke-hj1Cr2/snapshot/dist/forex/desk-main.js` trước khi chọn nhánh `-Live`; giữ tệp này và kiểm tra điều kiện có Python của dự án. Không lấy `dist/` ở gốc thay cho bản dựng Live. Ghi nhãn B là **bản trên đĩa**, không phải phiên đang chạy đã xác minh.
- Chỉ chép tệp mã và cấu hình đã kiểm tra theo danh sách cho phép. Không sao chép nguyên thư mục dự án hoặc `.forex-desk/`. Loại trừ bí mật, `.env`, thông tin tài khoản, nhật ký, dữ liệu, bộ nhớ đệm, môi trường ảo và `.forex-desk/profiles/`. Không theo liên kết ra ngoài phạm vi đã chọn.

## 2. Diễn tập khôi phục ngoại tuyến

1. Với từng bộ, lập danh sách đường dẫn tương đối, kích thước và SHA-256. So sánh tệp gốc trước và sau khi chép với bản sao. Nếu tệp thay đổi giữa chừng, thiếu hoặc sai mã kiểm tra, dừng và tạo lại bộ bị ảnh hưởng.
2. Khôi phục A và B vào hai thư mục tạm trống riêng biệt. Đối chiếu lại danh sách và SHA-256; kiểm tra các đường dẫn phụ thuộc của B mà không chạy trình khởi động. Không biên dịch đè lên B.
3. Từ bản thử A, biên dịch sang thư mục tạm thứ ba và chạy kiểm thử ngoại tuyến. `node --test tools/forex-web-health.test.mjs` kiểm tra `src/forex/web.ts` qua `tools/forex-web-fixture.mjs`, không xác nhận bản JavaScript của B hay phiên 8795. Kiểm tra riêng giao diện đã biên dịch bằng dữ liệu giả trước khi đề nghị cập nhật.
4. Chỉ đề nghị triển khai khi cả hai bản khôi phục khớp, kiểm thử đạt và đã xác định được bộ mã có thể dùng để quay lui. Nếu chưa xác định được B tương ứng với phiên cần khôi phục, báo rõ giới hạn và chưa thay phiên đó.

## 3. Nếu sau này được duyệt triển khai

- Cần phê duyệt riêng trước khi dừng, thay mã hoặc khởi động lại. Trước khi dừng, người vận hành đối chiếu vị thế, lệnh chờ và trạng thái chưa xác nhận. Nếu chưa rõ, hoãn cập nhật.
- Nếu bản mới lỗi, chỉ khôi phục trọn bộ mã B đã xác minh trong phạm vi được duyệt. Không trộn riêng `web.js` với mô-đun khác phiên bản, không dùng `git reset`, không ghi đè mã nguồn A. So lại SHA-256 trước khi khởi động lại.
- Luôn giữ nguyên tại chỗ khóa chống gửi trùng, trạng thái lệnh chờ, nhật ký, ngân sách và kế hoạch vị thế. Khôi phục mã không hoàn tác giao dịch. Nếu mã cũ không đọc được trạng thái hiện tại, dừng, không xóa trạng thái để ép chạy.
- Sau lần khởi động được duyệt, xác minh độc lập **Tự động đặt lệnh** và **AI tự quản vị thế** đều OFF. Không tự bật lại quyền nào hoặc thay đổi Algo Trading.
