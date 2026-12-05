# HermiEditor 🎬

> **Autonomous AI Video Editor for Hermes Agent**  
> Turn raw clips, voiceover recordings, and AI-generated footage into polished vertical shorts (Reels, TikTok, Shorts) and mini-drama series with dynamic word-by-word active tracking captions, sidechain-ducked BGM, and curated sound design.

---

## Highlights

- **Native Hermes Skill**: Built to be driven autonomously by [Hermes Agent](https://hermes-agent.nousresearch.com/docs). Simply drop your assets into `inbox/` and prompt Hermes: *"edit this affiliate video in inbox/my-project"*.
- **Dynamic Word-by-Word Active Captions**: Automatically generates high-retention `.ass` and `.srt` subtitles with vibrant gold highlights, subtle scale pop, and safe-zone positioning that never overlaps TikTok/Reels UI buttons or shopping carts.
- **Butter-Smooth Subpixel Ken Burns Engine**: Eliminates native FFmpeg `zoompan` integer-pixel judder on still images, archival assets, and diorama moves. Computes floating-point subpixel viewports with cubic/quintic S-curve easing (`tools/smooth_ken_burns.py`) and supports multi-shot batch rendering via JSON manifests.
- **Mastered Voiceover & Sensitive Sidechain Ducking**: Spoken dialogue is always front-and-center (80Hz highpass, +2.5dB vocal presence boost at 2.8kHz, normalized to -14 LUFS). Background music instantly ducks 6–10 dB whenever a character speaks.
- **Curated 69-Sound SFX Library**: Includes pre-indexed sound effects for explainers, dramatic mini-series, and comedic accents (`my-sounds/`), indexed in `catalog.json`.
- **Clean Visual Canvas Discipline**: Enforces clean, distraction-free framing on crafted animations, dioramas, and documentaries by strictly omitting clunky floating cards or pop-up overlays over the central artwork.
- **Artifact Cleansing**: Automatically detects and trims AI video generator glitches (such as the Google Flow / Omni 1.1 Flash 0.3s character reference image flash).
- **Deliverables** (layout in `docs/CONTRACT.md` section 6):
  - `outbox/<slug>/<slug>-final.mp4`: master, 1080x1920 at 30 fps, audio at -14 LUFS.
  - `outbox/<slug>/sidecars/`: `<slug>.ass`, `<slug>.srt`, `<slug>_beat_map.csv` and `render_log.json`.
  - `outbox/<slug>/variants/<slug>-under20mb.mp4` and `<slug>-hq-48mb.mp4`: only with `--tiers`.

---

## ⚡ Quick Start

### 1. Prerequisites

- **FFmpeg & FFprobe**: `sudo apt install ffmpeg` / `brew install ffmpeg` / `winget install Gyan.FFmpeg`
- **Node.js 18+**: `https://nodejs.org`
- **Python 3.10+** (optional): for `tools/smooth_ken_burns.py` (`pip install numpy scipy pillow`) and local transcription with `tools/transcribe_local.py` (`pip install faster-whisper`)
- **Git**

### 2. Clone & Run Setup

```bash
git clone https://github.com/koyawel0694/hermieditor.git
cd hermieditor
./setup.sh
```

The setup script will:
1. Verify system dependencies (FFmpeg, Node, Python, Git).
2. Install the Herk Edit Kit engine into `kit/`.
3. Auto-link the `hermieditor` skill into `~/.hermes/skills/media/hermieditor/` so Hermes Agent immediately indexes it.
4. Scaffold `inbox/` and `outbox/`.

### 3. (Optional) Fast Transcription API

A transcript placed in `inbox/<slug>/` as `transcript.json` (or `<slug>.json`) wins ahead of everything else. When none is present, the render engine automatically runs `tools/transcribe_local.py` (local `faster-whisper`, word timestamps) using the script/manifest language (`tl`, `en`, or auto-detect) and caches the result in `inbox/<slug>/.cache/transcript.json`.

HermiEditor includes local transcription via `faster-whisper`. For ultra-fast cloud transcription:
1. Copy `.env.example` to `.env`:
   ```bash
   cp .env.example .env
   ```
2. Add your free Groq Whisper API key from [console.groq.com](https://console.groq.com):
   ```env
   GROQ_API_KEY=gsk_your_groq_api_key
   ```
3. Transcribe a clip (Groq `whisper-large-v3`, word timestamps, Tagalog/Taglish by default):
   ```bash
   node tools/transcribe.mjs inbox/my-project/clip.mp4              # language tl
   node tools/transcribe.mjs inbox/my-project/clip.mp4 --language en
   ```
   The key is read from the environment only and is never printed.

---

## 🛠 Render engine CLI

```bash
npx tsx ts-engine/cli.ts --project inbox/<slug> [flags]
```

| Flag | Meaning |
|---|---|
| `--drama` / `--archetype <mini-drama\|faceless-explainer\|affiliate>` | Edit style. Without it, the style comes from `ASSET_MANIFEST.json`. |
| `--aspect-ratio 9:16\|16:9` | Output shape (default `9:16`). Other values are rejected. |
| `--motion-cards` | Burn title and stat cards into the video. Card text comes from `tosOverlay` / `statCard` in `auto_director_plan.json` or `shots[].card` in `ASSET_MANIFEST.json`; with none, an opening title card is added. |
| `--tiers` | Also encode the `under20mb` and `hq-48mb` variants from the master. Off by default. |
| `--dry-run` | Read-only: plans scenes, probes the encoder and prints what it would write. Writes nothing. |
| `--no-trim` | Keep full clip durations instead of trimming speaking clips (`-0.25s` to `+0.35s` around speech), holding silent reaction clips (`0.8-1.5s`), and applying `0.2s` J/L audio cuts. |
| `--allow-slow` | Bypass the pacing gate when speech share is under 60%. |
| `--outbox <dir>` | Outbox root (default `outbox/`). Use a temp folder for test renders. |
| `--slug <name>` | Contract slug, `^[a-z0-9_]{3,64}$`. A folder name that is not a valid slug is normalized with a warning. |

How a render runs:
- Speaking clips are trimmed from `0.25 s` before the first word to `0.35 s` after the last word, and non-speaking reaction clips hold `0.8-1.5 s` (default `1.2 s` from the middle), with `0.2 s` J/L audio crossfades between cuts. Pass `--no-trim` to keep the old full-clip timing.
- Each clip is sampled with ffmpeg `cropdetect` (`reset=1`); if black bars appear on any sample, the largest bar area is cropped before scaling to fill the frame.
- Pacing metrics (speech share, longest silence gap, average shot length, shot count) are written to `render_log.json`. Renders with speech share below `60%` fail unless `--allow-slow` is passed (music-only projects skip the gate with a note).
- Background music checks inbox BGM first, then `config/niche_music.json` (`us_thriller`, `ph_kababalaghan`, `ph_teleserye`) against `my-sounds/`, then the archetype stock fallback.
- The video is encoded once (one ffmpeg process, hardware encoder when it works) while the audio mix runs at the same time. A stream-copy mux joins them.
- The encoder probe tries `h264_qsv` with an 8 s timeout and one retry; the chosen encoder is printed and written to `render_log.json`.
- Every ffmpeg call is checked and has a timeout. A failure stops the render with the ffmpeg error.
- Work files go to `.tmp/<slug>-<runId>/` and are removed when the run ends, even on failure. Finals are copied into the outbox only after everything succeeded.
- Studio folders come from `STUDIO_PRO_DIR` / `STUDIO_EDITOR_DIR`, then `../studio.json`, then a sibling `pro/` folder. The script is read from `03_WAVE3_FULL_VIDEO_BATCH.txt`, with `04_BATCH_FULL_VIDEO_MASTER.txt` as a fallback.

The old 45 MB Telegram copy and the master audio `.wav` sidecar are no longer written. The legacy Python engine is in `archive/`.

---

## 🎯 How to Use with Hermes

1. **Drop your raw footage and audio** into an inbox folder:
   ```text
   inbox/my-product/
     ├── Clip_1.mp4
     ├── Clip_2.mp4
     ├── Clip_3.mp4
     └── voiceover.wav
   ```

2. **In your Hermes session, simply prompt**:
   > *"Edit this affiliate video in inbox/my-product"*  
   > or  
   > *"Edit this mini-drama episode in inbox/ep1"*

Hermes will automatically:
- Transcribe the audio at the word level.
- Sequence clips according to narrative pacing (Hook → Product Reveal → Proof → Demonstration → CTA).
- Generate dynamic active-highlight ASS/SRT captions.
- Mix BGM with sidechain ducking and place tactical SFX from `my-sounds/`.
- Composite and export deliverables into `outbox/`.

---

## 🎥 Butter-Smooth Subpixel Ken Burns Engine

HermiEditor includes a dedicated subpixel animation engine (`tools/smooth_ken_burns.py`) that completely eliminates the stair-stepping jitter and 8–10fps judder inherent to FFmpeg's native `zoompan` integer-coordinate truncation.

### Features
- **IEEE 754 Floating-Point Subpixel Extents**: Viewport coordinates are computed as subpixels and transformed with Pillow bicubic interpolation.
- **Cubic & Quintic S-Curve Easing**: Never freezes or snaps linearly (`ease_in_out_cubic = 3p^2 - 2p^3`).
- **10+ Pre-Configured Motion Recipes**: `zoom_in`, `zoom_out`, `zoom_in_hold`, `snap_zoom`, `shake_zoom`, `pan_right`, `pan_left`, `tilt_up`, `tilt_down`, `tilt_up_down`, `pan_zoom`, and `drift`.
- **Manifest Batch Rendering**: Render entire sequences of still images via a single JSON configuration.

### CLI Usage

```bash
# Single shot
python3 tools/smooth_ken_burns.py input.jpg output.mp4 --frames 120 --fps 24 --motion zoom_in --scale 1.16

# Multi-shot JSON manifest
python3 tools/smooth_ken_burns.py --manifest shots.json
```

---

## 📁 Repository Structure

```text
hermieditor/
├── skills/
│   └── hermieditor/          # The Hermes Skill definition & reference guides
│       ├── SKILL.md
│       └── references/       # Mini-drama, motion cards, and SFX guides
├── my-sounds/                # Curated 69-sound SFX library (explainer, mini-drama, us-niche)
│   ├── catalog.json
│   ├── explainer/
│   ├── mini-drama/
│   └── us-niche/
├── ts-engine/                # Render engine (TypeScript): cli.ts, core/, audio/, motion/, subtitles/
├── tools/                    # Video and transcription tools
│   ├── smooth_ken_burns.py   # Subpixel Ken Burns engine
│   ├── transcribe.mjs
│   └── transcribe_local.py
├── templates/                # Planning templates (briefs, beat maps)
├── archive/                  # Legacy Python engine and smart-cut prototype (not maintained)
├── inbox/                    # Drop raw footage here
├── outbox/<slug>/            # Finished videos; sidecars/ and variants/ per slug
├── my-style.md               # User style preferences
├── my-rules.md               # Cumulative revision rules
├── setup.sh                  # Linux/macOS setup wrapper
├── setup.mjs                 # Cross-platform installer & skill linker
├── HERMES.md                 # Agent guidance for Hermes
└── package.json
```

---

## 🎬 Production Modes

### Mode A: Educational / Explainer Shorts
- Fast-paced, eliminating dead air > 0.35s.
- Dynamic word-by-word gold highlight captions.
- Subtle Ken Burns push-in zoom cuts (5-8% scale) resetting visual attention every 3–5 seconds.

### Mode B: Mini-Drama Series (Vertical Serye / Fiction)
- Gentle 0.5s visual crossfades (`xfade=fade:0.5`) paired with audio cross-dissolves.
- Elegant, static subtitles in lower-third safe zone (`MarginV=260–280`).
- Dialogue reaction breathing room (0.5s hold pads on clip boundaries).
- Continuous environmental ambient tone + cinematic cliffhanger freeze holds.

### Mode C: Affiliate & Product Commercial Shorts (TikTok / Reels / Shopee / Lazada)
- 5-step commercial narrative arc: Problem Hook → Product Reveal → Value Proof → Usage/Installation → CTA Payoff.
- Dynamic active tracking captions in `Liberation Sans Bold` with gold active word pop (`\fscx110\fscy110`).
- Safe zone set at `MarginV=480` to stay clear of TikTok shopping cart buttons and audio tickers.
- Tactical SFX: Cash register checkout chime (`cash-register-cha-ching.mp3`) on CTA and subtle bell dings on spec reveals.

---

## 📄 License

MIT License. Created by John & Nessan.
