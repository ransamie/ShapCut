"""
Transcription Service — fast, local, observable speech-to-text.

Highlights:
  - Uses faster-whisper (CTranslate2) on CPU or CUDA; no AI/LLM API required.
  - Resolves bundled models first, then downloads once with byte/speed/ETA feedback.
  - Audio extraction is a visible stage with a real watchdog (never hangs forever).
  - Generates a compact waveform so the editor can show audio while transcribing.
  - Throttled, monotonic progress plus cooperative cancellation.
"""

import array
import importlib.util
import logging
import os
import queue
import re
import subprocess
import sys
import threading
import time
import uuid
import wave
from collections import deque
from pathlib import Path
from typing import Optional

from models.schemas import TranscriptSegment, WordTimestamp
import services.video_editor as ve

logger = logging.getLogger("shapcut.transcription")

# ---------------------------------------------------------------------------
# Model catalogue / locations
# ---------------------------------------------------------------------------

_MODEL_SIZES = (
    "tiny", "tiny.en", "base", "base.en", "small", "small.en",
    "medium", "medium.en", "large-v2", "large-v3",
)

# Approximate download sizes (bytes) used only for progress estimates.
_MODEL_APPROX_BYTES = {
    "tiny": 75_000_000,
    "tiny.en": 75_000_000,
    "base": 145_000_000,
    "base.en": 145_000_000,
    "small": 484_000_000,
    "small.en": 484_000_000,
    "medium": 1_530_000_000,
    "medium.en": 1_530_000_000,
    "large-v2": 3_090_000_000,
    "large-v3": 3_090_000_000,
}

_MODEL_REQUIRED_FILES = ("config.json", "model.bin", "tokenizer.json")
_MODEL_ALL_FILES = (
    "config.json",
    "model.bin",
    "tokenizer.json",
    "preprocessor_config.json",
    "vocabulary.txt",
    "vocabulary.json",
)

# Relative weights so the progress bar is smooth while model.bin downloads.
_MODEL_FILE_WEIGHTS = {
    "model.bin": 0.965,
    "tokenizer.json": 0.02,
    "vocabulary.txt": 0.01,
    "vocabulary.json": 0.01,
    "config.json": 0.004,
    "preprocessor_config.json": 0.001,
}

_MODEL_CACHE: dict[tuple[str, str, str], object] = {}
_MODEL_CACHE_LOCK = threading.Lock()


class TranscriptionCancelled(RuntimeError):
    """Raised when the user cancels a running transcription."""


class TranscriptionStalled(RuntimeError):
    """Raised when the engine stops reporting progress for too long."""


# ---------------------------------------------------------------------------
# Callback plumbing
# ---------------------------------------------------------------------------

class _Reporter:
    """Monotonic progress + throttled status messages."""

    def __init__(self, progress_callback=None, status_callback=None):
        self._progress_cb = progress_callback
        self._status_cb = status_callback
        self._last_frac = -1.0
        self._last_status = None
        self._last_status_at = 0.0
        self._lock = threading.Lock()

    def emit(self, frac: float, message: Optional[str] = None,
             stage: Optional[str] = None, force: bool = False):
        frac = max(0.0, min(1.0, float(frac)))
        changed = False
        with self._lock:
            if force or frac >= self._last_frac + 0.003 or frac >= 0.999:
                self._last_frac = max(self._last_frac, frac)
                changed = True
        if changed and self._progress_cb:
            try:
                self._progress_cb(self._last_frac)
            except Exception:
                logger.exception("progress callback failed")
        if message:
            self.status(message, stage)

    def status(self, message: str, stage: Optional[str] = None,
               min_interval: float = 0.4):
        if not message or not self._status_cb:
            return
        now = time.monotonic()
        with self._lock:
            if message == self._last_status and now - self._last_status_at < 1.5:
                return
            if now - self._last_status_at < min_interval:
                return
            self._last_status = message
            self._last_status_at = now
        try:
            self._status_cb(message, stage)
        except TypeError:
            # Backwards-compatible with single-argument status callbacks
            try:
                self._status_cb(message)
            except Exception:
                logger.exception("status callback failed")
        except Exception:
            logger.exception("status callback failed")


def _format_bytes(num: float) -> str:
    for unit in ("B", "KB", "MB", "GB"):
        if num < 1024 or unit == "GB":
            return f"{num:.0f} {unit}" if unit == "B" else f"{num:.1f} {unit}"
        num /= 1024
    return f"{num:.1f} GB"


def _format_eta(seconds: float) -> str:
    seconds = max(0, int(seconds))
    if seconds < 60:
        return f"{seconds}s"
    minutes, sec = divmod(seconds, 60)
    if minutes < 60:
        return f"{minutes}m {sec:02d}s"
    hours, minutes = divmod(minutes, 60)
    return f"{hours}h {minutes:02d}m"


# ---------------------------------------------------------------------------
# Model path resolution
# ---------------------------------------------------------------------------

def _dedupe_paths(paths):
    seen = set()
    out = []
    for path in paths:
        try:
            resolved = str(Path(path).expanduser().resolve())
        except OSError:
            resolved = str(path)
        key = resolved.lower() if os.name == "nt" else resolved
        if key not in seen:
            seen.add(key)
            out.append(Path(resolved))
    return out


def _model_search_dirs() -> list[Path]:
    dirs: list[Path] = []

    env = os.getenv("SHAPCUT_MODELS_DIR")
    if env:
        dirs.append(Path(env))

    if getattr(sys, "frozen", False):
        meipass = getattr(sys, "_MEIPASS", None)
        if meipass:
            dirs.append(Path(meipass) / "models")
        exe_dir = Path(sys.executable).resolve().parent
        dirs.append(exe_dir / "models")
        dirs.append(exe_dir.parent / "models")
    else:
        dirs.append(Path(__file__).resolve().parents[1] / "models")

    if os.name == "nt":
        appdata = os.getenv("APPDATA")
        if appdata:
            dirs.append(Path(appdata) / "ShapCut" / "models")
    elif sys.platform == "darwin":
        dirs.append(Path.home() / "Library" / "Application Support" / "ShapCut" / "models")
    else:
        xdg = os.getenv("XDG_DATA_HOME")
        dirs.append(Path(xdg) / "ShapCut" / "models" if xdg else Path.home() / ".local" / "share" / "ShapCut" / "models")

    return _dedupe_paths(dirs)


def _is_readable_wav(path: str) -> bool:
    """Cheap validation for a reused extraction (truncated files are common)."""
    try:
        if not path or not os.path.exists(path) or os.path.getsize(path) < 1024:
            return False
        with wave.open(path, "rb") as wav:
            return wav.getnframes() > 0 and wav.getframerate() >= 8000
    except (OSError, EOFError, wave.Error):
        return False


def _download_root(create: bool = True) -> Path:
    env = os.getenv("SHAPCUT_MODELS_DIR")
    if env:
        root = Path(env)
    elif os.name == "nt":
        appdata = os.getenv("APPDATA") or str(Path.home())
        root = Path(appdata) / "ShapCut" / "models"
    elif sys.platform == "darwin":
        root = Path.home() / "Library" / "Application Support" / "ShapCut" / "models"
    else:
        xdg = os.getenv("XDG_DATA_HOME")
        root = Path(xdg) / "ShapCut" / "models" if xdg else Path.home() / ".local" / "share" / "ShapCut" / "models"
    if create:
        root.mkdir(parents=True, exist_ok=True)
    return root


def _is_model_dir(path: Path) -> bool:
    return path.is_dir() and all(
        (path / name).is_file() for name in _MODEL_REQUIRED_FILES
    )


def find_local_model(model_size: str) -> Optional[Path]:
    """Return a locally available model directory, if any."""
    candidate = Path(model_size).expanduser()
    if candidate.exists():
        return candidate if candidate.is_dir() and _is_model_dir(candidate) else None

    names = (model_size, f"faster-whisper-{model_size}")
    for root in _model_search_dirs():
        for name in names:
            path = root / name
            if _is_model_dir(path):
                return path
    return None


# ---------------------------------------------------------------------------
# One-time model download (resumable, with mirror fallback)
# ---------------------------------------------------------------------------

def _hf_endpoints() -> list[str]:
    endpoints = []
    env = os.getenv("SHAPCUT_HF_ENDPOINT")
    if env:
        endpoints.append(env.rstrip("/"))
    endpoints.extend(["https://huggingface.co", "https://hf-mirror.com"])
    seen = set()
    return [e for e in endpoints if not (e in seen or seen.add(e))]


def _import_requests():
    try:
        import requests  # noqa: F401
        return requests
    except Exception as exc:
        raise RuntimeError(
            "The installed transcription engine is incomplete: Python package "
            "'requests' is missing. Reinstall ShapCut (or run "
            "'pip install requests huggingface_hub')."
        ) from exc


def _download_file_once(
    requests,
    url: str,
    final_path: Path,
    cancel_event,
    on_chunk,
) -> None:
    part_path = final_path.with_name(final_path.name + ".part")
    existing = part_path.stat().st_size if part_path.exists() else 0
    headers = {"Range": f"bytes={existing}-"} if existing > 0 else {}

    with requests.get(
        url,
        headers=headers,
        stream=True,
        allow_redirects=True,
        timeout=(20, 70),
    ) as response:
        if response.status_code == 416:
            part_path.unlink(missing_ok=True)
            existing = 0
            headers = {}
            with requests.get(
                url, headers=headers, stream=True, allow_redirects=True,
                timeout=(20, 70),
            ) as retry:
                retry.raise_for_status()
                _write_stream(retry, part_path, 0, cancel_event, on_chunk)
        else:
            if response.status_code == 200 and existing > 0:
                # Server ignored Range: restart this file from zero.
                existing = 0
            response.raise_for_status()
            _write_stream(response, part_path, existing, cancel_event, on_chunk)

    if part_path.stat().st_size <= 0:
        raise RuntimeError(f"Downloaded file is empty: {final_path.name}")
    os.replace(part_path, final_path)


def _write_stream(response, part_path: Path, already: int, cancel_event, on_chunk):
    mode = "ab" if already > 0 else "wb"
    with open(part_path, mode) as handle:
        for chunk in response.iter_content(chunk_size=256 * 1024):
            if cancel_event is not None and cancel_event.is_set():
                raise TranscriptionCancelled("Model download cancelled.")
            if not chunk:
                continue
            handle.write(chunk)
            already += len(chunk)
            on_chunk(len(chunk), already)


def _download_model(
    model_size: str,
    dest: Path,
    progress_cb=None,
    status_cb=None,
    cancel_event=None,
) -> Path:
    """Download a faster-whisper model to *dest*, resuming partial files."""
    requests = _import_requests()
    repo = f"Systran/faster-whisper-{model_size}"
    dest.mkdir(parents=True, exist_ok=True)

    files = [name for name in _MODEL_ALL_FILES if not (dest / name).is_file()]
    if not files:
        return dest

    total_weight = sum(_MODEL_FILE_WEIGHTS.get(name, 0.005) for name in _MODEL_ALL_FILES)
    done_weight = sum(
        _MODEL_FILE_WEIGHTS.get(name, 0.005)
        for name in _MODEL_ALL_FILES
        if (dest / name).is_file()
    )

    approx_total = _MODEL_APPROX_BYTES.get(model_size, 150_000_000)
    speed_window: deque[tuple[float, int]] = deque()
    session_bytes = 0
    last_status = 0.0
    current_label = {"name": "model"}

    def report(frac: float, force: bool = False):
        nonlocal last_status
        if progress_cb:
            progress_cb(max(0.0, min(1.0, frac)))
        now = time.monotonic()
        if not force and now - last_status < 0.75:
            return
        last_status = now
        speed = 0.0
        if len(speed_window) >= 2:
            t0, b0 = speed_window[0]
            dt = now - t0
            if dt > 0:
                speed = (session_bytes - b0) / dt
        downloaded_est = approx_total * frac
        eta = ""
        if speed > 1024 and downloaded_est > 0:
            remaining = max(0.0, approx_total - downloaded_est)
            eta = f" · ~{_format_eta(remaining / speed)} left"
        speed_str = f" · {_format_bytes(speed)}/s" if speed > 0 else ""
        if status_cb:
            status_cb(
                f"Downloading {model_size} model — "
                f"{_format_bytes(downloaded_est)} / {_format_bytes(approx_total)}"
                f"{speed_str}{eta}",
                "download",
            )

    required_missing = []
    for name in files:
        # Only one vocabulary format is needed; skip the duplicate.
        if name in ("vocabulary.txt", "vocabulary.json"):
            other = "vocabulary.json" if name.endswith(".txt") else "vocabulary.txt"
            if (dest / other).is_file():
                continue

        is_required = name in _MODEL_REQUIRED_FILES
        file_weight = _MODEL_FILE_WEIGHTS.get(name, 0.005)
        final_path = dest / name
        last_error = None
        downloaded_ok = False

        for endpoint in _hf_endpoints():
            url = f"{endpoint}/{repo}/resolve/main/{name}"
            try:
                file_start_bytes = session_bytes

                def on_chunk(count: int, file_total: int, _w=file_weight, _n=name, _start=file_start_bytes):
                    nonlocal session_bytes
                    session_bytes += count
                    now = time.monotonic()
                    speed_window.append((now, session_bytes))
                    while speed_window and now - speed_window[0][0] > 8:
                        speed_window.popleft()
                    expected = max(1.0, approx_total * _w / total_weight)
                    file_frac = min(0.995, file_total / expected)
                    overall = (done_weight + _w * file_frac) / total_weight
                    current_label["name"] = _n
                    report(overall)

                _download_file_once(requests, url, final_path, cancel_event, on_chunk)
                downloaded_ok = True
                done_weight += file_weight
                session_bytes = file_start_bytes + final_path.stat().st_size
                report(done_weight / total_weight, force=True)
                if name == "vocabulary.txt" or name == "vocabulary.json":
                    # The other vocabulary format is unnecessary.
                    other = "vocabulary.json" if name.endswith(".txt") else "vocabulary.txt"
                    try:
                        (dest / other).unlink(missing_ok=True)
                    except OSError:
                        pass
                break
            except TranscriptionCancelled:
                raise
            except Exception as exc:  # try the mirror
                last_error = exc
                status = getattr(getattr(exc, "response", None), "status_code", None)
                if status == 404:
                    break
                logger.warning("Model download failed from %s (%s): %s", endpoint, name, exc)

        if not downloaded_ok:
            status = getattr(getattr(last_error, "response", None), "status_code", None)
            if status == 404 and not is_required:
                continue
            if status == 404 and is_required:
                raise RuntimeError(
                    f"Model '{model_size}' was not found on HuggingFace "
                    f"(missing {name}). Choose a different model."
                )
            raise RuntimeError(
                f"Could not download the '{model_size}' speech model ({name}). "
                f"Check your internet connection and try again. "
                f"Last error: {last_error}"
            )

    missing = [name for name in _MODEL_REQUIRED_FILES if not (dest / name).is_file()]
    if missing:
        raise RuntimeError(
            f"Speech model download incomplete (missing: {', '.join(missing)}). "
            "Delete the model folder and retry."
        )
    report(1.0, force=True)
    return dest


def ensure_model(model_size: str, *,
                 progress_callback=None, status_callback=None,
                 cancel_event=None) -> str:
    """Return a local model path, downloading it on first use if necessary."""
    existing = find_local_model(model_size)
    if existing:
        return str(existing)

    if model_size not in _MODEL_SIZES:
        # Let faster-whisper handle exotic names/repos.
        return model_size

    dest = _download_root() / f"faster-whisper-{model_size}"
    _download_model(
        model_size, dest,
        progress_cb=progress_callback,
        status_cb=status_callback,
        cancel_event=cancel_event,
    )
    return str(dest)


# ---------------------------------------------------------------------------
# Audio extraction (watchdogged)
# ---------------------------------------------------------------------------

def _has_audio_stream(video_path: str) -> bool:
    try:
        result = subprocess.run(
            [
                ve.FFPROBE_CMD, "-v", "error",
                "-select_streams", "a:0",
                "-show_entries", "stream=codec_type",
                "-of", "csv=p=0",
                video_path,
            ],
            capture_output=True, text=True, timeout=30,
        )
        return "audio" in (result.stdout or "").lower()
    except Exception as exc:
        logger.warning("Could not probe audio stream: %s", exc)
        return True  # let ffmpeg produce the definitive error


def _parse_ffmpeg_time(value: str) -> Optional[float]:
    """Parse FFmpeg progress timestamps.

    FFmpeg emits both ``out_time_us`` and ``out_time_ms`` in *microseconds*
    (a long-standing naming quirk), plus ``out_time`` as HH:MM:SS. Parsing the
    numeric form as milliseconds would overshoot by 1000x on long videos.
    """
    value = value.strip()
    if not value or value == "N/A":
        return None
    try:
        if ":" in value:
            hours, minutes, seconds = value.split(":")
            return int(hours) * 3600 + int(minutes) * 60 + float(seconds)
        return int(value) / 1_000_000.0
    except ValueError:
        return None


def extract_audio(
    video_path: str,
    audio_path: str,
    duration_s: float,
    progress_callback=None,
    cancel_event=None,
    stall_timeout: Optional[float] = None,
) -> None:
    """Extract 16 kHz mono WAV with live progress and a hard stall watchdog."""
    ve._check_ffmpeg()
    if not _has_audio_stream(video_path):
        raise RuntimeError(
            "No audio track was found in this video. Choose a video that has sound."
        )

    stall_timeout = float(
        stall_timeout if stall_timeout is not None
        else os.getenv("SHAPCUT_FFMPEG_STALL_TIMEOUT", "60")
    )
    Path(audio_path).parent.mkdir(parents=True, exist_ok=True)

    cmd = [
        ve.FFMPEG_CMD, "-hide_banner", "-nostdin", "-y",
        "-v", "error",
        "-i", video_path,
        "-map", "0:a:0",
        "-vn",
        "-acodec", "pcm_s16le",
        "-ar", "16000",
        "-ac", "1",
        "-progress", "pipe:1",
        "-stats_period", "0.5",
        "-nostats",
        "-f", "wav",
        audio_path,
    ]

    proc = subprocess.Popen(
        cmd,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        bufsize=1,
    )

    lines: queue.Queue = queue.Queue()

    def reader():
        try:
            for line in proc.stdout:
                lines.put(line)
        except Exception:
            pass
        finally:
            lines.put(None)

    reader_thread = threading.Thread(target=reader, name="ffmpeg-progress", daemon=True)
    reader_thread.start()

    tail: list[str] = []
    last_activity = time.monotonic()
    killed_for = None

    try:
        while True:
            if cancel_event is not None and cancel_event.is_set():
                killed_for = "cancelled"
                proc.kill()
                break
            try:
                line = lines.get(timeout=0.5)
            except queue.Empty:
                if time.monotonic() - last_activity > stall_timeout:
                    killed_for = "stalled"
                    proc.kill()
                    break
                continue

            if line is None:
                break

            last_activity = time.monotonic()
            line = line.strip()
            if not line:
                continue

            if line.startswith("out_time"):
                key, _, value = line.partition("=")
                seconds = _parse_ffmpeg_time(value)
                if seconds is not None and duration_s > 0 and progress_callback:
                    frac = max(0.0, min(seconds / duration_s, 1.0))
                    progress_callback(frac)
            elif line == "progress=end":
                if progress_callback:
                    progress_callback(1.0)
            elif "=" not in line:
                tail.append(line)
                if len(tail) > 30:
                    tail.pop(0)
    finally:
        if proc.poll() is None and killed_for is None:
            try:
                proc.kill()
            except OSError:
                pass
        try:
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()

    if killed_for == "cancelled":
        raise TranscriptionCancelled("Audio extraction cancelled.")
    if killed_for == "stalled":
        raise TranscriptionStalled(
            f"Audio extraction stopped responding for {int(stall_timeout)} seconds. "
            "The video may be corrupt or on a slow drive."
        )
    if proc.returncode != 0:
        details = "\n".join(tail) or "Unknown FFmpeg error"
        raise RuntimeError(f"FFmpeg could not extract audio:\n{details}")

    try:
        if os.path.getsize(audio_path) < 1024:
            raise RuntimeError("FFmpeg produced an empty audio file.")
    except OSError as exc:
        raise RuntimeError(f"Audio extraction did not create a file: {exc}") from exc


# ---------------------------------------------------------------------------
# Waveform
# ---------------------------------------------------------------------------

def compute_waveform(audio_path: str, buckets: int = 1200) -> list[float]:
    """Return normalized peak amplitudes (0..1) for a PCM WAV file."""
    peaks: list[float] = []
    with wave.open(audio_path, "rb") as wav:
        channels = wav.getnchannels()
        width = wav.getsampwidth()
        total_frames = wav.getnframes()
        if channels != 1 or width != 2:
            raise ValueError("Waveform expects 16-bit mono PCM audio.")
        if total_frames <= 0:
            return []
        buckets = max(32, min(buckets, total_frames))
        frames_per_bucket = max(1, total_frames // buckets)

        while True:
            frames = wav.readframes(frames_per_bucket)
            if not frames:
                break
            samples = array.array("h")
            samples.frombytes(frames)
            if sys.byteorder == "big":
                samples.byteswap()
            if not samples:
                continue
            peak = max(max(samples), -min(samples)) / 32768.0
            peaks.append(min(1.0, peak))

    if not peaks:
        return []

    if len(peaks) > buckets:
        peaks = peaks[:buckets]

    # Normalize so quiet recordings still render visibly.
    loudest = max(peaks)
    if loudest > 0:
        scale = 1.0 / loudest
        peaks = [min(1.0, p * scale) for p in peaks]
    return [round(p, 4) for p in peaks]


# ---------------------------------------------------------------------------
# SRT helpers
# ---------------------------------------------------------------------------

def _format_srt_time(seconds: float) -> str:
    """Convert seconds to SRT timestamp format HH:MM:SS,mmm"""
    h = int(seconds // 3600)
    m = int((seconds % 3600) // 60)
    s = int(seconds % 60)
    ms = int((seconds % 1) * 1000)
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def _segments_to_srt(segments: list[TranscriptSegment]) -> str:
    """Convert segment list to SRT subtitle format string."""
    lines = []
    for idx, seg in enumerate(segments, start=1):
        text = seg.corrected_text or seg.text
        start = _format_srt_time(seg.start)
        end = _format_srt_time(seg.end)
        lines.append(f"{idx}\n{start} --> {end}\n{text}\n")
    return "\n".join(lines)


def _parse_srt(srt_content: str) -> list[TranscriptSegment]:
    """Parse an SRT file into TranscriptSegment list."""
    segments = []
    blocks = re.split(r"\n\s*\n", srt_content.strip())
    for idx, block in enumerate(blocks):
        block = block.strip()
        if not block:
            continue
        lines = block.split("\n")
        if len(lines) < 3:
            continue
        try:
            _seq = int(lines[0])  # sequence number (ignored, re-indexed)
            time_line = lines[1]
            text = " ".join(lines[2:])
            # Parse timecodes: HH:MM:SS,mmm --> HH:MM:SS,mmm
            pattern = r"(\d+):(\d+):(\d+)[,.](\d+)\s*-->\s*(\d+):(\d+):(\d+)[,.](\d+)"
            m = re.match(pattern, time_line)
            if not m:
                continue
            sh, sm, ss, sms, eh, em, es, ems = [int(x) for x in m.groups()]
            start = sh * 3600 + sm * 60 + ss + sms / 1000
            end = eh * 3600 + em * 60 + es + ems / 1000
            segments.append(
                TranscriptSegment(id=idx, start=start, end=end, text=text)
            )
        except (ValueError, IndexError):
            continue
    return segments


def _parse_vtt(vtt_content: str) -> list[TranscriptSegment]:
    """Parse a WebVTT file into TranscriptSegment list."""
    content = re.sub(r"WEBVTT.*?\n\n", "", vtt_content, count=1)
    content = content.replace(".", ",")
    return _parse_srt(content)


# ---------------------------------------------------------------------------
# Model loading
# ---------------------------------------------------------------------------

def _pick_device() -> tuple[str, str]:
    if os.getenv("SHAPCUT_FORCE_CPU", "").strip() in ("1", "true", "yes"):
        return "cpu", "int8"
    try:
        import ctranslate2
        if ctranslate2.get_cuda_device_count() > 0:
            return "cuda", "float16"
    except Exception as exc:
        logger.debug("CUDA probe failed: %s", exc)
    return "cpu", "int8"


def _load_model(model_path: str):
    try:
        from faster_whisper import WhisperModel
    except ModuleNotFoundError as exc:
        missing = exc.name or "unknown"
        raise RuntimeError(
            f"The transcription engine is missing the Python package '{missing}'. "
            "This is a packaging problem, not a problem with your video. "
            "Please reinstall ShapCut. "
            f"(Details: {exc})"
        ) from exc
    except Exception as exc:
        raise RuntimeError(
            f"The transcription engine could not start ({exc.__class__.__name__}: {exc}). "
            "Please reinstall ShapCut."
        ) from exc

    device, compute_type = _pick_device()
    key = (str(model_path), device, compute_type)

    with _MODEL_CACHE_LOCK:
        cached = _MODEL_CACHE.get(key)
    if cached is not None:
        return cached, device

    cpu_threads = min(16, max(4, os.cpu_count() or 4))
    kwargs = dict(
        device=device,
        compute_type=compute_type,
        cpu_threads=cpu_threads,
        num_workers=1,
    )

    try:
        model = WhisperModel(str(model_path), **kwargs)
    except Exception as exc:
        if device == "cuda":
            logger.warning("CUDA model load failed (%s); falling back to CPU.", exc)
            device, compute_type = "cpu", "int8"
            key = (str(model_path), device, compute_type)
            kwargs.update(device=device, compute_type=compute_type)
            model = WhisperModel(str(model_path), **kwargs)
        else:
            raise RuntimeError(
                f"Could not load the speech model '{Path(model_path).name}': {exc}. "
                "Delete the model folder and retry, or choose a different model."
            ) from exc

    with _MODEL_CACHE_LOCK:
        _MODEL_CACHE[key] = model
    return model, device


# ---------------------------------------------------------------------------
# Main transcription function
# ---------------------------------------------------------------------------

def transcribe_video(
    video_path: str,
    model_size: str = "tiny",
    language: Optional[str] = None,
    word_timestamps: bool = False,
    temp_dir: Optional[str] = None,
    progress_callback=None,
    status_callback=None,
    segment_callback=None,
    waveform_callback=None,
    cancel_event=None,
    audio_path: Optional[str] = None,
    keep_audio: bool = False,
) -> tuple[list[TranscriptSegment], str, float]:
    """
    Transcribe a video locally.

    Args:
        video_path: Path to the video file.
        model_size: tiny/base/small/medium/large-v3, or a local model directory.
        language: ISO language code or None for auto-detect.
        word_timestamps: Word-level timestamps are slower and the editor does
            not use them, so they are off by default.
        temp_dir: Directory for temporary audio when audio_path is not supplied.
        progress_callback: Receives overall fraction 0..1 (monotonic).
        status_callback: Receives (message, stage) for the UI.
        segment_callback: Receives each TranscriptSegment as it is decoded.
        waveform_callback: Receives a list of 0..1 peaks after extraction.
        cancel_event: threading.Event used to cancel cooperatively.
        audio_path: Optional pre-extracted WAV path (reused when valid).
        keep_audio: Keep the generated WAV after transcription.
    """
    video_path = str(Path(video_path).resolve())
    if not os.path.exists(video_path):
        raise FileNotFoundError(f"Video not found: {video_path}")

    reporter = _Reporter(progress_callback, status_callback)

    # Overall progress layout. A bundled model skips the download segment,
    # so normal runs move quickly from extraction to transcription.
    EXTRACT_START = 0.02
    EXTRACT_END = 0.32
    WAVEFORM_END = 0.35
    DOWNLOAD_START = 0.35
    DOWNLOAD_END = 0.60
    LOAD_END = 0.66
    TRANSCRIBE_END = 0.99

    reporter.emit(0.01, "Checking video…", "prepare", force=True)

    duration = _get_video_duration(video_path)

    # ── Audio path / extraction ──────────────────────────────────────────
    created_audio = False
    have_audio = False
    if audio_path:
        audio_path = str(Path(audio_path))
        if _is_readable_wav(audio_path):
            have_audio = True
            reporter.emit(EXTRACT_END, "Reusing extracted audio", "extract", force=True)
        elif os.path.exists(audio_path):
            # Truncated/corrupt cache: overwrite it at the same path.
            logger.warning("Replacing unreadable cached audio: %s", audio_path)
        else:
            logger.info("Extracting audio to %s", audio_path)

    if not have_audio:
        if not audio_path:
            if temp_dir:
                tmp = str(temp_dir)
            else:
                import tempfile
                tmp = os.path.join(tempfile.gettempdir(), "ShapCutData", "tmp")
            os.makedirs(tmp, exist_ok=True)
            audio_path = os.path.join(tmp, f"{uuid.uuid4().hex}.wav")
        else:
            parent = os.path.dirname(audio_path)
            if parent:
                os.makedirs(parent, exist_ok=True)
        created_audio = True

        reporter.emit(EXTRACT_START, "Extracting audio track…", "extract", force=True)

        def on_extract(frac: float):
            overall = EXTRACT_START + max(0.0, min(frac, 1.0)) * (EXTRACT_END - EXTRACT_START)
            pct = int(overall * 100)
            reporter.emit(overall, f"Extracting audio… {int(frac * 100)}%", "extract")

        try:
            extract_audio(
                video_path, audio_path, duration,
                progress_callback=on_extract,
                cancel_event=cancel_event,
            )
        except Exception:
            try:
                if created_audio and os.path.exists(audio_path):
                    os.remove(audio_path)
            except OSError:
                pass
            raise

        reporter.emit(EXTRACT_END, "Audio extracted", "extract", force=True)

    # ── Waveform ─────────────────────────────────────────────────────────
    if waveform_callback:
        try:
            reporter.status("Preparing audio waveform…", "waveform")
            peaks = compute_waveform(audio_path)
            if peaks:
                waveform_callback(peaks)
        except Exception:
            logger.exception("Waveform generation failed (transcription continues)")
    reporter.emit(WAVEFORM_END)

    try:
        # ── Model resolution/download ────────────────────────────────────
        if cancel_event is not None and cancel_event.is_set():
            raise TranscriptionCancelled("Transcription cancelled.")

        local_model = find_local_model(model_size)
        if local_model:
            reporter.emit(DOWNLOAD_END, "Speech model ready", "download", force=True)
            model_path = str(local_model)
        else:
            reporter.status(f"Preparing {model_size} speech model…", "download")
            model_path = ensure_model(
                model_size,
                progress_callback=lambda frac: reporter.emit(
                    DOWNLOAD_START + max(0.0, min(frac, 1.0)) * (DOWNLOAD_END - DOWNLOAD_START)
                ),
                status_callback=lambda msg, stage=None: reporter.status(msg, stage or "download"),
                cancel_event=cancel_event,
            )
            reporter.emit(DOWNLOAD_END, "Speech model ready", "download", force=True)

        if cancel_event is not None and cancel_event.is_set():
            raise TranscriptionCancelled("Transcription cancelled.")

        # ── Load model ───────────────────────────────────────────────────
        reporter.emit(DOWNLOAD_END, "Loading speech model…", "load", force=True)
        model, device = _load_model(model_path)
        reporter.emit(LOAD_END, f"Speech model loaded ({device.upper()})", "load", force=True)

        # ── Transcribe ───────────────────────────────────────────────────
        reporter.status("Transcribing speech…", "transcribe")
        stall_timeout = float(os.getenv("SHAPCUT_STALL_TIMEOUT", "120"))
        # The engine pre-scans the whole file (voice activity + language
        # detection) before it can yield the first segment. On multi-hour
        # audio that legitimately takes minutes, so give the first segment a
        # larger, duration-aware budget while keeping the strict timeout once
        # captions start flowing.
        default_first = min(900.0, max(stall_timeout, duration * 0.15))
        first_segment_timeout = float(
            os.getenv("SHAPCUT_FIRST_SEGMENT_TIMEOUT", str(default_first))
        )
        transcribe_started_at = time.monotonic()
        first_segment_at: Optional[float] = None
        last_heartbeat = transcribe_started_at
        heartbeat_interval = float(os.getenv("SHAPCUT_HEARTBEAT_INTERVAL", "10"))

        segment_queue: queue.Queue = queue.Queue(maxsize=48)
        stop_event = threading.Event()
        info_holder: dict = {"info": None}

        def producer():
            stream = None
            yielded = 0
            for use_vad in (True, False):
                try:
                    transcribe_kwargs = dict(
                        language=language,
                        beam_size=1,
                        temperature=0.0,
                        word_timestamps=bool(word_timestamps),
                        vad_filter=use_vad,
                        vad_parameters=(
                            {"min_silence_duration_ms": 500, "speech_pad_ms": 200}
                            if use_vad else None
                        ),
                        condition_on_previous_text=False,
                        without_timestamps=False,
                    )
                    if language is None:
                        # Tiny's first-window language ID is unreliable on
                        # accented speech (it picks e.g. Yoruba at 0.45 and
                        # hallucinates). Try up to four windows and require
                        # real confidence before committing.
                        transcribe_kwargs.update(
                            language_detection_segments=4,
                            language_detection_threshold=0.6,
                        )
                    stream, info = model.transcribe(audio_path, **transcribe_kwargs)
                    info_holder["info"] = info
                    for seg in stream:
                        if stop_event.is_set():
                            return
                        if cancel_event is not None and cancel_event.is_set():
                            return
                        while not stop_event.is_set():
                            try:
                                segment_queue.put(("segment", seg), timeout=0.5)
                                break
                            except queue.Full:
                                continue
                        yielded += 1
                    if not stop_event.is_set():
                        segment_queue.put(("done", None))
                    return
                except Exception as exc:
                    if use_vad and yielded == 0:
                        logger.warning("VAD unavailable (%s); retrying without VAD", exc)
                        try:
                            segment_queue.put(("status", "Voice activity filter unavailable; continuing without it"))
                        except queue.Full:
                            pass
                        continue
                    if not stop_event.is_set():
                        try:
                            segment_queue.put(("error", exc), timeout=2)
                        except queue.Full:
                            pass
                    return
                finally:
                    try:
                        if stream is not None:
                            stream.close()
                    except Exception:
                        pass

        producer_thread = threading.Thread(
            target=producer, name="whisper-producer", daemon=True
        )
        producer_thread.start()

        segments: list[TranscriptSegment] = []
        last_activity = transcribe_started_at

        try:
            while True:
                if cancel_event is not None and cancel_event.is_set():
                    stop_event.set()
                    raise TranscriptionCancelled("Transcription cancelled.")

                try:
                    kind, payload = segment_queue.get(timeout=0.5)
                except queue.Empty:
                    now = time.monotonic()
                    if first_segment_at is None:
                        waited = now - transcribe_started_at
                        if waited > first_segment_timeout:
                            stop_event.set()
                            raise TranscriptionStalled(
                                f"The speech engine produced no captions in "
                                f"{int(waited)} seconds. Cancel and retry, or try "
                                "a shorter video."
                            )
                        # Keep the UI/backend watchdog alive and show that the
                        # engine is still analysing long audio.
                        if now - last_heartbeat >= heartbeat_interval:
                            last_heartbeat = now
                            reporter.emit(
                                LOAD_END,
                                f"Listening for speech… {int(waited)}s",
                                "transcribe",
                                force=True,
                            )
                    elif now - last_activity > stall_timeout:
                        stop_event.set()
                        raise TranscriptionStalled(
                            f"The speech engine stopped responding for "
                            f"{int(stall_timeout)} seconds. Try a shorter video."
                        )
                    continue

                last_activity = time.monotonic()

                if kind == "status":
                    reporter.status(str(payload), "transcribe")
                    continue
                if kind == "done":
                    break
                if kind == "error":
                    raise payload

                seg = payload
                if first_segment_at is None:
                    first_segment_at = time.monotonic()
                idx = len(segments)
                frac = 0.0
                if duration > 0:
                    frac = max(0.0, min(float(seg.end) / duration, 1.0))
                overall = LOAD_END + frac * (TRANSCRIBE_END - LOAD_END)
                pct = int(overall * 100)
                reporter.emit(overall, f"Transcribing… {pct}%", "transcribe")

                words = []
                if word_timestamps and getattr(seg, "words", None):
                    words = [
                        WordTimestamp(
                            word=w.word,
                            start=w.start,
                            end=w.end,
                            probability=getattr(w, "probability", 1.0),
                        )
                        for w in seg.words
                    ]

                transcript_seg = TranscriptSegment(
                    id=idx,
                    start=float(seg.start),
                    end=float(seg.end),
                    text=seg.text.strip(),
                    words=words,
                )
                segments.append(transcript_seg)
                if segment_callback:
                    try:
                        segment_callback(transcript_seg)
                    except Exception:
                        logger.exception("segment callback failed")
        finally:
            stop_event.set()

        info = info_holder.get("info")
        detected_lang = getattr(info, "language", None) or language or "unknown"
        if duration <= 0 and info is not None:
            duration = float(getattr(info, "duration", 0.0) or 0.0)

        logger.info(
            "Transcription done: %s segments, lang=%s, model=%s, device=%s",
            len(segments), detected_lang, Path(model_path).name, device,
        )
        reporter.emit(TRANSCRIBE_END, "Transcription complete", "transcribe", force=True)
        return segments, detected_lang, duration

    finally:
        if not keep_audio:
            try:
                if os.path.exists(audio_path):
                    os.remove(audio_path)
            except OSError:
                pass


def _get_video_duration(video_path: str) -> float:
    """Return video duration in seconds using ffprobe."""
    ve._check_ffmpeg()
    cmd = [
        ve.FFPROBE_CMD, "-v", "quiet",
        "-show_entries", "format=duration",
        "-of", "csv=p=0",
        video_path,
    ]
    try:
        result = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
        return float(result.stdout.strip())
    except (ValueError, subprocess.SubprocessError):
        return 0.0


# ---------------------------------------------------------------------------
# Engine health
# ---------------------------------------------------------------------------

def get_engine_status() -> dict:
    """Report whether the local transcription engine can run."""
    missing = []
    for module in (
        "faster_whisper", "ctranslate2", "av", "onnxruntime",
        "requests", "huggingface_hub",
    ):
        try:
            if importlib.util.find_spec(module) is None:
                missing.append(module)
        except Exception:
            missing.append(module)

    device, compute_type = _pick_device()
    local_models = {}
    for size in _MODEL_SIZES:
        found = find_local_model(size)
        if found:
            local_models[size] = str(found)

    return {
        "available": not missing,
        "missing_packages": missing,
        "device": device,
        "compute_type": compute_type,
        "cpu_count": os.cpu_count(),
        "models": local_models,
        "models_dir": str(_download_root(create=False)),
    }


# ---------------------------------------------------------------------------
# Import existing subtitle file
# ---------------------------------------------------------------------------

def load_subtitle_file(file_path: str) -> list[TranscriptSegment]:
    """Load an existing SRT or VTT subtitle file and convert to segments."""
    file_path = Path(file_path)
    if not file_path.exists():
        raise FileNotFoundError(f"Subtitle file not found: {file_path}")

    content = file_path.read_text(encoding="utf-8", errors="replace")
    ext = file_path.suffix.lower()

    if ext == ".srt":
        return _parse_srt(content)
    elif ext in (".vtt", ".webvtt"):
        return _parse_vtt(content)
    else:
        raise ValueError(f"Unsupported subtitle format: {ext}")


# ---------------------------------------------------------------------------
# Export subtitles
# ---------------------------------------------------------------------------

def export_srt(segments: list[TranscriptSegment], output_path: str) -> str:
    """Write segments as an SRT file. Returns the output path."""
    srt_content = _segments_to_srt(segments)
    output_path = str(output_path)
    with open(output_path, "w", encoding="utf-8") as f:
        f.write(srt_content)
    return output_path
