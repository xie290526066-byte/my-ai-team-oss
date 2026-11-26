"""Persistent lazy JSONL stdin/stdout offline STT worker for my-ai-team.

Uses local faster-whisper on CPU (int8, 0 MB VRAM) with HF_HUB_OFFLINE=1
so voice recognition works 100% offline, privately, and without touching GPU VRAM.
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

import numpy as np

os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["TOKENIZERS_PARALLELISM"] = "false"

SAMPLE_RATE = 16000

# Temporary file suffixes from detectAudioFormat -> libavformat input demuxer.
INPUT_DEMUXERS = {
    ".webm": "matroska",
    ".ogg": "ogg",
    ".wav": "wav",
    ".flac": "flac",
    ".m4a": "mov",
    ".3gp": "mov",
    ".amr": "amr",
    ".mp3": "mp3",
    ".aac": "aac",
}


def _decode_with_pyav(audio_path, demuxer):
    import av

    chunks = []
    resampler = av.AudioResampler(format="flt", layout="mono", rate=SAMPLE_RATE)
    with av.open(
        audio_path,
        format=demuxer,
        container_options={"protocol_whitelist": "file", "format_whitelist": demuxer},
    ) as container:
        audio_streams = [s for s in container.streams if s.type == "audio"]
        if not audio_streams:
            raise ValueError("No audio stream found in file")
        stream = audio_streams[0]
        for frame in container.decode(stream):
            resampled = resampler.resample(frame)
            if not resampled:
                continue
            frames = resampled if isinstance(resampled, list) else [resampled]
            for rf in frames:
                arr = rf.to_ndarray()
                chunks.append(np.asarray(arr, dtype=np.float32).reshape(-1))
        flushed = resampler.resample(None)
        if flushed:
            frames = flushed if isinstance(flushed, list) else [flushed]
            for rf in frames:
                arr = rf.to_ndarray()
                chunks.append(np.asarray(arr, dtype=np.float32).reshape(-1))
    if not chunks:
        return np.zeros((0,), dtype=np.float32)
    return np.concatenate(chunks).astype(np.float32, copy=False)


def _find_ffmpeg():
    local_app_data = os.environ.get("LOCALAPPDATA", "")
    for cand in (
        os.environ.get("MY_AI_TEAM_FFMPEG"),
        os.path.join(local_app_data, "Programs", "ffmpeg", "ffmpeg.exe") if local_app_data else None,
        shutil.which("ffmpeg"),
    ):
        if cand and os.path.isfile(cand):
            return cand
    return None


def _decode_with_ffmpeg(audio_path, demuxer):
    ffmpeg = _find_ffmpeg()
    if not ffmpeg:
        raise FileNotFoundError("STT_DECODER_UNAVAILABLE")
    flags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    proc = subprocess.run(
        [
            ffmpeg,
            "-nostdin",
            "-hide_banner",
            "-loglevel",
            "error",
            "-protocol_whitelist",
            "file",
            "-format_whitelist",
            demuxer,
            "-f",
            demuxer,
            "-i",
            audio_path,
            "-vn",
            "-ac",
            "1",
            "-ar",
            str(SAMPLE_RATE),
            "-f",
            "f32le",
            "pipe:1",
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        timeout=25,
        creationflags=flags,
        check=False,
    )
    if proc.returncode != 0:
        raise ValueError("STT_DECODE_FAILED")
    if not proc.stdout:
        return np.zeros((0,), dtype=np.float32)
    return np.frombuffer(proc.stdout, dtype=np.float32).copy()


def decode_audio_float32(audio_path):
    audio_path = os.path.abspath(audio_path)
    demuxer = INPUT_DEMUXERS.get(Path(audio_path).suffix.lower())
    if not demuxer:
        raise ValueError("STT_DECODE_FAILED")
    try:
        return _decode_with_pyav(audio_path, demuxer)
    except Exception:
        return _decode_with_ffmpeg(audio_path, demuxer)

DEFAULT_ZH_PROMPT = os.environ.get(
    "MY_AI_TEAM_STT_PROMPT",
    "以下是简体中文与英文混合的日常及技术对话，请准确输出标点与专业术语。",
)

HALLUCINATION_EXACT = {
    "谢谢观看",
    "感谢观看",
    "请不吝点赞订阅转发打赏支持明镜与点点栏目",
    "请不吝点赞 订阅 转发 打赏支持明镜与点点栏目",
    "字幕由amara.org社区提供",
    "中文字幕由amara.org社区提供",
    "字幕志愿者",
    "thank you for watching",
    "thanks for watching",
    "subtitles by the amara.org community",
}

HALLUCINATION_EXACT_NORM = {
    "".join(phrase.lower().split()).strip("。，,.!?！？~～")
    for phrase in HALLUCINATION_EXACT
}


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def is_likely_hallucination(text, avg_no_speech):
    norm = "".join(text.lower().split()).strip("。，,.!?！？~～")
    if not norm:
        return True
    if avg_no_speech >= 0.85 and len(norm) <= 16:
        return True
    if norm in HALLUCINATION_EXACT_NORM:
        return True
    return False


def main():
    parser = argparse.ArgumentParser(description="Persistent offline faster-whisper worker")
    parser.add_argument("--model", required=True, help="Local CTranslate2 Whisper model directory")
    parser.add_argument("--threads", type=int, default=4, help="CPU thread budget")
    args = parser.parse_args()

    model_path = Path(args.model)
    if not model_path.is_dir():
        emit({"ready": False, "error": "STT_MODEL_UNAVAILABLE"})
        return 2

    try:
        from faster_whisper import WhisperModel

        t0 = time.monotonic()
        threads = max(1, min(8, int(args.threads or 4)))
        model = WhisperModel(
            str(model_path),
            device="cpu",
            compute_type="int8",
            cpu_threads=threads,
            local_files_only=True,
        )
        load_ms = round((time.monotonic() - t0) * 1000)
        emit({"ready": True, "model": model_path.name, "loadMs": load_ms})
    except Exception:
        emit({"ready": False, "error": "STT_MODEL_UNAVAILABLE"})
        return 3

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        req_id = None
        try:
            req = json.loads(line)
            req_id = req.get("id")
            if req.get("cmd") == "ping":
                emit({"id": req_id, "ok": True, "pong": True})
                continue
            if req.get("cmd") == "quit":
                emit({"id": req_id, "ok": True, "bye": True})
                break

            audio_path = str(req.get("audioPath") or "").strip()
            if not audio_path or not os.path.isfile(audio_path):
                emit({"id": req_id, "ok": False, "error": "STT_AUDIO_MISSING"})
                continue

            raw_lang = str(req.get("language") or "zh").strip().lower()
            lang_arg = None if raw_lang == "auto" else (raw_lang if raw_lang in ("zh", "en") else "zh")
            req_prompt = str(req.get("initialPrompt") or "").strip()
            initial_prompt = req_prompt or (DEFAULT_ZH_PROMPT if lang_arg in ("zh", None) else None)

            started = time.monotonic()
            try:
                audio_np = decode_audio_float32(audio_path)
            except subprocess.TimeoutExpired:
                emit({"id": req_id, "ok": False, "error": "STT_DECODE_TIMEOUT"})
                continue
            except FileNotFoundError:
                emit({"id": req_id, "ok": False, "error": "STT_DECODER_UNAVAILABLE"})
                continue
            except Exception:
                emit({"id": req_id, "ok": False, "error": "STT_DECODE_FAILED"})
                continue
            if audio_np.size < int(SAMPLE_RATE * 0.1):
                elapsed_ms = round((time.monotonic() - started) * 1000)
                emit({
                    "id": req_id,
                    "ok": True,
                    "text": "",
                    "language": lang_arg or "zh",
                    "durationSec": round(audio_np.size / float(SAMPLE_RATE), 2),
                    "elapsedMs": elapsed_ms,
                    "model": model_path.name,
                })
                continue

            segments_iter, info = model.transcribe(
                audio_np,
                language=lang_arg,
                initial_prompt=initial_prompt,
                beam_size=3,
                vad_filter=True,
                vad_parameters={"min_silence_duration_ms": 400},
                condition_on_previous_text=False,
                word_timestamps=False,
            )

            parts = []
            no_speech_probs = []
            for seg in segments_iter:
                seg_text = (seg.text or "").strip()
                if not seg_text:
                    continue
                prob = float(getattr(seg, "no_speech_prob", 0.0) or 0.0)
                if prob >= 0.92 and len(seg_text) <= 12:
                    continue
                parts.append(seg_text)
                no_speech_probs.append(prob)

            full_text = " ".join(parts).strip()
            avg_no_speech = (sum(no_speech_probs) / len(no_speech_probs)) if no_speech_probs else 1.0
            if is_likely_hallucination(full_text, avg_no_speech):
                full_text = ""

            elapsed_ms = round((time.monotonic() - started) * 1000)
            duration_sec = round(float(getattr(info, "duration", 0.0) or 0.0), 2)
            detected_lang = str(getattr(info, "language", None) or lang_arg or "zh")
            emit({
                "id": req_id,
                "ok": True,
                "text": full_text,
                "language": detected_lang,
                "durationSec": duration_sec,
                "elapsedMs": elapsed_ms,
                "model": model_path.name,
            })
        except Exception:
            emit({"id": req_id, "ok": False, "error": "STT_TRANSCRIBE_FAILED"})

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
