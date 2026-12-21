# Kiểm chứng Scanner ngoài mẫu (offline)

Hướng dẫn ngắn dùng `mt5-bridge/scanner_oos.py` để so sánh cùng một bộ quy tắc scanner trên hai danh sách mã:
năm mã cũ (`EURUSD`, `GBPUSD`, `XAUUSD`, `BTCUSD`, `ETHUSD`) và danh sách rộng thêm các mã khác (ví dụ `EURJPYc`).
Công cụ chỉ đọc tệp cục bộ, không mở MT5, không gọi Desk và **không phải kết quả giao dịch thật hay PnL thật**.

## 1. Dữ liệu chuẩn hóa (CSV hoặc JSONL)

Mỗi dòng là một nến đã đóng, với các trường:

- `symbol`: mã đầy đủ kèm hậu tố (ví dụ `EURUSDc`, `EURJPYc`).
- `timeframe`: `H4`, `H1` hoặc `M15`.
- `time_utc`: thời điểm mở nến theo UTC, ISO 8601 (ví dụ `2025-01-02T00:00:00Z`).
- `open`, `high`, `low`, `close`: giá OHLC.
- `tick_volume`: số nguyên không âm.
- `spread_points`: bắt buộc với nến `M15`; các khung khác có thể để trống (`null`/rỗng).

Định dạng:

- **JSONL**: mỗi dòng một đối tượng JSON có các trường trên; dòng trống bị bỏ qua.
- **CSV**: dòng đầu là tiêu đề trùng tên trường, không trùng cột; UTF-8 (có hoặc không BOM).
- Nến phải hợp lệ (`0 < low <= min(open, close) <= max(open, close) <= high`, volume nguyên),
  `time_utc` thẳng hàng với giờ (H4/H1) hoặc 15 phút (M15), không trùng nến, không chồng lấn.
- Mỗi chuỗi mã/khung cần tối thiểu 32 nến.
- Không trộn dữ liệu test với lịch sử thật; tệp phải nằm trên ổ cục bộ (không dùng đường dẫn mạng `\\...`).

## 2. Chuyển giờ máy chủ sang UTC

Tệp xuất MT5 thường theo giờ máy chủ. Khi chuẩn hóa, cộng/trừ đúng độ lệch (ví dụ `+02:00` **chỉ là ví dụ**)
để ra `time_utc`. Nếu máy chủ đổi giờ mùa, tách riêng từng khoảng và chuyển đổi từng tệp — không dùng một độ lệch cho cả năm.
Xem quy trình xuất dữ liệu ở `tools/forex-backtest.md` mục 6.1.

## 3. Tệp giả định theo mã (`--specs`)

JSON gồm `suffix` và `symbols`. Mỗi mã cần `point`, `trade_tick_size`, `volume_min`, `max_volume` (dương),
`fee_points`, `max_spread` (có thể 0), và tùy chọn `closed_intervals` (mặc định `{}`).
Các số dưới đây là **giá trị tổng hợp (synthetic) chỉ để minh họa**, không phải thông số broker thật:

```json
{
  "suffix": "c",
  "symbols": {
    "EURUSDc": {"point": 0.00001, "trade_tick_size": 0.00001, "volume_min": 0.01, "max_volume": 1.0, "fee_points": 0, "max_spread": 30},
    "GBPUSDc": {"point": 0.00001, "trade_tick_size": 0.00001, "volume_min": 0.01, "max_volume": 1.0, "fee_points": 0, "max_spread": 30},
    "XAUUSDc": {"point": 0.01, "trade_tick_size": 0.01, "volume_min": 0.01, "max_volume": 1.0, "fee_points": 0, "max_spread": 50},
    "BTCUSDc": {"point": 0.01, "trade_tick_size": 0.01, "volume_min": 0.01, "max_volume": 1.0, "fee_points": 0, "max_spread": 5000},
    "ETHUSDc": {"point": 0.01, "trade_tick_size": 0.01, "volume_min": 0.01, "max_volume": 1.0, "fee_points": 0, "max_spread": 500},
    "EURJPYc": {"point": 0.001, "trade_tick_size": 0.001, "volume_min": 0.01, "max_volume": 1.0, "fee_points": 0, "max_spread": 30, "closed_intervals": {}}
  }
}
```

Danh sách phải chứa đủ năm mã cũ (kèm `suffix`) và phải có thêm ít nhất một mã khác trong danh sách rộng của scanner.

## 4. Spread và phí

- Spread tại nến M15 được quy đổi: `ask = bid_close + point * spread_points`, đồng thời so với `max_spread`.
- Chi phí mỗi lần chấm: `(spread_points + fee_points) * point`.
- `closed_intervals` được truyền vào snapshot của mã đó (dùng khi mô phỏng khoảng đóng cửa).

## 5. Dòng lệnh

```bash
python -IB mt5-bridge/scanner_oos.py .forex-desk/bars.jsonl \
  --specs .forex-desk/scanner-specs.json \
  --split 2025-06-01T00:00:00Z
```

- `bars`: tệp CSV/JSONL cục bộ; `--specs`: tệp giả định; `--split`: mốc chia trước/sau, phải nằm trên biên M15
  và nằm trong phạm vi lịch sử chung của mọi mã.
- Kết quả là JSON in ra stdout. Lỗi dữ liệu/tham số thoát với mã lỗi (ví dụ `LOCAL_FILE_REQUIRED`,
  `REQUIRE_LEGACY_FIVE_PLUS_EXTRA`, `INVALID_BAR`, `SHORT_HISTORY`, `SPLIT_NOT_M15`, `SPLIT_OUTSIDE_COMMON_HISTORY`).

## 6. Cách chấm và ý nghĩa chỉ số

- Nến M15 được bước theo **nhịp cố định 1 H1 (4 nến M15)**; cửa sổ nằm trọn trong vùng bị loại trừ khi vắt qua `split` (`purged`).
- Tại mỗi bước, scanner chọn Top 3 trên danh sách rộng và danh sách 5 mã. Vùng lịch sử trước `split` là `before`, từ `split` trở đi là `oos`.
- Cửa sổ vắt qua `split` bị loại trừ (`purged`). Nếu đã chọn được mã nhưng thiếu nến M15 tương lai tới hạn 1 H1 thì ghi `unknown`, không đưa vào điểm.
- Chỉ chấm mã đứng đầu mỗi nhóm, không chấm cả 3. Dùng chiều xu hướng H1 (`TRENDING_UP` hoặc `TRENDING_DOWN`) để đo biến động giá sau 1 giờ theo hướng đã chọn. Trừ spread và phí khứ hồi tính bằng point tại `t`, rồi chia cho giá đóng tại `t` và nhân 10.000 để được điểm cơ bản (bp). Đây không phải lợi nhuận tài khoản.
- Các nhóm: `five` (danh sách 5 mã), `wide` (danh sách rộng), `extra_when_five_hold` (khi 5 mã không chọn gì mà danh sách rộng chọn mã ngoài 5 mã), `skipped` (lý do bỏ qua).

Mỗi nhóm có: `windows`, `hold`, `selected`, `unknown`, `scored`, `direction_hits`, `net_positive`,
`mean_net_bp`, `net_positive_rate`. Trạng thái `INSUFFICIENT` khi `scored < 15`, ngược lại `DESCRIPTIVE_ONLY`.

## 7. Giới hạn và điều cần biết

- Đây là **kiểm chứng mô tả (descriptive only)** trên proxy giá theo nến (`OFFLINE_BAR_PROXY_NOT_PNL`), không phải kết quả giao dịch, không phải PnL, không phải tín hiệu để mở quyền giao dịch thật.
- Giá mua/bán tại `t` là xấp xỉ từ nến, không tái tạo độ mới của tick thật; phiên luôn coi là đang mở.
- Split được khai báo trước và không dùng giá mục tiêu hay thông tin tương lai để chọn danh sách.
- Không thay thế mã dự phòng: nhóm `extra_when_five_hold` chỉ ghi lựa chọn đầu tiên thực tế của danh sách rộng khi 5 mã không chọn gì.
- Không chạy trực tiếp trên Desk đang hoạt động; không phải kết quả của DeepSeek thật hay desk 8 agent.
