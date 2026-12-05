/**
 * HermiEditor: High-Speed Single-Pass Video Rendering Pipeline.
 * Part of HermiEditor TypeScript Engine.
 *
 * Features:
 * - Auto-detects GPU hardware acceleration (QSV / NVENC / AMF / CPU fallback) with 0ms cached lookups.
 * - Multi-core parallel scene rendering with configurable worker pool.
 * - Lossless stream copy scene concatenation.
 * - Single-pass filter graph with split=3[m][mob][hq] outputs.
 * - Normalized Windows drive path escaping (C\:/...) for libass subtitles.
 * - Simultaneous export of:
 *     1. Master:  <slug>-final.mp4
 *     2. Preview: <slug>-under20mb.mp4
 *     3. HQ:      <slug>-hq-48mb.mp4
 */

import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { detectBestEncoder, getEncoderFlags, type EncoderType, type ExportTier } from './hardware.js';

const execFileAsync = promisify(execFile);

export type ArchetypeProfile = 'mini-drama' | 'faceless-explainer' | 'affiliate';

export interface Scene {
  src: string;
  ss?: number;
  dur: number;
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
  if (hasSpeech || (dialogue != null && dialogue !== '') || archetype === 'faceless-explainer' || archetype === 'affiliate') {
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
  finalDir: string;
  variantsDir: string;
  sidecarsDir: string;
  tmpDir: string;
  masterFinal: string;
  previewMob: string;
  hqFinal: string;
  mobile45mb: string;
  assCaptions: string;
  srtCaptions: string;
  beatMapCsv: string;
}

/**
 * Resolves and scaffolds a clean, story-and-episode-aware directory layout for outbox deliverables:
 *   outbox/<slug>/ (or outbox/<slug>/<episode>/ if episode is provided)
 *   ├── final/
 *   │   └── <slug>-final.mp4 (master)
 *   ├── variants/
 *   │   ├── <slug>-final-45mb.mp4
 *   │   ├── <slug>-under20mb.mp4
 *   │   └── <slug>-hq-48mb.mp4
 *   ├── sidecars/
 *   │   ├── <slug>.ass
 *   │   ├── <slug>.srt
 *   │   ├── <slug>_beat_map.csv
 *   │   └── chapters.txt / <slug>_with_chapters.mp4
 *   └── .tmp/ (internal workDir)
 */
export function resolveOutboxPaths(
  baseOutbox: string,
  slug: string,
  episode?: string
): OutboxPaths {
  const resolvedBase = path.resolve(baseOutbox);
  const cleanEpisode = episode?.trim() ? episode.trim().replace(/^[/\\]+|[/\\]+$/g, '') : undefined;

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
    projectOutbox = cleanEpisode ? path.join(resolvedBase, slug, cleanEpisode) : path.join(resolvedBase, slug);
  }

  const finalDir = path.join(projectOutbox, 'final');
  const variantsDir = path.join(projectOutbox, 'variants');
  const sidecarsDir = path.join(projectOutbox, 'sidecars');
  const tmpDir = path.join(projectOutbox, '.tmp');

  fs.mkdirSync(finalDir, { recursive: true });
  fs.mkdirSync(variantsDir, { recursive: true });
  fs.mkdirSync(sidecarsDir, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });

  return {
    projectOutbox,
    finalDir,
    variantsDir,
    sidecarsDir,
    tmpDir,
    masterFinal: path.join(finalDir, `${slug}-final.mp4`),
    previewMob: path.join(variantsDir, `${slug}-under20mb.mp4`),
    hqFinal: path.join(variantsDir, `${slug}-hq-48mb.mp4`),
    mobile45mb: path.join(variantsDir, `${slug}-final-45mb.mp4`),
    assCaptions: path.join(sidecarsDir, `${slug}.ass`),
    srtCaptions: path.join(sidecarsDir, `${slug}.srt`),
    beatMapCsv: path.join(sidecarsDir, `${slug}_beat_map.csv`),
  };
}

export interface RenderOptions {
  slug: string;
  scenes: Scene[];
  masterAudio: string;
  assCaptions?: string | null;
  targetDur?: number;
  outboxDir: string;
  outboxPaths?: OutboxPaths;
  episode?: string;
  maxWorkers?: number;
  encoderType?: EncoderType;
  cleanTemp?: boolean;
  archetype?: ArchetypeProfile;
}

export interface RenderResult {
  master: string;
  preview: string;
  hq: string;
  totalTime: number;
  workDir: string;
  outboxPaths?: OutboxPaths;
}

/**
 * Normalizes a file path for FFmpeg filter arguments on Windows.
 * - Replaces backslashes with forward slashes.
 * - Escapes drive letter colons (e.g. C:/path -> C\:/path).
 * - Escapes single quotes for use inside filter arguments like '...'.
 */
export function formatFFmpegFilterPath(filePath: string): string {
  const resolved = path.resolve(filePath).replace(/\\/g, '/');
  const driveEscaped = resolved.replace(/^([A-Za-z]):/, '$1\\:');
  return driveEscaped.replace(/'/g, "'\\''");
}

/**
 * Constructs the filtergraph script content for single-pass multi-tier encoding.
 */
export function buildSinglePassFilterScript(assCaptions?: string | null, enableSplit = true): string {
  const filters: string[] = ['[0:v]format=yuv420p'];

  if (assCaptions && fs.existsSync(assCaptions)) {
    const escapedAss = formatFFmpegFilterPath(assCaptions);
    filters.push(`ass='${escapedAss}'`);
  }

  const baseChain = filters.join(',');
  if (enableSplit) {
    return `${baseChain},split=3[m][mob][hq]`;
  }
  return `${baseChain}[m]`;
}

/**
 * Runs an FFmpeg process asynchronously with error handling and time tracking.
 */
async function runFFmpeg(args: string[], desc: string): Promise<number> {
  const t0 = performance.now();
  try {
    await execFileAsync('ffmpeg', args, {
      maxBuffer: 50 * 1024 * 1024,
      windowsHide: true,
    });
    const dt = (performance.now() - t0) / 1000;
    return dt;
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    throw new Error(`FFmpeg error during ${desc}: ${errorMsg}`);
  }
}

/**
 * Lightweight concurrency runner for parallel scene rendering without external libraries.
 */
async function runWithConcurrency<T, R>(
  items: T[],
  limit: number,
  task: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let nextIdx = 0;

  async function worker(): Promise<void> {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await task(items[idx], idx);
    }
  }

  const workerCount = Math.max(1, Math.min(limit, items.length));
  const workers = Array.from({ length: workerCount }, () => worker());
  await Promise.all(workers);
  return results;
}

/**
 * High-speed project rendering pipeline.
 *
 * Renders scenes in parallel, concats losslessly, and executes single-pass composite
 * producing master, mobile preview, and high-quality deliverables in one run.
 */
export async function renderProjectFast(options: RenderOptions): Promise<RenderResult> {
  const tStart = performance.now();
  const { slug, scenes, masterAudio, assCaptions, outboxDir } = options;

  if (!scenes || scenes.length === 0) {
    throw new Error('RenderOptions.scenes must contain at least one scene.');
  }
  if (!fs.existsSync(masterAudio)) {
    throw new Error(`Master audio file not found: ${masterAudio}`);
  }
  if (assCaptions && !fs.existsSync(assCaptions)) {
    throw new Error(`ASS captions file not found: ${assCaptions}`);
  }

  const outboxPaths = options.outboxPaths ?? resolveOutboxPaths(outboxDir, slug, options.episode);
  const workDir = path.join(outboxPaths.tmpDir, `.${slug}_fast_tmp`);
  await fs.promises.mkdir(workDir, { recursive: true });

  // 1. Detect hardware acceleration
  const hwInfo = detectBestEncoder();
  const encoderType = options.encoderType ?? hwInfo.type;
  console.log(`[ACCEL] Using encoder: ${hwInfo.encoder} (type: ${encoderType})`);

  const sceneFlags = getEncoderFlags('master', encoderType);

  // 2. Parallel Scene Rendering
  const numWorkers = options.maxWorkers ?? Math.min(os.cpus().length || 4, scenes.length, 8);
  console.log(`[PARALLEL] Rendering ${scenes.length} scene(s) with concurrency ${numWorkers}...`);

  const renderedScenes = await runWithConcurrency(scenes, numWorkers, async (sc, idx) => {
    if (!fs.existsSync(sc.src)) {
      throw new Error(`Scene ${idx + 1} source not found: ${sc.src}`);
    }
    const outScene = path.join(workDir, `scene_${idx + 1}.mp4`);
    const hasSpeech = Boolean(sc.hasSpeech || (sc.dialogue != null && sc.dialogue !== ''));
    const archetype = sc.archetype || options.archetype;
    const isMacro = hasSpeech ? false : (archetype === 'faceless-explainer' || archetype === 'affiliate' ? false : (sc.isMacro ?? isMacroCutaway(sc.src, sc.dur, hasSpeech, archetype, sc.dialogue)));
    const ss = hasSpeech ? (sc.ss === 0.5 ? 0.0 : (sc.ss ?? 0.0)) : (sc.ss !== undefined ? sc.ss : (isMacro ? 0.5 : 0.0));
    const dur = hasSpeech ? sc.dur : (isMacro && sc.dur > 1.2 ? 1.0 : sc.dur);
    let vf = sc.zoom ?? sc.vf ?? 'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,fps=30';
    if (idx === 0) {
      vf = `${vf},fade=t=in:st=0:d=0.35`;
    }

    const cmdArgs = [
      '-y',
      '-ss',
      ss.toString(),
      '-t',
      dur.toString(),
      '-i',
      path.resolve(sc.src),
      '-vf',
      vf,
      ...sceneFlags,
      '-an',
      outScene,
    ];

    const dt = await runFFmpeg(cmdArgs, `Scene ${idx + 1} render`);
    console.log(`  -> Scene ${idx + 1}/${scenes.length} rendered in ${dt.toFixed(1)}s`);
    return outScene;
  });

  // 3. Lossless Stream Copy Concatenation
  const concatTxt = path.join(workDir, 'concat.txt');
  const concatLines = renderedScenes
    .map((p) => {
      const safePath = path.resolve(p).replace(/\\/g, '/').replace(/'/g, "'\\''");
      return `file '${safePath}'`;
    })
    .join('\n');

  await fs.promises.writeFile(concatTxt, concatLines, 'utf-8');

  const baseVideo = path.join(workDir, 'base_video.mp4');
  console.log(`[CONCAT] Merging scenes with lossless stream copy...`);
  await runFFmpeg(
    ['-y', '-f', 'concat', '-safe', '0', '-i', concatTxt, '-c', 'copy', baseVideo],
    'Lossless scene concatenation'
  );

  // 4. Single-Pass Composition with Split Multi-Tier Output
  const filterScript = buildSinglePassFilterScript(assCaptions, true);
  const targetDur = options.targetDur ?? scenes.reduce((sum, s) => sum + s.dur, 0);

  const masterFinal = outboxPaths.masterFinal;
  const under20mb = outboxPaths.previewMob;
  const hq48mb = outboxPaths.hqFinal;

  console.log(`[SINGLE-PASS] Executing multi-stream composite (master, preview, hq)...`);

  const singlePassArgs = [
    '-y',
    '-i',
    baseVideo,
    '-i',
    path.resolve(masterAudio),
    '-filter_complex',
    filterScript,

    // Stream 1: Master Final
    '-map',
    '[m]',
    '-map',
    '1:a',
    ...getEncoderFlags('master', encoderType),
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-movflags',
    '+faststart',
    '-t',
    targetDur.toString(),
    masterFinal,

    // Stream 2: Under 20MB Mobile Preview
    '-map',
    '[mob]',
    '-map',
    '1:a',
    ...getEncoderFlags('preview', encoderType),
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    '-movflags',
    '+faststart',
    '-t',
    targetDur.toString(),
    under20mb,

    // Stream 3: High Quality Master
    '-map',
    '[hq]',
    '-map',
    '1:a',
    ...getEncoderFlags('hq', encoderType),
    '-c:a',
    'aac',
    '-b:a',
    '192k',
    '-movflags',
    '+faststart',
    '-t',
    targetDur.toString(),
    hq48mb,
  ];

  await runFFmpeg(singlePassArgs, 'Single-pass multi-tier composition');

  if (options.cleanTemp) {
    try {
      await fs.promises.rm(workDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
  }

  const totalTime = (performance.now() - tStart) / 1000;
  console.log(`\n==========================================`);
  console.log(` [HIGH-SPEED RENDER COMPLETE] ${totalTime.toFixed(1)}s total`);
  console.log(` Master:  ${masterFinal}`);
  console.log(` Preview: ${under20mb}`);
  console.log(` HQ:      ${hq48mb}`);
  console.log(`==========================================\n`);

  return {
    master: masterFinal,
    preview: under20mb,
    hq: hq48mb,
    totalTime,
    workDir,
    outboxPaths,
  };
}

// Direct CLI execution / dry-run test
if (process.argv[1]) {
  try {
    const currentFilePath = fileURLToPath(import.meta.url);
    if (path.resolve(process.argv[1]) === path.resolve(currentFilePath)) {
      console.log('HermiEditor TS Fast Render Pipeline module loaded successfully.');
    }
  } catch {
    // Ignore in non-direct contexts
  }
}
