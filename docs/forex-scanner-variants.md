# Biến thể Scanner (nghiên cứu mô tả)

Tài liệu ngắn cho `mt5-bridge/scanner_variants.py`: so sánh các biến thể quy tắc Scanner trên
cùng một tệp nến cục bộ. Công cụ chỉ đọc tệp và in JSON ra stdout; không mở MT5, không gọi Desk,
không đổi cấu hình giao dịch. **Kỳ `--split` đã được xem trước: đây là nghiên cứu mô tả trên
kỳ đã xem, không phải kiểm chứng ngoài mẫu.**

## 1. Dòng lệnh

```bash
python -IB mt5-bridge/scanner_variants.py bars.jsonl \
  --specs assumptions.json \
  --split 2026-12-11T00:00:00Z
```

- `bars.jsonl`: nến đã đóng, theo chuẩn hóa của `docs/forex-scanner-oos.md` (CSV/JSONL, `time_utc`, OHLC, `spread_points` cho M15).
- `--specs`: giả định theo mã giống mục 3 của `docs/forex-scanner-oos.md` (`point`, `fee_points`, `max_spread`...).
- `--split`: mốc ISO UTC chia kỳ; kết quả một đối tượng JSON in ra stdout. Lỗi dữ liệu/tham số thoát mã lỗi.

## 2. Các biến thể

| Biến thể | Cách chấm |
|---|---|
| `V1` | Mỗi giờ, loại cả lượt nếu có mã thiếu dữ liệu. |
| `H1_available` | Cùng nhịp và quy tắc V1, chỉ loại mã thiếu dữ liệu. |
| `V2_strict` | Quy tắc V1 mỗi 15 phút, vẫn loại cả lượt nếu thiếu dữ liệu. |
| `V2` | Quy tắc V1 mỗi 15 phút, chỉ loại mã thiếu dữ liệu. |
| `V3` | Như V2 nhưng thay yêu cầu 3 khung cùng xu hướng bằng xu hướng H4, cấu trúc H1 cùng chiều và xác nhận M15. Không nhận H1/M15 biến động mạnh hoặc ngược xu hướng. |
| `V4` | Như V2 nhưng tính R/R theo đỉnh hoặc đáy H1 đã xác nhận. |
| `V5` | Điều kiện xu hướng của V3 kết hợp R/R của V4. |

V4/V5 cần hai nến H1 đã đóng mỗi bên đỉnh/đáy. Nếu không có mức phía trước theo chiều xu hướng, không chọn. Biên thuận lợi tối đa bằng một ATR H1. Biên bất lợi dựa vào cực trị bốn nến M15 cộng một bước giá, ít nhất nửa ATR M15. Đây là giả định sàng lọc, không phải lệnh hay thay đổi Risk Engine.

## 3. Cách đếm

- Cả hai nhóm `five` (5 mã cũ) và `wide` (danh sách rộng) đều được đếm.
- Nhóm bổ sung `extra_when_five_hold` chỉ tính khi **cả 5 mã cũ đều HOLD** và danh sách rộng chọn mã ngoài 5 mã.
- `selected` đếm mọi lượt chọn Top 1. Khi chấm, mỗi nhóm chỉ giữ một lượt trong một giờ kể từ lần chọn trước, kể cả khi đổi mã. `overlap` là số lượt bị loại do chồng lấn; `unknown` là lượt thiếu nến tương lai. Nhóm bổ sung chỉ lấy các lượt đã qua lọc chồng lấn của nhóm rộng.
- `partial_five` đếm lượt thiếu ít nhất một mã cũ. Không suy diễn dữ liệu thiếu là HOLD. Nhóm rộng cần ít nhất một mã cũ và một mã mới có dữ liệu. `full_five_hold` là số lượt có đủ năm mã cũ nhưng không chọn được mã nào.
- Mỗi kết quả đo biến động giá theo hướng đã chọn sau bốn nến M15, trừ chi phí tại thời điểm chọn, theo điểm cơ bản (bp). Không dùng kết quả tương lai để chọn mã.

## 4. Chi phí và giới hạn

- Chỉ trừ spread và phí giả định từ `--specs`; kết quả **không phải PnL**, không phải lợi nhuận tài khoản và không phải tín hiệu giao dịch.
- Không thay đổi Desk; không dùng kết quả này để mở quyền giao dịch thật. Kiểm chứng độc lập cần một kỳ chưa dùng để thiết kế hoặc chọn quy tắc.
