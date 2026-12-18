"""共用：讀寫每張圖旁邊的標註 JSON、載入 YOLOX 模型。

標註 JSON（與圖片同名，副檔名 .json）格式：
{
  "w": 1280, "h": 720,
  "boxes": [{"cls": "police_car", "box": [x, y, w, h], "src": "human|teacher|owl|app|heuristic", "score": 0.9}],
  "reviewed": false,          # 人工確認過才會是 true；build_coco.py 預設只用 reviewed 的新類別標註
  "meta": {...}               # App 擷取時的 GPS、測速點距離等；外部資料的授權與作者
}
座標一律為原圖像素。
"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
from classes import COCO, NAMES  # noqa: E402,F401

IMG_EXT = ('.jpg', '.jpeg', '.png', '.webp')


def iter_images(root):
    for d, _, files in os.walk(root):
        for f in sorted(files):
            if f.lower().endswith(IMG_EXT):
                yield os.path.join(d, f)


def label_path(img):
    return os.path.splitext(img)[0] + '.json'


def read_label(img):
    p = label_path(img)
    if os.path.exists(p):
        with open(p, encoding='utf-8') as f:
            return json.load(f)
    return None


def write_label(img, data):
    p = label_path(img)
    tmp = p + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(data, f, ensure_ascii=False, indent=1)
    os.replace(tmp, p)


def iou(a, b):
    x1, y1 = max(a[0], b[0]), max(a[1], b[1])
    x2, y2 = min(a[0] + a[2], b[0] + b[2]), min(a[1] + a[3], b[1] + b[3])
    i = max(0, x2 - x1) * max(0, y2 - y1)
    return i / (a[2] * a[3] + b[2] * b[3] - i + 1e-9)


def load_yolox(name, ckpt, num_classes=80, exp_file=None, device='cpu'):
    """name: yolox_s / yolox_x ...（官方 exp），或給 exp_file。回傳 (model, exp)。"""
    import torch
    from yolox.exp import get_exp
    exp = get_exp(exp_file, None if exp_file else name)
    exp.num_classes = num_classes
    model = exp.get_model().eval()
    sd = torch.load(ckpt, map_location='cpu', weights_only=False)
    model.load_state_dict(sd.get('model', sd))
    return model.to(device), exp


def yolox_predict(model, img_bgr, size, conf=0.3, nms=0.45, device='cpu'):
    """回傳 [(cls_id, score, [x, y, w, h])]，座標為原圖像素。"""
    import torch
    from yolox.data.data_augment import ValTransform
    from yolox.utils import postprocess
    num_classes = model.head.num_classes
    r = min(size / img_bgr.shape[0], size / img_bgr.shape[1])
    x, _ = ValTransform(legacy=False)(img_bgr, None, (size, size))
    x = torch.from_numpy(x).unsqueeze(0).float().to(device)
    with torch.no_grad():
        out = postprocess(model(x), num_classes, conf, nms, class_agnostic=False)[0]
    res = []
    if out is None:
        return res
    for x1, y1, x2, y2, obj, cls_conf, c in out.cpu().numpy().tolist():
        x1, y1, x2, y2 = x1 / r, y1 / r, x2 / r, y2 / r
        res.append((int(c), float(obj * cls_conf), [x1, y1, x2 - x1, y2 - y1]))
    return res
