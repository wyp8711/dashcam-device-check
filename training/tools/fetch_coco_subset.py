"""從 COCO 2017 挑「授權允許商用」且含行車類別的圖片，當作防止遺忘舊類別的複習資料。

授權（已查證，見 LICENSES.md）：COCO 標註為 CC BY 4.0；圖片版權不屬於 COCO，
每張圖在標註檔的 license 欄位有各自的 Flickr 授權。這裡只收名稱不含 NonCommercial、NoDerivs 的授權
（Attribution、Attribution-ShareAlike、No known copyright restrictions、United States Government Work），
並保留每張圖的授權與原始網址。

用法：python tools/fetch_coco_subset.py --out data/coco_driving --max 6000
（需要約 250MB 的標註壓縮檔，以及約 1GB 的圖片下載）
"""
import argparse
import io
import json
import os
import random
import sys
import urllib.request
import zipfile
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import write_label  # noqa: E402
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from classes import DRIVING  # noqa: E402

ANN = 'http://images.cocodataset.org/annotations/annotations_trainval2017.zip'


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--out', default='data/coco_driving')
    ap.add_argument('--max', type=int, default=6000)
    ap.add_argument('--cache', default='work/annotations_trainval2017.zip')
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    if not os.path.exists(a.cache):
        os.makedirs(os.path.dirname(a.cache) or '.', exist_ok=True)
        print('下載 COCO 標註…')
        urllib.request.urlretrieve(ANN, a.cache)
    with zipfile.ZipFile(a.cache) as z:
        d = json.load(io.TextIOWrapper(z.open('annotations/instances_train2017.json'), encoding='utf-8'))
    ok_lic = {l['id']: l for l in d['licenses'] if 'NonCommercial' not in l['name'] and 'NoDerivs' not in l['name']}
    print('允許的授權：', ', '.join(l['name'] for l in ok_lic.values()))
    cat = {c['id']: c['name'] for c in d['categories']}
    anns = defaultdict(list)
    for x in d['annotations']:
        anns[x['image_id']].append(x)
    imgs = [im for im in d['images'] if im['license'] in ok_lic
            and any(cat[x['category_id']] in ('car', 'bus', 'truck', 'motorcycle', 'traffic light') for x in anns[im['id']])]
    random.Random(0).shuffle(imgs)
    imgs = imgs[:a.max]
    print(f'符合的圖片 {len(imgs)} 張')

    def get(im):
        p = os.path.join(a.out, im['file_name'])
        if not os.path.exists(p):
            try:
                urllib.request.urlretrieve(im['coco_url'], p)
            except Exception:
                return False
        boxes = []
        for x in anns[im['id']]:
            n = cat[x['category_id']]
            if n in DRIVING and not x.get('iscrowd'):
                boxes.append({'cls': n, 'box': [round(v, 1) for v in x['bbox']], 'src': 'coco'})
        lic = ok_lic[im['license']]
        write_label(p, {'w': im['width'], 'h': im['height'], 'boxes': boxes, 'reviewed': False, 'meta': {
            'source': 'COCO 2017', 'license': lic['url'], 'license_name': lic['name'], 'url': im.get('flickr_url')}})
        return True

    with ThreadPoolExecutor(16) as ex:
        n = sum(ex.map(get, imgs))
    print(f'完成 {n}/{len(imgs)}')


if __name__ == '__main__':
    main()
