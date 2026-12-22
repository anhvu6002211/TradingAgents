# Desk 8795 — Scanner V3 Top 1 (DEMO)

Đây là chế độ riêng của cùng Desk 8795, không phải tùy chọn bật trên phiên REAL. Không chạy đồng thời hoặc thay đổi terminal đang dùng cho REAL. Bản REAL vẫn dùng Shadow. Chưa xác minh với broker.

## Kiểm thử không kết nối

Tại thư mục gốc, Node 24: `node tools/desk-offline-check.mjs`. Công cụ tạo `.forex-desk/verify-*`, biên dịch khi không có lỗi và chạy test với cùng một bản build. Không ghi đè `dist`, không kích hoạt bản V2. Chỉ khi bộ test Node đạt mới có `offline-passed`. Marker đối chiếu runner/web, không thay thế kiểm tra thay đổi source Python, adapter hoặc toàn bộ bản build. Chạy lại sau mỗi thay đổi.

Python từ `mt5-bridge`: `../.venv/Scripts/python.exe -B -c 'import sys,unittest; sys.modules["MetaTrader5"]=None; unittest.main(module=None)' test_scanner_demo_entry test_scanner_shadow test_risk_engine test_readonly_safety test_live_entry test_live_limit test_live_management`.

## Điều kiện trước khi vận hành (không tự khởi động)

- Cần phê duyệt riêng để thử với broker. Dùng terminal chuyên cho DEMO, đăng nhập sẵn, không chuyển tài khoản khi đang chạy. Xác minh đủ mã hậu tố `c` trên broker DEMO; không tự đổi tên mã hoặc suy ra phí từ Shadow.
- Dùng bản mới vừa kiểm thử: `DESK_DEMO_BUILD` là tên thư mục `verify-...` (không phải đường dẫn). Cần có bộ máy nghiên cứu Main + 8 của 8795 hiện có trên máy. Không dùng bản `dist` cũ. Không chạy `start-deepseek-real.ps1` để thử DEMO.
- Profile đọc biến môi trường riêng: `FOREX_WEB_PORT=8795`, `MT5_READONLY_ACCOUNT=demo`, `MT5_TRADING_ENABLED=0`, không có `MT5_PASSWORD`, `MT5_LOGIN` và `MT5_SERVER` đúng tài khoản DEMO, `MT5_TERMINAL_PATH`, `MT5_PYTHON`. `MT5_ALLOWED_SYMBOLS` phải bằng chính xác biến `roster` xuất từ `tools/desk-scanner.mjs` (29 mã). Không thay đổi allowlist của profile REAL.
- Xác nhận `MT5_COSTS_CURRENCY` khớp đơn vị tài khoản, phí khứ hồi mỗi lot `MT5_ESTIMATED_COSTS_PER_LOT` cho FX và phí riêng theo mã cho kim loại/crypto, ví dụ hậu tố `_XAUUSDC`. Không đặt phí bằng 0 nếu chưa xác minh. Rủi ro mỗi lệnh và tổng không vượt 1%, không nâng giới hạn hiện tại.
- Dùng cấu hình ViLao hiện có trong môi trường tiến trình, không lưu khóa vào file. Profile sử dụng model đã cấu hình cho Main và 8 chuyên gia; phân tích có phí kể cả khi Auto tắt. Điểm vào sau khi được phép: `node tools/desk-scanner-demo-profile.mjs --scanner-demo` từ thư mục gốc. Kiểm tra nhãn DEMO trước mọi thao tác.

## Hành vi và giới hạn

Năm mã chính chỉ phân tích trong profile này. Sau 5 HOLD hợp lệ cùng H1, V3 quét một lần, giữ tối đa 3 ứng viên theo dõi 1/4/8 giờ. Chỉ ứng viên đầu tiên mới được phân tích thêm; không đổi sang Top 2, không phát lại nhật ký. Auto bắt đầu TẮT. Bật Auto chỉ áp dụng cho lượt mới, không gửi lệnh từ kết quả cũ. Chỉ MARKET cùng hướng Scanner, có SL và TP; LIMIT chỉ tham khảo. Không tự quản, sửa hay đóng vị thế DEMO. Tắt Auto không đóng vị thế đã khớp.

Mất xác nhận sau khi cấp quyền: giữ khóa `unconfirmed-demo.json` trong profile DEMO, dừng gửi, đối chiếu vị thế, lệnh chờ và lịch sử broker trước khi xử lý. Không chạy lại để thử gửi lần hai. Không xem các mốc Shadow là lợi nhuận giao dịch.

Cập nhật V2 hai module không đủ cho thay đổi này: `auto-entry.js` cũng thay đổi. Không bỏ qua chốt kiểm tra của `prepare-desk-v2.mjs`. Đánh giá đầy đủ bản build trước khi cập nhật bất kỳ bản đang chạy nào.
