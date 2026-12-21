# Thu thập lịch sử cho Market Scanner

## Chạy ngoại tuyến (mặc định)

Từ thư mục gốc dự án:

```powershell
python -IB mt5-bridge/scanner_history.py
```

Chế độ mặc định là lập kế hoạch ngoại tuyến: không kết nối MT5, không gọi API, không đổi quyền giao dịch. Thêm `--demo` để tự tạo tập giả 6 mã × 9 ngày và chạy thử OOS:

```powershell
python -IB mt5-bridge/scanner_history.py --demo
```

Kế hoạch mặc định (không truyền cửa sổ) nhắm tới 30 ngày UTC trọn vẹn ngay trước hôm nay: từ `00:00 UTC` của 30 ngày trước tới `00:00 UTC` hôm nay, trên biên nến đã đóng. Đây chỉ là kế hoạch đề xuất; công cụ không tự cấp quyền, không mở MT5 và không thay thế phê duyệt riêng cho lần thu thập thật.

Các trường đi kèm trong kết quả kế hoạch:

- `blockers`: điều kiện cục bộ đang chặn, ví dụ thiếu `--offset-hours`, chưa xác nhận giao dịch tắt hoặc không có mã khớp hậu tố. Không phản ánh trạng thái broker hay Desk.
- `missing_legacy`: mã thuộc bộ 5 mã cũ còn thiếu trong danh sách được phép đọc của tiến trình; OOS cần đủ 5 mã này.
- `extra_count`: số mã khớp ngoài bộ cũ; OOS cần ít nhất 1 mã mới.
- `oos_requirements`: các điều kiện còn lại để chạy OOS. Trường này chỉ liệt kê yêu cầu, không tự thỏa mãn hay cấp quyền.

Chạy thử kế hoạch 30 ngày trên dữ liệu giả (6 mã, 30 ngày UTC, chia sau 21 ngày):

```powershell
python -IB mt5-bridge/scanner_history.py --demo --pilot-30d
```

`--pilot-30d` chỉ dùng chung với `--demo`; ghép với chế độ khác sẽ bị từ chối. Kết quả vẫn là mô phỏng ngoại tuyến, không thay thế kiểm chứng ngoài mẫu bằng dữ liệu lịch sử thật.

## Thu thập chỉ đọc

`--collect-readonly` chỉ dùng sau khi có phê duyệt riêng cho lần chạy đó. Tài liệu này không cung cấp lệnh live để sao chép; không bật MT5 tích hợp và không cấp quyền đặt lệnh.

## Tham số chính

- `--start`, `--end`: ISO UTC, cửa sổ nến đã đóng (bỏ nến đang chạy).
- `--suffix`: hậu tố mã, ví dụ `c`.
- `--offset-hours`: bắt buộc; giờ máy chủ được trừ khỏi timestamp nguồn để về UTC. Tách từng kỳ DST và chạy riêng nếu giờ lệch đổi.
- `--split`: chia tập để tạo `oos.json`.
- `--assumptions`: đường dẫn JSON theo `docs/forex-scanner-oos.md`; chỉ nhận 3 trường giả định và `closed_intervals`.

Công cụ chỉ xét giao giữa danh mục Scanner và `MT5_ALLOWED_SYMBOLS` của tiến trình thu thập. `symbols: []` ở chế độ kế hoạch nghĩa là không có tên khớp, không phải kết luận broker không hỗ trợ. Không sửa cấu hình Desk để chạy công cụ. Khi đọc thật cần chỉ định đúng terminal, máy chủ và tài khoản đã đăng nhập bằng tay, chế độ chỉ đọc và `MT5_TRADING_ENABLED=0`; không cung cấp mật khẩu. Đây là một lượt chạy riêng, không cài lịch nền.

Khoảng lấy dữ liệu tối đa 366 ngày, đầu và cuối trên biên M15. Chỉ giữ nến mở từ `--start` và đóng không muộn hơn `--end`. Chia truy vấn thành từng đoạn 7 ngày; không điền nến thiếu. `--offset-hours` là số giờ nguyên của dấu thời gian nguồn so với UTC; dùng 0 nếu nguồn đã là UTC. Không tự suy ra độ lệch quá khứ từ giờ máy hiện tại.

Để chạy OOS trong cùng lượt, chốt `--split` trước và cung cấp `--assumptions` cho đúng bộ mã (đủ 5 mã cũ và ít nhất 1 mã mới). Đọc `fee_points`, `max_volume`, `max_spread` và lịch nghỉ; lấy `point`, `trade_tick_size`, `volume_min` từ thông số hiện tại của nguồn. Cần xác minh chúng áp dụng cho kỳ lịch sử. Không truyền thông tin tài khoản trong tệp này. Nếu chỉ lấy nến thì có thể bổ sung giả định vào bản sao `specs.json` rồi chạy riêng theo [hướng dẫn OOS](forex-scanner-oos.md).

## Đầu ra

Mỗi lần chạy tạo thư mục mới `.forex-desk/scanner-history/<run>/`:

| Tệp | Nội dung |
|---|---|
| `bars.jsonl` | Nến đã đóng, mỗi dòng một bản ghi |
| `specs.json` | Thông số mã; `fee_points`, `max_volume`, `max_spread` là `null` nếu chưa khai báo (không tự điền) |
| `manifest.json` | Ghi cuối cùng: tham số, phạm vi, đếm bản ghi, kiểm tra toàn vẹn |
| `oos.json` | Báo cáo mô phỏng khi chạy `--demo`, hoặc khi có `--split` và đủ dữ liệu đầu vào |

Bỏ qua thư mục chưa có `manifest.json`. Xem `warnings`, `unavailable`, `series` và `oos` trước khi sử dụng. `REVIEW_GAPS` yêu cầu kiểm tra các khoảng nghỉ, không phải xác nhận lịch giao dịch. Mã thoát 2 nghĩa là yêu cầu OOS bị chặn hoặc không có cửa sổ dùng được. `REPORT_WRITTEN` chỉ xác nhận đã ghi báo cáo; vẫn cần kiểm tra số mẫu, `skipped`, `unknown` và trạng thái từng nhóm.

Không ghi dữ liệu tài khoản, khóa API hay dữ liệu riêng vào thư mục này.
