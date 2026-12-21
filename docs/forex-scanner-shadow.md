# Shadow Scanner V3 trên Desk 8795

Tài liệu ngắn cho chế độ **Full DeepSeek V3 Shadow** của Market Scanner: Desk 8795 vẫn giữ Full DeepSeek
Main + 8 agent, Risk Engine và các tính năng hiện có; shadow chỉ quan sát và ghi nhật ký, không tạo thêm
phân tích AI, không đặt lệnh, không dùng bộ nhớ hay agent.

## 1. Bật và tắt

- Lần **khởi động Desk bình thường kế tiếp** sẽ chạy kèm shadow V3 (mặc định bật trong bản này).
- Đặt `DESK_SCANNER_SHADOW=0` để tắt.
- Không cần, và tài liệu này không đưa hướng dẫn, khởi động lại Desk đang giao dịch chỉ để bật shadow;
  áp dụng ở lần khởi động bình thường kế tiếp.

## 2. Khi nào shadow chạy

- Tối đa **một lần mỗi H1 hiện tại** (theo giờ hiện tại, chưa sang giờ kế tiếp).
- Chỉ sau khi đã có **năm mã cũ** đều HOLD hoàn tất **8/8** trong lượt chấm đó.
- Một HOLD lặp lại (`duplicate: true`) vẫn được tính nếu là phân tích hợp lệ, hoàn tất trong H1 hiện tại; cờ này chỉ chặn thông báo trùng của Desk, không phải lượt quét mới. Vẫn tối đa một lượt quét mỗi giờ và không hàm ý giao dịch.
- Đọc **29 mã hậu tố `c`**. Dữ liệu hợp lệ của 5 mã cũ chỉ dùng làm ngữ cảnh. Xếp hạng V3 trên các mã còn lại, lọc tương quan và giữ tối đa **3 mã bổ sung**. Không bắt buộc đủ 3.
- Dùng giờ UTC của nguồn. Bỏ qua mã có báo giá cũ, nến thiếu ngoài lịch nghỉ hoặc spread vượt ngưỡng lịch sử. ETHUSDc có ngưỡng 0 nên không dùng báo giá spread dương để tính điểm. Điều kiện HOLD của 5 mã lấy từ Desk, không từ bộ lọc này.
- Khi Desk tạm dừng, dừng khẩn cấp hoặc chưa xác minh được kết nối, không mở lượt mới. Kết quả đang đọc sẽ bị bỏ nếu điều kiện không còn hợp lệ khi đọc xong.

## 3. Nhật ký

- Ghi tại `.forex-desk/profiles/deepseek-live/scanner-v3.json` (trong thư mục hồ sơ hiện tại).
- Giữ tối đa 720 lượt, gồm thời điểm, trạng thái, số mã qua lọc, ứng viên và kết quả. Giao diện hiện 10 lượt gần nhất có ứng viên. Không ghi thông tin tài khoản. Nếu tệp lỗi, Scanner ngừng cập nhật và không tự ghi đè.

## 4. Theo dõi 1/4/8 giờ

- Mỗi mã bổ sung được theo dõi tại mốc **1 giờ, 4 giờ, 8 giờ** sau lúc chọn.
- Dùng báo giá lúc chọn (Ask cho hướng tăng, Bid cho hướng giảm). Tại mỗi mốc, dùng báo giá hợp lệ đầu tiên mà Scanner quan sát được trong 30 giây sau mốc đó (Bid cho hướng tăng, Ask cho hướng giảm). Nếu bỏ lỡ, ghi “Thiếu giá”, không lấy giá muộn để thay.
- Chi phí giả định: trừ **proxy phí bằng 25% trung vị spread lịch sử** của mã đó (giả định, không phải
  biểu phí thật). Không coi kết quả là PnL thật; đây là nghiên cứu mô tả.

## 5. Giới hạn

- Shadow không tạo tín hiệu giao dịch, không mở quyền giao dịch, không thay Desk, Risk Engine hay lịch
  5 mã đang chạy, không gọi AI và không đọc/ghi bộ nhớ.
- Kết quả lịch sử (holdout/OOS) và kết quả shadow đều **không phải PnL** hay bằng chứng lợi nhuận.
- Không có hướng dẫn thử live trong tài liệu này; mọi kiểm chứng live cần phê duyệt riêng.
