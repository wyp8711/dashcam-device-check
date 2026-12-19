# 一鍵建立訓練環境（有 NVIDIA 顯示卡的 Windows 電腦，例如 YP 的桌機）。在 training 資料夾裡用 PowerShell 執行：
#   powershell -ExecutionPolicy Bypass -File setup_windows.ps1
# 需要先裝好：Python 3.11–3.13（python.org，安裝時勾選 Add to PATH）、Git、最新的 NVIDIA 驅動程式。
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

# RTX 50 系列（Blackwell）需要 PyTorch 2.7 以上、CUDA 12.8 以上的版本。
# 如果之後 PyTorch 官網（https://pytorch.org/get-started/locally/）有更新的 CUDA 選項，可把 cu128 改成新的。
$TorchIndex = 'https://download.pytorch.org/whl/cu128'
$YoloxCommit = '6ddff4824372906469a7fae2dc3206c7aa4bbaee'  # Megvii-BaseDetection/YOLOX，Apache-2.0

Write-Host '1/5 建立虛擬環境 .venv'
if (-not (Test-Path .venv)) { python -m venv .venv }
$py = Join-Path $PSScriptRoot '.venv\Scripts\python.exe'
& $py -m pip install --upgrade pip

Write-Host '2/5 安裝 PyTorch（GPU 版）'
& $py -m pip install torch torchvision --index-url $TorchIndex
& $py -m pip install -r requirements.txt

Write-Host '3/5 下載 YOLOX 原始碼（固定版本）'
if (-not (Test-Path third_party\YOLOX)) {
  git clone https://github.com/Megvii-BaseDetection/YOLOX.git third_party\YOLOX
}
git -C third_party\YOLOX checkout $YoloxCommit

Write-Host '4/5 下載 COCO 預訓練權重（S／Tiny／Nano 當起點、YOLOX-X 當老師模型）'
New-Item -ItemType Directory -Force weights | Out-Null
foreach ($m in 'yolox_s', 'yolox_tiny', 'yolox_nano', 'yolox_x') {
  if (-not (Test-Path "weights\$m.pth")) {
    Invoke-WebRequest "https://github.com/Megvii-BaseDetection/YOLOX/releases/download/0.1.1rc0/$m.pth" -OutFile "weights\$m.pth"
  }
}
foreach ($m in 'yolox_s', 'yolox_tiny', 'yolox_nano') {
  & $py tools\expand_head.py --src "weights\$m.pth" --dst "work\${m}_82init.pth"
}

Write-Host '5/5 檢查 GPU'
& $py -c "import torch; ok=torch.cuda.is_available(); print('CUDA 可用：', ok); print(torch.cuda.get_device_name(0) if ok else '找不到 GPU，訓練會非常慢'); print('PyTorch', torch.__version__)"
& $py -c "import yolox, classes; print('YOLOX OK，類別數', classes.NUM_CLASSES)"
Write-Host '完成。之後每次開新的 PowerShell 先執行：.\.venv\Scripts\Activate.ps1'
