"""把訓練好的 YOLOX 權重匯出成 App 用的 ONNX，並寫一份同名的 .json 說明檔（類別名稱、輸入尺寸）。

輸出格式和 App 現有的 yolox_s.onnx 相同：輸入 [1,3,S,S]（BGR、0–255、灰邊補正方形），
輸出 [1, N, 5+類別數] 未解碼（App 的 detect-worker.js 自己依 stride 8/16/32 解碼）。

用法（模型大小要和訓練時的 TW_MODEL 相同）：
  python tools/export_onnx.py --ckpt YOLOX_outputs/yolox_s_tw/best_ckpt.pth --out work/yolox_s_tw.onnx
  （--fp16 可輸出半精度版，檔案小一半；WebGPU 支援 f16 時較快，需在 App 實測）
"""
import argparse
import json
import os
import sys

import torch

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))
from classes import NAMES, ZH  # noqa: E402


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--ckpt', required=True)
    ap.add_argument('--exp', default=os.path.join(os.path.dirname(HERE), 'tw_exp.py'))
    ap.add_argument('--out', required=True)
    ap.add_argument('--size', type=int, default=0, help='預設用訓練設定的輸入尺寸')
    ap.add_argument('--opset', type=int, default=17)
    ap.add_argument('--fp16', action='store_true')
    ap.add_argument('--name', default='')
    a = ap.parse_args()

    from yolox.exp import get_exp
    exp = get_exp(a.exp, None)
    model = exp.get_model().eval()
    sd = torch.load(a.ckpt, map_location='cpu', weights_only=False)
    model.load_state_dict(sd.get('model', sd))
    model.head.decode_in_inference = False
    a.size = a.size or exp.test_size[0]
    a.name = a.name or f'YOLOX-{exp.model_size.capitalize() if exp.model_size != "s" else "S"} 台灣行車版'
    x = torch.zeros(1, 3, a.size, a.size)
    os.makedirs(os.path.dirname(os.path.abspath(a.out)), exist_ok=True)
    torch.onnx.export(model, x, a.out, input_names=['images'], output_names=['output'], opset_version=a.opset, dynamo=False)
    try:
        import onnxslim
        onnxslim.slim(a.out, a.out)
    except Exception as e:  # 精簡失敗不影響使用
        print('onnxslim 略過：', e)
    if a.fp16:
        import onnx
        from onnxruntime.transformers.float16 import convert_float_to_float16
        m = convert_float_to_float16(onnx.load(a.out), keep_io_types=True)
        onnx.save(m, a.out)

    meta = {
        'name': a.name, 'format': 'yolox', 'size': a.size, 'names': NAMES,
        'zh': {n: ZH[n] for n in NAMES if n in ZH},
        'trained': sd.get('start_epoch') or None,
        'source_ckpt': os.path.basename(a.ckpt),
    }
    with open(os.path.splitext(a.out)[0] + '.json', 'w', encoding='utf-8') as f:
        json.dump(meta, f, ensure_ascii=False, indent=1)

    import numpy as np
    import onnxruntime as ort
    s = ort.InferenceSession(a.out, providers=['CPUExecutionProvider'])
    o = s.run(None, {s.get_inputs()[0].name: np.zeros((1, 3, a.size, a.size), np.float32)})[0]
    print(f'匯出完成：{a.out}（{os.path.getsize(a.out) / 1e6:.1f} MB），輸出形狀 {o.shape}，類別 {len(NAMES)}')
    assert o.shape[-1] == 5 + len(NAMES), '輸出維度和類別數不符'


if __name__ == '__main__':
    main()
