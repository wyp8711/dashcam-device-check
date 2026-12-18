"""下載 Open Images V7 中人工確認含「Police car」（/m/04qvtq）的圖片，並保留每張圖的作者與授權。

授權（已查證，見 LICENSES.md）：標註 CC BY 4.0（Google），圖片「列為」CC BY 2.0，
但 Google 不保證每張圖的授權正確，所以這裡逐張記錄 License/Author/原始網址，只收 CC BY 2.0。
注意：這些多半是歐美警車，外觀和台灣警車不同，只適合當「警車的一般特徵」（警示燈、塗裝文字）預訓練，
真正上路前一定要加入台灣警車的照片。

用法：python tools/fetch_openimages.py --out data/openimages_police
"""
import argparse
import csv
import io
import os
import sys
import urllib.request
from concurrent.futures import ThreadPoolExecutor

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import write_label  # noqa: E402

BASE = 'https://storage.googleapis.com/openimages'
LABELS = [f'{BASE}/v7/oidv7-{s}-annotations-human-imagelabels.csv' for s in ('train', 'validation', 'test')]
META = [f'{BASE}/v6/oidv6-train-images-with-labels-with-rotation.csv',
        f'{BASE}/v5/validation-images-with-rotation.csv',
        f'{BASE}/v5/test-images-with-rotation.csv']
POLICE = '/m/04qvtq'
CC_BY = 'https://creativecommons.org/licenses/by/2.0/'


def stream_lines(url):
    with urllib.request.urlopen(url) as r:
        for line in io.TextIOWrapper(r, encoding='utf-8', newline=''):
            yield line


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--out', default='data/openimages_police')
    ap.add_argument('--limit', type=int, default=0)
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    ids = set()
    for url in LABELS:
        print('讀取標籤', url)
        for line in stream_lines(url):
            if POLICE in line:
                p = line.strip().split(',')
                if p[2] == POLICE and float(p[3]) >= 1:
                    ids.add(p[0])
    print('含警車的圖片', len(ids))
    rows = []
    for url in META:
        print('讀取圖片資訊', url)
        it = stream_lines(url)
        head = next(csv.reader([next(it)]))
        for line in it:
            if line[:16] in ids:
                rows.append(dict(zip(head, next(csv.reader([line])))))
    rows = [r for r in rows if r['License'] == CC_BY]
    if a.limit:
        rows = rows[:a.limit]
    print('CC BY 2.0 圖片', len(rows))

    def get(r):
        img = os.path.join(a.out, r['ImageID'] + '.jpg')
        if os.path.exists(img):
            return True
        # 先試 Open Images 的 S3 鏡像，再試 Flickr 原圖網址
        for u in (f"https://open-images-dataset.s3.amazonaws.com/{r['Subset']}/{r['ImageID']}.jpg", r['OriginalURL']):
            try:
                with urllib.request.urlopen(u, timeout=30) as resp:
                    data = resp.read()
                with open(img, 'wb') as f:
                    f.write(data)
                write_label(img, {'boxes': [], 'reviewed': False, 'meta': {
                    'source': 'Open Images V7', 'image_labels': ['Police car'], 'license': r['License'],
                    'author': r['Author'], 'author_url': r['AuthorProfileURL'], 'url': r['OriginalLandingURL'],
                    'title': r['Title']}})
                return True
            except Exception:
                continue
        return False

    with ThreadPoolExecutor(16) as ex:
        ok = sum(ex.map(get, rows))
    with open(os.path.join(a.out, 'ATTRIBUTION.csv'), 'w', encoding='utf-8', newline='') as f:
        w = csv.writer(f)
        w.writerow(['ImageID', 'Title', 'Author', 'AuthorProfileURL', 'OriginalLandingURL', 'License'])
        for r in rows:
            if os.path.exists(os.path.join(a.out, r['ImageID'] + '.jpg')):
                w.writerow([r['ImageID'], r['Title'], r['Author'], r['AuthorProfileURL'], r['OriginalLandingURL'], r['License']])
    print(f'下載成功 {ok}/{len(rows)}，出處清單 ATTRIBUTION.csv')


if __name__ == '__main__':
    main()
