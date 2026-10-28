# High-Speed Video Rendering Engine Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Accelerate HermiEditor's video rendering by 5x–10x by auto-detecting GPU hardware acceleration (NVENC/QSV/AMF), collapsing the 5-pass re-encode into a single-pass filter graph, enabling lossless smart cuts, and supporting parallel chunk rendering.

**Architecture:** 
1. A hardware probe module detects available GPU encoders and selects optimal encoding parameters.
2. A single-pass filter graph engine compiles scene concatenation, Ken Burns motion, audio ducking, subtitle burn-in, and multi-tier exports into one continuous encode pass.
3. A lossless smart-cut module performs frame-accurate trims using stream copying (`-c copy`) across keyframe boundaries.
4. Multi-scene batch processing runs concurrently across worker processes.

**Tech Stack:** Python 3, FFmpeg (with NVENC/QSV/libass support), NumPy, and Node.js/TypeScript.

**Spec:** High-speed rendering pipeline designed to eliminate redundant CPU re-encodings in `templates/render_pipeline.py` and `templates/mini_drama_series_pipeline.py`.

## Global Constraints

- Must run on Windows (PowerShell/cmd) and Linux environments without breaking existing workflows.
- Must gracefully fall back to CPU `libx264 -preset fast` when no supported GPU encoder is detected.
- Maintain visual parity (audio sync, subtitles, 1080x1920 / 1920x1080 resolution, -14 LUFS loudness).
- Zero external Python dependencies beyond standard library and NumPy already present in the workspace.

## Review Focus

1. **Hardware detection failure on systems without GPU:** Must fall back silently to optimized CPU flags without crashing.
2. **Windows command-line length limit (8,191 chars):** Must use `-filter_complex_script <file>` instead of passing massive inline filter strings.
3. **Subtitles missing or malformed:** Must validate ASS/SRT file paths and escape special path characters for Windows FFmpeg syntax (`ass='path/to/sub.ass'`).
4. **Keyframe misalignment in smart cuts:** Must verify keyframes with `ffprobe` before stream-copying to prevent freeze frames or dropped audio.
5. **A/V Sync drift during concatenation:** Must enforce consistent timebase and sample rate (48000Hz) across all concatenated segments.

---

### Task 1: Hardware Encoder Detection & Config Module

**Files:**
- Create: `tools/hardware_accel.py`
- Test: `tests/test_hardware_accel.py`

- [ ] **Step 1: Write tests for hardware detection and flag generation**
  - Test detection of NVENC, QSV, AMF, and CPU fallback.
  - Test command string construction for both hardware and fallback paths.
- [ ] **Step 2: Run test to confirm failure**
  - Run `python -m unittest tests/test_hardware_accel.py`.
- [ ] **Step 3: Implement `tools/hardware_accel.py`**
  - Run `ffmpeg -encoders` via subprocess to probe for `h264_nvenc`, `h264_qsv`, and `h264_amf`.
  - Return optimal encoder flags (e.g. `-hwaccel cuda -c:v h264_nvenc -preset p5 -cq 19` or CPU fallback `-c:v libx264 -preset fast -crf 18`).
- [ ] **Step 4: Run test to verify it passes**
  - Run `python -m unittest tests/test_hardware_accel.py` and verify probe exit code 0.
- [ ] **Step 5: Commit**
  - `git add tools/hardware_accel.py tests/test_hardware_accel.py && git commit -m "feat(perf): add GPU hardware acceleration probe and flag builder"`

---

### Task 2: Lossless Smart-Cut Slicer

**Files:**
- Create: `tools/smart_cut.py`
- Test: `tests/test_smart_cut.py`

- [ ] **Step 1: Write test for smart-cut logic**
  - Test keyframe detection logic and GOP boundary extraction using `ffprobe`.
- [ ] **Step 2: Run test to confirm failure**
  - Run `python -m unittest tests/test_smart_cut.py`.
- [ ] **Step 3: Implement `tools/smart_cut.py`**
  - Implement `smart_trim(input_video, start_time, duration, output_video)`.
  - Check if cut aligns on keyframe: if yes, direct `-c copy`. If not, re-encode only the head/tail GOP and stream-copy the interior body.
- [ ] **Step 4: Run test to verify passes**
  - Run `python -m unittest tests/test_smart_cut.py`.
- [ ] **Step 5: Commit**
  - `git add tools/smart_cut.py tests/test_smart_cut.py && git commit -m "feat(perf): add lossless smart-cut slicer"`

---

### Task 3: Single-Pass Video Rendering Engine

**Files:**
- Create: `templates/fast_render_pipeline.py`
- Test: `tests/test_fast_render_pipeline.py`

- [ ] **Step 1: Write unit test for single-pass filter graph generation**
  - Validate that the generated `-filter_complex_script` correctly chains scene transitions, audio mixing, subtitle burn-in, and `split` outputs without intermediary files.
- [ ] **Step 2: Run test to confirm failure**
  - Run `python -m unittest tests/test_fast_render_pipeline.py`.
- [ ] **Step 3: Implement `templates/fast_render_pipeline.py`**
  - Integrate `tools/hardware_accel.py` for GPU encoding.
  - Build script-based filter graph written to a temporary file (`.filter_script.txt`) to avoid Windows 8k character limit.
  - Output master final, mobile preview (<20MB), and HQ master simultaneously using the `split` filter in ONE single encode pass.
- [ ] **Step 4: Run test to verify passes**
  - Run `python -m unittest tests/test_fast_render_pipeline.py`.
- [ ] **Step 5: Commit**
  - `git add templates/fast_render_pipeline.py tests/test_fast_render_pipeline.py && git commit -m "feat(perf): add single-pass hardware-accelerated render pipeline"`

---

### Task 4: Parallel Batch Scene Processor

**Files:**
- Modify: `templates/fast_render_pipeline.py`
- Test: `tests/test_parallel_scenes.py`

- [ ] **Step 1: Write test for parallel scene executor**
  - Verify that multi-scene dictionaries can be dispatched across worker threads without race conditions on temporary files.
- [ ] **Step 2: Implement `ProcessPoolExecutor` in `fast_render_pipeline.py`**
  - Render multiple independent image/Ken-Burns scenes concurrently across CPU cores before assembling.
- [ ] **Step 3: Run test to verify passes**
  - Run `python -m unittest tests/test_parallel_scenes.py`.
- [ ] **Step 4: Commit**
  - `git add templates/fast_render_pipeline.py tests/test_parallel_scenes.py && git commit -m "feat(perf): enable parallel multi-core scene rendering"`

---

### Task 5: End-to-End Speed Benchmark & Verification

**Files:**
- Create: `tools/benchmark_render.py`

- [ ] **Step 1: Implement benchmark script**
  - Generates a synthetic 15-second test project (3 scenes, background audio, subtitle file).
  - Renders with old `templates/render_pipeline.py` (measuring wall-clock time).
  - Renders with new `templates/fast_render_pipeline.py` (measuring wall-clock time).
  - Outputs speedup factor and resource utilization.
- [ ] **Step 2: Run benchmark verification**
  - Execute `python tools/benchmark_render.py`.
  - Verify output files exist, audio is in sync, subtitles render, and speedup >= 3x.
- [ ] **Step 3: Update `AGENTS.md` and `templates/README.md`**
  - Document the high-speed pipeline flags and triggers.
- [ ] **Step 4: Final commit**
  - `git add . && git commit -m "chore(perf): verify high-speed render engine benchmark and update docs"`
