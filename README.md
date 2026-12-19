# 智慧行車記錄器（網頁版）

- `/`：裝置能力檢測頁 — https://wyp8711.github.io/dashcam-device-check/
- `/app/`：離線行車記錄器 MVP（PWA）— https://wyp8711.github.io/dashcam-device-check/app/
- `/label/`：訓練資料標註頁（確認測速照相／警車的框，資料留在本機）— https://wyp8711.github.io/dashcam-device-check/label/
- `/training/`：自訓 YOLOX-S（COCO 80 類 + 測速照相 + 警車）的資料蒐集、標註、訓練、匯出流程，見 [training/README.md](training/README.md)

## MVP 功能
- 鏡頭以事故畫質持續擷取，WebCodecs 同時編碼兩路：日常（預設寬 320、15fps）與高畫質（預設裝置上限，最高 1080p60）。
- 高畫質路平常放在記憶體環形緩衝，事故觸發（手動或加速度超過門檻）時從事發前 10 秒開始存檔，直到手動停止或事故配額用完。
- 日常／事故分開配額；日常滿了循環刪除最舊檔。支援 `showDirectoryPicker` 的瀏覽器可選單一資料夾當記錄區，其他用 OPFS。
- 測速照相點：`.github/workflows/speedcams.yml` 每天把警政署「測速執法設置點」（data.gov.tw/dataset/7320）轉成 `app/data/speedcams.json`；App 有網路時更新、離線沿用快取。依 GPS 位置與行進方向提醒（語音或提示音）。
- Service Worker 快取整個 App，首次載入後可離線使用；Wake Lock 保持螢幕常亮。
- AI 物件辨識（`app/js/detect.js`）：iPhone 用 MediaPipe EfficientDet-Lite0（GPU），Android 用 YOLOX-Nano（ONNX Runtime WASM 多執行緒，跑在 Worker），電腦用 YOLOX-S 640（ONNX Runtime WebGPU，沒有 WebGPU 時退回 YOLOX-Nano）。辨識頻率依裝置預設（iPhone 5、Android 2、電腦 10 次/秒），接近測速點時提高，推論變慢時自動降低。模型與執行檔放在 `app/ai/`，第一次使用時快取。內建模型只認得 COCO 的行人、車輛、紅綠燈等類別；設定裡可匯入自訓模型（`training/` 匯出的 .onnx + .json）加入測速照相與警車。
- 實拍辨識與 GPS 測速點協同（`app/js/fusion.js`）：測速照相以資料庫為主，畫面連續看到時標「已目視確認」，資料庫沒有時提醒「疑似測速照相」；警車連續看到才提醒。
- USB GPS（`app/js/serial-gps.js`）：筆電沒有 GPS 時，用 Web Serial 讀 USB GPS 接收器的 NMEA（電腦版 Chrome／Edge）。
- 行車中蒐集訓練資料（`app/js/collect.js`）：接近測速點、模型看到新類別、手動標記警車（P 鍵）、每 30 秒一般畫面，以原始畫質存 JPEG＋標註 JSON 到記錄區的 `dataset/`。

## 第三方程式
- `app/js/vendor/mp4-muxer.mjs`：mp4-muxer 5.2.2，MIT License，© 2023 Vanilagy。
- `app/ai/ort/`：ONNX Runtime Web 1.31.1，MIT License，© Microsoft Corporation。
- `app/ai/mediapipe/`：MediaPipe Tasks Vision 1.5.0，Apache License 2.0（見該資料夾 LICENSE），© Google LLC。
- `app/ai/models/yolox_nano.onnx`、`yolox_s.onnx`：YOLOX（Megvii-BaseDetection/YOLOX 官方 ONNX），Apache License 2.0。
- `app/ai/models/effdet0_fp16.tflite`：MediaPipe EfficientDet-Lite0，Apache License 2.0（litert-community 模型卡）。
- 以上模型皆以 COCO 資料集訓練。

注意：`models/` 比較頁內含 AGPL-3.0 的 YOLO26n／YOLO11n 權重與 Ultralytics 範例圖，只供測試，閉源版本不可包含。
