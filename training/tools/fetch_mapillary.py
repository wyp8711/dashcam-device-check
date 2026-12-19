"""（選用）用 GPS 測速點資料庫去 Mapillary 找「拍到測速相機」的街景照片，當作測速照相的候選訓練圖。

做法：對 app/data/speedcams.json 的每個測速點，查附近 80 公尺內的 Mapillary 照片，
只留「照片朝向測速點」（拍攝方向與照片→測速點方位差 ≤ 40 度）、距離 10–80 公尺的照片，每點最多 --per-cam 張。
下載 2048 像素寬的縮圖，旁邊寫同名 .json（作者、授權、照片 ID、測速點資訊），之後用 prelabel.py --owl
產生候選框，再到 /label/ 確認。

需要 Mapillary 的開發者 access token（免費，到 https://www.mapillary.com/dashboard/developers 註冊應用程式），
用環境變數 MAPILLARY_TOKEN 提供。

授權（已查證，見 LICENSES.md）：Mapillary 使用者上傳的影像以 CC BY-SA 4.0 授權；
Mapillary 使用條款第 12 條允許把服務用於「產品、服務、演算法的改進、訓練與開發」等商業用途，
但要標示出處、不得嘗試還原模糊處理。CC BY-SA 的「相同方式分享」是否及於訓練出的模型權重，法律上尚無定論（推論），
若要完全避開，可不使用這個來源。

用法：set MAPILLARY_TOKEN=xxxx
      python tools/fetch_mapillary.py --cams ../app/data/speedcams.json --out data/mapillary_speedcam --per-cam 3
"""
import argparse
import json
import math
import os
import sys
import time
import urllib.parse
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from common import write_label  # noqa: E402

API = 'https://graph.mapillary.com/images'


def dist(a, b):
    R = 6371000
    la1, la2 = math.radians(a[0]), math.radians(b[0])
    dla, dlo = la2 - la1, math.radians(b[1] - a[1])
    s = math.sin(dla / 2) ** 2 + math.cos(la1) * math.cos(la2) * math.sin(dlo / 2) ** 2
    return 2 * R * math.asin(math.sqrt(s))


def bearing(a, b):
    la1, la2 = math.radians(a[0]), math.radians(b[0])
    dlo = math.radians(b[1] - a[1])
    y = math.sin(dlo) * math.cos(la2)
    x = math.cos(la1) * math.sin(la2) - math.sin(la1) * math.cos(la2) * math.cos(dlo)
    return (math.degrees(math.atan2(y, x)) + 360) % 360


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--cams', default='../app/data/speedcams.json')
    ap.add_argument('--out', default='data/mapillary_speedcam')
    ap.add_argument('--per-cam', type=int, default=3)
    ap.add_argument('--radius', type=float, default=80)
    ap.add_argument('--limit-cams', type=int, default=0)
    a = ap.parse_args()
    token = os.environ.get('MAPILLARY_TOKEN')
    if not token:
        sys.exit('請先設定環境變數 MAPILLARY_TOKEN')
    cams = json.load(open(a.cams, encoding='utf-8'))['cams']
    if a.limit_cams:
        cams = cams[:a.limit_cams]
    os.makedirs(a.out, exist_ok=True)
    got = 0
    for ci, (lat, lon, limit, heading, addr, section) in enumerate(cams):
        d = a.radius / 111000
        q = {'access_token': token, 'bbox': f'{lon - d},{lat - d},{lon + d},{lat + d}', 'limit': 200,
             'fields': 'id,thumb_2048_url,computed_geometry,geometry,compass_angle,captured_at,creator,is_pano'}
        try:
            with urllib.request.urlopen(API + '?' + urllib.parse.urlencode(q), timeout=30) as r:
                data = json.load(r).get('data', [])
        except Exception as e:
            print('查詢失敗', ci, e)
            time.sleep(2)
            continue
        cand = []
        for im in data:
            if im.get('is_pano') or not im.get('thumb_2048_url'):
                continue
            g = (im.get('computed_geometry') or im.get('geometry') or {}).get('coordinates')
            if not g:
                continue
            p = (g[1], g[0])
            dd = dist(p, (lat, lon))
            if not 10 <= dd <= a.radius:
                continue
            ang = im.get('compass_angle')
            if ang is None:
                continue
            off = abs((bearing(p, (lat, lon)) - ang + 180) % 360 - 180)
            if off > 40:
                continue
            cand.append((off + dd / 4, dd, im))
        cand.sort(key=lambda t: t[0])
        for _, dd, im in cand[:a.per_cam]:
            path = os.path.join(a.out, f"{im['id']}.jpg")
            if os.path.exists(path):
                continue
            try:
                urllib.request.urlretrieve(im['thumb_2048_url'], path)
            except Exception:
                continue
            write_label(path, {'boxes': [], 'reviewed': False, 'meta': {
                'source': 'Mapillary', 'license': 'https://creativecommons.org/licenses/by-sa/4.0/',
                'author': (im.get('creator') or {}).get('username'), 'url': f"https://www.mapillary.com/app/?pKey={im['id']}",
                'captured_at': im.get('captured_at'), 'reason': 'speedcam',
                'cam': {'id': ci, 'dist': round(dd), 'limit': limit, 'addr': addr, 'lat': lat, 'lon': lon}}})
            got += 1
        if ci % 50 == 0:
            print(f'測速點 {ci}/{len(cams)}，已下載 {got} 張')
        time.sleep(0.2)
    print(f'完成，共 {got} 張。出處都記在每張圖的 .json（meta.author、meta.url）')


if __name__ == '__main__':
    main()
