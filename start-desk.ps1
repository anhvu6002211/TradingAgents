# Chạy bàn giao dịch Forex + trang web điều khiển (http://localhost:8791)
# Dùng: nhấn chuột phải vào file này -> "Run with PowerShell",
# hoặc trong PowerShell:  .\start-desk.ps1
# Dừng: Ctrl+C trong cửa sổ PowerShell.

# Match the exact MT5 account currency. No VND/VNC conversion or automatic fallback.
param([ValidateSet('VND', 'VNC', 'USC')][string]$CostsCurrency = 'VND')

# --- ViLao API (endpoint OpenAI-compatible cho cả 8 agent) -------------------
# Base URL và model lấy từ catalog (src/forex/catalog.ts); có thể đổi model riêng
# từng agent ngay trên trang web, không cần sửa file này.
$env:TRADINGAGENTS_BASE_URL = "https://api.vilao.ai/v1"
# API KEY KHÔNG được lưu trong file: nhập khi chạy, hoặc đặt sẵn trong biến môi
# trường của bạn (không gõ key vào chat hay vào bất kỳ file nào trong repo).
if (-not $env:TRADINGAGENTS_MODEL_API_KEY) {
  $env:TRADINGAGENTS_MODEL_API_KEY = Read-Host "Nhập API key ViLao (không hiển thị)"
}

$env:MT5_ALLOWED_SYMBOLS = "EURUSDc,GBPUSDc,XAUUSDc,BTCUSDc"   # tai khoan CENT cua Exness dung hau to "c"
$env:MT5_TRADING_ENABLED = "1"                                  # cho phép nút "Đặt lệnh" gửi lệnh thật
# Tài khoản Exness cụ thể để trading: bridge tự đăng nhập và từ chối chạy nếu terminal
# đang đăng nhập một tài khoản khác (tránh đặt lệnh nhầm tài khoản).
if (-not $env:MT5_LOGIN -or -not $env:MT5_SERVER) { throw 'Set MT5_LOGIN and MT5_SERVER in this shell before starting.' }
# Mật khẩu KHÔNG được lưu trong file: đặt trong biến môi trường trước khi chạy, ví dụ:
#   $env:MT5_PASSWORD = Read-Host "MT5 password"   (hoặc đặt MT5_PASSWORD trong shell của bạn)
if (-not $env:MT5_PASSWORD) { $env:MT5_PASSWORD = Read-Host "Nhập mật khẩu MT5" }
# Daily AI runs and tokens are unlimited unless the caller sets explicit limits.
$env:FOREX_COOLDOWN_MINUTES = "120"                             # nghi giua 2 lan phan tich cung cap (giam tien API)
Write-Host 'Bridge trading permission is NOT Auto Trading. Auto starts OFF.'
$env:MT5_MAX_ENTRY_DEVIATION_POINTS = "150"                     # cho phep entry dieu kien (retest) xa gia hien tai toi da 15 pips FX
$env:MT5_MAX_ENTRY_DEVIATION_POINTS_XAUUSDC = "300"             # vang: 3.00 USD
$env:MT5_MAX_ENTRY_DEVIATION_POINTS_BTCUSDC = "30000"           # bitcoin: entry dieu kien co the xa gia hien tai 300 USD
$env:MT5_PER_TRADE_RISK_PCT = "0.01"                            # rui ro toi da 1% so du moi lenh
$env:MT5_MAX_TOTAL_RISK_PCT = "0.01"                            # tong rui ro mo 1% => toi da 1 vi the cung luc
$env:FOREX_POSITION_EVAL_MINUTES = "60"                         # danh gia lai vi the moi 60 phut

# === AI model (ViLao endpoint) ===
# Endpoint ViLao + model chính cho agent điều phối. KHÔNG lưu key vào file nào:
# key được nhập mỗi lần chạy (hoặc đặt $env:TRADINGAGENTS_MODEL_API_KEY trước khi chạy).
$env:TRADINGAGENTS_BASE_URL = "https://api.vilao.ai/v1"
$env:TRADINGAGENTS_MODEL = "spd/"                               # model agent chinh (doi id neu can)
if (-not $env:TRADINGAGENTS_MODEL_API_KEY) {
  $env:TRADINGAGENTS_MODEL_API_KEY = Read-Host "Nhập API key ViLao (không hiện ký tự)"
}

# Chạy từ thư mục của chính script (tránh lỗi encoding đường dẫn tiếng Việt).
Set-Location -LiteralPath $PSScriptRoot
# Confirmed round-trip fees for the four Cent symbols only. No global zero fallback.
$deskFees = @{
    MT5_COSTS_CURRENCY = $CostsCurrency.ToUpperInvariant()
    MT5_ESTIMATED_COSTS_PER_LOT_EURUSDC = '0'
    MT5_ESTIMATED_COSTS_PER_LOT_GBPUSDC = '0'
    MT5_ESTIMATED_COSTS_PER_LOT_XAUUSDC = '0'
    MT5_ESTIMATED_COSTS_PER_LOT_BTCUSDC = '0'
}
# Scope the fee profile to this launch; the Python bridge inherits it from Node.
$previousFees = @{}
try {
    foreach ($key in $deskFees.Keys) {
        $previousFees[$key] = [Environment]::GetEnvironmentVariable($key, 'Process')
        [Environment]::SetEnvironmentVariable($key, $deskFees[$key], 'Process')
    }
    Write-Host "Desk fee profile: $($deskFees.MT5_COSTS_CURRENCY), round-trip fee 0 for EURUSDc, GBPUSDc, XAUUSDc, BTCUSDc."
    node dist/forex/desk-main.js
} finally {
    foreach ($key in $previousFees.Keys) {
        [Environment]::SetEnvironmentVariable($key, $previousFees[$key], 'Process')
    }
}
