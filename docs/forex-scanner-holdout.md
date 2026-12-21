# Kiểm chứng độc lập Scanner (holdout, offline)

Tài liệu ngắn cho `mt5-bridge/scanner_holdout.py`: chấm ngoại tuyến V1 và V3 trên một kỳ lịch sử
chưa dùng để thiết kế quy tắc. Công cụ chỉ đọc tệp cục bộ, không mở MT5, không gọi Desk, không dùng
bộ nhớ hay agent, không đổi cấu hình giao dịch và **không phải kiểm chứng forward, không phải PnL**
hay tín hiệu giao dịch.

## 1. Dòng lệnh (chỉ ngoại tuyến)

```bash
python -IB mt5-bridge/scanner_holdout.py                          # kế hoạch, kèm fingerprint
python -IB mt5-bridge/scanner_holdout.py --check DIR              # kiểm tra bản xuất scanner_history
python -IB mt5-bridge/scanner_holdout.py --run DIR --lock SHA256  # chạy, JSON ra stdout
```

`DIR` là một thư mục xuất của `scanner_history.py` (xem `docs/forex-scanner-history.md`).
Đối chiếu `lock_sha256` với mã đã lưu **trước khi xem dữ liệu mới**, dùng mã đã lưu cho `--lock`. Không thay mã chỉ để chạy qua lỗi. Mã ràng buộc kế hoạch và mã nguồn tính điểm, không xác thực nguồn nến. Tài liệu này không cung cấp lệnh live; muốn kết nối MT5 thật cần phê duyệt riêng cho từng lần chạy.

Mã chốt trước khi thu thập: `298411b4e21f8b00eda2769d4f849f5f8118cf734075447d1492f448e28b98b8`.

## 2. Dữ liệu và thời gian

- Danh mục thí điểm 29 mã, hậu tố `c`, độ lệch giờ máy chủ so với UTC là 0.
- **Hiệu chuẩn:** nến M15 đóng trong `[2026-04-17, 2026-05-01)` UTC, chỉ gồm nến đóng trước 1/5.
- **Chấm:** từ `2026-05-01T00:00:00Z` tới trước `2026-11-01T00:00:00Z`; nến mục tiêu không muộn
  hơn cuối kỳ.
- Không dùng lại kỳ đã xem 20/11–20/12/2026.

## 3. Lịch đóng cửa (UTC, không đoán ngày lễ)

| Khung / nhóm | Khoảng đóng |
|---|---|
| H1, FX | Thứ Sáu 21:00 – Chủ nhật 21:00 |
| H1, kim loại | Thứ Sáu 21:00 – Chủ nhật 22:00; Thứ Hai–Thứ Năm 21:00–22:00 |
| H4 | Thứ Bảy 00:00 – Chủ nhật 20:00 |
| Crypto | Không đóng |

Đây là giả định về khoảng trống giữa nến, không phải lịch phiên do broker xác nhận. Chỉ chấp nhận khoảng trống H1/H4 trùng khớp; không điền nến, không tự thêm ngày lễ. Cần xác minh múi giờ, lịch nghỉ và thông số hợp đồng lịch sử trước khi chấm.

`--check` đối chiếu `manifest.json` với `specs.json` và `bars.jsonl`. Mỗi chuỗi phải có nến phủ ít nhất 50% thời gian của từng phần, không có khoảng thiếu nào dài hơn 4 ngày kể cả hai đầu. Kiểm tra thêm `coverage`, nhất là các khoảng thiếu; qua kiểm tra tự động không chứng minh dữ liệu đầy đủ hoặc chưa từng được xem.

## 4. Giả định spread và phí

- `max_spread`: phân vị 95% (`statistics.quantiles`, phương pháp `exclusive`) của spread M15 trong kỳ hiệu chuẩn, theo từng mã. `max_volume` bằng `volume_min` của mã.
- Trừ spread tại lúc chọn cộng phí khứ hồi giả định (`fee_points`) bằng 0,25 × trung vị **spread M15** kỳ hiệu chuẩn. Chạy thêm hai kịch bản ×0 và ×1; xếp hạng lại riêng cho từng kịch bản. Không khẳng định đây là biểu phí thực tế.

## 5. Biến thể và cách chấm

- `V1` và `V3` theo `docs/forex-scanner-variants.md`. Kiểm tra thêm tính đầy đủ của nến ngay cả với mã bị loại vì spread hoặc khối lượng. Không đưa mã bị loại trở lại xếp hạng. Nếu nến thiếu, V1 bỏ cả lượt, V3 bỏ mã thiếu.
- Nhóm `five` và `wide`; thời hạn 1 giờ, 4 giờ, 8 giờ.
- Chọn Top 1 trước khi đọc giá tương lai. Chỉ giữ lượt kế tiếp khi đã qua đủ 1/4/8 giờ tương ứng, riêng cho mỗi biến thể và mỗi nhóm, kể cả khi đổi mã. Vì vậy ba tập mẫu không nhất thiết giống nhau.
- Thiếu bất kỳ nến M15 nào đến hạn → `unknown`, vẫn giữ thời gian chờ. Vượt cuối kỳ → `purged`. Không coi thiếu dữ liệu là lỗ hoặc HOLD.
- Nhóm bổ sung chỉ nhận Top 1 ngoài danh sách cũ đã qua lọc của `wide` khi có đủ 5 mã cũ và cả 5 đều HOLD.
- Chỉ số chính: `mean_net_bp` của nhóm bổ sung sau 1 giờ ở kịch bản `primary_25`. Dưới 15 mẫu được chấm là `INSUFFICIENT`; từ 15 chỉ mô tả, không phải bằng chứng về lợi nhuận. Đọc kèm số lượt `scheduled`, `skipped`, `partial_five`, `full_five_hold` và số mẫu chấm được.

## 6. Giới hạn

- Kết quả là nghiên cứu lịch sử mô tả, không phải kiểm chứng forward, không phải PnL tài khoản và
  không dùng để mở quyền giao dịch thật.
- Không thay thế Desk, Risk Engine hay lịch 5 mã đang chạy.
