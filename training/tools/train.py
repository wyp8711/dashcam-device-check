"""訓練 YOLOX 台灣行車版（82 類；模型大小由環境變數 TW_MODEL=s/tiny/nano 決定，預設 s）。

和 YOLOX 官方 tools/train.py 用同一套模型、資料增強（Mosaic/MixUp）、學習率排程與 EMA，
差別是這支同時支援 NVIDIA GPU（自動混合精度）和 CPU（官方版只能用 CUDA），並且每隔幾輪用驗證集
算各類別 AP，以「新類別 AP50 平均 + 整體 AP」挑最好的權重存成 best_ckpt.pth。

用法（桌機 GPU）：
  python tools/train.py --init work/yolox_s_82init.pth --batch 16 --out work/run1
中斷後接續：
  python tools/train.py --resume work/run1/latest_ckpt.pth --batch 16 --out work/run1
環境變數 TW_EPOCHS、TW_DATA、TW_WORKERS 可覆寫 tw_exp.py 的設定。
"""
import argparse
import contextlib
import io
import json
import os
import random
import sys
import time

import torch

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
sys.path.insert(0, ROOT)
from classes import NAMES  # noqa: E402

NEW_IDS = [i for i, n in enumerate(NAMES) if i >= 80]


def evaluate(model, exp, device, batch=8):
    """回傳 (整體 AP50:95, {類別: (AP50, AP50:95, 框數)})，只算驗證集裡有出現的類別。"""
    from pycocotools.cocoeval import COCOeval
    from yolox.utils import postprocess
    loader = exp.get_eval_loader(batch, False)
    ds = loader.dataset
    model.eval()
    dets = []
    with torch.no_grad():
        for imgs, _, info_imgs, ids in loader:
            imgs = imgs.to(device).float()
            with torch.autocast(device.type, enabled=device.type == 'cuda'):
                out = model(imgs)
            out = postprocess(out.float(), exp.num_classes, 0.001, 0.65)
            for o, h, w, iid in zip(out, info_imgs[0], info_imgs[1], ids):
                if o is None:
                    continue
                r = min(exp.test_size[0] / float(h), exp.test_size[1] / float(w))
                o = o.cpu()
                b = o[:, :4] / r
                b[:, 2:] -= b[:, :2]
                for bb, s, c in zip(b.tolist(), (o[:, 4] * o[:, 5]).tolist(), o[:, 6].tolist()):
                    dets.append({'image_id': int(iid), 'category_id': ds.class_ids[int(c)], 'bbox': bb, 'score': s})
    model.train()
    if not dets:
        return 0.0, {}
    gt = ds.coco
    dt = gt.loadRes(dets)
    res = {}
    present = sorted({a['category_id'] for a in gt.dataset['annotations']})
    with contextlib.redirect_stdout(io.StringIO()):
        e = COCOeval(gt, dt, 'bbox')
        e.evaluate(); e.accumulate(); e.summarize()
        overall = e.stats[0]
        for cid in present:
            e = COCOeval(gt, dt, 'bbox')
            e.params.catIds = [cid]
            e.evaluate(); e.accumulate(); e.summarize()
            res[gt.loadCats(cid)[0]['name']] = (e.stats[1], e.stats[0], len(gt.getAnnIds(catIds=[cid])))
    return overall, res


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--exp', default=os.path.join(ROOT, 'tw_exp.py'))
    ap.add_argument('--init', help='起始權重（expand_head.py 的輸出）')
    ap.add_argument('--resume', help='接續訓練的 checkpoint')
    ap.add_argument('--batch', type=int, default=16)
    ap.add_argument('--out', default=os.path.join(ROOT, 'work', 'run'))
    ap.add_argument('--device', default='cuda' if torch.cuda.is_available() else 'cpu')
    ap.add_argument('--max-iters', type=int, default=0, help='只跑幾步就停（測試流程用）')
    ap.add_argument('--freeze-backbone-epochs', type=int, default=0,
                    help='前幾輪凍結骨幹，只訓練頸部與偵測頭（資料很少時可減少遺忘）')
    a = ap.parse_args()

    from yolox.exp import get_exp
    from yolox.utils import ModelEMA
    os.makedirs(a.out, exist_ok=True)
    device = torch.device(a.device)
    exp = get_exp(a.exp, None)
    torch.manual_seed(0)
    random.seed(0)
    model = exp.get_model()
    start_epoch = 0
    best = -1.0
    ck = None
    if a.resume:
        ck = torch.load(a.resume, map_location='cpu', weights_only=False)
        model.load_state_dict(ck['model'])
        start_epoch, best = ck['start_epoch'], ck.get('best', -1.0)
    elif a.init:
        sd = torch.load(a.init, map_location='cpu', weights_only=False)
        missing, unexpected = model.load_state_dict(sd.get('model', sd), strict=False)
        if missing or unexpected:
            print('權重不完全相符：缺', len(missing), '多', len(unexpected))
    model.to(device).train()

    loader = exp.get_data_loader(a.batch, False, no_aug=start_epoch >= exp.max_epoch - exp.no_aug_epochs)
    iters = len(loader)
    opt = exp.get_optimizer(a.batch)
    if ck and 'optimizer' in ck:
        opt.load_state_dict(ck['optimizer'])
    sched = exp.get_lr_scheduler(exp.basic_lr_per_img * a.batch, iters)
    ema = ModelEMA(model, 0.9998)
    ema.updates = iters * start_epoch
    if ck and 'ema' in ck:
        ema.ema.load_state_dict(ck['ema'])
    use_amp = device.type == 'cuda'
    scaler = torch.amp.GradScaler('cuda', enabled=use_amp)
    tsize = exp.input_size
    log = open(os.path.join(a.out, 'train_log.txt'), 'a', encoding='utf-8')

    def say(s):
        print(s, flush=True)
        log.write(s + '\n'); log.flush()

    say(f'裝置 {device}，每輪 {iters} 步，共 {exp.max_epoch} 輪，從第 {start_epoch + 1} 輪開始，批次 {a.batch}')
    step = 0
    it = iter(loader)
    for epoch in range(start_epoch, exp.max_epoch):
        if epoch == exp.max_epoch - exp.no_aug_epochs:
            say('最後幾輪：關閉 Mosaic，加上 L1 損失')
            loader.close_mosaic()
            model.head.use_l1 = True
            it = iter(loader)
        freeze = epoch < a.freeze_backbone_epochs
        for p in model.backbone.backbone.parameters():
            p.requires_grad = not freeze
        t0 = time.time()
        for i in range(iters):
            inps, targets, _, _ = next(it)
            inps = inps.to(device, non_blocking=True).float()
            targets = targets.to(device, non_blocking=True)
            targets.requires_grad = False
            inps, targets = exp.preprocess(inps, targets, tsize)
            with torch.autocast(device.type, enabled=use_amp):
                out = model(inps, targets)
            loss = out['total_loss']
            opt.zero_grad(set_to_none=True)
            scaler.scale(loss).backward()
            scaler.step(opt)
            scaler.update()
            ema.update(model)
            cur = epoch * iters + i + 1
            lr = sched.update_lr(cur)
            for g in opt.param_groups:
                g['lr'] = lr
            # 多尺度訓練：每 10 步換一次輸入尺寸（不在最後幾輪）
            if (i + 1) % 10 == 0 and exp.multiscale_range and epoch < exp.max_epoch - exp.no_aug_epochs:
                s = random.randint(exp.input_size[0] // 32 - exp.multiscale_range, exp.input_size[0] // 32 + exp.multiscale_range)
                tsize = (s * 32, s * 32)
            elif epoch >= exp.max_epoch - exp.no_aug_epochs:
                tsize = exp.input_size
            if (i + 1) % exp.print_interval == 0 or i + 1 == iters:
                parts = ' '.join(f'{k.replace("_loss", "")}={float(v):.3f}' for k, v in out.items() if 'loss' in k)
                eta = (time.time() - t0) / (i + 1) * ((exp.max_epoch - epoch) * iters - i - 1)
                say(f'第 {epoch + 1}/{exp.max_epoch} 輪 {i + 1}/{iters} 步  {parts}  lr={lr:.5f}  尺寸={tsize[0]}  剩約 {eta / 60:.0f} 分')
            step += 1
            if a.max_iters and step >= a.max_iters:
                break
        save = {'start_epoch': epoch + 1, 'model': ema.ema.state_dict(), 'raw': model.state_dict(), 'ema': ema.ema.state_dict(),
                'optimizer': opt.state_dict(), 'best': best, 'names': NAMES}
        last = epoch + 1 == exp.max_epoch or (a.max_iters and step >= a.max_iters)
        if (epoch + 1) % exp.eval_interval == 0 or last:
            ap_all, per = evaluate(ema.ema, exp, device)
            new = [per[NAMES[i]][0] for i in NEW_IDS if NAMES[i] in per]
            score = (sum(new) / len(new) if new else 0) + ap_all
            say(f'驗證：整體 AP50:95={ap_all:.3f}  ' + '  '.join(f'{k} AP50={v[0]:.3f}({v[2]})' for k, v in per.items()))
            with open(os.path.join(a.out, f'eval_epoch{epoch + 1}.json'), 'w', encoding='utf-8') as f:
                json.dump({'epoch': epoch + 1, 'ap': ap_all, 'per_class': per}, f, ensure_ascii=False, indent=1)
            if score > best:
                best = score
                save['best'] = best
                torch.save(save, os.path.join(a.out, 'best_ckpt.pth'))
                say(f'目前最佳（分數 {score:.3f}），已存 best_ckpt.pth')
        torch.save(save, os.path.join(a.out, 'latest_ckpt.pth'))
        if a.max_iters and step >= a.max_iters:
            break
    say('訓練結束')


if __name__ == '__main__':
    main()
