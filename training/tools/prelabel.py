"""預標註：讓電腦先框，人再確認，省下大部分標註時間。

1) 老師模型（預設 YOLOX-X，COCO 預訓練，Apache-2.0）替每張圖補上行車相關的 COCO 類別
   （行人、汽車、機車、紅綠燈…）。這是為了避免新模型「忘記」舊類別：新圖片裡的汽車如果沒標，
   訓練時會被當成背景。
2) 新類別（測速照相、警車）的候選框，來源依序：
   - App 擷取時已經有的偵測結果（meta.dets，訓練出第一版後才會有）
   - OWLv2 開放詞彙偵測（google/owlv2-base-patch16-ensemble，Apache-2.0；需要 transformers 與網路下載一次權重）
   - --police-heuristic：圖片已知「有警車」（例如 Open Images 的 Police car 標籤）時，把最大的汽車框當成警車
   這些候選框的 src 不是 human，reviewed=false，要在標註頁確認後才會進入訓練。

用法：
  python tools/prelabel.py data/app/20261219-0830 --teacher yolox_x --ckpt weights/yolox_x.pth --owl
  python tools/prelabel.py data/openimages_police --ckpt weights/yolox_x.pth --police-heuristic
已有 reviewed=true 的圖片會略過（不覆蓋人工結果）。
"""
import argparse
import os
import sys

import cv2

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import COCO, iter_images, read_label, write_label, load_yolox, yolox_predict, iou  # noqa: E402
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from classes import DRIVING  # noqa: E402

OWL_QUERIES = {
    'speed_camera': ['a speed camera box mounted on a pole', 'a traffic enforcement camera on a pole',
                     'a gray roadside camera housing'],
    'police_car': ['a police car', 'a blue and white police patrol car with a light bar on the roof'],
}


class Owl:
    def __init__(self, model_id, device):
        import torch
        from transformers import Owlv2Processor, Owlv2ForObjectDetection
        self.torch = torch
        self.proc = Owlv2Processor.from_pretrained(model_id)
        self.model = Owlv2ForObjectDetection.from_pretrained(model_id).to(device).eval()
        self.device = device
        self.texts, self.cls = [], []
        for c, qs in OWL_QUERIES.items():
            for q in qs:
                self.texts.append(q)
                self.cls.append(c)

    def __call__(self, img_bgr, thr):
        from PIL import Image
        im = Image.fromarray(cv2.cvtColor(img_bgr, cv2.COLOR_BGR2RGB))
        inp = self.proc(text=[self.texts], images=im, return_tensors='pt').to(self.device)
        with self.torch.no_grad():
            out = self.model(**inp)
        # OWLv2 會把圖補成正方形，所以目標尺寸用長邊
        s = max(im.size)
        r = self.proc.post_process_object_detection(out, threshold=thr, target_sizes=self.torch.tensor([[s, s]]))[0]
        res = []
        for score, lab, b in zip(r['scores'].tolist(), r['labels'].tolist(), r['boxes'].tolist()):
            x1, y1, x2, y2 = b
            res.append((self.cls[lab], score, [x1, y1, x2 - x1, y2 - y1]))
        return res


def nms_same_class(boxes, thr=0.5):
    boxes = sorted(boxes, key=lambda b: -b.get('score', 1))
    keep = []
    for b in boxes:
        if not any(k['cls'] == b['cls'] and iou(k['box'], b['box']) > thr for k in keep):
            keep.append(b)
    return keep


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('dirs', nargs='+')
    ap.add_argument('--teacher', default='yolox_x')
    ap.add_argument('--ckpt', required=True, help='老師模型權重，例如 weights/yolox_x.pth')
    ap.add_argument('--size', type=int, default=640)
    ap.add_argument('--conf', type=float, default=0.35)
    ap.add_argument('--owl', action='store_true', help='用 OWLv2 產生新類別候選框')
    ap.add_argument('--owl-model', default='google/owlv2-base-patch16-ensemble')
    ap.add_argument('--owl-thr', type=float, default=0.2)
    ap.add_argument('--police-heuristic', action='store_true')
    ap.add_argument('--device', default='cuda' if __import__('torch').cuda.is_available() else 'cpu')
    ap.add_argument('--force', action='store_true', help='連已確認的圖也重新預標')
    a = ap.parse_args()

    model, _ = load_yolox(a.teacher, a.ckpt, device=a.device)
    owl = Owl(a.owl_model, a.device) if a.owl else None
    keep_cls = {COCO.index(c) for c in DRIVING}
    n = 0
    for root in a.dirs:
        for img in iter_images(root):
            lab = read_label(img) or {}
            if lab.get('reviewed') and not a.force:
                continue
            im = cv2.imread(img)
            if im is None:
                print('讀不到', img)
                continue
            h, w = im.shape[:2]
            old = [b for b in lab.get('boxes', []) if b.get('src') == 'human']
            boxes = list(old)
            for c, s, b in yolox_predict(model, im, a.size, a.conf, device=a.device):
                if c in keep_cls:
                    boxes.append({'cls': COCO[c], 'box': [round(v, 1) for v in b], 'src': 'teacher', 'score': round(s, 3)})
            for d in (lab.get('meta') or {}).get('dets', []):
                if d.get('label') in ('speed_camera', 'police_car'):
                    x, y, bw, bh = d['box']  # App 給的是 0–1 座標
                    boxes.append({'cls': d['label'], 'box': [x * w, y * h, bw * w, bh * h], 'src': 'app', 'score': d.get('score')})
            if owl:
                for c, s, b in owl(im, a.owl_thr):
                    boxes.append({'cls': c, 'box': [round(v, 1) for v in b], 'src': 'owl', 'score': round(s, 3)})
            if a.police_heuristic and not any(b['cls'] == 'police_car' for b in boxes):
                cars = [b for b in boxes if b['cls'] in ('car', 'truck', 'bus') and b['src'] == 'teacher']
                if cars:
                    big = max(cars, key=lambda b: b['box'][2] * b['box'][3])
                    if big['box'][2] * big['box'][3] > 0.03 * w * h:
                        boxes.append({**big, 'cls': 'police_car', 'src': 'heuristic'})
            # 同一台車不要同時是「汽車」和「警車」：警車框蓋過的老師汽車框拿掉
            pol = [b for b in boxes if b['cls'] == 'police_car']
            boxes = [b for b in boxes if not (b['cls'] in ('car', 'truck', 'bus') and b['src'] == 'teacher'
                                              and any(iou(b['box'], p['box']) > 0.6 for p in pol))]
            lab.update({'w': w, 'h': h, 'boxes': nms_same_class(boxes), 'reviewed': bool(lab.get('reviewed'))})
            write_label(img, lab)
            n += 1
            if n % 50 == 0:
                print(f'{n} 張')
    print(f'完成，預標 {n} 張')


if __name__ == '__main__':
    main()
