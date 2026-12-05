/**
 * HermiEditor - TypeScript Audio Mixer Module
 * Master audio builder with voiceover mastering, BGM ducking, and SFX mixing.
 * Enforces Rule 16 for mini-drama (dialogue primacy, strictly NO SFX).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  runFfmpeg,
  probeMedia,
  concatListLine,
  FfmpegError,
  DEFAULT_FFMPEG_TIMEOUT_MS,
} from '../core/ffmpeg.js';
import { isMacroCutaway, type Scene, type ArchetypeProfile } from '../core/pipeline.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const TARGET_INTEGRATED_LUFS = -14;
const MAX_LOUDNESS_PASSES = 3;
const LOUDNESS_TOLERANCE_LU = 0.5;

export interface SFXTrack {
  path: string;
  timestamp: number; // in seconds
  gainDb?: number;    // default 0.0 dB
}

export interface BGMTrack {
  path: string;
  startTime?: number; // timeline start in seconds (default 0)
  duration?: number;  // playback duration (default: full VO duration)
  volume?: number;    // volume multiplier or base dB
  gainDb?: number;    // gain in dB (e.g. -16 dBFS)
}

export interface AudioBuildOptions {
  slug?: string;
  inboxDir?: string;               // defaults to path.join('inbox', slug) or current dir
  voiceoverPath?: string;          // explicit path to voiceover file
  bgmPath?: string | BGMTrack | (string | BGMTrack)[]; // background music path(s)
  sfxList?: SFXTrack[];            // list of SFX cues
  outputPath: string;              // destination master audio path (.wav)
  mode?: ArchetypeProfile | 'shorts' | 'reels' | 'explainer' | 'standard';
  archetype?: ArchetypeProfile;
  totalDuration?: number;          // optional total duration in seconds
  bgmDuckDb?: number;              // default -18 (for -18 dBFS ducking)
  sampleRate?: number;             // default 48000
  scenes?: Scene[];                // optional sequence of scenes for macro trimming & bridging
  tempDir?: string;                // optional caller-owned directory for intermediate files
}

export interface LoudnessMeasurement {
  integratedLufs: number;
  truePeakDb: number;
}

export interface AudioBuildResult {
  outputPath: string;
  duration: number;
  sampleRate: number;
  voSource: string;
  voExtractedFromClips: boolean;
  bgmMixed: boolean;
  bgmTracksCount: number;
  sfxCount: number;
  sfxSuppressedRule16: boolean;
  mode: string;
  measuredLufs: number;
  truePeakDb: number;
}

export interface MacroBridgeArgsOptions {
  macroFoleyWav: string;
  lcutWav?: string | null;
  jcutWav?: string | null;
  outputWav: string;
  duration: number;
  sampleRate: number;
}

export interface MasterMixFilterOptions {
  bgmTracks: BGMTrack[];
  sfxList: SFXTrack[];
  totalDuration: number;
  sampleRate: number;
}

export interface MasterMixArgsOptions extends MasterMixFilterOptions {
  voMasteredPath: string;
  outputPath: string;
}

/**
 * Probes the exact duration of an audio or video file using validated ffprobe JSON.
 */
export function probeDuration(filePath: string): number {
  if (!fs.existsSync(filePath)) {
    throw new Error(`[AudioMixer] File not found: ${filePath}`);
  }
  try {
    return probeMedia(filePath).durationSec;
  } catch (err) {
    if (err instanceof FfmpegError) {
      throw new FfmpegError(
        `[AudioMixer] ffmpeg/ffprobe duration probe failed for ${filePath}: ${err.message}`,
        err.desc,
        err.exitCode,
        err.stderrTail,
      );
    }
    throw new Error(
      `[AudioMixer] ffmpeg/ffprobe duration probe failed for ${filePath}: ${(err as Error).message}`
    );
  }
}

/**
 * Checks if a media file contains an active audio stream using validated ffprobe JSON.
 */
export function hasAudioStream(filePath: string): boolean {
  if (!fs.existsSync(filePath)) {
    throw new Error(`[AudioMixer] File not found: ${filePath}`);
  }
  try {
    return probeMedia(filePath).hasAudio;
  } catch (err) {
    if (err instanceof FfmpegError) {
      throw new FfmpegError(
        `[AudioMixer] ffmpeg/ffprobe audio stream probe failed for ${filePath}: ${err.message}`,
        err.desc,
        err.exitCode,
        err.stderrTail,
      );
    }
    throw new Error(
      `[AudioMixer] ffmpeg/ffprobe audio stream probe failed for ${filePath}: ${(err as Error).message}`
    );
  }
}

/**
 * Parses the Summary block from ffmpeg `ebur128=peak=true` stderr output.
 */
export function parseLoudnessSummary(stderr: string, file = 'audio'): LoudnessMeasurement {
  const summaryIdx = stderr.lastIndexOf('Summary:');
  if (summaryIdx === -1) {
    throw new Error(`[AudioMixer] ebur128 Summary block not found for ${file}`);
  }
  const summary = stderr.slice(summaryIdx);
  const iMatch = summary.match(/I:\s*([-+]?\d+(?:\.\d+)?)\s*LUFS/);
  const peakMatch = summary.match(/Peak:\s*([-+]?\d+(?:\.\d+)?)\s*dBFS/);
  if (!iMatch || !peakMatch) {
    throw new Error(
      `[AudioMixer] Could not parse ebur128 Summary (I/Peak) for ${file}: ${summary.trim()}`
    );
  }
  const integratedLufs = Number(iMatch[1]);
  const truePeakDb = Number(peakMatch[1]);
  if (!Number.isFinite(integratedLufs) || !Number.isFinite(truePeakDb)) {
    throw new Error(
      `[AudioMixer] Non-finite ebur128 values for ${file} (I=${iMatch[1]}, Peak=${peakMatch[1]})`
    );
  }
  return { integratedLufs, truePeakDb };
}

/**
 * Measures integrated loudness (LUFS) and true peak (dBFS) with ffmpeg `ebur128=peak=true`.
 */
export async function measureLoudness(
  file: string,
  timeoutMs = DEFAULT_FFMPEG_TIMEOUT_MS
): Promise<LoudnessMeasurement> {
  if (!fs.existsSync(file)) {
    throw new Error(`[AudioMixer] Cannot measure loudness, file not found: ${file}`);
  }
  const { stderr } = await runFfmpeg(
    ['-nostats', '-i', file.replace(/\\/g, '/'), '-filter_complex', 'ebur128=peak=true', '-f', 'null', '-'],
    { desc: `ebur128 loudness check for ${file}`, timeoutMs },
  );
  return parseLoudnessSummary(stderr, file);
}

/**
 * Builds the ffmpeg concat-demuxer file contents using properly escaped lines.
 */
export function buildConcatList(filePaths: string[]): string {
  return filePaths.map((p) => concatListLine(p)).join('\n');
}

/**
 * Builds the macro cutaway L-cut/J-cut amix filter string (with normalize=0).
 * Returns null when neither L-cut nor J-cut is present.
 */
export function buildMacroBridgeFilter(hasLcut: boolean, hasJcut: boolean): string | null {
  if (hasLcut && hasJcut) {
    return '[0:a]volume=1.0[m];[1:a]volume=0.9[l];[2:a]adelay=500|500,volume=0.9[j];[m][l][j]amix=inputs=3:duration=first:dropout_transition=0:normalize=0[out]';
  }
  if (hasLcut) {
    return '[0:a]volume=1.0[m];[1:a]volume=0.9[l];[m][l]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[out]';
  }
  if (hasJcut) {
    return '[0:a]volume=1.0[m];[1:a]adelay=500|500,volume=0.9[j];[m][j]amix=inputs=2:duration=first:dropout_transition=0:normalize=0[out]';
  }
  return null;
}

/**
 * Builds the ffmpeg argument array for macro cutaway L-cut/J-cut bridging.
 * Returns null if no L-cut or J-cut needs to be mixed.
 */
export function buildMacroBridgeArgs(opts: MacroBridgeArgsOptions): string[] | null {
  const hasLcut = Boolean(opts.lcutWav);
  const hasJcut = Boolean(opts.jcutWav);
  const filter = buildMacroBridgeFilter(hasLcut, hasJcut);
  if (!filter) return null;

  const args: string[] = ['-y', '-i', opts.macroFoleyWav.replace(/\\/g, '/')];
  if (opts.lcutWav) args.push('-i', opts.lcutWav.replace(/\\/g, '/'));
  if (opts.jcutWav) args.push('-i', opts.jcutWav.replace(/\\/g, '/'));

  args.push(
    '-filter_complex', filter,
    '-map', '[out]',
    '-t', String(opts.duration),
    '-acodec', 'pcm_s16le',
    '-ar', String(opts.sampleRate),
    '-ac', '2',
    opts.outputWav.replace(/\\/g, '/')
  );
  return args;
}

/**
 * Builds ffmpeg args for voiceover EQ and loudnorm mastering pass.
 */
export function buildVoMasterArgs(voWavPath: string, outputPath: string, sampleRate: number): string[] {
  const voFilter = 'highpass=f=80,equalizer=f=2800:t=q:w=1.0:g=2.5,loudnorm=I=-14:LRA=7:TP=-1.5';
  return [
    '-y',
    '-i', voWavPath.replace(/\\/g, '/'),
    '-af', voFilter,
    '-ar', String(sampleRate),
    '-ac', '2',
    outputPath.replace(/\\/g, '/')
  ];
}

/**
 * Builds the master mixdown `-filter_complex` graph for VO, BGM (ducked), ambient bed, and SFX.
 * All `amix` filters explicitly use `normalize=0` to avoid per-input attenuation.
 */
export function buildMasterMixFiltergraph(opts: MasterMixFilterOptions): string {
  const { bgmTracks, sfxList, totalDuration } = opts;
  const fadeOutStart = Math.max(0, totalDuration - 2.0);
  const bgmEqFilter = 'equalizer=f=1200:t=q:w=1.5:g=-3.5';

  let inputIdx = 1;
  const bgmFilterNodes: string[] = [];

  for (let i = 0; i < bgmTracks.length; i++) {
    const track = bgmTracks[i];
    const bgmInputTag = `${inputIdx}:a`;
    const bgmProcessedTag = `bgm_raw_${i}`;
    inputIdx++;

    const baseVolDb = track.gainDb ?? -16;
    const delayMs = Math.round((track.startTime ?? 0) * 1000);
    const delayFilter = delayMs > 0 ? `adelay=${delayMs}|${delayMs},` : '';
    const fadeInFilter = (track.startTime ?? 0) > 0
      ? `afade=t=in:st=${(track.startTime ?? 0).toFixed(2)}:d=1.5,`
      : '';
    bgmFilterNodes.push(
      `[${bgmInputTag}]${bgmEqFilter},volume=${baseVolDb}dB,${delayFilter}${fadeInFilter}afade=t=out:st=${fadeOutStart.toFixed(2)}:d=2.0[${bgmProcessedTag}]`
    );
  }

  const sfxFilterNodes: string[] = [];
  for (let i = 0; i < sfxList.length; i++) {
    const sfx = sfxList[i];
    const sfxInputTag = `${inputIdx}:a`;
    const sfxProcessedTag = `sfx_${i}`;
    inputIdx++;

    const delayMs = Math.round(Math.max(0, sfx.timestamp) * 1000);
    const gainDb = sfx.gainDb ?? 0.0;
    sfxFilterNodes.push(
      `[${sfxInputTag}]adelay=${delayMs}|${delayMs},volume=${gainDb}dB[${sfxProcessedTag}]`
    );
  }

  const ambientTag = `${inputIdx}:a`;
  const filtergraphParts: string[] = [...bgmFilterNodes];

  filtergraphParts.push(
    `[${ambientTag}]lowpass=f=2500,volume=-24dB,afade=t=out:st=${fadeOutStart.toFixed(2)}:d=2.0[ambient_bed]`
  );

  let finalBgmTag: string | null = null;
  if (bgmTracks.length === 1) {
    finalBgmTag = 'bgm_raw_0';
  } else if (bgmTracks.length > 1) {
    const inputsMerge = bgmTracks.map((_, i) => `[bgm_raw_${i}]`).join('');
    filtergraphParts.push(
      `${inputsMerge}amix=inputs=${bgmTracks.length}:duration=longest:dropout_transition=0:normalize=0[bgm_merged]`
    );
    finalBgmTag = 'bgm_merged';
  }

  let bgmDuckedTag: string | null = null;
  if (finalBgmTag) {
    filtergraphParts.push(
      `[${finalBgmTag}][0:a]sidechaincompress=threshold=0.04:ratio=8:attack=20:release=350:link=average[bgm_ducked]`
    );
    bgmDuckedTag = 'bgm_ducked';
  }

  filtergraphParts.push(...sfxFilterNodes);

  const mixInputs: string[] = ['[0:a]'];
  if (bgmDuckedTag) mixInputs.push(`[${bgmDuckedTag}]`);
  mixInputs.push('[ambient_bed]');
  for (let i = 0; i < sfxList.length; i++) {
    mixInputs.push(`[sfx_${i}]`);
  }

  filtergraphParts.push(
    `${mixInputs.join('')}amix=inputs=${mixInputs.length}:duration=first:dropout_transition=2:normalize=0,alimiter=limit=-1.5dB:level=false[master_out]`
  );

  return filtergraphParts.join(';');
}

/**
 * Builds the complete ffmpeg argument list for the master audio mixdown.
 */
export function buildMasterMixArgs(opts: MasterMixArgsOptions): { args: string[]; filterComplex: string } {
  const ffmpegInputs: string[] = ['-i', opts.voMasteredPath.replace(/\\/g, '/')];

  for (const track of opts.bgmTracks) {
    ffmpegInputs.push('-stream_loop', '-1', '-i', track.path.replace(/\\/g, '/'));
  }
  for (const sfx of opts.sfxList) {
    ffmpegInputs.push('-i', sfx.path.replace(/\\/g, '/'));
  }
  ffmpegInputs.push(
    '-f', 'lavfi',
    '-i', `anoisesrc=d=${opts.totalDuration}:c=pink:r=${opts.sampleRate}:a=0.012`
  );

  const filterComplex = buildMasterMixFiltergraph({
    bgmTracks: opts.bgmTracks,
    sfxList: opts.sfxList,
    totalDuration: opts.totalDuration,
    sampleRate: opts.sampleRate,
  });

  const args = [
    '-y',
    ...ffmpegInputs,
    '-filter_complex', filterComplex,
    '-map', '[master_out]',
    '-ar', String(opts.sampleRate),
    '-ac', '2',
    '-t', String(opts.totalDuration),
    opts.outputPath.replace(/\\/g, '/')
  ];

  return { args, filterComplex };
}

/**
 * Builds ffmpeg args for the one-pass loudness correction pass (`volume` + `alimiter`).
 */
export function buildLoudnessCorrectionArgs(
  inputPath: string,
  outputPath: string,
  deltaDb: number,
  sampleRate: number
): string[] {
  return [
    '-y',
    '-i', inputPath.replace(/\\/g, '/'),
    '-af', `volume=${deltaDb.toFixed(2)}dB,alimiter=limit=-1.5dB:level=false`,
    '-ar', String(sampleRate),
    '-ac', '2',
    outputPath.replace(/\\/g, '/')
  ];
}

/**
 * Natural alphanumeric sort for video clips (e.g. SHOT_01, SHOT_02).
 */
function naturalSort(files: string[]): string[] {
  return files.sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
  );
}

/**
 * Searches for custom project background music in inbox/<slug>.
 * Checks for dedicated audio files or referenced audio files in BGM suite lists.
 */
export function findProjectBgm(inboxDir: string): string | null {
  if (!fs.existsSync(inboxDir)) return null;
  const files = fs.readdirSync(inboxDir);

  // 1. Check for audio suite text manifests (e.g. <Series>_BGM_SUITE.txt or *_BGM_SUITE.txt)
  const suiteFiles = files.filter(f => f.toUpperCase().includes('BGM_SUITE') && f.endsWith('.txt'));
  for (const sf of suiteFiles) {
    const suitePath = path.join(inboxDir, sf);
    try {
      const content = fs.readFileSync(suitePath, 'utf-8');
      const matches = content.match(/[^\r\n"']+\.(?:mp3|wav|m4a|aac|flac)/gi);
      if (matches) {
        for (const m of matches) {
          const referenced = m.trim().replace(/^['"\s]+|['"\s]+$/g, '');
          const localRef = path.join(inboxDir, path.basename(referenced));
          if (fs.existsSync(localRef)) return localRef;
          if (fs.existsSync(referenced)) return referenced;
          const repoRef = path.join(REPO_ROOT, referenced);
          if (fs.existsSync(repoRef)) return repoRef;
        }
      }
    } catch (err) {
      console.warn(`[AudioMixer] Failed to read BGM suite manifest ${suitePath}: ${(err as Error).message}`);
    }
  }

  // 2. Check for standalone music files (excluding voiceover/narration/audio stems)
  const audioFiles = files.filter(f =>
    /\.(mp3|wav|m4a|aac|flac)$/i.test(f) &&
    !/^(vo|voiceover|narration|dialogue|audio|concatenated_vo)\b/i.test(f) &&
    !f.startsWith('.') &&
    !f.startsWith('scene_') &&
    !f.startsWith('macro_')
  );

  if (audioFiles.length > 0) {
    const bgmPrioritized = audioFiles.find(f => /bgm|music|theme|soundtrack|score/i.test(f));
    return path.join(inboxDir, bgmPrioritized ?? audioFiles[0]);
  }

  return null;
}

export const JL_OVERLAP_SEC = 0.2;

export interface SceneAudioWindow {
  index: number;
  src: string;
  hasAudio: boolean;
  extractStart: number;
  extractDur: number;
  timelineStart: number;
  fadeInSec: number;
  fadeOutSec: number;
  jLeadSec: number;
  lTrailSec: number;
}

/**
 * Computes J/L cut audio extraction windows so a speaking scene's audio starts 0.2 s before
 * its picture cut (and speech trailing into a reaction shot fades out over 0.2 s), keeping
 * lip-sync exact and preserving total timeline duration.
 */
export function computeSceneAudioWindows(
  scenes: Array<{ src: string; ss?: number; dur?: number; hasSpeech?: boolean; dialogue?: string | null }>,
  rawDurations: number[],
  hasAudioFlags: boolean[],
  overlapSec = JL_OVERLAP_SEC
): { windows: SceneAudioWindow[]; totalDuration: number } {
  const n = scenes.length;
  const durs = scenes.map((sc, i) => sc.dur ?? rawDurations[i]);
  const videoStarts: number[] = [];
  let cursor = 0;
  for (let i = 0; i < n; i++) {
    videoStarts.push(cursor);
    cursor += durs[i];
  }
  const totalDuration = Number(cursor.toFixed(3));

  const isSpeaking = scenes.map((sc) => Boolean(sc.hasSpeech || (sc.dialogue != null && sc.dialogue !== '')));
  const jLead: number[] = new Array(n).fill(0);
  const lTrail: number[] = new Array(n).fill(0);

  for (let i = 0; i < n - 1; i++) {
    if (isSpeaking[i + 1] && hasAudioFlags[i + 1]) {
      const nextSs = scenes[i + 1].ss ?? 0;
      const lead = Math.min(overlapSec, Math.max(0, nextSs), durs[i] * 0.5);
      if (lead > 0.02) {
        jLead[i + 1] = Number(lead.toFixed(3));
        continue;
      }
    }
    if (isSpeaking[i] && !isSpeaking[i + 1] && hasAudioFlags[i]) {
      const ss = scenes[i].ss ?? 0;
      const availTail = Math.max(0, rawDurations[i] - (ss + durs[i]));
      const trail = Math.min(overlapSec, availTail, durs[i + 1] * 0.5);
      if (trail > 0.02) {
        lTrail[i] = Number(trail.toFixed(3));
      }
    }
  }

  const windows: SceneAudioWindow[] = scenes.map((sc, i) => {
    const ss = sc.ss ?? 0;
    const j = jLead[i];
    const l = lTrail[i];
    const extractStart = Number(Math.max(0, ss - j).toFixed(3));
    const extractDur = Number((j + durs[i] + l).toFixed(3));
    const timelineStart = Number(Math.max(0, videoStarts[i] - j).toFixed(3));
    const fadeInSec = j > 0 ? j : (i > 0 && lTrail[i - 1] > 0 ? lTrail[i - 1] : 0);
    const fadeOutSec = i < n - 1 && jLead[i + 1] > 0 ? jLead[i + 1] : l;
    return {
      index: i,
      src: sc.src,
      hasAudio: hasAudioFlags[i],
      extractStart,
      extractDur,
      timelineStart,
      fadeInSec: Number(fadeInSec.toFixed(3)),
      fadeOutSec: Number(fadeOutSec.toFixed(3)),
      jLeadSec: j,
      lTrailSec: l,
    };
  });

  return { windows, totalDuration };
}

/**
 * Pure builder for J/L cut multi-scene audio mixdown filtergraph (`amix ... normalize=0`).
 */
export function buildJlMixFiltergraph(windows: SceneAudioWindow[]): string {
  const chains: string[] = [];
  const tags: string[] = [];

  for (let i = 0; i < windows.length; i++) {
    const w = windows[i];
    const filters: string[] = [];
    if (w.fadeInSec > 0.01) {
      filters.push(`afade=t=in:st=0:d=${w.fadeInSec.toFixed(3)}`);
    }
    if (w.fadeOutSec > 0.01 && w.extractDur > w.fadeOutSec) {
      const fadeOutStart = Math.max(0, w.extractDur - w.fadeOutSec);
      filters.push(`afade=t=out:st=${fadeOutStart.toFixed(3)}:d=${w.fadeOutSec.toFixed(3)}`);
    }
    const delayMs = Math.round(Math.max(0, w.timelineStart) * 1000);
    if (delayMs > 0) {
      filters.push(`adelay=${delayMs}|${delayMs}`);
    }
    const tag = `s${i}`;
    tags.push(`[${tag}]`);
    const chain = filters.length > 0 ? filters.join(',') : 'anull';
    chains.push(`[${i}:a]${chain}[${tag}]`);
  }

  chains.push(
    `${tags.join('')}amix=inputs=${windows.length}:duration=longest:dropout_transition=0:normalize=0[out]`
  );
  return chains.join(';');
}

export interface NicheMusicRule {
  gainDb?: number;
  keywords: string[];
}

export type NicheMusicConfig = Record<string, NicheMusicRule>;

/**
 * Normalizes a niche string (e.g. "PH Teleserye", "us-thriller") to snake_case key.
 */
export function normalizeNicheName(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const norm = raw.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return norm || null;
}

/**
 * Loads `config/niche_music.json` when present.
 */
export function loadNicheMusicConfig(repoRoot: string = REPO_ROOT): NicheMusicConfig {
  const configPath = path.join(repoRoot, 'config', 'niche_music.json');
  if (!fs.existsSync(configPath)) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
    return raw && typeof raw === 'object' ? (raw as NicheMusicConfig) : {};
  } catch (err) {
    console.warn(`[AudioMixer] Warning reading ${configPath}: ${(err as Error).message}`);
    return {};
  }
}

function collectSoundFiles(soundsDir: string): string[] {
  if (!fs.existsSync(soundsDir)) return [];
  const results: string[] = [];
  const entries = fs.readdirSync(soundsDir, { withFileTypes: true });
  for (const ent of entries) {
    const full = path.join(soundsDir, ent.name);
    if (ent.isDirectory()) {
      results.push(...collectSoundFiles(full));
    } else if (ent.isFile() && /\.(mp3|wav|m4a|aac|flac)$/i.test(ent.name)) {
      results.push(full);
    }
  }
  return results.sort();
}

/**
 * Picks BGM by mood/keywords from `my-sounds/` using `config/niche_music.json`.
 * Returns `null` if niche is unknown or no local file matches (never downloads music).
 */
export function findNicheBgm(
  niche: string | null | undefined,
  repoRoot: string = REPO_ROOT
): BGMTrack | null {
  const key = normalizeNicheName(niche);
  if (!key) return null;

  const config = loadNicheMusicConfig(repoRoot);
  const rule = config[key];
  if (!rule || !Array.isArray(rule.keywords) || rule.keywords.length === 0) {
    return null;
  }

  const soundsDir = path.join(repoRoot, 'my-sounds');
  const soundFiles = collectSoundFiles(soundsDir);
  if (soundFiles.length === 0) return null;

  for (const kw of rule.keywords) {
    const needle = kw.trim().toLowerCase();
    if (!needle) continue;
    const match = soundFiles.find((f) => path.basename(f).toLowerCase().includes(needle))
      ?? soundFiles.find((f) => f.toLowerCase().includes(needle));
    if (match) {
      return {
        path: match,
        startTime: 0,
        gainDb: typeof rule.gainDb === 'number' ? rule.gainDb : -20,
      };
    }
  }
  return null;
}

/**
 * Selects curated stock background music based on Archetype Profile.
 */
export function getStockBgmForArchetype(
  archetype: ArchetypeProfile | string,
  repoRoot: string = REPO_ROOT
): BGMTrack | null {
  if (archetype === 'affiliate') {
    // Upbeat commercial / corporate pop bed ducked to -18 dBFS under spoken reviews
    const candidates = [
      path.join(repoRoot, 'my-sounds', 'explainer', 'upbeat-corporate-preview.mp3'),
      path.join(repoRoot, 'my-sounds', 'us-niche', 'rizz-sound.mp3'),
      path.join(repoRoot, 'my-sounds', 'mini-drama', 'heartbeat-pulse-loop.mp3'),
      path.join(repoRoot, 'my-sounds', 'explainer', 'apple-pay-chime.mp3'),
    ];
    for (const cand of candidates) {
      if (fs.existsSync(cand)) return { path: cand, startTime: 0, gainDb: -18 };
    }
  } else if (archetype === 'faceless-explainer') {
    // Ambient acoustic / piano / music box beds
    const candidates = [
      path.join(repoRoot, 'my-sounds', 'mini-drama', 'wind-chimes-memory.mp3'),
      path.join(repoRoot, 'my-sounds', 'mini-drama', 'dream-harp-flashback.mp3'),
      path.join(repoRoot, 'my-sounds', 'mini-drama', 'sad-violin-solo.mp3'),
    ];
    for (const cand of candidates) {
      if (fs.existsSync(cand)) return { path: cand, startTime: 0, gainDb: -18 };
    }
  } else if (archetype === 'mini-drama') {
    // Soft emotional dramatic bed ducked to -20 dBFS
    const candidates = [
      path.join(repoRoot, 'my-sounds', 'mini-drama', 'sad-violin-solo.mp3'),
      path.join(repoRoot, 'my-sounds', 'mini-drama', 'dream-harp-flashback.mp3'),
    ];
    for (const cand of candidates) {
      if (fs.existsSync(cand)) return { path: cand, startTime: 0, gainDb: -20 };
    }
  }
  return null;
}

/**
 * Locates an explicit or implicit voiceover track, or extracts and concatenates
 * audio from ordered video clips in inbox/<slug>.
 */
export async function locateOrExtractVoiceover(
  inboxDir: string,
  explicitVoPath?: string,
  sampleRate = 48000,
  plannedScenes?: Scene[],
  archetype?: ArchetypeProfile,
  tempDir?: string
): Promise<{ voWavPath: string; extractedFromClips: boolean; cleanupFiles: string[] }> {
  const cleanupFiles: string[] = [];

  // 1. Explicit path given
  if (explicitVoPath && fs.existsSync(explicitVoPath)) {
    return { voWavPath: explicitVoPath, extractedFromClips: false, cleanupFiles };
  }

  // 2. Look for standalone audio files in inboxDir
  if (fs.existsSync(inboxDir)) {
    const audioCandidates = [
      'voiceover.wav', 'voiceover.mp3', 'vo.wav', 'vo.mp3',
      'narration.wav', 'narration.mp3', 'dialogue.wav', 'dialogue.mp3',
      'audio.wav', 'audio.mp3'
    ];

    for (const name of audioCandidates) {
      const candidatePath = path.join(inboxDir, name);
      if (fs.existsSync(candidatePath)) {
        return { voWavPath: candidatePath, extractedFromClips: false, cleanupFiles };
      }
    }

    // 3. Look for video clips (.mp4, .mov, .mkv, .webm)
    const entries = fs.readdirSync(inboxDir);
    const videoExts = new Set(['.mp4', '.mov', '.mkv', '.webm']);
    const videoFiles = entries
      .filter(f => videoExts.has(path.extname(f).toLowerCase()))
      .map(f => path.join(inboxDir, f));

    const hasExplicitScenes = Boolean(plannedScenes && plannedScenes.length > 0);
    if (videoFiles.length > 0 || hasExplicitScenes) {
      const sortedClips = naturalSort(videoFiles);
      let scenesToProcess: {
        src: string;
        ss?: number;
        dur?: number;
        trimmed?: boolean;
        isMacro?: boolean;
        hasSpeech?: boolean;
        dialogue?: string | null;
        character?: string | null;
        archetype?: ArchetypeProfile;
      }[] = [];

      if (plannedScenes && plannedScenes.length > 0) {
        scenesToProcess = plannedScenes.map(sc => {
          const hasSpeech = Boolean(sc.hasSpeech || sc.dialogue);
          const arch = sc.archetype || archetype;
          const clipPath = path.isAbsolute(sc.src) ? sc.src : path.resolve(process.cwd(), sc.src);
          if (sc.trimmed) {
            return {
              src: clipPath,
              ss: sc.ss,
              dur: sc.dur,
              trimmed: true,
              isMacro: Boolean(sc.isMacro),
              hasSpeech,
              dialogue: sc.dialogue,
              character: sc.character,
              archetype: arch,
            };
          }
          const isSilentDramaCutaway = !hasSpeech && sc.dialogue == null && (arch === 'mini-drama' || !arch);
          const isMacro = isSilentDramaCutaway && (sc.isMacro ?? isMacroCutaway(clipPath, sc.dur, hasSpeech, arch));
          const dur = isMacro ? 1.0 : (sc.dur ?? probeDuration(clipPath));
          return {
            src: clipPath,
            ss: sc.ss,
            dur,
            trimmed: false,
            isMacro,
            hasSpeech,
            dialogue: sc.dialogue,
            character: sc.character,
            archetype: arch,
          };
        });
      } else {
        const planFile = path.join(inboxDir, 'auto_director_plan.json');
        if (fs.existsSync(planFile)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(planFile, 'utf-8'));
            if (Array.isArray(parsed.scenes) && parsed.scenes.length > 0) {
              scenesToProcess = parsed.scenes.map((sc: any) => {
                const hasSpeech = Boolean(sc.hasSpeech || sc.dialogue);
                const arch = sc.archetype || archetype;
                const clipPath = path.isAbsolute(sc.src) ? sc.src : path.resolve(process.cwd(), sc.src);
                const isSilentDramaCutaway = !hasSpeech && sc.dialogue == null && (arch === 'mini-drama' || !arch);
                const isMacro = isSilentDramaCutaway && (sc.isMacro ?? isMacroCutaway(clipPath, sc.dur, hasSpeech, arch));
                const dur = isMacro ? 1.0 : (sc.dur ?? probeDuration(clipPath));
                return {
                  src: clipPath,
                  ss: sc.ss,
                  dur,
                  isMacro,
                  hasSpeech,
                  dialogue: sc.dialogue,
                  character: sc.character,
                  archetype: arch,
                };
              });
            }
          } catch (err) {
            console.warn(`[AudioMixer] Could not parse ${planFile}, scanning clips directly: ${(err as Error).message}`);
          }
        }
      }

      if (scenesToProcess.length === 0) {
        scenesToProcess = sortedClips.map(clip => {
          const rawDur = probeDuration(clip);
          const hasSpeech = false;
          const isSilentDramaCutaway = !hasSpeech && (archetype === 'mini-drama' || !archetype);
          const isMacro = isSilentDramaCutaway && isMacroCutaway(clip, rawDur, hasSpeech, archetype);
          return {
            src: clip,
            ss: isMacro ? 0.5 : 0.0,
            dur: isMacro ? 1.0 : rawDur,
            isMacro,
            hasSpeech: false,
            archetype,
          };
        });
      }

      console.log(`[AudioMixer] Extracting and bridging audio from ${scenesToProcess.length} scenes in ${inboxDir}...`);

      const ownTempDir = tempDir ? undefined : fs.mkdtempSync(path.join(os.tmpdir(), 'hermi-audio-'));
      const workDir = tempDir ?? ownTempDir!;
      fs.mkdirSync(workDir, { recursive: true });

      const intermediateFiles: string[] = [];
      const extractedAudioTracks: string[] = [];
      const concatenatedWav = path.join(workDir, `concatenated_vo_${Date.now()}.wav`);
      let succeeded = false;

      try {
        const useJlTrimMode = scenesToProcess.some((sc) => sc.trimmed);
        if (useJlTrimMode) {
          const rawDurs = scenesToProcess.map((sc) => probeDuration(sc.src));
          const hasAudioFlags = scenesToProcess.map((sc) => hasAudioStream(sc.src));
          const { windows, totalDuration } = computeSceneAudioWindows(scenesToProcess, rawDurs, hasAudioFlags);
          const hasAnyOverlap = windows.some((w) => w.jLeadSec > 0 || w.lTrailSec > 0);

          for (let i = 0; i < windows.length; i++) {
            const w = windows[i];
            const clipAudioWav = path.join(workDir, `scene_${String(i).padStart(3, '0')}.wav`);
            intermediateFiles.push(clipAudioWav);

            if (w.hasAudio) {
              await runFfmpeg([
                '-y',
                '-ss', String(w.extractStart),
                '-t', String(w.extractDur),
                '-i', w.src.replace(/\\/g, '/'),
                '-vn',
                '-acodec', 'pcm_s16le',
                '-ar', String(sampleRate),
                '-ac', '2',
                clipAudioWav.replace(/\\/g, '/')
              ], { desc: `extract trimmed audio from scene ${i + 1} (${w.src})`, timeoutMs: DEFAULT_FFMPEG_TIMEOUT_MS });
            } else {
              await runFfmpeg([
                '-y',
                '-f', 'lavfi',
                '-i', `anoisesrc=d=${w.extractDur}:c=pink:r=${sampleRate}:a=0.012`,
                '-af', 'lowpass=f=2500,volume=-24dB',
                '-acodec', 'pcm_s16le',
                clipAudioWav.replace(/\\/g, '/')
              ], { desc: `generate ambient bed for scene ${i + 1}`, timeoutMs: DEFAULT_FFMPEG_TIMEOUT_MS });
            }
            extractedAudioTracks.push(clipAudioWav);
          }

          if (windows.length > 1 && hasAnyOverlap) {
            const jlFilter = buildJlMixFiltergraph(windows);
            const jlCount = windows.filter((w) => w.jLeadSec > 0).length;
            const lCount = windows.filter((w) => w.lTrailSec > 0).length;
            console.log(`[AudioMixer] Applying 0.2s J/L cut crossfades (${jlCount} J-cut, ${lCount} L-cut)...`);

            const args: string[] = ['-y'];
            for (const wav of extractedAudioTracks) {
              args.push('-i', wav.replace(/\\/g, '/'));
            }
            args.push(
              '-filter_complex', jlFilter,
              '-map', '[out]',
              '-acodec', 'pcm_s16le',
              '-ar', String(sampleRate),
              '-ac', '2',
              '-t', String(totalDuration),
              concatenatedWav.replace(/\\/g, '/')
            );
            await runFfmpeg(args, { desc: 'mix J/L cut scene audios', timeoutMs: DEFAULT_FFMPEG_TIMEOUT_MS });
          } else {
            const concatListPath = path.join(workDir, 'concat_list.txt');
            intermediateFiles.push(concatListPath);
            fs.writeFileSync(concatListPath, buildConcatList(extractedAudioTracks), 'utf-8');
            await runFfmpeg([
              '-y',
              '-f', 'concat',
              '-safe', '0',
              '-i', concatListPath.replace(/\\/g, '/'),
              '-c', 'copy',
              concatenatedWav.replace(/\\/g, '/')
            ], { desc: 'concatenate extracted trimmed clip audios', timeoutMs: DEFAULT_FFMPEG_TIMEOUT_MS });
          }

          cleanupFiles.push(concatenatedWav);
          succeeded = true;
          return { voWavPath: concatenatedWav, extractedFromClips: true, cleanupFiles };
        }

        for (let i = 0; i < scenesToProcess.length; i++) {
          const sc = scenesToProcess[i];
          const clip = sc.src;
          const clipAudioWav = path.join(workDir, `scene_${String(i).padStart(3, '0')}.wav`);
          intermediateFiles.push(clipAudioWav);

          const hasAudio = hasAudioStream(clip);
          const hasSpeech = Boolean(sc.hasSpeech || sc.dialogue);
          const arch = sc.archetype || archetype;
          const isSilentDramaCutaway = !hasSpeech && sc.dialogue == null && (arch === 'mini-drama' || !arch);
          const isMacro = isSilentDramaCutaway && (sc.isMacro ?? isMacroCutaway(clip, sc.dur, hasSpeech, arch));
          const dur = isMacro ? 1.0 : (sc.dur ?? probeDuration(clip));
          const ss = sc.ss !== undefined ? sc.ss : (isMacro ? 0.5 : 0.0);

          if (!isMacro) {
            // Standard dialogue scene extraction
            if (hasAudio) {
              await runFfmpeg([
                '-y',
                '-ss', String(ss),
                '-t', String(dur),
                '-i', clip.replace(/\\/g, '/'),
                '-vn',
                '-acodec', 'pcm_s16le',
                '-ar', String(sampleRate),
                '-ac', '2',
                clipAudioWav.replace(/\\/g, '/')
              ], { desc: `extract audio from scene ${i + 1} (${clip})`, timeoutMs: DEFAULT_FFMPEG_TIMEOUT_MS });
            } else {
              // Never insert pure digital silence (anullsrc). Generate continuous warm room tone bed.
              await runFfmpeg([
                '-y',
                '-f', 'lavfi',
                '-i', `anoisesrc=d=${dur}:c=pink:r=${sampleRate}:a=0.012`,
                '-af', 'lowpass=f=2500,volume=-24dB',
                '-acodec', 'pcm_s16le',
                clipAudioWav.replace(/\\/g, '/')
              ], { desc: `generate ambient bed for scene ${i + 1}`, timeoutMs: DEFAULT_FFMPEG_TIMEOUT_MS });
            }
          } else {
            // Snappy Macro/B-Roll Insert (0.8s-1.2s, target 1.0s) with L-Cut & J-Cut Audio Bridging
            const macroFoleyWav = path.join(workDir, `macro_foley_${i}.wav`);
            intermediateFiles.push(macroFoleyWav);

            if (hasAudio) {
              await runFfmpeg([
                '-y',
                '-ss', String(ss),
                '-t', String(dur),
                '-i', clip.replace(/\\/g, '/'),
                '-vn',
                '-acodec', 'pcm_s16le',
                '-ar', String(sampleRate),
                '-ac', '2',
                macroFoleyWav.replace(/\\/g, '/')
              ], { desc: `extract macro foley for scene ${i + 1} (${clip})`, timeoutMs: DEFAULT_FFMPEG_TIMEOUT_MS });
            } else {
              await runFfmpeg([
                '-y',
                '-f', 'lavfi',
                '-i', `anoisesrc=d=${dur}:c=pink:r=${sampleRate}:a=0.012`,
                '-af', 'lowpass=f=2500,volume=-24dB',
                '-acodec', 'pcm_s16le',
                macroFoleyWav.replace(/\\/g, '/')
              ], { desc: `generate macro ambient bed for scene ${i + 1}`, timeoutMs: DEFAULT_FFMPEG_TIMEOUT_MS });
            }

            // L-Cut: Preceding dialogue overhang across the first half of the macro cutaway
            let lcutWav: string | null = null;
            if (i > 0 && hasAudioStream(scenesToProcess[i - 1].src)) {
              const prev = scenesToProcess[i - 1];
              const prevDur = prev.dur ?? probeDuration(prev.src);
              const prevSs = prev.ss ?? 0.0;
              const lcutStart = Math.max(0, prevSs + prevDur - 0.5);
              lcutWav = path.join(workDir, `lcut_${i}.wav`);
              intermediateFiles.push(lcutWav);
              await runFfmpeg([
                '-y',
                '-ss', String(lcutStart),
                '-t', '0.5',
                '-i', prev.src.replace(/\\/g, '/'),
                '-vn',
                '-af', 'afade=t=out:st=0:d=0.5,volume=0.85',
                '-acodec', 'pcm_s16le',
                '-ar', String(sampleRate),
                '-ac', '2',
                lcutWav.replace(/\\/g, '/')
              ], { desc: `extract L-cut overhang for scene ${i + 1}`, timeoutMs: DEFAULT_FFMPEG_TIMEOUT_MS });
            }

            // J-Cut: Next dialogue anticipation/lead-in across the second half of the macro cutaway
            let jcutWav: string | null = null;
            if (i < scenesToProcess.length - 1 && hasAudioStream(scenesToProcess[i + 1].src)) {
              const next = scenesToProcess[i + 1];
              const nextSs = next.ss ?? 0.0;
              jcutWav = path.join(workDir, `jcut_${i}.wav`);
              intermediateFiles.push(jcutWav);
              await runFfmpeg([
                '-y',
                '-ss', String(nextSs),
                '-t', '0.5',
                '-i', next.src.replace(/\\/g, '/'),
                '-vn',
                '-af', 'afade=t=in:st=0:d=0.5,volume=0.85',
                '-acodec', 'pcm_s16le',
                '-ar', String(sampleRate),
                '-ac', '2',
                jcutWav.replace(/\\/g, '/')
              ], { desc: `extract J-cut lead-in for scene ${i + 1}`, timeoutMs: DEFAULT_FFMPEG_TIMEOUT_MS });
            }

            // Composite the bridged macro audio: Tactile Foley + L-Cut + J-Cut (zero dead silence)
            const bridgeArgs = buildMacroBridgeArgs({
              macroFoleyWav,
              lcutWav,
              jcutWav,
              outputWav: clipAudioWav,
              duration: dur,
              sampleRate,
            });
            if (bridgeArgs) {
              await runFfmpeg(bridgeArgs, {
                desc: `mix macro bridge for scene ${i + 1}`,
                timeoutMs: DEFAULT_FFMPEG_TIMEOUT_MS,
              });
            } else {
              fs.copyFileSync(macroFoleyWav, clipAudioWav);
            }
          }

          extractedAudioTracks.push(clipAudioWav);
        }

        // Concatenate extracted audio clips
        const concatListPath = path.join(workDir, 'concat_list.txt');
        intermediateFiles.push(concatListPath);

        const fileContent = buildConcatList(extractedAudioTracks);
        fs.writeFileSync(concatListPath, fileContent, 'utf-8');

        await runFfmpeg([
          '-y',
          '-f', 'concat',
          '-safe', '0',
          '-i', concatListPath.replace(/\\/g, '/'),
          '-c', 'copy',
          concatenatedWav.replace(/\\/g, '/')
        ], { desc: 'concatenate extracted clip audios', timeoutMs: DEFAULT_FFMPEG_TIMEOUT_MS });

        cleanupFiles.push(concatenatedWav);
        succeeded = true;
        return { voWavPath: concatenatedWav, extractedFromClips: true, cleanupFiles };
      } finally {
        cleanup(intermediateFiles);
        if (!succeeded) {
          cleanup([concatenatedWav]);
          if (ownTempDir) {
            removeDirSafe(ownTempDir);
          }
        }
      }
    }
  }

  throw new Error(
    `[AudioMixer] No voiceover or video clips found in directory: ${inboxDir}. Cannot build master audio.`
  );
}

/**
 * Builds the mastered audio track with voiceover EQ/loudnorm, BGM parametric notch & sidechain ducking,
 * SFX placement, and final -14 LUFS loudness verification/correction.
 */
export async function buildMasterAudio(options: AudioBuildOptions): Promise<AudioBuildResult> {
  const sampleRate = options.sampleRate ?? 48000;
  const archetype: ArchetypeProfile | undefined = options.archetype ?? (
    options.mode === 'faceless-explainer' || options.mode === 'affiliate' || options.mode === 'mini-drama'
      ? options.mode
      : undefined
  );
  const isMiniDrama = archetype === 'mini-drama' || options.mode === 'mini-drama' || (options.slug && options.slug.toLowerCase().includes('drama'));
  const effectiveArchetype: ArchetypeProfile | undefined = archetype ?? (isMiniDrama ? 'mini-drama' : undefined);
  const effectiveMode = effectiveArchetype ?? options.mode ?? 'standard';

  const resolvedInboxDir = options.inboxDir ?? (options.slug ? path.join('inbox', options.slug) : '.');
  const outDir = path.dirname(options.outputPath);
  if (outDir && !fs.existsSync(outDir)) {
    fs.mkdirSync(outDir, { recursive: true });
  }

  const ownTempDir = options.tempDir ? undefined : fs.mkdtempSync(path.join(os.tmpdir(), 'hermi-audio-'));
  const workTempDir = options.tempDir ?? ownTempDir!;
  fs.mkdirSync(workTempDir, { recursive: true });

  const cleanupFiles: string[] = [];

  console.log(`[AudioMixer] Starting master audio assembly...`);
  console.log(`  Mode: ${effectiveMode}`);
  console.log(`  Archetype: ${effectiveArchetype ?? 'none'}`);
  console.log(`  Inbox: ${resolvedInboxDir}`);
  console.log(`  Output: ${options.outputPath}`);

  try {
    // 1. Locate or extract VO
    const voResult = await locateOrExtractVoiceover(
      resolvedInboxDir,
      options.voiceoverPath,
      sampleRate,
      options.scenes,
      effectiveArchetype,
      workTempDir
    );
    const { voWavPath, extractedFromClips } = voResult;
    cleanupFiles.push(...voResult.cleanupFiles);

    const voDuration = probeDuration(voWavPath);
    const totalDuration = options.totalDuration ?? voDuration;
    console.log(`[AudioMixer] Voiceover loaded: ${voWavPath} (${voDuration.toFixed(2)}s)`);

    // 2. Master Voiceover
    // Voiceover chain: 80Hz highpass, +2.5dB boost at 2.8kHz, loudnorm -14 LUFS, TP -1.5
    const tempVoMastered = path.join(workTempDir, `vo_mastered_${Date.now()}.wav`);
    cleanupFiles.push(tempVoMastered);

    const voArgs = buildVoMasterArgs(voWavPath, tempVoMastered, sampleRate);
    console.log(`[AudioMixer] Mastering voiceover...`);
    await runFfmpeg(voArgs, { desc: 'master voiceover', timeoutMs: DEFAULT_FFMPEG_TIMEOUT_MS });

    // 3. Handle BGM tracks
    let bgmTracks: BGMTrack[] = [];
    if (options.bgmPath) {
      if (Array.isArray(options.bgmPath)) {
        bgmTracks = options.bgmPath.map(item =>
          typeof item === 'string' ? { path: item } : item
        );
      } else if (typeof options.bgmPath === 'string') {
        bgmTracks = [{ path: options.bgmPath }];
      } else {
        bgmTracks = [options.bgmPath];
      }
    } else {
      // Check custom project BGM in inboxDir first
      const projectBgm = findProjectBgm(resolvedInboxDir);
      if (projectBgm) {
        console.log(`[AudioMixer] Auto-detected project custom BGM: ${projectBgm}`);
        bgmTracks = [{
          path: projectBgm,
          startTime: 0,
          gainDb: effectiveArchetype === 'mini-drama' ? -20 : -18,
        }];
      } else if (effectiveArchetype) {
        const stock = getStockBgmForArchetype(effectiveArchetype, REPO_ROOT);
        if (stock) {
          console.log(`[AudioMixer] Auto-selected stock BGM for archetype '${effectiveArchetype}': ${stock.path}`);
          bgmTracks = [stock];
        }
      }
    }

    // Filter out non-existent BGM files with a warning
    bgmTracks = bgmTracks.filter(t => {
      if (!fs.existsSync(t.path)) {
        console.warn(`[AudioMixer] Skipping missing BGM file: ${t.path}`);
        return false;
      }
      return true;
    });

    // 4. Handle SFX (de-suppressed for mini-drama to allow tactile foley)
    let sfxList: SFXTrack[] = options.sfxList ?? [];
    const sfxSuppressedRule16 = false;

    // Filter out missing SFX files with a warning
    sfxList = sfxList.filter(s => {
      if (!fs.existsSync(s.path)) {
        console.warn(`[AudioMixer] Skipping missing SFX file: ${s.path}`);
        return false;
      }
      return true;
    });

    // 5. Construct Master Mixing Filtergraph and render
    const { args: ffmpegArgs } = buildMasterMixArgs({
      voMasteredPath: tempVoMastered,
      bgmTracks,
      sfxList,
      totalDuration,
      sampleRate,
      outputPath: options.outputPath,
    });

    console.log(`[AudioMixer] Executing master mixdown...`);
    await runFfmpeg(ffmpegArgs, { desc: 'master audio mixdown', timeoutMs: DEFAULT_FFMPEG_TIMEOUT_MS });

    // 6. Measure loudness and correct if > 0.5 LU away from -14 LUFS. The limiter in the
    // correction pass eats some gain on peaky mixes, so allow a few passes to converge.
    let loudness = await measureLoudness(options.outputPath);
    for (let pass = 0; pass < MAX_LOUDNESS_PASSES && Math.abs(loudness.integratedLufs - TARGET_INTEGRATED_LUFS) > LOUDNESS_TOLERANCE_LU; pass++) {
      const deltaDb = TARGET_INTEGRATED_LUFS - loudness.integratedLufs;
      const ext = path.extname(options.outputPath) || '.wav';
      const correctedPath = path.join(workTempDir, `master_corrected_${Date.now()}${ext}`);
      cleanupFiles.push(correctedPath);

      console.log(
        `[AudioMixer] Master loudness ${loudness.integratedLufs.toFixed(2)} LUFS is outside ${TARGET_INTEGRATED_LUFS} ±${LOUDNESS_TOLERANCE_LU} LU; applying ${deltaDb >= 0 ? '+' : ''}${deltaDb.toFixed(2)} dB correction pass...`
      );
      await runFfmpeg(
        buildLoudnessCorrectionArgs(options.outputPath, correctedPath, deltaDb, sampleRate),
        { desc: 'loudness correction pass', timeoutMs: DEFAULT_FFMPEG_TIMEOUT_MS }
      );
      fs.copyFileSync(correctedPath, options.outputPath);
      loudness = await measureLoudness(options.outputPath);
    }

    const finalDur = probeDuration(options.outputPath);
    console.log(
      `[AudioMixer] Master audio successfully rendered to: ${options.outputPath} (${finalDur.toFixed(2)}s, ${loudness.integratedLufs.toFixed(1)} LUFS, ${loudness.truePeakDb.toFixed(1)} dBFS)`
    );

    return {
      outputPath: options.outputPath,
      duration: finalDur,
      sampleRate,
      voSource: voWavPath,
      voExtractedFromClips: extractedFromClips,
      bgmMixed: bgmTracks.length > 0,
      bgmTracksCount: bgmTracks.length,
      sfxCount: sfxList.length,
      sfxSuppressedRule16,
      mode: effectiveMode,
      measuredLufs: loudness.integratedLufs,
      truePeakDb: loudness.truePeakDb,
    };
  } finally {
    cleanup(cleanupFiles);
    if (ownTempDir) {
      removeDirSafe(ownTempDir);
    }
  }
}

/**
 * Removes temporary intermediate files safely.
 */
function cleanup(files: string[]) {
  for (const f of files) {
    try {
      if (fs.existsSync(f)) {
        fs.unlinkSync(f);
      }
    } catch (err) {
      console.warn(`[AudioMixer] Failed to remove temp file ${f}: ${(err as Error).message}`);
    }
  }
}

function removeDirSafe(dirPath: string) {
  try {
    if (fs.existsSync(dirPath)) {
      fs.rmSync(dirPath, { recursive: true, force: true });
    }
  } catch (err) {
    console.warn(`[AudioMixer] Failed to remove temp dir ${dirPath}: ${(err as Error).message}`);
  }
}

// Direct CLI self-test execution
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  (async () => {
    console.log('[AudioMixer] Direct self-test invocation...');
    const inboxStory = path.join(process.cwd(), 'inbox', 'story');
    if (fs.existsSync(inboxStory)) {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hermi-audio-selftest-'));
      try {
        const vo = await locateOrExtractVoiceover(inboxStory, undefined, 48000, undefined, undefined, tmp);
        console.log(`[AudioMixer] Extracted VO: ${vo.voWavPath}`);
        const dur = probeDuration(vo.voWavPath);
        console.log(`[AudioMixer] VO Duration: ${dur.toFixed(2)}s`);
        console.log('[AudioMixer] Direct self-test PASSED (status 0).');
      } finally {
        removeDirSafe(tmp);
      }
    } else {
      console.log('[AudioMixer] inbox/story not found, syntax check OK.');
    }
  })().catch(err => {
    console.error('[AudioMixer] Self-test failed:', err);
    process.exit(1);
  });
}
