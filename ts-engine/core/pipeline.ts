/**
 * HermiEditor: Single-Encode Timeline Video Rendering Pipeline.
 * Part of HermiEditor TypeScript Engine.
 *
 * Features:
 * - Encodes each frame ONCE for the master via a single timeline filtergraph (`encodeTimeline`).
 * - Lossless video copy muxing with AAC audio and optional chapter metadata (`muxMaster`).
 * - Optional preview / HQ variant encoding from master (`encodeTiers`).
 * - Pure outbox path resolution (`resolveOutboxPaths`) + explicit directory creation (`ensureOutboxDirs`).
 * - CPU decoding + auto-detected hardware encoding (NVENC / QSV / AMF / libx264).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_FFMPEG_TIMEOUT_MS, runFfmpeg } from './ffmpeg.js';
import { detectBestEncoder, getEncoderFlags, type EncoderType } from './hardware.js';

export type ArchetypeProfile = 'mini-drama' | 'faceless-explainer' | 'affiliate';

export const DEFAULT_SCENE_VF =
  'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,fps=30';

export interface Scene {
  src: string;
  ss?: number;
  dur: number;
  trimmed?: boolean;
  zoom?: string;
  vf?: string;
  isMacro?: boolean;
  hasSpeech?: boolean;
  dialogue?: string | null;
  character?: string | null;
  shot?: number;
  description?: string;
  archetype?: ArchetypeProfile;
  tactileFoley?: string | null;
  sfxCue?: string | null;
  tosOverlay?: string | null;
  statCard?: string | null;
  stageBeat?: string | null;
}

/**
 * Detects whether a clip is a macro cutaway, insert, or B-roll shot.
 * If hasSpeech is true, it is NOT treated as a silent macro cutaway,
 * preventing dialogue / voiceover truncation.
 * In faceless-explainer and affiliate archetypes, macro cuts represent purposeful
 * mechanical pop-up action or product highlights, so they are not cut to 1.0s.
 */
export function isMacroCutaway(
  filename: string,
  duration?: number,
  hasSpeech = false,
  archetype?: ArchetypeProfile,
  dialogue?: string | null
): boolean {
  if (
    hasSpeech ||
    (dialogue != null && dialogue !== '') ||
    archetype === 'faceless-explainer' ||
    archetype === 'affiliate'
  ) {
    return false;
  }
  const base = path.basename(filename).toLowerCase();
  if (
    base.includes('_macro_') ||
    base.includes('_insert_') ||
    base.includes('_broll_') ||
    base.includes('macro') ||
    base.includes('broll') ||
    base.includes('cutaway')
  ) {
    return true;
  }
  if (duration !== undefined && duration <= 4.5) {
    return true;
  }
  return false;
}

export interface OutboxPaths {
  projectOutbox: string;
  variantsDir: string;
  sidecarsDir: string;
  masterFinal: string;
  previewMob: string;
  hqFinal: string;
  assCaptions: string;
  srtCaptions: string;
  beatMapCsv: string;
  renderLog: string;
}

/**
 * Resolves outbox deliverable paths per docs/CONTRACT.md section 6:
 *   outbox/<slug>/ (or outbox/<slug>/<episode>/ if episode is provided)
 *   ├── <slug>-final.mp4 (master)
 *   ├── variants/ (created only when tiers are requested)
 *   │   ├── <slug>-under20mb.mp4
 *   │   └── <slug>-hq-48mb.mp4
 *   └── sidecars/
 *       ├── <slug>.ass
 *       ├── <slug>.srt
 *       ├── <slug>_beat_map.csv
 *       └── render_log.json
 *
 * Pure path math: creates no directories on disk. Call ensureOutboxDirs() to create them.
 */
export function resolveOutboxPaths(
  baseOutbox: string,
  slug: string,
  episode?: string
): OutboxPaths {
  const resolvedBase = path.resolve(baseOutbox);
  const cleanEpisode = episode?.trim()
    ? episode.trim().replace(/^[/\\]+|[/\\]+$/g, '')
    : undefined;

  let projectOutbox = resolvedBase;
  const normBase = path.normalize(resolvedBase).toLowerCase();
  const targetSub = cleanEpisode
    ? path.normalize(path.join(slug, cleanEpisode)).toLowerCase()
    : path.normalize(slug).toLowerCase();

  if (normBase.endsWith(path.sep + targetSub) || normBase === targetSub) {
    projectOutbox = resolvedBase;
  } else if (normBase.endsWith(path.sep + path.normalize(slug).toLowerCase())) {
    projectOutbox = cleanEpisode ? path.join(resolvedBase, cleanEpisode) : resolvedBase;
  } else {
    projectOutbox = cleanEpisode
      ? path.join(resolvedBase, slug, cleanEpisode)
      : path.join(resolvedBase, slug);
  }

  const variantsDir = path.join(projectOutbox, 'variants');
  const sidecarsDir = path.join(projectOutbox, 'sidecars');

  return {
    projectOutbox,
    variantsDir,
    sidecarsDir,
    masterFinal: path.join(projectOutbox, `${slug}-final.mp4`),
    previewMob: path.join(variantsDir, `${slug}-under20mb.mp4`),
    hqFinal: path.join(variantsDir, `${slug}-hq-48mb.mp4`),
    assCaptions: path.join(sidecarsDir, `${slug}.ass`),
    srtCaptions: path.join(sidecarsDir, `${slug}.srt`),
    beatMapCsv: path.join(sidecarsDir, `${slug}_beat_map.csv`),
    renderLog: path.join(sidecarsDir, 'render_log.json'),
  };
}

/**
 * Creates the outbox directories needed for a run.
 * Variants folder is created only when `includeVariants` is true.
 */
export function ensureOutboxDirs(paths: OutboxPaths, includeVariants = false): void {
  fs.mkdirSync(paths.projectOutbox, { recursive: true });
  fs.mkdirSync(paths.sidecarsDir, { recursive: true });
  if (includeVariants) {
    fs.mkdirSync(paths.variantsDir, { recursive: true });
  }
}

export interface EncodeTimelineOptions {
  scenes: Scene[];
  workDir: string;
  outPath: string;
  assFiles?: string[];
  targetDur?: number;
  encoderType?: EncoderType;
  archetype?: ArchetypeProfile;
  timeoutMs?: number;
}

export interface EncodeTimelineResult {
  outPath: string;
  encoder: string;
  encoderType: EncoderType;
  seconds: number;
}

export interface MuxMasterOptions {
  videoPath: string;
  audioPath: string;
  outPath: string;
  targetDur?: number;
  chaptersMeta?: string;
  timeoutMs?: number;
}

export interface EncodeTiersOptions {
  masterPath: string;
  previewPath: string;
  hqPath: string;
  encoderType: EncoderType;
  timeoutMs?: number;
}

export interface RenderOptions {
  slug: string;
  scenes: Scene[];
  masterAudio: string;
  workDir: string;
  assCaptions?: string | null;
  assFiles?: string[];
  targetDur?: number;
  outboxDir?: string;
  outboxPaths?: OutboxPaths;
  episode?: string;
  maxWorkers?: number;
  encoderType?: EncoderType;
  cleanTemp?: boolean;
  archetype?: ArchetypeProfile;
  tiers?: boolean;
  chaptersMeta?: string;
  timeoutMs?: number;
}

export interface RenderResult {
  master: string;
  preview?: string;
  hq?: string;
  totalTime: number;
  workDir: string;
  outboxPaths?: OutboxPaths;
}

/**
 * Normalizes a file path for FFmpeg filter arguments on Windows.
 * - Replaces backslashes with forward slashes.
 * - Escapes drive letter colons (e.g. C:/path -> C\:/path).
 * - Escapes single quotes for nested FFmpeg filtergraph + libass option parsing.
 */
export function formatFFmpegFilterPath(filePath: string): string {
  const resolved = path.resolve(filePath).replace(/\\/g, '/');
  const driveEscaped = resolved.replace(/^([A-Za-z]):/, '$1\\:');
  return driveEscaped.replace(/'/g, "'\\\\\\''");
}

/**
 * Computes per-scene seek offset (`ss`), trimmed duration (`dur`), and video filter (`vf`),
 * preserving speech protection and macro-cutaway trimming rules.
 */
export function resolveSceneTimingAndFilter(
  sc: Scene,
  idx: number,
  defaultArchetype?: ArchetypeProfile
): { ss: number; dur: number; vf: string } {
  const hasSpeech = Boolean(sc.hasSpeech || (sc.dialogue != null && sc.dialogue !== ''));
  const archetype = sc.archetype || defaultArchetype;
  let ss: number;
  let dur: number;
  if (sc.trimmed) {
    ss = sc.ss ?? 0.0;
    dur = sc.dur;
  } else {
    const isMacro = hasSpeech
      ? false
      : archetype === 'faceless-explainer' || archetype === 'affiliate'
        ? false
        : (sc.isMacro ?? isMacroCutaway(sc.src, sc.dur, hasSpeech, archetype, sc.dialogue));
    ss = hasSpeech
      ? (sc.ss === 0.5 ? 0.0 : (sc.ss ?? 0.0))
      : (sc.ss !== undefined ? sc.ss : (isMacro ? 0.5 : 0.0));
    dur = hasSpeech ? sc.dur : (isMacro && sc.dur > 1.2 ? 1.0 : sc.dur);
  }
  let vf = sc.zoom ?? sc.vf ?? DEFAULT_SCENE_VF;
  if (idx === 0) {
    vf = `${vf},fade=t=in:st=0:d=0.35`;
  }
  return { ss, dur, vf };
}

/**
 * Pure builder for the single-pass timeline FFmpeg filtergraph.
 * Applies per-scene `vf` + `setpts=PTS-STARTPTS`, concatenates all scenes,
 * converts to `yuv420p`, and applies each ASS file in order (captions first, then cards).
 */
export function buildTimelineFilterGraph(
  scenes: Scene[],
  assFiles: string[] = [],
  archetype?: ArchetypeProfile
): string {
  if (!scenes || scenes.length === 0) {
    throw new Error('buildTimelineFilterGraph requires at least one scene.');
  }

  const sceneChains = scenes.map((sc, idx) => {
    const { vf } = resolveSceneTimingAndFilter(sc, idx, archetype);
    return `[${idx}:v]${vf},setpts=PTS-STARTPTS[v${idx}]`;
  });

  const concatInputs = scenes.map((_, idx) => `[v${idx}]`).join('');
  const postFilters: string[] = ['format=yuv420p'];
  for (const assFile of assFiles) {
    if (assFile) {
      postFilters.push(`ass='${formatFFmpegFilterPath(assFile)}'`);
    }
  }

  const concatChain = `${concatInputs}concat=n=${scenes.length}:v=1:a=0,${postFilters.join(',')}[vout]`;
  return [...sceneChains, concatChain].join(';\n');
}

export interface TimelineArgsOptions {
  scenes: Scene[];
  filterScriptPath: string;
  outPath: string;
  encoderType: EncoderType;
  targetDur?: number;
  archetype?: ArchetypeProfile;
}

/**
 * Pure builder for `encodeTimeline` FFmpeg CLI arguments.
 * Uses `-/filter_complex <file>` (FFmpeg 9 option-from-file syntax) and CPU decoding.
 */
export function buildTimelineArgs(opts: TimelineArgsOptions): string[] {
  if (!opts.scenes || opts.scenes.length === 0) {
    throw new Error('buildTimelineArgs requires at least one scene.');
  }

  const args: string[] = ['-y'];
  opts.scenes.forEach((sc, idx) => {
    const { ss, dur } = resolveSceneTimingAndFilter(sc, idx, opts.archetype);
    args.push('-ss', ss.toString(), '-t', dur.toString(), '-i', path.resolve(sc.src));
  });

  args.push('-/filter_complex', path.resolve(opts.filterScriptPath), '-map', '[vout]');
  args.push(...getEncoderFlags('master', opts.encoderType));
  args.push('-an');

  if (opts.targetDur !== undefined && Number.isFinite(opts.targetDur) && opts.targetDur > 0) {
    args.push('-t', opts.targetDur.toString());
  }

  args.push(path.resolve(opts.outPath));
  return args;
}

/**
 * Pure builder for `muxMaster` FFmpeg CLI arguments.
 */
export function buildMuxMasterArgs(opts: Omit<MuxMasterOptions, 'timeoutMs'>): string[] {
  const args: string[] = [
    '-y',
    '-i',
    path.resolve(opts.videoPath),
    '-i',
    path.resolve(opts.audioPath),
  ];

  if (opts.chaptersMeta) {
    args.push('-i', path.resolve(opts.chaptersMeta));
  }

  args.push('-map', '0:v:0', '-map', '1:a:0');

  if (opts.chaptersMeta) {
    args.push('-map_metadata', '2');
  }

  args.push('-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart');

  if (opts.targetDur !== undefined && Number.isFinite(opts.targetDur) && opts.targetDur > 0) {
    args.push('-t', opts.targetDur.toString());
  } else {
    args.push('-shortest');
  }

  args.push(path.resolve(opts.outPath));
  return args;
}

/**
 * Pure builder for `encodeTiers` FFmpeg CLI arguments.
 */
export function buildEncodeTiersArgs(opts: Omit<EncodeTiersOptions, 'timeoutMs'>): string[] {
  return [
    '-y',
    '-i',
    path.resolve(opts.masterPath),
    '-map',
    '0:v:0',
    '-map',
    '0:a:0?',
    ...getEncoderFlags('preview', opts.encoderType),
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    '-movflags',
    '+faststart',
    path.resolve(opts.previewPath),
    '-map',
    '0:v:0',
    '-map',
    '0:a:0?',
    ...getEncoderFlags('hq', opts.encoderType),
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-movflags',
    '+faststart',
    path.resolve(opts.hqPath),
  ];
}

/**
 * Encodes all scenes into a video-only master in ONE FFmpeg process.
 * Each frame is encoded exactly once.
 */
export async function encodeTimeline(opts: EncodeTimelineOptions): Promise<EncodeTimelineResult> {
  if (!opts.scenes || opts.scenes.length === 0) {
    throw new Error('encodeTimeline requires at least one scene.');
  }

  for (let i = 0; i < opts.scenes.length; i++) {
    if (!fs.existsSync(opts.scenes[i].src)) {
      throw new Error(`Scene ${i + 1} source not found: ${opts.scenes[i].src}`);
    }
  }

  const assFiles = (opts.assFiles ?? []).filter((f) => Boolean(f));
  for (const assFile of assFiles) {
    if (!fs.existsSync(assFile)) {
      throw new Error(`ASS file not found: ${assFile}`);
    }
  }

  const resolvedWorkDir = path.resolve(opts.workDir);
  const resolvedOutPath = path.resolve(opts.outPath);
  await fs.promises.mkdir(resolvedWorkDir, { recursive: true });
  await fs.promises.mkdir(path.dirname(resolvedOutPath), { recursive: true });

  const best = opts.encoderType ? null : detectBestEncoder();
  const encoderType = opts.encoderType ?? best!.type;
  const masterFlags = getEncoderFlags('master', encoderType);
  const encoder = best?.encoder ?? masterFlags[1] ?? encoderType;

  const filterGraph = buildTimelineFilterGraph(opts.scenes, assFiles, opts.archetype);
  const filterScriptPath = path.join(resolvedWorkDir, 'timeline_filtergraph.txt');
  await fs.promises.writeFile(filterScriptPath, filterGraph, 'utf-8');

  const args = buildTimelineArgs({
    scenes: opts.scenes,
    filterScriptPath,
    outPath: resolvedOutPath,
    encoderType,
    targetDur: opts.targetDur,
    archetype: opts.archetype,
  });

  const res = await runFfmpeg(args, {
    desc: `encode timeline (${opts.scenes.length} scenes, ${encoder})`,
    timeoutMs: opts.timeoutMs ?? DEFAULT_FFMPEG_TIMEOUT_MS,
  });

  return {
    outPath: resolvedOutPath,
    encoder,
    encoderType,
    seconds: res.seconds,
  };
}

/**
 * Muxes the video-only timeline output with the master audio track (and optional chapters)
 * using stream copy (`-c:v copy`) so video is never re-encoded.
 */
export async function muxMaster(opts: MuxMasterOptions): Promise<string> {
  if (!fs.existsSync(opts.videoPath)) {
    throw new Error(`Video input not found: ${opts.videoPath}`);
  }
  if (!fs.existsSync(opts.audioPath)) {
    throw new Error(`Audio input not found: ${opts.audioPath}`);
  }
  if (opts.chaptersMeta && !fs.existsSync(opts.chaptersMeta)) {
    throw new Error(`Chapters metadata file not found: ${opts.chaptersMeta}`);
  }

  const resolvedOutPath = path.resolve(opts.outPath);
  await fs.promises.mkdir(path.dirname(resolvedOutPath), { recursive: true });

  const args = buildMuxMasterArgs(opts);
  await runFfmpeg(args, {
    desc: 'mux master video and audio',
    timeoutMs: opts.timeoutMs ?? DEFAULT_FFMPEG_TIMEOUT_MS,
  });

  return resolvedOutPath;
}

/**
 * Encodes optional preview (`under20mb`) and high-quality (`hq-48mb`) variants
 * from the completed master MP4.
 */
export async function encodeTiers(opts: EncodeTiersOptions): Promise<void> {
  if (!fs.existsSync(opts.masterPath)) {
    throw new Error(`Master video not found for tier encoding: ${opts.masterPath}`);
  }

  await fs.promises.mkdir(path.dirname(path.resolve(opts.previewPath)), { recursive: true });
  await fs.promises.mkdir(path.dirname(path.resolve(opts.hqPath)), { recursive: true });

  const args = buildEncodeTiersArgs(opts);
  await runFfmpeg(args, {
    desc: `encode preview and hq tiers (${opts.encoderType})`,
    timeoutMs: opts.timeoutMs ?? DEFAULT_FFMPEG_TIMEOUT_MS,
  });
}

/**
 * High-speed project rendering wrapper:
 *   encodeTimeline -> muxMaster -> optional encodeTiers (only when options.tiers === true).
 */
export async function renderProjectFast(options: RenderOptions): Promise<RenderResult> {
  const tStart = performance.now();
  const { slug, scenes, masterAudio, workDir } = options;

  if (!scenes || scenes.length === 0) {
    throw new Error('RenderOptions.scenes must contain at least one scene.');
  }
  if (!workDir) {
    throw new Error('RenderOptions.workDir is required.');
  }
  if (!fs.existsSync(masterAudio)) {
    throw new Error(`Master audio file not found: ${masterAudio}`);
  }
  if (options.assCaptions && !fs.existsSync(options.assCaptions)) {
    throw new Error(`ASS captions file not found: ${options.assCaptions}`);
  }
  if (!options.outboxPaths && !options.outboxDir) {
    throw new Error('RenderOptions requires outboxPaths or outboxDir.');
  }

  const outboxPaths =
    options.outboxPaths ?? resolveOutboxPaths(options.outboxDir!, slug, options.episode);
  const includeTiers = options.tiers === true;
  ensureOutboxDirs(outboxPaths, includeTiers);

  const resolvedWorkDir = path.resolve(workDir);
  await fs.promises.mkdir(resolvedWorkDir, { recursive: true });

  const assFiles: string[] = [];
  if (options.assCaptions) assFiles.push(options.assCaptions);
  if (options.assFiles) {
    for (const f of options.assFiles) {
      if (f) assFiles.push(f);
    }
  }

  const timelineOut = path.join(resolvedWorkDir, `${slug}-video.mp4`);
  const timelineRes = await encodeTimeline({
    scenes,
    workDir: resolvedWorkDir,
    outPath: timelineOut,
    assFiles,
    targetDur: options.targetDur,
    encoderType: options.encoderType,
    archetype: options.archetype,
    timeoutMs: options.timeoutMs,
  });

  console.log(
    `[PIPELINE] Encoded timeline with ${timelineRes.encoder} (${timelineRes.encoderType}) in ${timelineRes.seconds.toFixed(1)}s`
  );

  await muxMaster({
    videoPath: timelineRes.outPath,
    audioPath: masterAudio,
    outPath: outboxPaths.masterFinal,
    targetDur: options.targetDur,
    chaptersMeta: options.chaptersMeta,
    timeoutMs: options.timeoutMs,
  });

  if (includeTiers) {
    await encodeTiers({
      masterPath: outboxPaths.masterFinal,
      previewPath: outboxPaths.previewMob,
      hqPath: outboxPaths.hqFinal,
      encoderType: timelineRes.encoderType,
      timeoutMs: options.timeoutMs,
    });
  }

  if (options.cleanTemp) {
    try {
      await fs.promises.rm(resolvedWorkDir, { recursive: true, force: true });
    } catch (err: unknown) {
      console.warn(
        `[PIPELINE] Failed to clean temp workDir ${resolvedWorkDir}:`,
        err instanceof Error ? err.message : String(err)
      );
    }
  }

  const totalTime = (performance.now() - tStart) / 1000;
  return {
    master: outboxPaths.masterFinal,
    preview: includeTiers ? outboxPaths.previewMob : undefined,
    hq: includeTiers ? outboxPaths.hqFinal : undefined,
    totalTime,
    workDir: resolvedWorkDir,
    outboxPaths,
  };
}

// Direct CLI execution / dry-run check
if (process.argv[1]) {
  try {
    const currentFilePath = fileURLToPath(import.meta.url);
    if (path.resolve(process.argv[1]) === path.resolve(currentFilePath)) {
      console.log('HermiEditor TS Single-Encode Render Pipeline module loaded successfully.');
    }
  } catch (err: unknown) {
    console.warn(
      '[PIPELINE] Direct CLI entry check failed:',
      err instanceof Error ? err.message : String(err)
    );
  }
}
