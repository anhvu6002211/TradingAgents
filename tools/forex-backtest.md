# Backtest ngoại tuyến tín hiệu Desk

Đây là mô phỏng tín hiệu, không phải lịch sử khớp lệnh. Không gọi MT5, model hoặc dịch vụ ngoài. Chạy trong thư mục gốc bằng Git Bash, với hai tệp JSONL cục bộ đã chuẩn bị sẵn. Dựng riêng để không thay đổi `dist` đang dùng:

```bash
b=$(mktemp -d .phase6-check-XXXXXXXX) &&
./node_modules/.bin/tsc -p tsconfig.build.json --noEmitOnError --outDir "$b/dist" &&
mkdir "$b/tools" &&
cp tools/forex-{strategy,backtest}*.mjs tools/forex-{context-fixture,records,signal-journal,learning.test}.mjs tools/deepseek-profile.mjs "$b/tools/" &&
node --test "$b"/tools/forex-{strategy,backtest}*.test.mjs "$b/tools/forex-learning.test.mjs" &&
node "$b/tools/forex-backtest.mjs" signals.jsonl closed-m15.jsonl 16
```

- `signals.jsonl`: mỗi dòng là một `DeskSignal` hoặc sự kiện `{type:"signal",signal:...}`. Dùng dữ liệu tại thời điểm ra tín hiệu: `symbol`, `cycle_id`, `proposal_id`, `at`, `final`, `displayStatus`, `ai` đúng hợp đồng READY và có MARKET/LIMIT, `quality` (regimes, breaks, asOf) và bằng chứng `riskEngine` tương ứng. Chỉ cần các trường mà `approvedSizing` và `estimatedNetR` sử dụng; không cần số tài khoản, số dư, vốn, nội dung hội thoại hoặc khóa. Không gửi nhật ký ra ngoài. Không suy diễn thông tin còn thiếu từ dữ liệu tương lai. Log tóm tắt của Desk không thay thế được bộ dữ liệu này.
- `closed-m15.jsonl`: nến M15 đã đóng, cùng mã và thang giá với đề xuất; `time_utc` là giờ **mở** UTC. Ví dụ giả lập: `{"symbol":"SIM","time_utc":"2026-01-05T12:00:00Z","open":10,"high":11,"low":9,"close":10}`. Không trộn nhiều nguồn giá cho một mã. Không tự điền nến thiếu.
- Tham số cuối là số nến giữ tối đa kể từ nến khớp (1–960, mặc định 16). Mã thoát 0: có mẫu trong `baseline`; 2: không có mẫu tính được; 1: đầu vào không hợp lệ hoặc lỗi xử lý. Xem `skipped`, `filtered`, `overlap` và `reasons` trước khi đọc thống kê.

## Chuẩn hóa dữ liệu ngoại tuyến (6.1)

Dùng thư mục dựng riêng `$b` sau bước `tsc` và sao chép các tệp backtest ở trên. Ví dụ Git Bash dưới đây giả định `.forex-desk` đã tồn tại, các tệp nguồn lưu riêng và chưa có đầu ra cùng tên. `+02:00` **chỉ là ví dụ**, phải thay bằng độ lệch giờ máy chủ so với UTC trong từng tệp. Tách riêng các khoảng đổi giờ mùa nếu có.

```bash
cp tools/deepseek-profile.mjs tools/forex-history*.mjs tools/forex-mt5-export*.mjs "$b/tools/" &&
node "$b/tools/forex-mt5-export.mjs" .forex-desk/bars.jsonl \
  EURUSDc H4 +02:00 /path/to/H4.csv EURUSDc H1 +02:00 /path/to/H1.csv \
  EURUSDc M15 +02:00 /path/to/M15.csv &&
node "$b/tools/forex-history.mjs" .forex-desk/bars.jsonl /path/to/signals.jsonl .forex-desk/replay-01
```

- Tệp xuất MT5: UTF-8 hoặc UTF-16LE có BOM, phân cách tab, thứ tự `<DATE> <TIME> <OPEN> <HIGH> <LOW> <CLOSE> <TICKVOL> <VOL> <SPREAD>`, ngày giờ `YYYY.MM.DD HH:mm:ss`. Thêm nhóm `mã khung độ_lệch tệp` cho GBPUSDc, XAUUSDc, BTCUSDc, ETHUSDc. Loại nến đang hình thành trước khi nhập. Không trộn dữ liệu thử với lịch sử thật.
- Có thể bỏ bước chuyển CSV nếu đã có JSONL: mỗi dòng là snapshot đạt kiểm tra của bridge với cả ba khung hoặc nến như ví dụ trên có thêm `timeframe`, `tick_volume`, `spread_points` (có thể `null`). Không tự tải hay ghi dữ liệu từ Desk. Dữ liệu lớn nên chia theo kỳ, chừa đủ nến sau tín hiệu cuối kỳ.
- `manifest.json` ghi số nến, khoảng trống (kể cả cuối tuần), mẫu trùng, lý do loại và số mẫu chấm được. `report.json` dùng 16 nến M15 mặc định. Kết quả phân loại dùng bằng chứng tại thời điểm phát tín hiệu, không tái tạo từ H1/H4 nhập sau. Mã thoát 2 nghĩa là chưa chấm được mẫu nào. Không dùng thư mục thiếu manifest. Chỉ giữ các tệp này ở máy cục bộ; không đưa vào Git.

## Nhật ký và kết quả từng tín hiệu (6.2)

Bộ ghi của Desk 8795 mặc định tắt. Chỉ khi khởi động riêng với bản dựng tương thích và `DESK_SIGNAL_JOURNAL=1`, Desk mới ghi `learning-signals.jsonl` trong thư mục hồ sơ `deepseek-live`. Không cần bật Auto. Chỉ lưu tín hiệu BUY/SELL đã phát đủ bằng chứng, không lưu HOLD, báo cáo AI hay số dư. Đây không phải nhật ký khớp lệnh. Không chạy nhiều bộ ghi vào cùng tệp. Hàng đợi tối đa 32 dòng, mỗi dòng tối đa 32 KiB. Khi tệp đạt giới hạn 16 MiB hoặc lỗi ghi, bộ ghi dừng cho phiên đó, không tự xóa dữ liệu. Kiểm tra cảnh báo `JOURNAL_*`; khi Desk đã dừng, lưu trữ tệp đầy trước khi mở phiên mới.

Để chấm kết quả, dùng bản sao ổn định của nhật ký thay cho `/path/to/signals.jsonl` ở bước 6.1 cùng nến M15 đã đóng. Chạy lại ngoại tuyến với nến mới và thư mục đầu ra mới. `report.json` có `learning.observations` theo chu kỳ và `learning.bySymbol` theo mã. `selection: overlap` là giả định nếu xét riêng tín hiệu bị trùng thời gian, không cộng vào `baseline`. `pending` là chưa đến giờ, `missingBars` là đã đến giờ nhưng thiếu nến; cả hai không được tính là thắng/thua. `missed` là LIMIT không khớp hoặc giá mở ngoài kế hoạch. Lý do thoát và lãi/lỗ sau chi phí là hai trường riêng. Kết quả không tự điều chỉnh chiến lược hay quyền giao dịch.

## Đánh giá ngoài mẫu (6.3)

`strategy` trong báo cáo chỉ phục vụ nghiên cứu. Chốt trước mốc kiểm tra UTC trên biên 15 phút, ví dụ `node "$b/tools/forex-backtest.mjs" signals.jsonl closed-m15.jsonl 16 2026-07-01T00:00:00Z`. Nếu không chỉ định, chia theo khoảng 70% số ngày UTC có tín hiệu, làm tròn xuống, tối thiểu một ngày mỗi phía. Không chọn lại mốc sau khi xem kết quả. `purged` đếm tín hiệu trước mốc có thể kéo dài sang kỳ kiểm tra, kể cả thời hạn LIMIT. `immature` đếm tín hiệu chưa qua hết cửa sổ mô phỏng tại thời điểm chạy.

- `diagnostics` chia kết quả danh mục gốc theo BUY/SELL, trạng thái H4/H1/M15 và giờ phát tín hiệu UTC: Á 00–07, Âu 07–13, Âu–Mỹ 13–16, Mỹ 16–21, còn lại ngoài giờ. Đây là khung cố định, không đổi giờ mùa. `highLossRegimes` chỉ đánh dấu nhóm có ít nhất 15 kết quả, thua từ 60% và trung bình R âm.
- `bySymbol` mô phỏng từng mã riêng, không cộng các mã thành lợi nhuận danh mục. So với cả bản gốc và bộ lọc phá vỡ, ngưỡng R/R ròng 1, 1,5 hoặc 2 phải cho tổng R dương, tổng và trung bình R cao hơn, drawdown không tăng. Chọn tổng R cao nhất trên kỳ đầu, ưu tiên ngưỡng thấp khi bằng nhau. Chỉ kiểm tra ngưỡng đã chọn ở kỳ sau.
- Cần ít nhất 30 kết quả mỗi phương án được so sánh ở kỳ đầu, 15 ở kỳ sau, không có lượt thiếu nến hay đang chờ trong các phương án đó. `REVIEW_ONLY` chỉ là ứng viên để xem xét, không phải bằng chứng thống kê hay lệnh thay đổi Desk. `NOT_CONFIRMED` là không lặp lại được cải thiện; `INSUFFICIENT_*` là thiếu dữ liệu. Trường `thresholds` ở cấp gốc vẫn chỉ mô tả toàn kỳ, không dùng để chọn chiến lược.

## Kiểm thử tích hợp ngoại tuyến (8.1–8.3)

Sau bước dựng riêng và sao chép các tệp ở đầu tài liệu, chạy từ thư mục gốc. Không cần tệp lịch sử thật, máy chủ Desk hay kết nối MT5.

```bash
mkdir -p "$b/src/forex" &&
cp src/forex/web.ts "$b/src/forex/" &&
cp tools/forex-{history*,mt5-export*,web-fixture,web-health.test,replay-integration.test}.mjs "$b/tools/" &&
node --test "$b"/tools/forex-*.test.mjs
```

Bài tích hợp tạo nhật ký và nến giả trong thư mục tạm, chạy CLI rồi mở chính `report.json` bằng mã giao diện trong Node VM. Lần đầu có hai ngày M15, đủ để chia mẫu nhưng chưa đủ để chọn ngưỡng. Lần sau chỉ có H1: CLI trả mã 2, cả hai kết quả phải là `unknown` và giao diện không được giữ tỷ lệ thắng cũ hay gửi thêm yêu cầu mạng.

Giai đoạn 8.2 bổ sung ba ca trong `forex-replay-integration.test.mjs`:

- Thiếu nến thứ hai sau khi vào lệnh lúc 12:00 UTC: dù giá chạm TP ở nến kế tiếp, kết quả vẫn là `unknown`. Danh mục bỏ qua tín hiệu mã khác lúc 15:45 và nhận lại lúc 16:00, đúng hạn 16 nến M15.
- Hai ca cùng thời điểm, đảo thứ tự EURUSDc và GBPUSDc trong nhật ký, giữ nguyên dữ liệu giá. Danh mục chỉ tính mã đứng trước. Bảng từng mã vẫn chấm cả hai và đánh dấu mã đứng sau là trùng thời gian.

Giai đoạn 8.3 kiểm tra BUY LIMIT: khớp trên nến cuối hợp lệ rồi chốt lời sau hạn, bỏ qua nến bắt đầu đúng hạn hoặc kéo dài qua hạn, giữ trạng thái chưa rõ khi thiếu nến trước khớp và không tính thắng khi chưa chứng minh được TP xảy ra sau khớp. Để kiểm tra nhanh cả 8.1–8.3, sau bước dựng và sao chép ở trên chỉ chạy `node --test "$b/tools/forex-replay-integration.test.mjs"` thay cho toàn bộ nhóm.

## Chấm điểm tín hiệu ngoại tuyến (10)

Tạo lại `report.json` theo mục 6.1 với bản dựng mới, dữ liệu cục bộ và thư mục đầu ra mới. Mở tệp trong phần MÔ PHỎNG để xem bảng nhóm điểm và lọc chi tiết. Báo cáo cũ vẫn đọc được nhưng không có điểm. Tỷ lệ thắng và R trung bình chỉ dùng các kết quả đã đóng; bỏ lỡ và chưa rõ được đếm riêng.

`learning.observations[].score` dùng thang điểm v1, chỉ tính từ bằng chứng tại thời điểm đề xuất: `null` khi không có trạng thái M15 hoặc phá vỡ H1/M15 (`UNAVAILABLE`); ngược lại là tổng /100:

- Điểm R/R ròng (`plannedNetR`) đã kiểm chứng: 0 nếu < 1; 20 nếu ≥ 1; 30 nếu ≥ 1,5; 40 nếu ≥ 2.
- Xu hướng H4/H1/M15: 15/15/10 điểm cho mỗi khung cùng hướng tín hiệu, ngược lại 0.
- Xác nhận phá vỡ: 10 điểm cho mỗi khung H1/M15 cùng hướng, 5 nếu `NONE`, 0 nếu khác; nếu là bẫy bị loại (`rejected`) thì cả hai khung đều 0.

Ba dải điểm: 0–49, 50–74, 75–100. Đây là thước đo ngoại tuyến mang tính mô tả, không phải xác suất thắng; chấm độc lập cho từng tín hiệu kể cả tín hiệu trùng thời gian và không thay đổi việc thực thi.

## Gắn nhãn model cho tín hiệu (11)

Bước 6.1 có thể nhận thêm một tệp JSONL nhãn làm tham số cuối: `node "$b/tools/forex-history.mjs" bars.jsonl signals.jsonl replay-new models.jsonl`. Mỗi dòng đúng dạng `{"symbol":"EURUSDc","cycle_id":"c1d14209-572d-45a2-a6cf-000000000001","model":"fixture/alpha"}`, có thể kèm `elapsedMs`, `inputTokens` và `outputTokens` là số nguyên không âm; hai trường token đi theo cặp. Cặp `symbol` + `cycle_id` (UUID) phải duy nhất. Chỉ gắn nhãn khi biết rõ nguồn model, không đưa khóa vào tệp. Tín hiệu không có nhãn vẫn được dùng cho lịch sử, không suy nhãn từ model hiện tại. Nhãn không chọn người thắng và không tự động thay đổi hành động nào.

`learning.comparison` trình bày từng model theo tín hiệu độc lập, tính cả trùng thời gian. R trung bình mẫu chung chỉ dùng cùng mã và chính xác cùng thời điểm UTC, mỗi model có đúng một tín hiệu với kết quả đã đóng. Không có mẫu chung thì không so trực tiếp. Thời gian và token tính trên các dòng có số đo, kể cả tín hiệu chưa đóng. Mỗi lần chạy chỉ nhận tối đa 100 model có nhãn khớp, dùng ID đúng như danh sách ViLao (tối đa 200 ký tự, kể cả `model:free` hoặc `provider/team/sub`). UUID không phân biệt hoa thường. Thời điểm có phần nhỏ hơn mili giây khác 0 bị loại (`unsupportedTimePrecision`), không làm tròn để ghép mẫu. Dòng trùng hoặc sai định dạng làm dừng nhập. Nhãn không khớp được đếm riêng. Mỗi model cần chu kỳ riêng cho cùng mã; không nhân bản tín hiệu để tạo mẫu chung.

`strategy.bySymbol[mã].scoreStudy` thử hai ngưỡng 50 và 75 điểm trên kỳ đầu theo cách chia và loại cửa sổ giao nhau ở mục 6.3. Tín hiệu không có điểm vẫn ở danh mục gốc nhưng không vượt ngưỡng nào. So với gốc, tổng R phải dương và tăng, R trung bình tăng và sụt giảm không tăng. Chọn tổng R cao nhất, hòa thì ưu tiên ngưỡng thấp. Giữ nguyên ngưỡng trên kỳ sau, cần 30 kết quả ở kỳ đầu, 15 ở kỳ sau cho mỗi phương án được so sánh và không thiếu nến hay đang chờ. Đây là kiểm tra giả thuyết, không huấn luyện lại model hoặc thay đổi Desk.

## Gia cố 11.1

Phần học loại **tất cả** tín hiệu có cùng mã và cùng thời điểm với một tín hiệu khác trước khi chia kỳ (`strategy.excludedTies` đếm số dòng loại). Bảng model vẫn giữ chúng. Nếu còn ít hơn hai ngày thì không tự chia kỳ. Khi tính chẩn đoán chiến lược cho nhiều mã cùng lúc, ưu tiên mã theo thứ tự ký tự. Quy tắc thứ tự tệp ở danh mục mô phỏng gốc không đổi.

Điểm và bộ lọc ngoại tuyến dùng cùng dung sai tuyệt đối 1e-10 R tại các ngưỡng 1, 1,5 và 2. Trình đọc đối chiếu điểm, thống kê model và kết luận học với dữ liệu trong báo cáo, không xác minh nguồn bên ngoài. Nếu tệp cũ bị từ chối, tạo lại từ dữ liệu ban đầu bằng phiên bản mới.

## Quy ước

Chỉ dùng nến mở từ thời điểm tín hiệu trở đi. MARKET vào giá mở nến đủ đầu tiên, loại nếu đã vượt SL/TP. LIMIT tính tại giá đề xuất, chỉ xét nến nằm trọn trong 60 phút kể từ tín hiệu; không mô phỏng hủy sớm. Trong nến khớp LIMIT, nếu không biết TP xảy ra trước hay sau khớp thì không ghi nhận TP trừ khi giá đóng xác nhận. Khi có thể chạm cả SL và TP, ưu tiên SL trừ khi giá mở đã xác định kết quả. Tính giá bất lợi khi mở nhảy qua SL, không thưởng thêm khi vượt TP gần nhất. Đến hạn thì thoát giá đóng. Nến thiếu làm loại kết quả và giữ chỗ đến hết khoảng có thể còn lệnh.

Mỗi kịch bản giữ tối đa một lệnh chờ hoặc vị thế trên tất cả mã. Tín hiệu đồng thời xét theo thứ tự tệp. Dùng một chuỗi giá tham chiếu và trừ một lần đệm spread/trượt giá cùng phí hai chiều quy đổi tuyến tính từ bằng chứng sizing. Không tính swap, thanh khoản, độ trễ thực, quản lý vị thế hay lãi kép. Một R là khoảng từ giá vào mô phỏng tới SL cộng chi phí. Drawdown đo trên tổng R của lệnh đã đóng, không phải phần trăm vốn hoặc drawdown trong lệnh.

`baseline` dùng tất cả tín hiệu đủ chứng cứ. `clearBreakout` loại phá vỡ giả cùng hướng, quét hai biên và mẫu không rõ. `aligned` xét riêng ba khung cùng hướng. `thresholds` kết hợp `clearBreakout` với R/R ròng tại thời điểm đề xuất ≥ 1, 1,5 hoặc 2. Thống kê nhóm trong `baseline` không phải các danh mục độc lập. Ngưỡng chỉ là giả thuyết: kiểm chứng trên giai đoạn khác trước khi quyết định. Không coi số 0 khi không có mẫu là hiệu quả giao dịch.
