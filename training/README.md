# 訓練「測速照相」與「警車」辨識（YOLOX-S 台灣行車版）

目標：在電腦版目前用的 YOLOX-S 640（ONNX Runtime WebGPU）上，加入兩個類別：

- `speed_camera`：固定式測速照相的相機箱（桿上或路側）
- `police_car`：台灣警車（藍白塗裝、車頂警示燈；國道紅白「紅斑馬」也算）

同時保留原本的行人、汽車、機車、公車、貨車、紅綠燈等 80 個 COCO 類別。新模型匯出成 ONNX 後，在 App 的「設定 → AI 辨識 → 自訓模型」匯入即可，不用改程式、不用重新部署。

所有資料、權重與工具的授權見 [LICENSES.md](LICENSES.md)（全部可商用，沒有 AGPL／NC）。

---

## 整體流程

```
① App 開「行車時蒐集」開車 ─┐
② （選用）外部資料          ├→ ③ 電腦預標註 → ④ /label/ 頁人工確認 → ⑤ 建資料集 → ⑥ 筆電 GPU 訓練
                             ┘                                                         ↓
⑨ 用新模型繼續開車蒐集（模型看到的、漏掉的都會存下來）← ⑧ 匯入 App ← ⑦ 匯出 ONNX、評估
```

每一輪（⑨→③）都會讓模型更準。第一輪建議目標：

| 類別 | 第一輪最少 | 理想 |
|---|---|---|
| 測速照相 | 經過 50 個不同的測速點（約 1,500 張畫面） | 200 個以上，含白天／夜間／雨天 |
| 警車 | 100 台不同的警車（約 300 張） | 500 張以上，含停放、行駛、夜間閃燈 |

> 這些數字是推論（一般物件偵測微調的經驗值），不是查證過的門檻；實際以 ⑦ 的評估結果為準。

---

## 0. 安裝訓練環境（筆電，一次就好）

需要：Windows 筆電（NVIDIA RTX 50 系列）、[Python 3.11–3.13](https://www.python.org/downloads/)（安裝時勾 *Add python.exe to PATH*）、[Git](https://git-scm.com/download/win)、最新 NVIDIA 驅動程式。

```powershell
git clone https://github.com/wyp8711/dashcam-device-check.git C:\dashcam
cd C:\dashcam\training
powershell -ExecutionPolicy Bypass -File setup_windows.ps1
```

最後一步會印出「CUDA 可用：True」和顯示卡名稱。如果是 False：

- RTX 50 系列（Blackwell）需要 PyTorch 2.7 以上、CUDA 12.8 以上的版本（[PyTorch 論壇說明](https://discuss.pytorch.org/t/rtx-5050-sm-120-support-timeline-when-in-stable-pytorch/224288/8)）。直接 `pip install torch` 裝到的是 CPU 版。
- 到 <https://pytorch.org/get-started/locally/> 選 Windows／Pip／最新的 CUDA，把指令貼到 `.venv\Scripts\python.exe -m pip install ...` 重裝。

之後每次開新的 PowerShell：

```powershell
cd C:\dashcam\training
.\.venv\Scripts\Activate.ps1
```

---

## 1. 用 App 蒐集資料（最重要）

1. 筆電 Chrome 開 App：<https://wyp8711.github.io/dashcam-device-check/app/>
2. 設定 → 記錄區與容量 → 記錄位置選「選擇資料夾」，指到例如 `C:\dashcam\training\data\app`（這樣畫面直接存進資料夾，不用再匯出）。
3. 設定 → 蒐集訓練資料 → 勾「行車時蒐集」，配額先設 5 GB。
4. 照平常開車。App 會自動存：
   - **接近資料庫測速點**（前方 15–250 公尺）：每 0.5 秒一張 ← 測速照相的主要來源
   - **模型看到測速照相或警車**（匯入自訓模型後）：每秒一張 ← 找誤判、補漏
   - **每 30 秒一張一般畫面** ← 負樣本，降低誤報
5. 看到警車時按畫面上的「標記警車」或鍵盤 **P**：存下前 3 秒與之後 2 秒。**請由乘客按，或停車時再按，駕駛不要操作筆電。**

### 拍攝建議（具體步驟）

- **鏡頭位置**：C270 固定在擋風玻璃中間偏上，畫面左右都要看得到路邊（測速相機多在右側路邊或中央分隔島的桿上）。避免拍到太多儀表板。
- **路線**：打開 App 的測速點資料（設定裡會顯示筆數），挑一條沿途有 10 個以上測速點的路線，例如常走的省道或市區主要道路，來回各開一次（兩個方向的畫面都有）。
- **多樣性**：同一條路白天、晚上、雨天各一次；不同縣市的相機箱外型不一樣，盡量跨縣市。
- **警車**：分局、派出所附近停放的警車最好拍（停車時用手機或 App 拍都可以；手機照片直接放進 `data/phone_police/` 一樣能標註）。
- **事後**：一段行車結束後，設定裡的蒐集張數會顯示在狀態列；檔案在你選的資料夾的 `dataset/` 子資料夾。

> 如果記錄位置是「瀏覽器內部儲存」，到「影片 → 訓練資料 → 全部匯出到資料夾」匯出到 `training\data\app`。

---

## 2. （選用）外部資料

```powershell
# Open Images 的警車照片（多為歐美警車，約 800 張，CC BY 2.0，逐張記錄作者）
python tools\fetch_openimages.py --out data\openimages_police

# COCO 中授權可商用、含車輛的照片（複習舊類別，避免模型忘記汽車、行人）
python tools\fetch_coco_subset.py --out data\coco_driving --max 4000

# Mapillary 街景：用測速點座標找拍到測速相機的照片（需要免費的 MAPILLARY_TOKEN，見 LICENSES.md 的條件）
$env:MAPILLARY_TOKEN = '你的 token'
python tools\fetch_mapillary.py --cams ..\app\data\speedcams.json --out data\mapillary_speedcam --per-cam 3
```

---

## 3. 電腦預標註

```powershell
# 自拍資料：老師模型補 COCO 類別 + OWLv2 產生測速照相／警車的候選框（第一次會下載約 600MB 的 OWLv2 權重）
python tools\prelabel.py data\app --ckpt weights\yolox_x.pth --owl
python tools\prelabel.py data\mapillary_speedcam --ckpt weights\yolox_x.pth --owl
# Open Images：已知每張都有警車，把最大的車當警車候選
python tools\prelabel.py data\openimages_police --ckpt weights\yolox_x.pth --owl --police-heuristic
```

COCO 子集本身就有人工標註，不用預標。

---

## 4. 人工確認（標註）

1. Chrome 開 <https://wyp8711.github.io/dashcam-device-check/label/>，按「開啟資料夾」選 `training\data`（會包含所有子資料夾），允許讀寫。
2. 篩選先選「未確認且有候選框」或「接近測速點的畫面」。
3. 每張圖：
   - 虛線框是電腦的候選。對的話按 **A**（全部接受）或點框後按 **1**／**2**；錯的點框後按 **Del**。
   - 漏掉的：右上選類別（1 測速照相、2 警車），在圖上拖曳畫框。**只框相機箱本體，不框整根桿子；看不到相機箱的空桿不要框。**
   - 按 **Enter** 確認並到下一張。確認＝這張圖裡所有測速照相與警車都框好了，沒有就是沒有。
4. 行人、汽車等其他類別由老師模型自動標，不用改。

速度參考（推論）：有候選框時每張約 2–4 秒，1,500 張約 1–1.5 小時。

---

## 5. 建立訓練集

```powershell
python tools\build_coco.py data\app data\openimages_police data\coco_driving data\mapillary_speedcam --out work\coco_tw
```

只有確認過的新類別標註會被採用。App 擷取的畫面依「行車段落」分驗證集（同一次錄影的相鄰畫面不會同時出現在訓練與驗證，避免分數虛高）。輸出會列出每個類別的框數。

---

## 6. 訓練

```powershell
python tools\train.py --init work\yolox_s_82init.pth --batch 16 --out work\run1
```

- 預設 60 輪，每 5 輪用驗證集算一次各類別 AP，最好的存成 `work\run1\best_ckpt.pth`，紀錄在 `train_log.txt`。
- 中斷了可接續：`python tools\train.py --resume work\run1\latest_ckpt.pth --batch 16 --out work\run1`
- 顯示卡記憶體不足（CUDA out of memory）就把 `--batch` 改 8。
- 時間（推論，未在 YP 筆電實測）：5,000 張、60 輪，RTX 50 筆電約 1–3 小時。雲端 4 核 CPU 跑 224 張 30 輪約 35 分鐘（實測）。
- 筆電訓練時請接電源、放在通風處。

---

## 7. 匯出與評估

```powershell
python tools\export_onnx.py --ckpt work\run1\best_ckpt.pth --out work\yolox_s_tw.onnx
python tools\evaluate.py --onnx work\yolox_s_tw.onnx --coco work\coco_tw
python tools\evaluate.py --onnx work\yolox_s_tw.onnx --drive data\app   # 行車實用指標
```

`export_onnx.py` 會輸出 `yolox_s_tw.onnx` 和同名的 `yolox_s_tw.json`（類別名稱、輸入尺寸），兩個都要。

怎麼看結果：

| 指標 | 意義 | 上路前建議（推論） |
|---|---|---|
| speed_camera AP50 | 單張畫面框得準不準 | ≥ 0.6 |
| 測速點經過偵測率 | 經過一個測速點時，至少 2 張畫面有抓到 | ≥ 85% |
| police_car AP50 | 同上 | ≥ 0.7 |
| 單張誤報率 | 沒有測速點的畫面被誤判 | ≤ 0.5%（App 要連續 3 次命中才提醒，會再壓低） |

注意：訓練用的老師模型標註（汽車、行人）本身有誤差，所以舊類別的 AP 只能相對比較。

雲端 v0 的實測（224 張 Open Images 警車、只訓 30 輪、沒有 COCO 複習資料）：警車 AP50 0.94，但行人 AP50 從原模型的 0.90 掉到 0.80，表示**沒有複習資料會遺忘舊類別**。正式訓練請一定加入 `data\coco_driving`（第 2 步）。

---

## 8. 匯入 App

App → 設定 → AI 辨識 → 自訓模型 → 同時選 `yolox_s_tw.onnx` 與 `yolox_s_tw.json`。下次開始錄影時生效，狀態列會顯示模型名稱。模型存在瀏覽器內部，離線可用；要換回內建模型按「移除自訓模型」。

匯入後 App 的行為：

- 畫面會框出「測速照相」（紅）與「警車」（紫）。
- **測速照相以 GPS 資料庫為主**：資料庫提醒照舊；畫面也連續看到時，HUD 顯示「已目視確認」，不重複講。資料庫沒有、畫面卻連續看到時，提醒「前方疑似測速照相」並記下位置（路邊有不少備用空桿，所以只說「疑似」）。
- **警車**：連續看到（約 0.3 秒內 3 次）才提醒「注意，附近有警車」，90 秒內不重複。
- 可在設定關掉「實拍辨識提醒」，只留畫面框。

---

## 檔案說明

| 檔案 | 用途 |
|---|---|
| `classes.py` | 類別定義（COCO 80 類 + `speed_camera` + `police_car`）與標註準則 |
| `tw_exp.py` | YOLOX 訓練設定（輸入 640、微調學習率、資料增強） |
| `setup_windows.ps1` | 建立訓練環境 |
| `tools/expand_head.py` | 把 80 類權重擴成 82 類，舊類別權重原封不動 |
| `tools/fetch_*.py` | 下載外部資料並記錄授權與作者 |
| `tools/prelabel.py` | 老師模型 + OWLv2 預標註 |
| `tools/build_coco.py` | 整理成 COCO 格式的訓練／驗證集 |
| `tools/train.py` | 訓練（GPU 自動混合精度；也能用 CPU） |
| `tools/export_onnx.py` | 匯出 App 用的 ONNX + 類別說明 JSON |
| `tools/evaluate.py` | 用和 App 相同的前處理評估 |
| `../label/index.html` | 標註確認網頁 |

標註檔格式（每張圖旁邊的同名 `.json`）見 `tools/common.py` 開頭的說明。
