# -*- mode: python ; coding: utf-8 -*-
import os
from pathlib import Path
from PyInstaller.utils.hooks import collect_all, collect_data_files

datas = []
binaries = []
hiddenimports = [
    'uvicorn.logging',
    'uvicorn.loops',
    'uvicorn.loops.auto',
    'uvicorn.protocols',
    'uvicorn.protocols.http',
    'uvicorn.protocols.http.auto',
    'uvicorn.protocols.websockets',
    'uvicorn.protocols.websockets.auto',
    'uvicorn.lifespans',
    'uvicorn.lifespans.on',
    'typing_extensions',
]

# PyInstaller cannot infer every lazy/dynamic import used by the local speech
# stack. Collect them explicitly so the packaged engine matches the dev env.
for pkg in [
    'faster_whisper', 'ctranslate2', 'onnxruntime', 'av',
    'huggingface_hub', 'requests', 'urllib3', 'certifi',
    'charset_normalizer', 'idna', 'tqdm', 'filelock', 'fsspec',
    'yaml', 'packaging',
]:
    try:
        d, b, h = collect_all(pkg)
        datas += d
        binaries += b
        hiddenimports += h
    except Exception as e:
        print(f"Warning collecting {pkg}: {e}")

# Guarantee silero_vad.onnx is bundled in exact relative structure
try:
    import faster_whisper
    fw_dir = Path(faster_whisper.__file__).parent
    vad_path = fw_dir / "assets" / "silero_vad.onnx"
    if vad_path.exists():
        datas.append((str(vad_path), "faster_whisper/assets"))
except Exception as e:
    print(f"Warning finding silero_vad: {e}")

# Bundle the tiny model so the very first transcription never waits on a
# HuggingFace download. CI fills backend/models before PyInstaller runs.
# Only the default model is bundled; larger models download on demand.
models_dir = Path(SPECPATH) / "models"
tiny_model = models_dir / "faster-whisper-tiny"
required = ("config.json", "model.bin", "tokenizer.json")
if tiny_model.is_dir() and all((tiny_model / n).is_file() for n in required):
    datas.append((str(tiny_model), "models/faster-whisper-tiny"))
    print(f"Bundling local speech model: {tiny_model.name}")
else:
    print("No bundled speech model found; first run will download one.")

a = Analysis(
    [os.path.join(SPECPATH, 'main.py')],
    pathex=[SPECPATH],
    binaries=binaries,
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=['torch', 'torchvision', 'torchaudio', 'matplotlib', 'scipy', 'pandas', 'IPython'],
    noarchive=False,
    optimize=0,
)
pyz = PYZ(a.pure)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name='shapcut_api',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=True,
    console=True,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)
coll = COLLECT(
    exe,
    a.binaries,
    a.datas,
    strip=False,
    upx=True,
    upx_exclude=[],
    name='shapcut_api',
)
