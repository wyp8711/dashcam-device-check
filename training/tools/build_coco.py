"""把各資料夾的「圖片＋同名 JSON 標註」整理成 YOLOX 可讀的 COCO 格式訓練集與驗證集。

規則：
- 新類別（speed_camera、police_car）預設只採用人工確認過（reviewed=true）的圖片，避免把預標的錯誤教給模型。
  加 --allow-unreviewed 可以連未確認的預標一起用（只建議用在快速試跑）。
- 老師模型補的 COCO 類別（src=teacher）一律採用。
- App 擷取的畫面，驗證集依「行車段落」（meta.session，一次開始錄影到停止）切分，不是隨機抽圖：相鄰影格幾乎一樣，
  隨機切會讓驗證分數虛高。外部資料集的獨立照片則逐張隨機分配。
- 沒有任何框的圖片也會保留（當背景／負樣本，降低誤報），但比例上限由 --max-empty 控制。

用法：
  python tools/build_coco.py data/app data/openimages_police --out work/coco_tw --val-ratio 0.15
"""
import argparse
import json
import os
import random
import shutil
import sys
from collections import Counter, defaultdict

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import NAMES, iter_images, read_label  # noqa: E402

NEW = {'speed_camera', 'police_car'}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('dirs', nargs='+')
    ap.add_argument('--out', default='work/coco_tw')
    ap.add_argument('--val-ratio', type=float, default=0.15)
    ap.add_argument('--val-dirs', nargs='*', default=[], help='指定哪些行車段落（例如 20261220-0830）一定放驗證集')
    ap.add_argument('--allow-unreviewed', action='store_true')
    ap.add_argument('--max-empty', type=float, default=0.2, help='無框圖片最多佔多少比例')
    ap.add_argument('--copy', action='store_true', help='複製圖片（預設建立硬連結，失敗才複製）')
    ap.add_argument('--seed', type=int, default=0)
    a = ap.parse_args()
    rnd = random.Random(a.seed)

    groups = defaultdict(list)  # 段落 → 圖片
    for root in a.dirs:
        for img in iter_images(root):
            meta = (read_label(img) or {}).get('meta') or {}
            # App 擷取的連續畫面以資料夾（一段行車）為單位；外部的獨立照片可以逐張分配
            key = 'session:' + meta['session'] if meta.get('session') else os.path.abspath(img)
            groups[key].append(img)
    keys = sorted(groups)
    rnd.shuffle(keys)
    val_keys = {k for k in keys if any(v in k for v in a.val_dirs)}
    target = a.val_ratio * sum(len(v) for v in groups.values())
    for k in keys:
        if sum(len(groups[v]) for v in val_keys) >= target:
            break
        if len(keys) - len(val_keys) > 1:
            val_keys.add(k)

    os.makedirs(os.path.join(a.out, 'annotations'), exist_ok=True)
    img_dir = os.path.join(a.out, 'images')
    if os.path.isdir(img_dir):
        shutil.rmtree(img_dir)
    os.makedirs(img_dir)
    cats = [{'id': i + 1, 'name': n} for i, n in enumerate(NAMES)]
    stats = {}
    for split in ('train', 'val'):
        images, anns, empty, cnt, serial = [], [], [], Counter(), 0
        for k in keys:
            if (k in val_keys) != (split == 'val'):
                continue
            for img in groups[k]:
                lab = read_label(img)
                if not lab or 'w' not in lab:
                    continue
                boxes = []
                for b in lab.get('boxes', []):
                    if b['cls'] not in NAMES:
                        continue
                    if b['cls'] in NEW and b.get('src') != 'human' and not (lab.get('reviewed') or a.allow_unreviewed):
                        continue
                    x, y, w, h = b['box']
                    x, y = max(0, x), max(0, y)
                    w, h = min(w, lab['w'] - x), min(h, lab['h'] - y)
                    if w < 2 or h < 2:
                        continue
                    boxes.append((NAMES.index(b['cls']) + 1, [x, y, w, h]))
                # 有預標但沒確認的新類別圖片：不能當負樣本（裡面可能真的有測速相機），整張跳過
                unconfirmed = any(b['cls'] in NEW for b in lab.get('boxes', [])) and not (lab.get('reviewed') or a.allow_unreviewed)
                if unconfirmed and not any(c - 1 >= 80 for c, _ in boxes):
                    continue
                serial += 1
                iid = len(images) + 1
                rel = f'{split}/{serial:07d}{os.path.splitext(img)[1].lower()}'
                dst = os.path.join(img_dir, rel)
                os.makedirs(os.path.dirname(dst), exist_ok=True)
                try:
                    if a.copy:
                        raise OSError
                    os.link(img, dst)
                except OSError:
                    shutil.copyfile(img, dst)
                entry = {'id': iid, 'file_name': rel, 'width': lab['w'], 'height': lab['h'], 'source': img}
                if not boxes:
                    empty.append(entry)
                    continue
                images.append(entry)
                for c, bb in boxes:
                    anns.append({'id': len(anns) + 1, 'image_id': iid, 'category_id': c, 'bbox': [round(v, 2) for v in bb],
                                 'area': bb[2] * bb[3], 'iscrowd': 0})
                    cnt[NAMES[c - 1]] += 1
        rnd.shuffle(empty)
        n_empty = int(len(images) * a.max_empty / max(1e-6, 1 - a.max_empty))
        for e in empty[:n_empty]:
            e = dict(e, id=len(images) + 1)
            images.append(e)
        with open(os.path.join(a.out, 'annotations', f'{split}.json'), 'w', encoding='utf-8') as f:
            json.dump({'images': images, 'annotations': anns, 'categories': cats}, f, ensure_ascii=False)
        stats[split] = (len(images), cnt)
        print(f'{split}: {len(images)} 張（其中背景 {min(n_empty, len(empty))}），框數 {dict(cnt.most_common())}')
    if not stats['val'][0]:
        print('警告：驗證集是空的，請增加資料夾（段落）數或用 --val-dirs 指定')


if __name__ == '__main__':
    main()
