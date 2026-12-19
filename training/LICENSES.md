# 訓練用資料、權重與工具的授權（2026-12-18 查證）

YP 之後要閉源收費，所以每一項都要能商用、不能是 AGPL／GPL 這類會要求公開原始碼的授權，也不能是標示「非商業（NC）」的資料。

## 可以用

| 項目 | 用途 | 授權 | 查證來源 |
|---|---|---|---|
| YOLOX 程式碼與 COCO 預訓練權重（Megvii） | 模型架構、訓練程式、起始權重、老師模型 | Apache-2.0 | https://github.com/Megvii-BaseDetection/YOLOX/blob/main/LICENSE |
| PyTorch | 訓練框架 | BSD-3-Clause | https://github.com/pytorch/pytorch/blob/main/LICENSE |
| ONNX Runtime（含 Web） | 匯出驗證、App 推論 | MIT | https://github.com/microsoft/onnxruntime/blob/main/LICENSE |
| OWLv2（google/owlv2-base-patch16-ensemble） | 預標註候選框（不進到 App） | Apache-2.0 | https://huggingface.co/google/owlv2-base-patch16 |
| CVAT（若不用本專案的 /label/ 頁） | 標註工具 | MIT | https://github.com/cvat-ai/cvat/blob/develop/LICENSE |
| Label Studio（同上，二選一） | 標註工具 | Apache-2.0 | https://github.com/HumanSignal/label-studio/blob/develop/LICENSE |
| 警政署「測速執法設置點」 | 找出靠近測速相機的畫面、協同判斷（只用座標，不是訓練圖片） | 政府資料開放平臺的資料一般採「政府資料開放授權條款第 1 版」（可商用，需標示出處）；本次查證時資料集頁面回 404，這一筆的授權欄位未能再次確認 | https://data.gov.tw/dataset/7320 |
| YP 自己用 App 拍的畫面 | 主要訓練資料 | YP 自有 | — |

## 有條件可用（逐張記錄出處）

| 項目 | 用途 | 授權與條件 | 查證來源 |
|---|---|---|---|
| Open Images V7「Police car」圖片 | 警車的一般外觀特徵（多為歐美警車） | 標註 CC BY 4.0；圖片「列為」CC BY 2.0，但 Google 聲明不保證每張圖授權正確 → `fetch_openimages.py` 只收 CC BY 2.0，並把作者／網址寫進 ATTRIBUTION.csv | https://github.com/openimages/dataset/blob/main/READMEV2.md |
| COCO 2017 圖片（只取商用可用的授權） | 複習舊類別，避免遺忘 | 標註 CC BY 4.0；圖片依 Flickr 條款與每張圖的授權 → `fetch_coco_subset.py` 排除 NonCommercial、NoDerivs | https://huggingface.co/datasets/shunk031/MSCOCO/raw/main/README.md（引述 COCO 官網 Terms of Use） |
| Mapillary 街景（選用） | 用測速點座標找拍到測速相機的照片 | 影像 CC BY-SA 4.0；使用條款第 12 條允許用於「產品、服務、演算法的訓練與開發」等商業用途，需標示出處、不可還原模糊處理、需註冊 client token | https://help.mapillary.com/hc/en-us/articles/115001770409-CC-BY-SA-license-for-open-data 、https://mapillary.com/legal |

## 不要用

| 項目 | 原因 | 查證來源 |
|---|---|---|
| Ultralytics YOLO（YOLOv8／11／26）程式與權重 | AGPL-3.0，自訓模型也受約束；閉源需另購授權 | 見專案模型評估文件 |
| BDD100K | 商業使用權僅限 BDD／BAIR 會員，其他人需另洽 UC Berkeley 授權 | https://huggingface.co/datasets/dgural/bdd100k/blob/main/README.md |
| Mapillary Vistas、Mapillary Traffic Sign Dataset | CC BY-NC-SA（非商業） | https://mapillary.com/legal（條款提到部分資料集為 CC BY-NC-SA） |
| Google 街景 | 服務條款禁止下載影像做其他用途（推論，未逐條查證） | — |

## 推論與風險（未經法律確認）

- 「用 CC BY／CC BY-SA 圖片訓練出的模型權重，是否算圖片的改作」目前沒有定論。保守做法：正式版以 YP 自拍資料為主，外部資料只用於預訓練或可以拿掉重訓。
- YOLOX 官方 COCO 權重本身是用完整 COCO（含 NC 授權圖片）訓練的；這是所有用 COCO 預訓練權重的商用產品共同的灰色地帶。
- 正式收費前建議請律師看一次這份清單。
