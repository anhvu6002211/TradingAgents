# Hướng dẫn chế độ PAPER (mô phỏng)

Tài liệu ngắn này mô tả cách chạy chế độ PAPER bằng `.\start-paper.ps1`. Đây là mô phỏng độc lập, không phải bằng chứng lợi nhuận.

Lưu ý: không dùng `start-desk` cho chế độ này.

## Phạm vi

- Chạy độc lập bằng `.\start-paper.ps1`.
- Chỉ dùng 4 mã cent: `EURUSDc`, `GBPUSDc`, `XAUUSDc`, `BTCUSDc`.
- Không gọi AI, không dùng LLM, không thực thi lệnh thật.
- Tiền tệ tài khoản là USC. Commission bằng 0 chỉ áp dụng trong tiến trình paper.
- Ngân sách spread và trượt giá được tính trong mô phỏng.
- Rủi ro 1% mỗi lệnh, tối đa một vị thế mô phỏng tại một thời điểm.

## Cách hoạt động

- Khi chưa có vị thế, hệ thống quét 4 mã khoảng mỗi 5 giây để tìm 5 mẫu trên nến M15 đã đóng. `WATCHLIST` nghĩa là đang chờ Bid vượt ngưỡng. Phải quan sát được giá ở cả hai phía của ngưỡng trong cùng một mẫu; không mở bù khi vừa khởi động hoặc vừa nối lại.
- `HOLD` là chưa có mẫu hoặc nến đã dùng, `DATA_HOLD` là dữ liệu chưa đủ, `INVALIDATED` là mẫu mất hiệu lực, `BLOCKED` là bị chặn. Chỉ `PAPER_OPEN` và `PAPER_CLOSE` mới là mở và đóng vị thế ảo.
- Khi đã có vị thế, hệ thống chỉ theo dõi mã đó đến khi quan sát được giá chạm stop loss hoặc mục tiêu 1,5R. Lệnh mua vào theo Ask, ra theo Bid; lệnh bán thì ngược lại. `result_r` đo biến động theo khoảng cách từ giá vào đến stop, không phải lãi/lỗ bằng tiền.
- Giá chỉ được quan sát, không khớp lệnh thật. Nếu giá nhảy qua mức (gap), mô phỏng có thể bỏ lỡ khớp lệnh.
- Không tính swap (phí qua đêm).
- Kết quả không phải bằng chứng lợi nhuận.

## Trước khi chạy

- Giữ máy tính không ngủ (sleep) trong suốt phiên chạy.
- Tự đăng nhập MT5 bằng tay trước khi chạy. Không lưu hoặc nhập thông tin đăng nhập vào tài liệu hay file cấu hình.

## Chạy và dừng

- Chạy: `.\start-paper.ps1`
- Dừng: nhấn `Ctrl+C`.

## Dữ liệu và khởi động lại

- Sự kiện được ghi cục bộ tại `.forex-desk/paper/events.jsonl`.
- Khi khởi động lại, hệ thống tiếp tục vị thế mô phỏng đang mở.
