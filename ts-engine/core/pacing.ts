/**
 * HermiEditor - Pacing, Speech Trim, Letterbox Detection, and Auto-Transcript Helpers.
 *
 * Implements:
 * - B1: Local faster-whisper auto-transcript with project `.cache/transcript.json` caching.
 * - B2: Speech-tight clip trimming (0.25s pre-pad, 0.35s post-pad) and reaction holds (0.8-1.5s).
 * - B4: Pacing report (speech share, longest silence gap, avg shot length, shot count) + 60% gate.
 * - B5: Per-clip letterbox detection via ffmpeg `cropdetect` across sampled frames.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { hasAudioStream, probeDuration } from '../audio/mixer.js';
import type { TranscriptData, TranscriptWord } from '../subtitles/captions.js';
import { DEFAULT_FFMPEG_TIMEOUT_MS, runFfmpegSync } from './ffmpeg.js';
import type { Scene } from './pipeline.js';
import type { ParsedScript } from './script-parser.js';
import { promptPackDir } from './studio-paths.js';

export const SPEECH_PRE_PAD_SEC = 0.25;
export const SPEECH_POST_PAD_SEC = 0.35;
export const REACTION_HOLD_MIN_SEC = 0.8;
export const REACTION_HOLD_MAX_SEC = 1.5;
export const REACTION_HOLD_DEFAULT_SEC = 1.2;
export const PACING_MIN_SPEECH_SHARE = 0.6;
export const DEFAULT_LOCAL_WHISPER_MODEL = process.env.HERMI_WHISPER_MODEL || 'small';

export interface TrimRange {
  ss: number;
  dur: number;
  end: number;
}

export interface ClipSpeechInfo {
  hasSpeech: boolean;
  text: string | null;
  character: string | null;
  words: TranscriptWord[];
  firstWordStart: number | null;
  lastWordEnd: number | null;
}

export interface PacingReport {
  speechShare: number;
  speechSharePct: number;
  speechDurationSec: number;
  totalDurationSec: number;
  longestSilenceGapSec: number;
  averageShotLengthSec: number;
  shotCount: number;
  musicOnly: boolean;
  meetsTarget: boolean;
  gatePassed: boolean;
  gateThreshold: number;
  allowSlow: boolean;
  note: string | null;
}

export interface CropBox {
  w: number;
  h: number;
  x: number;
  y: number;
  barArea: number;
  filter: string;
}

function round3(n: number): number {
  return Number(n.toFixed(3));
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

/**
 * Computes speech-tight in/out trim for a speaking clip:
 * 0.25 s before its first word to 0.35 s after its last word, clamped to [0, rawDur].
 */
export function computeSpeechTrim(
  rawDur: number,
  firstWordStart: number,
  lastWordEnd: number,
  prePad = SPEECH_PRE_PAD_SEC,
  postPad = SPEECH_POST_PAD_SEC
): TrimRange {
  if (!Number.isFinite(rawDur) || rawDur <= 0) {
    throw new Error(`computeSpeechTrim requires positive rawDur (got ${rawDur})`);
  }
  const safeFirst = clamp(firstWordStart, 0, rawDur);
  const safeLast = clamp(Math.max(safeFirst, lastWordEnd), 0, rawDur);
  const ss = Math.max(0, safeFirst - Math.max(0, prePad));
  const rawEnd = Math.min(rawDur, safeLast + Math.max(0, postPad));
  const minDur = Math.min(0.1, rawDur);
  const end = Math.max(Math.min(rawDur, ss + minDur), rawEnd);
  const dur = Math.max(minDur, end - ss);
  return {
    ss: round3(ss),
    dur: round3(dur),
    end: round3(ss + dur),
  };
}

/**
 * Computes hold trim for a non-speaking (reaction) clip:
 * 0.8-1.5 s (default 1.2 s), taken from the middle of the clip unless `requestedSs` is specified.
 */
export function computeReactionTrim(
  rawDur: number,
  requestedHoldSec?: number | null,
  requestedSs?: number | null
): TrimRange {
  if (!Number.isFinite(rawDur) || rawDur <= 0) {
    throw new Error(`computeReactionTrim requires positive rawDur (got ${rawDur})`);
  }
  const targetHold =
    requestedHoldSec != null && Number.isFinite(requestedHoldSec) && requestedHoldSec > 0
      ? clamp(requestedHoldSec, REACTION_HOLD_MIN_SEC, REACTION_HOLD_MAX_SEC)
      : REACTION_HOLD_DEFAULT_SEC;
  const dur = Math.min(rawDur, targetHold);
  const maxSs = Math.max(0, rawDur - dur);
  const ss =
    requestedSs != null && Number.isFinite(requestedSs)
      ? clamp(requestedSs, 0, maxSs)
      : maxSs / 2;
  return {
    ss: round3(ss),
    dur: round3(dur),
    end: round3(ss + dur),
  };
}

/**
 * Resolves clip-local speech words and first/last word bounds for a shot from transcript JSON.
 * Handles both per-shot `words` (from auto-transcript) and timeline-level `words` + `inShotStart`/`inShotEnd`.
 */
export function extractShotClipSpeech(
  transcript: TranscriptData | null | undefined,
  shotNum: number,
  clipIndex: number,
  rawClipStart: number,
  rawDur: number
): ClipSpeechInfo {
  const empty: ClipSpeechInfo = {
    hasSpeech: false,
    text: null,
    character: null,
    words: [],
    firstWordStart: null,
    lastWordEnd: null,
  };
  if (!transcript) return empty;

  const shots = Array.isArray(transcript.shots) ? transcript.shots : [];
  const matched: any =
    shots.find((s: any) => s.shot === shotNum || s.shotNumber === shotNum) ??
    (shots.length > clipIndex && shots[clipIndex]?.shot == null ? shots[clipIndex] : undefined);

  const text = matched && typeof matched.text === 'string' && matched.text.trim()
    ? matched.text.trim()
    : (matched && typeof matched.dialogue === 'string' && matched.dialogue.trim()
        ? matched.dialogue.trim()
        : null);
  const character = matched && typeof matched.character === 'string' && matched.character.trim()
    ? matched.character.trim()
    : null;

  // 1. Prefer clip-local `words` attached directly to the shot entry.
  if (matched && Array.isArray(matched.words) && matched.words.length > 0) {
    const words: TranscriptWord[] = matched.words
      .filter((w: any) => w && typeof w.text === 'string' && Number.isFinite(w.start) && Number.isFinite(w.end))
      .map((w: any) => ({
        text: w.text.trim(),
        start: clamp(Number(w.start), 0, rawDur),
        end: clamp(Math.max(Number(w.start), Number(w.end)), 0, rawDur),
      }))
      .filter((w: TranscriptWord) => w.text.length > 0);
    if (words.length > 0) {
      return {
        hasSpeech: true,
        text: text ?? words.map((w) => w.text).join(' '),
        character,
        words,
        firstWordStart: words[0].start,
        lastWordEnd: words[words.length - 1].end,
      };
    }
  }

  // 2. Shot has `inShotStart` / `inShotEnd` (e.g. hand-made inbox transcript.json).
  if (
    matched &&
    typeof matched.inShotStart === 'number' &&
    typeof matched.inShotEnd === 'number' &&
    matched.inShotEnd > matched.inShotStart
  ) {
    const inStart = clamp(matched.inShotStart, 0, rawDur);
    const inEnd = clamp(matched.inShotEnd, inStart, rawDur);
    let words: TranscriptWord[] = [];

    if (
      Array.isArray(transcript.words) &&
      transcript.words.length > 0 &&
      typeof matched.start === 'number' &&
      typeof matched.end === 'number'
    ) {
      const timelineOffset = matched.start - matched.inShotStart;
      words = transcript.words
        .filter((w) => w.start >= matched.start - 0.05 && w.end <= matched.end + 0.05)
        .map((w) => ({
          text: w.text.trim(),
          start: clamp(round3(w.start - timelineOffset), 0, rawDur),
          end: clamp(round3(Math.max(w.start - timelineOffset, w.end - timelineOffset)), 0, rawDur),
        }))
        .filter((w) => w.text.length > 0);
    }

    return {
      hasSpeech: Boolean(text || words.length > 0 || inEnd > inStart),
      text,
      character,
      words,
      firstWordStart: words.length > 0 ? words[0].start : inStart,
      lastWordEnd: words.length > 0 ? words[words.length - 1].end : inEnd,
    };
  }

  // 3. Transcript has only top-level `words` (single-clip or concatenated timeline).
  if (Array.isArray(transcript.words) && transcript.words.length > 0) {
    const clipEnd = rawClipStart + rawDur;
    const words = transcript.words
      .filter((w) => w.end > rawClipStart + 0.01 && w.start < clipEnd - 0.01)
      .map((w) => ({
        text: w.text.trim(),
        start: clamp(round3(w.start - rawClipStart), 0, rawDur),
        end: clamp(round3(Math.max(w.start - rawClipStart, w.end - rawClipStart)), 0, rawDur),
      }))
      .filter((w) => w.text.length > 0 && w.end > w.start);

    if (words.length > 0) {
      return {
        hasSpeech: true,
        text: text ?? words.map((w) => w.text).join(' '),
        character,
        words,
        firstWordStart: words[0].start,
        lastWordEnd: words[words.length - 1].end,
      };
    }
  }

  // 4. Matched shot has start/end without inShotStart (single-shot or estimated).
  if (
    matched &&
    typeof matched.start === 'number' &&
    typeof matched.end === 'number' &&
    matched.end > matched.start &&
    text
  ) {
    const inStart = clamp(matched.start - rawClipStart, 0, rawDur);
    const inEnd = clamp(matched.end - rawClipStart, inStart, rawDur);
    if (inEnd > inStart) {
      return {
        hasSpeech: true,
        text,
        character,
        words: [],
        firstWordStart: inStart,
        lastWordEnd: inEnd,
      };
    }
  }

  return empty;
}

interface Interval {
  start: number;
  end: number;
}

function mergeIntervals(intervals: Interval[], maxGapSec: number): Interval[] {
  if (intervals.length === 0) return [];
  const sorted = [...intervals].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Interval[] = [{ start: sorted[0].start, end: sorted[0].end }];
  for (let i = 1; i < sorted.length; i++) {
    const prev = merged[merged.length - 1];
    const curr = sorted[i];
    if (curr.start - prev.end <= maxGapSec) {
      prev.end = Math.max(prev.end, curr.end);
    } else {
      merged.push({ start: curr.start, end: curr.end });
    }
  }
  return merged;
}

/**
 * Computes pacing metrics across the final cut timeline:
 * speech share, longest silence gap inside the cut, average shot length, shot count, and 60% gate.
 */
export function computePacingReport(
  scenes: Scene[],
  transcript: TranscriptData | null | undefined,
  allowSlow = false,
  rawDurations?: number[]
): PacingReport {
  const shotCount = scenes.length;
  const totalDurationSec = round3(scenes.reduce((acc, sc) => acc + Math.max(0, sc.dur), 0));
  const averageShotLengthSec = shotCount > 0 ? round3(totalDurationSec / shotCount) : 0;

  const rawSpeechIntervals: Interval[] = [];
  let timelineCursor = 0;
  let rawCursor = 0;
  let anyDialogueDeclared = false;

  for (let i = 0; i < scenes.length; i++) {
    const sc = scenes[i];
    const sceneSs = sc.ss ?? 0;
    const sceneDur = Math.max(0, sc.dur);
    const sceneEnd = timelineCursor + sceneDur;
    const rawDur = rawDurations?.[i] ?? Math.max(sceneSs + sceneDur, sceneDur);
    const shotNum = sc.shot ?? (i + 1);

    if (sc.hasSpeech || (sc.dialogue != null && sc.dialogue.trim() !== '')) {
      anyDialogueDeclared = true;
    }

    const speechInfo = extractShotClipSpeech(transcript, shotNum, i, rawCursor, rawDur);
    if (speechInfo.words.length > 0) {
      for (const w of speechInfo.words) {
        const localStart = clamp(w.start - sceneSs, 0, sceneDur);
        const localEnd = clamp(w.end - sceneSs, 0, sceneDur);
        if (localEnd > localStart) {
          rawSpeechIntervals.push({
            start: timelineCursor + localStart,
            end: timelineCursor + localEnd,
          });
        }
      }
    } else if (
      speechInfo.hasSpeech &&
      speechInfo.firstWordStart != null &&
      speechInfo.lastWordEnd != null
    ) {
      const localStart = clamp(speechInfo.firstWordStart - sceneSs, 0, sceneDur);
      const localEnd = clamp(speechInfo.lastWordEnd - sceneSs, 0, sceneDur);
      if (localEnd > localStart) {
        rawSpeechIntervals.push({
          start: timelineCursor + localStart,
          end: timelineCursor + localEnd,
        });
      }
    }

    timelineCursor = sceneEnd;
    rawCursor += rawDur;
  }

  const musicOnly = rawSpeechIntervals.length === 0 && !anyDialogueDeclared;
  if (musicOnly) {
    return {
      speechShare: 0,
      speechSharePct: 0,
      speechDurationSec: 0,
      totalDurationSec,
      longestSilenceGapSec: totalDurationSec,
      averageShotLengthSec,
      shotCount,
      musicOnly: true,
      meetsTarget: true,
      gatePassed: true,
      gateThreshold: PACING_MIN_SPEECH_SHARE,
      allowSlow,
      note: 'Music-only project (no speech detected); speech-share gate skipped.',
    };
  }

  // Merge natural breath/comma pauses <= 0.5s within a spoken line for speech share.
  const utteranceIntervals = mergeIntervals(rawSpeechIntervals, 0.5);
  const speechDurationSec = round3(
    utteranceIntervals.reduce((acc, iv) => acc + Math.max(0, iv.end - iv.start), 0)
  );

  // Use zero-gap merge for longest silence gap so even short internal pauses are measured accurately.
  const touchingIntervals = mergeIntervals(rawSpeechIntervals, 0.001);
  let longestSilenceGapSec = totalDurationSec;
  if (touchingIntervals.length > 0) {
    longestSilenceGapSec = touchingIntervals[0].start;
    for (let i = 1; i < touchingIntervals.length; i++) {
      longestSilenceGapSec = Math.max(
        longestSilenceGapSec,
        touchingIntervals[i].start - touchingIntervals[i - 1].end
      );
    }
    longestSilenceGapSec = Math.max(
      longestSilenceGapSec,
      totalDurationSec - touchingIntervals[touchingIntervals.length - 1].end
    );
  }
  longestSilenceGapSec = round3(Math.max(0, longestSilenceGapSec));

  const speechShare = totalDurationSec > 0 ? round3(Math.min(1, speechDurationSec / totalDurationSec)) : 0;
  const speechSharePct = Number((speechShare * 100).toFixed(1));
  const meetsTarget = speechShare >= PACING_MIN_SPEECH_SHARE;
  const gatePassed = meetsTarget || allowSlow;
  const note =
    !meetsTarget && allowSlow
      ? `Speech share ${speechSharePct}% is below 60%, allowed via --allow-slow.`
      : null;

  return {
    speechShare,
    speechSharePct,
    speechDurationSec,
    totalDurationSec,
    longestSilenceGapSec,
    averageShotLengthSec,
    shotCount,
    musicOnly: false,
    meetsTarget,
    gatePassed,
    gateThreshold: PACING_MIN_SPEECH_SHARE,
    allowSlow,
    note,
  };
}

/**
 * Parses `ffmpeg ... -vf cropdetect=...` output and returns the crop rectangle corresponding to
 * the largest black-bar area seen in any valid sampled frame, or `null` when no bars exist.
 */
export function parseCropDetectLines(
  stderr: string,
  srcWidth: number,
  srcHeight: number
): CropBox | null {
  if (!Number.isFinite(srcWidth) || !Number.isFinite(srcHeight) || srcWidth <= 0 || srcHeight <= 0) {
    return null;
  }

  const matches = [...stderr.matchAll(/crop=(\d+):(\d+):(\d+):(\d+)/g)];
  if (matches.length === 0) return null;

  const totalArea = srcWidth * srcHeight;
  let best: CropBox | null = null;

  for (const m of matches) {
    const rawW = Number(m[1]);
    const rawH = Number(m[2]);
    const rawX = Number(m[3]);
    const rawY = Number(m[4]);
    if (!Number.isFinite(rawW) || !Number.isFinite(rawH) || !Number.isFinite(rawX) || !Number.isFinite(rawY)) {
      continue;
    }
    // Ignore pure-black or degenerate frames (< 40% of source dimension)
    if (rawW < srcWidth * 0.4 || rawH < srcHeight * 0.4) {
      continue;
    }

    const x = clamp(Math.floor(rawX), 0, srcWidth - 2);
    const y = clamp(Math.floor(rawY), 0, srcHeight - 2);
    const w = Math.floor(clamp(rawW, 2, srcWidth - x) / 2) * 2;
    const h = Math.floor(clamp(rawH, 2, srcHeight - y) / 2) * 2;
    if (w < 2 || h < 2) continue;

    const barArea = totalArea - w * h;
    if (!best || barArea > best.barArea) {
      best = {
        w,
        h,
        x,
        y,
        barArea,
        filter: `crop=${w}:${h}:${x}:${y}`,
      };
    }
  }

  if (!best) return null;
  // Skip tiny <= 4px edge rounding noise when no real letterbox/pillarbox exists.
  if (best.w >= srcWidth - 4 && best.h >= srcHeight - 4) {
    return null;
  }
  return best;
}

/**
 * Samples a clip with ffmpeg `cropdetect` (`fps=2,reset=1`) to find the largest black-bar area
 * across the clip (or `[ss, ss + dur]`) and returns a `crop=w:h:x:y` descriptor, or `null`.
 */
export function detectClipLetterbox(
  clipPath: string,
  srcWidth: number,
  srcHeight: number,
  ss?: number,
  dur?: number
): CropBox | null {
  if (!fs.existsSync(clipPath)) return null;
  const args: string[] = ['-hide_banner', '-nostats'];
  if (ss !== undefined && Number.isFinite(ss) && ss > 0) {
    args.push('-ss', String(ss));
  }
  if (dur !== undefined && Number.isFinite(dur) && dur > 0) {
    args.push('-t', String(dur));
  }
  args.push(
    '-i', clipPath.replace(/\\/g, '/'),
    '-vf', 'fps=2,cropdetect=limit=24:round=2:reset=1',
    '-f', 'null', '-'
  );

  const { stderr } = runFfmpegSync(args, {
    desc: `cropdetect letterbox check for ${path.basename(clipPath)}`,
    timeoutMs: Math.min(DEFAULT_FFMPEG_TIMEOUT_MS, 60_000),
  });
  return parseCropDetectLines(stderr, srcWidth, srcHeight);
}

/**
 * Prepends a `crop=w:h:x:y` filter ahead of `scale=...` so black bars are removed before upscaling.
 */
export function prependCropFilter(vf: string, cropFilter: string | null): string {
  if (!cropFilter) return vf;
  const trimmed = vf.trim();
  if (!trimmed) return cropFilter;
  if (trimmed.startsWith(cropFilter)) return trimmed;
  return `${cropFilter},${trimmed}`;
}

/**
 * Normalizes a language label or ISO code (e.g. `Tagalog` -> `tl`, `English` -> `en`).
 */
export function normalizeLanguageCode(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  if (!s || s === 'auto') return null;
  if (/^(tl|fil|tagalog|taglish)$/.test(s)) return 'tl';
  if (/^(en|eng|english)$/.test(s)) return 'en';
  if (/^[a-z]{2}$/.test(s)) return s;
  return null;
}

/**
 * Detects spoken language (`tl`, `en`, etc.) from manifest or script files, or returns `null` for auto.
 */
export function detectProjectLanguage(
  projectDir: string,
  slug: string,
  proDir?: string | null,
  manifest?: any
): string | null {
  const fromManifest =
    normalizeLanguageCode(manifest?.language) ??
    normalizeLanguageCode(manifest?.episode?.language);
  if (fromManifest) return fromManifest;

  if (Array.isArray(manifest?.shots)) {
    for (const s of manifest.shots) {
      const shotLang = normalizeLanguageCode(s?.language);
      if (shotLang) return shotLang;
    }
  }

  const candidateDirs = [projectDir, ...(proDir && slug ? [promptPackDir(proDir, slug)] : [])];
  const scriptNames = [
    '03_WAVE3_FULL_VIDEO_BATCH.txt',
    '04_BATCH_FULL_VIDEO_MASTER.txt',
    '01_WAVE1_VIDEO_BATCH.txt',
  ];

  for (const dir of candidateDirs) {
    if (!fs.existsSync(dir)) continue;
    for (const name of scriptNames) {
      const p = path.join(dir, name);
      if (!fs.existsSync(p)) continue;
      const content = fs.readFileSync(p, 'utf-8');
      const langLine = content.match(/^LANGUAGE:\s*([^\r\n]+)/im);
      if (langLine) {
        const code = normalizeLanguageCode(langLine[1]);
        if (code) return code;
      }
      const saysLang = content.match(/\bsays in\s+([A-Za-z]+)/i);
      if (saysLang) {
        const code = normalizeLanguageCode(saysLang[1]);
        if (code) return code;
      }
    }
  }

  return null;
}

function getClipFingerprints(clipFiles: string[]): Array<{ file: string; size: number; mtimeMs: number }> {
  return clipFiles.map((clipPath) => {
    const st = fs.statSync(clipPath);
    return {
      file: path.basename(clipPath),
      size: st.size,
      mtimeMs: Math.round(st.mtimeMs),
    };
  });
}

function isAutoTranscriptCacheFresh(
  cached: any,
  fingerprints: Array<{ file: string; size: number; mtimeMs: number }>,
  expectedLanguage: string | null
): boolean {
  if (!cached || typeof cached !== 'object' || !Array.isArray(cached.clips) || !Array.isArray(cached.shots)) {
    return false;
  }
  if ((cached.language ?? null) !== expectedLanguage) {
    return false;
  }
  if (cached.clips.length !== fingerprints.length) {
    return false;
  }
  return cached.clips.every((c: any, idx: number) => {
    const fp = fingerprints[idx];
    return c && c.file === fp.file && c.size === fp.size && c.mtimeMs === fp.mtimeMs;
  });
}

export interface AutoTranscriptOptions {
  projectDir: string;
  clipFiles: string[];
  language: string | null;
  repoRoot: string;
  manifest?: any;
  parsedScript?: ParsedScript | null;
  modelName?: string;
}

/**
 * Runs `tools/transcribe_local.py` (faster-whisper) per clip when no inbox transcript exists,
 * caching the combined word-level transcript in `<projectDir>/.cache/transcript.json`.
 */
export function ensureAutoTranscript(opts: AutoTranscriptOptions): string | null {
  const { projectDir, clipFiles, language, repoRoot, manifest, parsedScript } = opts;
  if (clipFiles.length === 0) return null;

  const cacheDir = path.join(projectDir, '.cache');
  const cachePath = path.join(cacheDir, 'transcript.json');
  const fingerprints = getClipFingerprints(clipFiles);

  if (fs.existsSync(cachePath)) {
    try {
      const cached = JSON.parse(fs.readFileSync(cachePath, 'utf-8'));
      if (isAutoTranscriptCacheFresh(cached, fingerprints, language)) {
        console.log(`[TS-CAPTIONS] Using cached auto-transcript: ${cachePath}`);
        return cachePath;
      }
    } catch {
      // Corrupt cache; regenerate below.
    }
  }

  const pyScript = path.join(repoRoot, 'tools', 'transcribe_local.py');
  if (!fs.existsSync(pyScript)) {
    console.warn(`[TS-CAPTIONS] Local transcriber missing at ${pyScript}; skipping auto-transcript.`);
    return null;
  }

  const modelName = opts.modelName || DEFAULT_LOCAL_WHISPER_MODEL;
  const pythonBin = process.env.HERMI_PYTHON_BIN || 'python';
  const shots: any[] = [];
  const allWords: TranscriptWord[] = [];
  let timelineCursor = 0;

  console.log(
    `[TS-CAPTIONS] Auto-transcribing ${clipFiles.length} clip(s) via faster-whisper (${modelName}, lang=${language ?? 'auto'})...`
  );

  for (let i = 0; i < clipFiles.length; i++) {
    const clipPath = clipFiles[i];
    const baseName = path.basename(clipPath);
    const rawDur = probeDuration(clipPath);
    const shotMatch = baseName.match(/SHOT_?(\d+)/i);
    const shotNum = shotMatch ? parseInt(shotMatch[1], 10) : (i + 1);

    const scriptShot = parsedScript?.shots.find((s) => s.shotNumber === shotNum);
    const manifestShot = Array.isArray(manifest?.shots)
      ? manifest.shots.find(
          (s: any) => s.shot === shotNum || s.shotNumber === shotNum || s.id === `SHOT_${String(shotNum).padStart(2, '0')}`
        )
      : undefined;
    const shotLanguage = normalizeLanguageCode(manifestShot?.language) ?? language;
    const character = scriptShot?.speaker ?? manifestShot?.speaker ?? null;

    let clipWords: TranscriptWord[] = [];
    if (hasAudioStream(clipPath)) {
      const pyArgs = [pyScript, path.resolve(clipPath), modelName];
      if (shotLanguage) {
        pyArgs.push('--language', shotLanguage);
      }
      const res = spawnSync(pythonBin, pyArgs, {
        encoding: 'utf-8',
        windowsHide: true,
        timeout: 5 * 60 * 1000,
        maxBuffer: 32 * 1024 * 1024,
      });
      if (res.error || res.status !== 0) {
        const tail = (res.stderr || res.error?.message || '').trim().split('\n').pop() || 'unknown error';
        console.warn(`[TS-CAPTIONS] Auto-transcript failed for ${baseName} (${tail}); skipping clip.`);
      } else {
        try {
          const parsedWords = JSON.parse(res.stdout.trim() || '[]');
          if (Array.isArray(parsedWords)) {
            clipWords = parsedWords
              .filter((w: any) => w && typeof w.text === 'string' && w.text.trim() && Number.isFinite(w.start) && Number.isFinite(w.end))
              .map((w: any) => ({
                text: w.text.trim(),
                start: clamp(round3(Number(w.start)), 0, rawDur),
                end: clamp(round3(Math.max(Number(w.start), Number(w.end))), 0, rawDur),
              }));
          }
        } catch (err) {
          console.warn(
            `[TS-CAPTIONS] Invalid JSON from transcribe_local.py for ${baseName}:`,
            err instanceof Error ? err.message : String(err)
          );
        }
      }
    }

    if (clipWords.length > 0) {
      const inShotStart = clipWords[0].start;
      const inShotEnd = clipWords[clipWords.length - 1].end;
      const shotStart = round3(timelineCursor + inShotStart);
      const shotEnd = round3(timelineCursor + inShotEnd);
      const shotText = clipWords.map((w) => w.text).join(' ');

      shots.push({
        shot: shotNum,
        ...(character ? { character } : {}),
        text: shotText,
        inShotStart,
        inShotEnd,
        start: shotStart,
        end: shotEnd,
        words: clipWords,
      });

      for (const w of clipWords) {
        allWords.push({
          text: w.text,
          start: round3(timelineCursor + w.start),
          end: round3(timelineCursor + w.end),
        });
      }
    } else {
      shots.push({
        shot: shotNum,
        ...(character ? { character } : {}),
        text: '',
        inShotStart: 0,
        inShotEnd: 0,
        start: round3(timelineCursor),
        end: round3(timelineCursor),
        words: [],
      });
    }

    timelineCursor += rawDur;
  }

  const payload = {
    schema: 'hermieditor.auto_transcript.v1',
    createdAt: new Date().toISOString(),
    language: language ?? null,
    model: modelName,
    clips: fingerprints,
    text: shots.map((s) => s.text).filter(Boolean).join(' '),
    audio_duration_secs: round3(timelineCursor),
    shots,
    words: allWords,
  };

  fs.mkdirSync(cacheDir, { recursive: true });
  const partial = `${cachePath}.partial`;
  fs.writeFileSync(partial, JSON.stringify(payload, null, 2) + '\n', 'utf-8');
  fs.renameSync(partial, cachePath);
  console.log(`[TS-CAPTIONS] Cached auto-transcript (${allWords.length} words) -> ${cachePath}`);

  return cachePath;
}
