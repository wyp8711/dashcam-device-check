"""YOLOX 台灣行車版的訓練設定（tools/train.py 預設讀這個檔）。

模型大小用環境變數 TW_MODEL 選：
  s（預設，640）：有獨立 GPU 的電腦（桌機實測 WebGPU 約 57 FPS）
  tiny（416）、nano（416，深度可分離卷積）：沒有獨立 GPU 的筆電或手機
輸入尺寸可用 TW_SIZE 覆寫（例如 tiny 用 640，遠方的測速相機比較看得到，但較慢）。

資料集由 tools/build_coco.py 產生在 work/coco_tw/：
  work/coco_tw/annotations/train.json、val.json（COCO 格式，類別 id 1..82 依 classes.NAMES 順序）
  work/coco_tw/images/...（file_name 為相對路徑）
"""
import os
import sys

from yolox.exp import Exp as BaseExp

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from classes import NUM_CLASSES  # noqa: E402

HERE = os.path.dirname(os.path.abspath(__file__))


class Exp(BaseExp):
    def __init__(self):
        super().__init__()
        self.model_size = os.environ.get('TW_MODEL', 's').lower()
        self.depth, self.width = {'s': (0.33, 0.50), 'tiny': (0.33, 0.375), 'nano': (0.33, 0.25)}[self.model_size]
        self.num_classes = NUM_CLASSES
        self.exp_name = f'yolox_{self.model_size}_tw'
        size = int(os.environ.get('TW_SIZE', 640 if self.model_size == 's' else 416))

        self.data_dir = os.environ.get('TW_DATA', os.path.join(HERE, 'work', 'coco_tw'))
        self.train_ann = 'train.json'
        self.val_ann = 'val.json'
        self.input_size = (size, size)
        self.test_size = (size, size)
        self.multiscale_range = 3

        # 微調：從 COCO 預訓練權重出發，訓練輪數比從零開始少很多。
        # 可用環境變數覆寫，方便在雲端 CPU 做小規模驗證。
        self.max_epoch = int(os.environ.get('TW_EPOCHS', 60))
        self.warmup_epochs = min(3, max(1, self.max_epoch // 10))
        self.no_aug_epochs = min(10, max(1, self.max_epoch // 6))
        self.basic_lr_per_img = 0.01 / 64.0 * 0.5  # 微調用一半的學習率
        self.eval_interval = int(os.environ.get('TW_EVAL_INTERVAL', 5))
        self.print_interval = 20
        self.data_num_workers = int(os.environ.get('TW_WORKERS', 4))

        # 資料增強：行車畫面不做上下翻轉；保留 Mosaic/MixUp 讓小物件（遠方的測速相機）有更多尺度
        self.mosaic_prob = 1.0
        self.mixup_prob = 0.5
        self.hsv_prob = 1.0
        self.flip_prob = 0.5  # 左右翻轉：台灣靠右行駛，但相機箱/警車左右對稱，翻轉可接受
        self.degrees = 5.0
        self.translate = 0.1
        self.mosaic_scale = (0.5, 1.5)
        self.mixup_scale = (0.5, 1.5)
        self.enable_mixup = self.model_size == 's'  # 官方設定：小模型不用 MixUp
        if not self.enable_mixup:
            self.mixup_prob = 0.0

    def get_model(self):
        if self.model_size != 'nano':
            return super().get_model()
        # YOLOX-Nano：骨幹與偵測頭用深度可分離卷積（與官方 exps/default/yolox_nano.py 相同）
        import torch.nn as nn
        from yolox.models import YOLOX, YOLOPAFPN, YOLOXHead

        def init_yolo(M):
            for m in M.modules():
                if isinstance(m, nn.BatchNorm2d):
                    m.eps = 1e-3
                    m.momentum = 0.03
        if getattr(self, 'model', None) is None:
            in_channels = [256, 512, 1024]
            backbone = YOLOPAFPN(self.depth, self.width, in_channels=in_channels, act=self.act, depthwise=True)
            head = YOLOXHead(self.num_classes, self.width, in_channels=in_channels, act=self.act, depthwise=True)
            self.model = YOLOX(backbone, head)
        self.model.apply(init_yolo)
        self.model.head.initialize_biases(1e-2)
        return self.model

    # build_coco.py 把圖片放在 images/train、images/val，file_name 已含子資料夾
    def get_dataset(self, cache=False, cache_type='ram'):
        from yolox.data import COCODataset, TrainTransform
        return COCODataset(data_dir=self.data_dir, json_file=self.train_ann, name='images', img_size=self.input_size,
                           preproc=TrainTransform(max_labels=120, flip_prob=self.flip_prob, hsv_prob=self.hsv_prob),
                           cache=cache, cache_type=cache_type)

    def get_eval_dataset(self, **kwargs):
        from yolox.data import COCODataset, ValTransform
        return COCODataset(data_dir=self.data_dir, json_file=self.val_ann, name='images', img_size=self.test_size,
                           preproc=ValTransform(legacy=False))
