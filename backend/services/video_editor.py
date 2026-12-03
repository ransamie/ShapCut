"""
Video Editor Service — cuts and exports video segments using FFmpeg.

Features:
  - Lossless (stream-copy) cutting when possible, re-encode fallback
  - Concatenation of multiple cuts into a single short
  - Optional burned-in subtitles
  - Progress tracking via callback
  - Export multiple cuts as separate files
"""

import os
import uuid
import json
import subprocess
import logging
import tempfile
from pathlib import Path
from typing import Optional, Callable

logger = logging.getLogger("shapcut.video_editor")


# ---------------------------------------------------------------------------
# Internal helpers
# ---------------------------------------------------------------------------

import urllib.request
import zipfile
import shutil
import sys

FFMPEG_CMD = "ffmpeg"
FFPROBE_CMD = "ffprobe"


def _is_valid_binary(path: Optional[Path]) -> bool:
    """Return True if path points to a non-empty binary file (skipping WindowsApps stubs)."""
    if not path:
        return False
    try:
        if not path.is_file() or path.stat().st_size == 0:
            return False
        if sys.platform == "win32" and "\\microsoft\\windowsapps\\" in str(path).lower():
            return False
        if sys.platform != "win32" and not os.access(path, os.X_OK):
            return False
        return True
    except OSError:
        return False


def _get_user_bin_dir() -> Path:
    """Return ShapCut's persistent per-user bin directory matching Electron userData/bin."""
    if sys.platform == "win32":
        appdata = os.environ.get("APPDATA")
        if appdata:
            return Path(appdata) / "ShapCut" / "bin"
    elif sys.platform == "darwin":
        return Path.home() / "Library" / "Application Support" / "ShapCut" / "bin"
    else:
        xdg_config = os.environ.get("XDG_CONFIG_HOME")
        base = Path(xdg_config) if xdg_config else Path.home() / ".config"
        return base / "ShapCut" / "bin"
    return Path(__file__).parent.parent / "bin"


def _get_system_search_dirs() -> list[Path]:
    """Return system PATH directories followed by common OS install locations."""
    dirs: list[Path] = []
    seen: set[str] = set()

    def add_dir(p: Optional[Path]) -> None:
        if not p:
            return
        key = str(p).lower() if sys.platform == "win32" else str(p)
        if key not in seen:
            seen.add(key)
            dirs.append(p)

    for entry in os.environ.get("PATH", "").split(os.pathsep):
        cleaned = entry.strip().strip('"')
        if cleaned:
            add_dir(Path(cleaned))

    if sys.platform == "win32":
        program_files = Path(os.environ.get("ProgramFiles", r"C:\Program Files"))
        program_files_x86 = Path(os.environ.get("ProgramFiles(x86)", r"C:\Program Files (x86)"))
        local_appdata = os.environ.get("LOCALAPPDATA", "")
        program_data = Path(os.environ.get("ProgramData", r"C:\ProgramData"))
        home = Path.home()

        add_dir(Path(r"C:\ffmpeg\bin"))
        add_dir(Path(r"C:\ffmpeg"))
        add_dir(program_files / "ffmpeg" / "bin")
        add_dir(program_files_x86 / "ffmpeg" / "bin")
        if local_appdata:
            add_dir(Path(local_appdata) / "Microsoft" / "WinGet" / "Links")
            add_dir(Path(local_appdata) / "Programs" / "ffmpeg" / "bin")
            winget_pkgs = Path(local_appdata) / "Microsoft" / "WinGet" / "Packages"
            if winget_pkgs.is_dir():
                try:
                    for pkg in winget_pkgs.iterdir():
                        if pkg.is_dir() and "ffmpeg" in pkg.name.lower():
                            for match in pkg.glob("**/ffmpeg.exe"):
                                if _is_valid_binary(match):
                                    add_dir(match.parent)
                                    break
                except OSError:
                    pass
        add_dir(program_data / "chocolatey" / "bin")
        add_dir(home / "scoop" / "shims")
        add_dir(home / "scoop" / "apps" / "ffmpeg" / "current" / "bin")
    elif sys.platform == "darwin":
        for d in ("/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin", "/usr/bin"):
            add_dir(Path(d))
        add_dir(Path.home() / ".local" / "bin")
    else:
        for d in ("/usr/local/bin", "/usr/bin", "/bin", "/snap/bin", "/var/lib/flatpak/exports/bin"):
            add_dir(Path(d))
        add_dir(Path.home() / ".local" / "bin")

    return dirs


def _find_pair_in_dirs(dirs: list[Path], exe_name: str, probe_name: str) -> tuple[Optional[str], Optional[str]]:
    first_ffmpeg: Optional[str] = None
    first_ffprobe: Optional[str] = None
    for d in dirs:
        ff = d / exe_name
        fp = d / probe_name
        has_ff = _is_valid_binary(ff)
        has_fp = _is_valid_binary(fp)
        if has_ff and has_fp:
            return str(ff), str(fp)
        if has_ff and not first_ffmpeg:
            first_ffmpeg = str(ff)
        if has_fp and not first_ffprobe:
            first_ffprobe = str(fp)
    return first_ffmpeg, first_ffprobe


def _check_ffmpeg() -> None:
    """Resolve ffmpeg & ffprobe: explicit Electron env -> PC PATH/common dirs -> user cache -> local dirs -> download."""
    global FFMPEG_CMD, FFPROBE_CMD

    exe_name = "ffmpeg.exe" if sys.platform == "win32" else "ffmpeg"
    probe_name = "ffprobe.exe" if sys.platform == "win32" else "ffprobe"

    # 1. Check explicit paths supplied by Electron (SHAPCUT_FFMPEG_PATH / SHAPCUT_FFPROBE_PATH)
    env_ffmpeg = os.environ.get("SHAPCUT_FFMPEG_PATH")
    env_ffprobe = os.environ.get("SHAPCUT_FFPROBE_PATH")
    resolved_ffmpeg = env_ffmpeg if env_ffmpeg and _is_valid_binary(Path(env_ffmpeg)) else None
    resolved_ffprobe = env_ffprobe if env_ffprobe and _is_valid_binary(Path(env_ffprobe)) else None
    if resolved_ffmpeg and not resolved_ffprobe:
        sibling_probe = Path(resolved_ffmpeg).with_name(probe_name)
        if _is_valid_binary(sibling_probe):
            resolved_ffprobe = str(sibling_probe)

    if resolved_ffmpeg and resolved_ffprobe:
        FFMPEG_CMD = resolved_ffmpeg
        FFPROBE_CMD = resolved_ffprobe
        return

    # 2. Check the user's PC first (system PATH + common OS install locations)
    pc_ff, pc_fp = _find_pair_in_dirs(_get_system_search_dirs(), exe_name, probe_name)
    if not pc_ff:
        which_ff = shutil.which("ffmpeg")
        if which_ff and _is_valid_binary(Path(which_ff)):
            pc_ff = which_ff
    if not pc_fp:
        which_fp = shutil.which("ffprobe")
        if which_fp and _is_valid_binary(Path(which_fp)):
            pc_fp = which_fp

    resolved_ffmpeg = resolved_ffmpeg or pc_ff
    resolved_ffprobe = resolved_ffprobe or pc_fp
    if resolved_ffmpeg and resolved_ffprobe:
        FFMPEG_CMD = resolved_ffmpeg
        FFPROBE_CMD = resolved_ffprobe
        return

    # 3. Check ShapCut's persistent per-user bin cache (preserved across reinstalls/updates)
    user_bin_dir = _get_user_bin_dir()
    cache_ff, cache_fp = _find_pair_in_dirs([user_bin_dir], exe_name, probe_name)
    resolved_ffmpeg = resolved_ffmpeg or cache_ff
    resolved_ffprobe = resolved_ffprobe or cache_fp
    if resolved_ffmpeg and resolved_ffprobe:
        FFMPEG_CMD = resolved_ffmpeg
        FFPROBE_CMD = resolved_ffprobe
        return

    # 4. Check local dev / packaged backend directories
    local_dirs = [
        Path(__file__).parent.parent / "bin",
        Path(sys.executable).parent,
    ]
    local_ff, local_fp = _find_pair_in_dirs(local_dirs, exe_name, probe_name)
    resolved_ffmpeg = resolved_ffmpeg or local_ff
    resolved_ffprobe = resolved_ffprobe or local_fp
    if resolved_ffmpeg and resolved_ffprobe:
        FFMPEG_CMD = resolved_ffmpeg
        FFPROBE_CMD = resolved_ffprobe
        return

    if sys.platform != "win32":
        raise EnvironmentError(
            "ffmpeg/ffprobe is not installed or not on PATH. "
            "Please install it via your package manager (e.g. apt install ffmpeg or brew install ffmpeg)"
        )

    logger.info("FFmpeg not found on PC. Downloading commercial-safe LGPL FFmpeg into user cache...")
    user_bin_dir.mkdir(parents=True, exist_ok=True)
    ffmpeg_exe = user_bin_dir / "ffmpeg.exe"
    ffprobe_exe = user_bin_dir / "ffprobe.exe"
    zip_path = user_bin_dir / "ffmpeg.zip"
    url = "https://github.com/BtbN/FFmpeg-Builds/releases/download/latest/ffmpeg-master-latest-win64-lgpl.zip"

    urllib.request.urlretrieve(url, zip_path)

    logger.info("Extracting FFmpeg...")
    with zipfile.ZipFile(zip_path, 'r') as zip_ref:
        for file_info in zip_ref.infolist():
            if file_info.filename.endswith('ffmpeg.exe'):
                file_info.filename = "ffmpeg.exe"
                zip_ref.extract(file_info, user_bin_dir)
            elif file_info.filename.endswith('ffprobe.exe'):
                file_info.filename = "ffprobe.exe"
                zip_ref.extract(file_info, user_bin_dir)

    if zip_path.exists():
        zip_path.unlink()

    FFMPEG_CMD = str(ffmpeg_exe)
    FFPROBE_CMD = str(ffprobe_exe)
    logger.info("LGPL FFmpeg downloaded successfully.")


def _format_ffmpeg_time(seconds: float) -> str:
    """Format seconds as HH:MM:SS.mmm for ffmpeg -ss / -to arguments."""
    h = int(seconds // 3600)
    m = int((seconds % 3600) // 60)
    s = seconds % 60
    return f"{h:02d}:{m:02d}:{s:06.3f}"


def _get_video_info(video_path: str) -> dict:
    """Return basic video metadata dict via ffprobe with OpenCV fallback."""
    _check_ffmpeg()
    try:
        cmd = [
            FFPROBE_CMD, "-v", "quiet",
            "-print_format", "json",
            "-show_streams", "-show_format",
            video_path,
        ]
        result = subprocess.run(cmd, capture_output=True, text=True)
        if result.returncode == 0:
            return json.loads(result.stdout)
    except Exception as e:
        logger.warning(f"ffprobe failed ({e}), falling back to OpenCV")

    # Fallback to OpenCV
    try:
        import cv2
        cap = cv2.VideoCapture(video_path)
        fps = cap.get(cv2.CAP_PROP_FPS) or 25.0
        frame_count = cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0
        duration = frame_count / fps if fps > 0 else 0.0
        width = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH) or 0)
        height = int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT) or 0)
        cap.release()
        return {
            "format": {"duration": str(duration)},
            "streams": [{"width": width, "height": height, "codec_type": "video"}]
        }
    except Exception as e:
        logger.warning(f"OpenCV fallback also failed ({e})")
        return {"format": {"duration": "0.0"}, "streams": []}


def _cut_segment(
    video_path: str,
    start: float,
    end: float,
    output_path: str,
    use_stream_copy: bool = False,
    crf: int = 23,
    aspect_ratio: str = "horizontal",
    subtitle_path: Optional[str] = None,
) -> None:
    """
    Extract a sub-clip using FFmpeg.
    """
    if aspect_ratio in ["vertical", "vertical-ai"] or subtitle_path:
        use_stream_copy = False

    is_ai_tracking = (aspect_ratio == "vertical-ai")
    
    # If AI tracking, we first extract the full 16:9 clip to a temporary file
    actual_output_path = output_path
    if is_ai_tracking:
        import tempfile
        import os
        tmp_fd, actual_output_path = tempfile.mkstemp(suffix=".mp4")
        os.close(tmp_fd)

    if use_stream_copy:
        cmd = [
            FFMPEG_CMD, "-y",
            "-ss", _format_ffmpeg_time(start),
            "-to", _format_ffmpeg_time(end),
            "-i", video_path,
            "-c", "copy",
            actual_output_path,
        ]
    else:
        cmd = [
            FFMPEG_CMD, "-y",
            "-ss", _format_ffmpeg_time(start),
            "-to", _format_ffmpeg_time(end),
            "-i", video_path,
        ]
        vf_filters = []
        if aspect_ratio == "vertical": # Static center crop
            vf_filters.append("crop=ih*9/16:ih")
            
        if subtitle_path and not is_ai_tracking:
            srt_escaped = subtitle_path.replace("\\", "/").replace(":", "\\:")
            vf_filters.append(f"subtitles='{srt_escaped}'")
            
        cmd_encode = [
            "-c:v", "libx264",
            "-crf", str(crf),
            "-preset", "fast",
            "-c:a", "aac",
            "-b:a", "128k"
        ]
        
        if vf_filters:
            cmd.extend(["-vf", ",".join(vf_filters)])
            
        cmd.extend(cmd_encode)
        cmd.append(actual_output_path)
    result = subprocess.run(cmd, capture_output=True, text=True)
    if result.returncode != 0:
        if is_ai_tracking and os.path.exists(actual_output_path):
            os.remove(actual_output_path)
        raise RuntimeError(
            f"FFmpeg cut failed for [{start}-{end}]:\n{result.stderr}"
        )
        
    if is_ai_tracking:
        try:
            from services.ai_tracking import apply_ai_tracking
            apply_ai_tracking(actual_output_path, output_path, crf=crf, subtitle_path=subtitle_path)
        finally:
            if os.path.exists(actual_output_path):
                os.remove(actual_output_path)


def _burn_subtitles(
    video_path: str,
    srt_path: str,
    output_path: str,
    crf: int = 23,
    aspect_ratio: str = "horizontal",
) -> None:
    """Burn SRT subtitles into video using ffmpeg subtitle filter."""
    # Escape path for ffmpeg filter (Windows backslashes need escaping)
    srt_escaped = srt_path.replace("\\", "/").replace(":", "\\:")
    
    vf_filter = f"subtitles='{srt_escaped}'"
    if aspect_ratio == "vertical":
        vf_filter = f"crop=ih*9/16:ih,{vf_filter}"
    # If aspect_ratio == "vertical-ai", the video is ALREADY cropped to 9:16 by apply_ai_tracking
    # so we just apply subtitles directly to the 9:16 frame.
        
    cmd = [
        FFMPEG_CMD, "-y",
        "-i", video_path,
        "-vf", vf_filter,
        "-c:v", "libx264",
        "-crf", str(crf),
        "-preset", "fast",
        "-c:a", "aac",
        "-b:a", "128k",
        output_path,
    ]
    result = subprocess.run(cmd, capture_output=True, text=True)
    if result.returncode != 0:
        raise RuntimeError(f"FFmpeg subtitle burn failed:\n{result.stderr}")


def _build_concat_list(segment_paths: list[str], list_path: str) -> None:
    """Write an ffmpeg concat demuxer list file."""
    with open(list_path, "w", encoding="utf-8") as f:
        for p in segment_paths:
            # ffmpeg concat list uses forward slashes
            safe_path = p.replace("\\", "/")
            f.write(f"file '{safe_path}'\n")


def _concatenate_segments(
    segment_paths: list[str],
    output_path: str,
) -> None:
    """Concatenate pre-cut segments using ffmpeg concat demuxer (lossless)."""
    list_path = output_path + ".txt"
    _build_concat_list(segment_paths, list_path)
    cmd = [
        FFMPEG_CMD, "-y",
        "-f", "concat",
        "-safe", "0",
        "-i", list_path,
        "-c", "copy",
        output_path,
    ]
    result = subprocess.run(cmd, capture_output=True, text=True)
    try:
        os.remove(list_path)
    except OSError:
        pass
    if result.returncode != 0:
        raise RuntimeError(f"FFmpeg concat failed:\n{result.stderr}")


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------

def cut_and_export(
    video_path: str,
    cuts: list[dict],
    output_dir: str,
    output_format: str = "mp4",
    burn_subtitles: bool = False,
    subtitle_path: Optional[str] = None,
    crf: int = 23,
    export_individual: bool = True,
    export_merged: bool = True,
    aspect_ratio: str = "horizontal",
    progress_callback: Optional[Callable[[str, float], None]] = None,
) -> list[str]:
    """
    Cut video based on a list of time ranges and export clips.

    Args:
        video_path: Path to input video.
        cuts: List of dicts [{start, end, title}].
        output_dir: Directory to write output files.
        output_format: Output container format (mp4/mov/webm).
        burn_subtitles: Whether to burn SRT into each clip.
        subtitle_path: Path to the SRT file (required if burn_subtitles=True).
        crf: H.264 CRF quality value.
        export_individual: If True, export each cut as a separate file.
        export_merged: If True, export all cuts merged into one file.
        aspect_ratio: "horizontal" or "vertical".
        progress_callback: Optional fn(step_name, 0-100) for progress updates.

    Returns:
        List of output file paths.
    """
    _check_ffmpeg()
    os.makedirs(output_dir, exist_ok=True)

    if not cuts:
        raise ValueError("No cuts provided for export.")

    output_files: list[str] = []
    total_cuts = len(cuts)
    tmp_segments: list[str] = []

    def _report(step: str, pct: float):
        logger.info(f"[{pct:.0f}%] {step}")
        if progress_callback:
            progress_callback(step, pct)

    with tempfile.TemporaryDirectory(prefix="shapcut_") as tmp_dir:

        for i, cut in enumerate(cuts):
            start = float(cut["start"])
            end = float(cut["end"])
            raw_title = cut.get("title", f"cut_{i+1}")
            # Sanitize title for filename
            safe_title = "".join(
                c for c in raw_title if c.isalnum() or c in " _-"
            ).strip()[:40].replace(" ", "_") or f"cut_{i+1}"

            base_pct = (i / total_cuts) * 80
            _report(f"Cutting clip {i+1}/{total_cuts}: {safe_title}", base_pct)

            tmp_path = os.path.join(tmp_dir, f"seg_{i:04d}.{output_format}")
            _cut_segment(
                video_path, start, end, tmp_path,
                use_stream_copy=not burn_subtitles and aspect_ratio == "horizontal", 
                crf=crf,
                aspect_ratio=aspect_ratio,
                subtitle_path=subtitle_path if burn_subtitles else None
            )

            tmp_segments.append(tmp_path)

            if export_individual:
                out_path = os.path.join(
                    output_dir, f"{safe_title}.{output_format}"
                )
                import shutil
                shutil.copy2(tmp_path, out_path)
                output_files.append(out_path)
                _report(f"Saved: {os.path.basename(out_path)}", base_pct + (1/total_cuts)*40)

        if export_merged and len(tmp_segments) > 1:
            _report("Merging all clips…", 85)
            merged_path = os.path.join(output_dir, f"merged_short.{output_format}")
            _concatenate_segments(tmp_segments, merged_path)
            output_files.append(merged_path)
            _report("Merge complete", 100)
        elif export_merged and len(tmp_segments) == 1:
            import shutil
            merged_path = os.path.join(output_dir, f"merged_short.{output_format}")
            shutil.copy2(tmp_segments[0], merged_path)
            output_files.append(merged_path)

    _report("Export complete", 100)
    return output_files


def export_srt_for_cuts(
    all_segments: list,
    cuts: list[dict],
    output_path: str,
) -> str:
    """
    Export a new SRT file whose timestamps are relative to the merged export.
    Handles timeline re-zeroing so that subtitles match the exported video.
    """
    from services.transcription import export_srt, _format_srt_time
    from models.schemas import TranscriptSegment

    timeline_offset = 0.0
    output_segments: list[TranscriptSegment] = []
    new_id = 0

    for cut in cuts:
        cut_start = float(cut["start"])
        cut_end = float(cut["end"])
        cut_duration = cut_end - cut_start

        # Collect segments that overlap this cut
        for seg in all_segments:
            if seg.end <= cut_start or seg.start >= cut_end:
                continue
            # Clamp to cut window
            rel_start = max(seg.start, cut_start) - cut_start + timeline_offset
            rel_end = min(seg.end, cut_end) - cut_start + timeline_offset
            text = seg.corrected_text or seg.text
            output_segments.append(
                TranscriptSegment(
                    id=new_id,
                    start=rel_start,
                    end=rel_end,
                    text=text,
                )
            )
            new_id += 1

        timeline_offset += cut_duration

    return export_srt(output_segments, output_path)
