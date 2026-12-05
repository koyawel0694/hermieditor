"""Local word timestamps with faster-whisper. Prints [{text, start, end}] as JSON.

Called by transcribe.mjs --local and ts-engine auto-transcript. Uses the GPU when CUDA works, otherwise the CPU.
Usage: python tools/transcribe_local.py <video> <model_name> [language|--language <code>]
"""
import argparse
import json
import sys

from faster_whisper import WhisperModel

parser = argparse.ArgumentParser(add_help=False)
parser.add_argument("video")
parser.add_argument("model_name", nargs="?", default="small")
parser.add_argument("pos_language", nargs="?", default=None)
parser.add_argument("--language", dest="flag_language", default=None)
args = parser.parse_args()

raw_lang = args.flag_language or args.pos_language
language = None if (not raw_lang or raw_lang.lower() == "auto") else raw_lang.lower()


def transcribe(device, compute_type):
    model = WhisperModel(args.model_name, device=device, compute_type=compute_type)
    segments, _ = model.transcribe(
        args.video,
        language=language,
        word_timestamps=True,
        vad_filter=True,
    )
    return [
        {"text": w.word.strip(), "start": round(w.start, 3), "end": round(w.end, 3)}
        for s in segments
        for w in (s.words or [])
    ]


try:
    words = transcribe("cuda", "int8_float16")
except Exception as e:  # no CUDA, or CUDA 12 libraries missing
    print(f"GPU unavailable ({e}); using CPU", file=sys.stderr)
    words = transcribe("cpu", "int8")

print(json.dumps(words))
