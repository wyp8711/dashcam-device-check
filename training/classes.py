"""類別定義：COCO 80 類（沿用 YOLOX 預訓練權重的順序）＋台灣行車專用的新類別。

新類別一律接在 80 之後，這樣舊的 80 類分類權重可以原封不動搬過來（見 tools/expand_head.py），
App 端也只要讀 meta JSON 的 names 就能顯示。
"""
import os
import sys

# setup_windows.ps1 會把 YOLOX 原始碼放在 third_party/YOLOX；有的話讓 import yolox 找得到
_YOLOX = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'third_party', 'YOLOX')
if os.path.isdir(_YOLOX) and _YOLOX not in sys.path:
    sys.path.insert(0, _YOLOX)

COCO = [
    'person', 'bicycle', 'car', 'motorcycle', 'airplane', 'bus', 'train', 'truck', 'boat', 'traffic light',
    'fire hydrant', 'stop sign', 'parking meter', 'bench', 'bird', 'cat', 'dog', 'horse', 'sheep', 'cow',
    'elephant', 'bear', 'zebra', 'giraffe', 'backpack', 'umbrella', 'handbag', 'tie', 'suitcase', 'frisbee',
    'skis', 'snowboard', 'sports ball', 'kite', 'baseball bat', 'baseball glove', 'skateboard', 'surfboard',
    'tennis racket', 'bottle', 'wine glass', 'cup', 'fork', 'knife', 'spoon', 'bowl', 'banana', 'apple',
    'sandwich', 'orange', 'broccoli', 'carrot', 'hot dog', 'pizza', 'donut', 'cake', 'chair', 'couch',
    'potted plant', 'bed', 'dining table', 'toilet', 'tv', 'laptop', 'mouse', 'remote', 'keyboard',
    'cell phone', 'microwave', 'oven', 'toaster', 'sink', 'refrigerator', 'book', 'clock', 'vase', 'scissors',
    'teddy bear', 'hair drier', 'toothbrush',
]

# 新類別：名稱（程式用）→ 說明（標註時看）
NEW = {
    'speed_camera': '固定式測速照相：桿上或路側的相機箱（含雷達/雷射測速、區間測速、闖紅燈照相桿上的相機箱）。'
                    '只框相機箱本體，不框整根桿子；看不到相機箱的空桿不要標。',
    'police_car': '台灣警車：藍白塗裝（車頭藍、車身白、車尾藍）、車門有警徽與單位名稱、車頂警示燈；'
                  '國道公路警察的紅白「紅斑馬」也算。框整台車。',
}

NAMES = COCO + list(NEW)
NUM_CLASSES = len(NAMES)  # 82
CLASS_ID = {n: i for i, n in enumerate(NAMES)}

# 和行車有關、在建資料集時要保留的 COCO 類別（其他類別的偽標註會被丟掉，以免浪費訓練）
DRIVING = ['person', 'bicycle', 'car', 'motorcycle', 'bus', 'truck', 'traffic light', 'stop sign']

# App 顯示用的中文名稱
ZH = {
    'person': '行人', 'bicycle': '自行車', 'car': '汽車', 'motorcycle': '機車', 'bus': '公車', 'truck': '貨車',
    'traffic light': '紅綠燈', 'stop sign': '停車標誌', 'speed_camera': '測速照相', 'police_car': '警車',
}
