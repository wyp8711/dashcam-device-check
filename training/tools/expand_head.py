"""把 COCO 80 類的 YOLOX 權重擴充成 82 類（80 + 測速照相 + 警車）。

只有偵測頭的分類層（head.cls_preds.*）形狀跟類別數有關：前 80 列直接沿用，新類別的權重
設成很小的隨機值、偏差設成 YOLOX 的初始先驗（prior 0.01），所以訓練一開始舊類別的表現就和原模型一樣。

用法：python tools/expand_head.py --src yolox_s.pth --dst work/yolox_s_82init.pth
"""
import argparse
import math
import os
import sys

import torch

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from classes import NUM_CLASSES  # noqa: E402


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--src', required=True)
    ap.add_argument('--dst', required=True)
    ap.add_argument('--num-classes', type=int, default=NUM_CLASSES)
    a = ap.parse_args()
    ck = torch.load(a.src, map_location='cpu', weights_only=False)
    sd = ck.get('model', ck)
    bias = -math.log((1 - 0.01) / 0.01)
    n = 0
    for k in list(sd):
        if '.cls_preds.' not in k:
            continue
        v = sd[k]
        old = v.shape[0]
        if old == a.num_classes:
            continue
        shape = (a.num_classes - old,) + tuple(v.shape[1:])
        extra = torch.full(shape, bias) if k.endswith('bias') else torch.randn(shape) * 0.01
        sd[k] = torch.cat([v, extra.to(v.dtype)], 0)
        n += 1
    os.makedirs(os.path.dirname(os.path.abspath(a.dst)), exist_ok=True)
    torch.save({'model': sd}, a.dst)
    print(f'已擴充 {n} 個分類層 → {a.num_classes} 類：{a.dst}')


if __name__ == '__main__':
    main()
