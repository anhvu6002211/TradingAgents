# Kiểm tra offline cho desk Forex

Tài liệu này mô tả cách chuẩn bị và hiểu các kiểm tra offline cho desk Forex. Nội dung chỉ là mô tả; không có bước nào kết nối MT5 thật và không có bước nào gọi AI/LLM.

## 1. Phí giao dịch (chi phí khứ hồi)

- Phí phải được khai báo theo từng symbol, tính **khứ hồi (mở + đóng) cho 1 lot**, và đơn vị phải đúng **tiền tệ của tài khoản** (không quy đổi sang tiền khác).
- Biến `MT5_COSTS_CURRENCY` bắt buộc và phải khớp với tiền tệ tài khoản. Nếu không khớp, số liệu chi phí không đáng tin.
- Với nhóm FX, dùng `MT5_ESTIMATED_COSTS_PER_LOT` làm mức chi phí ước tính mặc định cho 1 lot.
- Với vàng và BTC, cần các biến ghi đè theo hậu tố symbol: `MT5_ESTIMATED_COSTS_PER_LOT_XAUUSDC` và `MT5_ESTIMATED_COSTS_PER_LOT_BTCUSDC`. Hai biến này là bắt buộc để không dùng nhầm mức của nhóm khác.
- Không giả định mức phí cố định (ví dụ 7, 15 hoặc 20) và không mặc định bằng 0. Giá trị phải lấy từ thông tin phí thực tế của tài khoản/symbol và được xác nhận trước khi dùng.
- Không ghi khóa API, mật khẩu, số tài khoản hay thông tin đăng nhập vào tài liệu, mã nguồn hoặc file cấu hình được commit.

## 2. Trạng thái quyết định

- **BLOCKED**: tín hiệu bị chặn bởi kiểm tra an toàn hoặc rủi ro. Không đặt lệnh.
- **DATA_HOLD**: thiếu hoặc chưa đủ dữ liệu để đánh giá. Chờ dữ liệu, không hành động.
- **WATCHLIST**: symbol đáng theo dõi nhưng chưa đủ điều kiện để hành động.
- **HOLD**: giữ nguyên trạng thái hiện tại, không mở lệnh mới.

## 3. Build và kiểm tra không kết nối trực tiếp

- Kiểm tra biên dịch dùng lệnh `npm run build`.
- Không chạy kiểm tra trực tiếp với MT5 thật. Không đặt `MT5_INTEGRATION=1`. Không chạy `desk-main.js`.

## 4. Chế độ Auto và quyền của bridge

- Chế độ Auto trading mặc định là **OFF**. Người dùng phải bật chủ động.
- Bật Auto không đồng nghĩa với việc bridge cho phép đặt lệnh. Quyền của bridge (permission) là một lớp kiểm soát riêng; cả hai phải được thỏa mãn để gửi lệnh tự động. Auto OFF không ngăn người vận hành xác nhận lệnh thủ công nếu bridge đã được cấp quyền.

## 5. Replay offline từ CSV

Định dạng CSV là nến M15, thời gian UTC, với schema:

```
time_utc,open,high,low,close,tick_volume
```

Ví dụ chạy (chỉ là minh họa, thay `example.csv` bằng file thật):

```
python -I mt5-bridge/replay_market.py example.csv --tick-size 0.01 --history 64 --horizon 4 --step 4
```

- Kết quả replay mang tính **mô tả** (descriptive), dùng để xem hành vi tín hiệu trên dữ liệu lịch sử.
- Kết quả **không phải** lợi nhuận/thua lỗ (P&L) và không phải cam kết hiệu quả giao dịch thực tế.
- Không dùng kết quả replay để kết luận về lợi nhuận khi chưa có dữ liệu thật và chi phí đã được xác nhận.
