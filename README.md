# 智慧行車記錄器（網頁版）

- `/`：裝置能力檢測頁 — https://wyp8711.github.io/dashcam-device-check/
- `/app/`：離線行車記錄器 MVP（PWA）— https://wyp8711.github.io/dashcam-device-check/app/

## MVP 功能
- 鏡頭以事故畫質持續擷取，WebCodecs 同時編碼兩路：日常（預設寬 320、15fps）與高畫質（預設裝置上限，最高 1080p60）。
- 高畫質路平常放在記憶體環形緩衝，事故觸發（手動或加速度超過門檻）時從事發前 10 秒開始存檔，直到手動停止或事故配額用完。
- 日常／事故分開配額；日常滿了循環刪除最舊檔。支援 `showDirectoryPicker` 的瀏覽器可選單一資料夾當記錄區，其他用 OPFS。
- 測速照相點：`.github/workflows/speedcams.yml` 每天把警政署「測速執法設置點」（data.gov.tw/dataset/7320）轉成 `app/data/speedcams.json`；App 有網路時更新、離線沿用快取。依 GPS 位置與行進方向提醒（語音或提示音）。
- Service Worker 快取整個 App，首次載入後可離線使用；Wake Lock 保持螢幕常亮。

## 第三方程式
- `app/js/vendor/mp4-muxer.mjs`：mp4-muxer 5.2.2，MIT License，© 2023 Vanilagy。
