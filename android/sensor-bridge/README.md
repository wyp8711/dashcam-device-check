# 行車感測器傳送（Android）

把 Android 手機的 GPS 與加速度送給筆電上的行車記錄器網頁（`/app/`）。純 Java、沒有第三方套件（不含 Google Play 服務），可閉源商用。

## 連線方式
| 方式 | 筆電端 | 說明 |
|---|---|---|
| 藍牙 SPP | 「連接 USB GPS／藍牙手機」（Web Serial） | 先在 Windows 配對手機。標準 SPP UUID `00001101-0000-1000-8000-00805F9B34FB`。 |
| 區域網路 wss | 「連接手機（區域網路）」 | 預設埠 8766，手機自簽憑證，第一次要在筆電瀏覽器開 `https://手機IP:8766/?k=配對碼` 信任。 |
| 區域網路 ws | 同上（自動輪流試） | 埠 8767。新版 Chrome 的 Local Network Access 允許 HTTPS 網頁經使用者同意連私有 IP 的 ws://。 |

連線需帶配對碼（`?k=`），避免同網路其他人讀到位置。

## 資料格式（每行一句 NMEA，CRLF 結尾）
- `$GPGGA`：HDOP 欄位放「Android 水平精度（公尺）÷ 5」，筆電端 HDOP × 5 還原精度。
- `$GPRMC`：位置、速度（節）、方位；沒定位時每秒送狀態 V。
- `$PDCAC,時間ms,ax,ay,az,峰值g,樣本數*CS`：每 0.1 秒一句。ax/ay/az 為這段期間平均線性加速度（m/s²，手機座標、已扣重力）；峰值 g 為這段期間最大值，撞擊偵測用。

## 編譯
需要 JDK 17 以上與 Android SDK（platform 35、build-tools 35）。
```
echo "sdk.dir=/path/to/android-sdk" > local.properties
./gradlew assembleRelease
```
簽章：放一個 `keystore.properties`（`storeFile`、`storePassword`、`keyAlias`、`keyPassword`），或設定環境變數 `SB_KEYSTORE` 等；都沒有時用 debug 金鑰。金鑰檔不要提交進 repo（已在 .gitignore）。
