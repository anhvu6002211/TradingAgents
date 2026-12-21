# Market Scanner offline

Tài liệu cho CLI quét thị trường chạy ngoại tuyến, không kết nối MT5, không gọi AI và không thay đổi quyền truy cập hay thực thi lệnh. Scanner chỉ tạo danh sách theo dõi (`scope: OFFLINE_WATCHLIST_ONLY`).

## Chạy từ thư mục gốc repo

```powershell
python -IB mt5-bridge/scan_market.py                # demo một batch
python -IB mt5-bridge/scan_market.py --auto         # demo replay nhiều batch
python -IB mt5-bridge/scan_market.py --input FILE   # một batch JSON từ FILE
python -IB mt5-bridge/scan_market.py --input FILE --auto   # JSONL từ FILE
python -IB mt5-bridge/scan_market.py --json         # in JSON ra stdout
```

- `-I` chạy Python ở chế độ isolated, `-B` không ghi bytecode.
- `--auto` dùng lại luồng demo `demo_stream()`; với `--input`, mỗi dòng của `FILE` là một batch JSON (JSONL).
- `--json` chỉ đổi định dạng stdout; không liên quan đến chế độ chạy.

## Schema đầu vào (theo demo)

Mỗi batch có:

- `cutoff_utc`: thời điểm cắt dữ liệu (ISO UTC, kết thúc `Z`).
- `suffix`: hậu tố dùng chung (ví dụ `c`, `.r` hoặc chuỗi rỗng). Nếu bỏ qua thì chỉ tự nhận khi các mã trong danh mục có cùng hậu tố. Nên chỉ rõ cho cả luồng replay, kể cả batch rỗng. Mã trùng tên bị loại, không chọn theo thứ tự đến.
- `markets[]`: mỗi phần tử gồm:
  - `snapshot`: `symbol`, `source`, `as_of_utc`, `analysis_allowed`, `hold_reasons`,
    `limits_points.max_spread`, `specs` (`name`, `eligible_for_trade_analysis`, `point`,
    `trade_tick_size`, `volume_min`), `tick` (`time_utc`, `fresh`, `bid`, `ask`, `spread_points`),
    và `timeframes` (mỗi khung có `columns`, `rows`, `quality`).
  - `session_open`: `true` để được phân tích.
  - `max_volume`: khối lượng tối đa, phải lớn hơn hoặc bằng `volume_min`.
  - `fee_points`: phí khứ hồi tính bằng points (không gồm spread).

Demo trong `mt5-bridge/scanner_demo.py` tạo 32 symbol (28 cặp FX và XAUUSD, XAGUSD, BTCUSD, ETHUSD) với dữ liệu mô phỏng, không phải giá broker. Dữ liệu demo cố định theo seed nên chạy lại cho cùng kết quả.

## Đầu ra

Một báo cáo mỗi batch/pass gồm:

- `scope`, `cutoff_utc`, `suffix`, `status` (`WATCHLIST` hoặc `HOLD`).
- `strength`, `strength_utc`: sức mạnh tương đối của các đồng tiền.
- `top5`: 5 symbol xếp hạng cao nhất; `shortlist`: tối đa 3 symbol được chọn.
- `missing`, `ignored_count`, `rows`.
- Mỗi hàng trong `rows` có `symbol`, `score`, `rank`, `reason`, `points` (chi tiết điểm),
  `regime`, `closed_utc`, `structure`, `setup`, `atr_m15`, `momentum_atr`, `net_rr`,
  `spread_points`, `fee_points`, `cost_atr`.
- Khi `--auto` replay, báo cáo có thêm `pass` (`BROAD` hoặc `PRIORITY`), `new_m15_close`,
  `confirmed_watch`.

## Ngưỡng

- `MAX_AGE = 30`: tuổi snapshot và tick từ 0 đến 30 giây. Không nhận bất kỳ thời điểm tương lai nào, kể cả tick sau snapshot.
- Điểm thử nghiệm: đồng hướng 25, mẫu M15 tối đa 20, hiệu suất 15, động lượng 15, R/R 15 và sức mạnh 10. Cùng điểm thì xếp theo tên mã. Sức mạnh là trung bình thay đổi log giá qua 4 nến H1 theo điểm cơ bản, cộng cho đồng cơ sở và trừ cho đồng định giá. Nếu một đồng có dưới hai cặp hoặc mã không thuộc FX, cho 5 điểm trung lập.
- `MIN_SCORE = 70`: điểm tối thiểu để vào xếp hạng; dưới ngưỡng là `LOW_SCORE`.
- `MIN_RR = 1.5`: `net_rr` tối thiểu; dưới ngưỡng là `LOW_NET_RR`.
- `MAX_CORRELATION = 0.80`: loại symbol có tương quan tuyệt đối từ 0.80 trở lên với symbol đã chọn (`CORRELATED`).
- Chọn tối đa 3 symbol từ Top 5; rank sau 5 là `OUTSIDE_TOP_5`, đủ 3 là `TOP_3_FULL`.
- Mỗi khung cần ít nhất `MIN_BARS` nến liên tiếp (theo `regime.py`).
- Replay `--auto`: pass `BROAD` khi mới bắt đầu, đã quá 60 giây hoặc sang biên M15 mới; pass `PRIORITY` chỉ xét lại Top 5 trước, cách ít nhất 10 giây.
- `confirmed_watch` chỉ có khi thực sự xuất hiện nến M15 đóng mới, không suy diễn từ đồng hồ.

## Ý nghĩa phí, khối lượng và RR

- Phí, spread, khối lượng và `net_rr` trong scanner là giá trị mô phỏng/phép sàng lọc để xếp hạng.
- `net_rr` là proxy tương quan giữa biên độ H1 và nhiễu một ATR M15, trừ phí; đây không phải mục tiêu giá hay cắt lỗ.
- Điểm số và `net_rr` không phải đánh giá rủi ro, không phải xác suất thắng, không phải khuyến nghị giao dịch thật.

## Giới hạn lịch sử liên tục

Dùng 32 nến đóng gần nhất mỗi khung. M15 phải liên tục để tính tương quan trên 20 biến động log cùng thời điểm. H1/H4 chỉ cho phép khoảng nghỉ được khai báo chính xác theo lịch phiên trong từng phần tử `markets`, ví dụ `"closed_intervals":{"H4":[["2026-12-11T20:00:00Z","2026-12-13T20:00:00Z"]]}`. Hai mốc là lúc đóng nến trước và lúc mở nến sau; khoảng nghỉ phải tròn số chu kỳ và không quá 72 giờ. Không tự suy đoán cuối tuần hay nội suy nến. Khoảng trống khác bị loại (`GAP_<khung>`).

Replay cần các batch có `cutoff_utc` tăng dần. Khi qua mốc M15 nhưng chưa có nến mới, Scanner có thể quét rộng lại sau 10 giây. Không xác nhận khi vừa khởi động, không phát lại những nhịp đã bỏ lỡ, không chạy nền sau cuối tệp. Dùng `closed_utc.H1` để kiểm tra mốc H1 thực tế; Scanner không thay lịch H1 của Desk.

## Thời gian và phạm vi

- Mọi mốc thời gian lấy từ dữ liệu đầu vào (`cutoff_utc`, `as_of_utc`, thời gian nến), không dùng đồng hồ hệ thống.
- Scanner là mã ngoại tuyến thuần túy: không kết nối terminal MT5, không gọi AI, không thay đổi cấu hình, quyền giao dịch, Risk Engine hay luồng thực thi hiện có.

## Mở JSON trên web (bản cập nhật)

Vào `Desk > Market Scanner · Ngoại tuyến > Mở JSON Scanner`. Chỉ mở trên trình duyệt cục bộ.

- Bản cập nhật chấp nhận một đối tượng JSON của `scan_market.py --json` (demo hoặc replay một lần; không nhận JSONL), hoặc báo cáo `report.json` đã hoàn tất của `scanner_holdout.py` (không nhận `.part` hay `check.json`).
- Hiển thị kết quả V1/V3 theo các mốc 1 giờ, 4 giờ và 8 giờ.
- Mặc định kịch bản phí `primary_25`, nhóm `extra_when_five_hold`.
- Lưu ý: spread ETHUSDc trong kỳ hiệu chuẩn bằng 0 nên các lượt có spread dương về sau bị loại.
- Đây là xem ngoại tuyến: không phải dữ liệu trực tiếp (live), không tự động hóa, không ảnh hưởng luồng cũ (5 mã, AI hay Risk Engine).

## Phát lại theo giờ khi 5 mã HOLD

`python -IB mt5-bridge/scan_market.py --hourly --input batches.jsonl --json` nhận từng batch như trên, thêm `desk_markets` là mảng trạng thái phân tích đã xuất sẵn. Cần đủ 5 mã cũ, 8/8 chuyên gia hoàn tất, cùng `analyzedH1Close` vừa đóng, không lỗi hoặc trùng, `result.final` và `result.displayStatus` đều là HOLD. Không có dữ liệu phù hợp thì không phát danh sách. Mỗi giờ tối đa một kết quả, chỉ xếp hạng các mã bổ sung có trong tệp thuộc 24 mã được xét. Khi xem trên web, lưu riêng một đối tượng kết quả thành tệp `.json` UTF-8.

Đây là thử nghiệm ghép điều kiện từ Desk với bộ `scan` hiện có, không phải tự động chạy V3 hoặc tái tạo phép đo trên danh mục rộng của holdout. Không có lịch nền hay bộ lấy nến trực tiếp.
