"""用匯出的 ONNX（和 App 相同的前處理與解碼）評估準確度。

輸出兩種數字：
1) 一般偵測指標：每個類別的 AP50 / AP50:95（pycocotools），資料是 build_coco.py 產生的 val.json。
2) 行車實用指標（只對 App 擷取的資料有意義）：
   - 測速照相「每次經過」的偵測率：同一個測速點（meta.cam.id）的一串接近畫面裡，至少有 K 張偵測到就算抓到。
     這比單張圖片的召回率更貼近實際：只要在接近時任一時刻提醒就夠了。
   - 誤報：沒有測速點也沒有人工標註的畫面裡，被判成測速照相／警車的比例，並換算成每小時次數
     （以 App 預設每秒辨識 10 次、連續 3 次才提醒來估算）。

用法：
  python tools/evaluate.py --onnx work/yolox_s_tw.onnx --coco work/coco_tw
  python tools/evaluate.py --onnx work/yolox_s_tw.onnx --drive data/app/20261220-0900   # 整段行車資料
"""
import argparse
import json
import os
import sys
from collections import defaultdict

import cv2
import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import NAMES, iter_images, read_label, iou  # noqa: E402


class OnnxYolox:
    def __init__(self, path, size=None):
        import onnxruntime as ort
        prov = [p for p in ('CUDAExecutionProvider', 'CPUExecutionProvider') if p in ort.get_available_providers()]
        self.s = ort.InferenceSession(path, providers=prov)
        meta = os.path.splitext(path)[0] + '.json'
        self.meta = json.load(open(meta, encoding='utf-8')) if os.path.exists(meta) else {'names': NAMES[:80], 'size': 640}
        self.names = self.meta['names']
        self.S = size or self.meta.get('size', 640)

    def __call__(self, img, thr=0.25, nms=0.45):
        S, h, w = self.S, img.shape[0], img.shape[1]
        r = min(S / w, S / h)
        nw, nh = round(w * r), round(h * r)
        px, py = (S - nw) // 2, (S - nh) // 2  # 和 App 一樣置中補灰邊
        canvas = np.full((S, S, 3), 114, np.uint8)
        canvas[py:py + nh, px:px + nw] = cv2.resize(img, (nw, nh), interpolation=cv2.INTER_LINEAR)
        x = canvas.transpose(2, 0, 1)[None].astype(np.float32)
        o = self.s.run(None, {self.s.get_inputs()[0].name: x})[0][0]
        grids, strides = [], []
        for st in (8, 16, 32):
            g = S // st
            yv, xv = np.meshgrid(np.arange(g), np.arange(g), indexing='ij')
            grids.append(np.stack([xv, yv], -1).reshape(-1, 2))
            strides.append(np.full((g * g, 1), st))
        grids, strides = np.concatenate(grids), np.concatenate(strides)
        cxcy = (o[:, :2] + grids) * strides
        wh = np.exp(o[:, 2:4]) * strides
        cls = o[:, 5:]
        c = cls.argmax(1)
        score = o[:, 4] * cls[np.arange(len(c)), c]
        k = score >= thr
        boxes = np.concatenate([cxcy - wh / 2, wh], 1)[k]
        boxes[:, 0] = (boxes[:, 0] - px) / r
        boxes[:, 1] = (boxes[:, 1] - py) / r
        boxes[:, 2:] /= r
        res = sorted(zip(c[k].tolist(), score[k].tolist(), boxes.tolist()), key=lambda t: -t[1])
        keep = []
        for d in res:
            if not any(e[0] == d[0] and iou(e[2], d[2]) > nms for e in keep):
                keep.append(d)
        return [(self.names[c], s, b) for c, s, b in keep[:100]]


def coco_eval(model, coco_dir):
    from pycocotools.coco import COCO
    from pycocotools.cocoeval import COCOeval
    gt = COCO(os.path.join(coco_dir, 'annotations', 'val.json'))
    name2id = {c['name']: c['id'] for c in gt.loadCats(gt.getCatIds())}
    dets = []
    for iid in gt.getImgIds():
        info = gt.loadImgs(iid)[0]
        img = cv2.imread(os.path.join(coco_dir, 'images', info['file_name']))
        for n, s, b in model(img, thr=0.01):
            if n in name2id:
                dets.append({'image_id': iid, 'category_id': name2id[n], 'bbox': b, 'score': s})
    if not dets:
        print('沒有任何偵測結果')
        return
    import contextlib
    import io
    with contextlib.redirect_stdout(io.StringIO()):
        dt = gt.loadRes(dets)
    present = sorted({a['category_id'] for a in gt.dataset['annotations']})
    print(f"{'類別':<16}{'框數':>6}{'AP50':>8}{'AP50:95':>9}")
    for cid in present:
        e = COCOeval(gt, dt, 'bbox')
        e.params.catIds = [cid]
        with contextlib.redirect_stdout(io.StringIO()):
            e.evaluate(); e.accumulate(); e.summarize()
        n = len(gt.getAnnIds(catIds=[cid]))
        print(f"{gt.loadCats(cid)[0]['name']:<16}{n:>6}{e.stats[1]:>8.3f}{e.stats[0]:>9.3f}")


def drive_eval(model, dirs, thr, k_hits, hz=10, confirm=3):
    passes = defaultdict(lambda: [0, 0])  # cam id → [偵測到的張數, 總張數]
    neg = {'speed_camera': 0, 'police_car': 0}
    n_neg = 0
    for root in dirs:
        for img in iter_images(root):
            lab = read_label(img) or {}
            meta = lab.get('meta') or {}
            dets = model(cv2.imread(img), thr=thr)
            got = {n for n, s, b in dets}
            cam = meta.get('cam')
            human = {b['cls'] for b in lab.get('boxes', []) if b.get('src') == 'human' or lab.get('reviewed')}
            if cam and meta.get('reason') == 'speedcam':
                p = passes[cam['id']]
                p[1] += 1
                p[0] += 'speed_camera' in got
            elif lab.get('reviewed') or not cam:
                n_neg += 1
                for c in neg:
                    if c in got and c not in human:
                        neg[c] += 1
    if passes:
        hit = sum(1 for d, t in passes.values() if d >= k_hits)
        print(f'測速點經過 {len(passes)} 次，至少 {k_hits} 張偵測到的有 {hit} 次（{hit / len(passes):.0%}）')
    if n_neg:
        for c, v in neg.items():
            rate = v / n_neg
            # 粗估：每張誤判是獨立事件時，連續 confirm 次都誤判才會提醒（實際上相鄰畫面高度相關，會比這個高）
            per_hour = hz * 3600 * rate ** confirm
            print(f'{c} 單張誤報率 {rate:.2%}（{v}/{n_neg}），粗估每小時誤提醒 ≤ {per_hour:.1f} 次（假設各畫面獨立，偏樂觀）')


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--onnx', required=True)
    ap.add_argument('--coco', help='build_coco.py 的輸出資料夾')
    ap.add_argument('--drive', nargs='*', default=[], help='App 擷取的行車資料夾')
    ap.add_argument('--thr', type=float, default=0.5, help='行車指標用的門檻（App 預設 0.5）')
    ap.add_argument('--k', type=int, default=2)
    a = ap.parse_args()
    m = OnnxYolox(a.onnx)
    if a.coco:
        coco_eval(m, a.coco)
    if a.drive:
        drive_eval(m, a.drive, a.thr, a.k)


if __name__ == '__main__':
    main()
