"""YOLOX-S 台灣行車版的訓練設定（給 YOLOX 官方的 tools/train.py 用：-f training/tw_exp.py）。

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
        # YOLOX-S
        self.depth = 0.33
        self.width = 0.50
        self.num_classes = NUM_CLASSES
        self.exp_name = 'yolox_s_tw'

        self.data_dir = os.environ.get('TW_DATA', os.path.join(HERE, 'work', 'coco_tw'))
        self.train_ann = 'train.json'
        self.val_ann = 'val.json'
        self.input_size = (640, 640)
        self.test_size = (640, 640)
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
        self.enable_mixup = True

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
