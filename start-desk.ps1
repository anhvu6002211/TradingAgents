# Chạy bàn giao dịch Forex + trang web điều khiển (http://localhost:8791)
# Dùng: nhấn chuột phải vào file này -> "Run with PowerShell",
# hoặc trong PowerShell:  .\start-desk.ps1
# Dừng: Ctrl+C trong cửa sổ PowerShell.

$env:MT5_ALLOWED_SYMBOLS = "EURUSDc,GBPUSDc,XAUUSDc,BTCUSDc"   # tai khoan CENT cua Exness dung hau to "c"
$env:MT5_TRADING_ENABLED = "1"                                  # cho phép nút "Đặt lệnh" gửi lệnh thật
# Tài khoản Exness cụ thể để trading: bridge tự đăng nhập và từ chối chạy nếu terminal
# đang đăng nhập một tài khoản khác (tránh đặt lệnh nhầm tài khoản).
$env:MT5_LOGIN = "443100073"
$env:MT5_SERVER = "Exness-MT5Real44"
# Mật khẩu KHÔNG được lưu trong file: đặt trong biến môi trường trước khi chạy, ví dụ:
#   $env:MT5_PASSWORD = Read-Host "MT5 password"   (hoặc đặt MT5_PASSWORD trong shell của bạn)
if (-not $env:MT5_PASSWORD) { $env:MT5_PASSWORD = Read-Host "Nhập mật khẩu MT5 cho tài khoản 443100073" }
$env:FOREX_AI_MAX_TOKENS_PER_DAY = "100000000"                  # tran token AI hom nay
$env:FOREX_AI_MAX_RUNS_PER_DAY = "9999"                         # khong gioi han so lan AI
$env:FOREX_COOLDOWN_MINUTES = "120"                             # nghi giua 2 lan phan tich cung cap (giam tien API)

# Chạy từ thư mục của chính script (tránh lỗi encoding đường dẫn tiếng Việt).
Set-Location -LiteralPath $PSScriptRoot
node dist/forex/desk-main.js
