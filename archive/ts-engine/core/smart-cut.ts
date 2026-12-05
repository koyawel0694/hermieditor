/**
 * Lossless Smart-Cut Video Slicer.
 * Part of HermiEditor TypeScript High-Speed Video Rendering Engine.
 *
 * Fast frame-accurate video slicing leveraging keyframe alignment:
 * - Aligned cuts use 100% lossless stream copying (-c copy).
 * - GOP-straddling cuts re-encode only boundary GOP slices and stream-copy the interior body.
 */

import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);

export interface SmartTrimOptions {
  tolerance?: number;
  reencodePreset?: string;
  reencodeCrf?: string;
  reencodeAudioCodec?: string;
}

interface FFprobeFrame {
  pkt_pts_time?: string;
  pts_time?: string;
  pict_type?: string;
  key_frame?: number;
}

interface FFprobeOutput {
  frames?: FFprobeFrame[];
}

/**
 * Retrieve a sorted list of keyframe presentation timestamps (PTS in seconds) using ffprobe.
 */
export async function getKeyframes(videoPath: string): Promise<number[]> {
  if (!fs.existsSync(videoPath)) {
    throw new Error(`Video file not found: ${videoPath}`);
  }

  const args = [
    '-v',
    'error',
    '-select_streams',
    'v:0',
    '-show_frames',
    '-show_entries',
    'frame=pkt_pts_time,pts_time,pict_type,key_frame',
    '-of',
    'json',
    videoPath,
  ];

  try {
    const { stdout } = await execFileAsync('ffprobe', args, {
      maxBuffer: 50 * 1024 * 1024,
      windowsHide: true,
    });

    const data: FFprobeOutput = JSON.parse(stdout);
    const keyframes: number[] = [];

    for (const frame of data.frames ?? []) {
      if (frame.pict_type === 'I' || frame.key_frame === 1) {
        const ptsStr = frame.pkt_pts_time ?? frame.pts_time;
        if (ptsStr !== undefined && ptsStr !== null) {
          const pts = parseFloat(ptsStr);
          if (!Number.isNaN(pts)) {
            keyframes.push(pts);
          }
        }
      }
    }

    const uniqueSorted = Array.from(new Set(keyframes)).sort((a, b) => a - b);
    return uniqueSorted;
  } catch (err: unknown) {
    throw new Error(`ffprobe failed for ${videoPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Executes an FFmpeg command with detailed error reporting.
 */
async function runFFmpeg(args: string[], desc: string): Promise<void> {
  try {
    await execFileAsync('ffmpeg', args, {
      maxBuffer: 20 * 1024 * 1024,
      windowsHide: true,
    });
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    throw new Error(`FFmpeg error during ${desc}: ${errorMsg}`);
  }
}

/**
 * Trim video with smart-cut logic.
 *
 * If start and end align with keyframes, performs a 100% lossless stream copy.
 * If cut straddles GOP boundaries, re-encodes only boundary slices and stream-copies the interior body.
 *
 * @param srcPath Path to input video file.
 * @param startSec Trim start time in seconds.
 * @param durSec Trim duration in seconds.
 * @param outPath Destination output path.
 * @param options Alignment tolerance and encoding options.
 */
export async function smartTrim(
  srcPath: string,
  startSec: number,
  durSec: number,
  outPath: string,
  options?: SmartTrimOptions
): Promise<string> {
  const resolvedSrc = path.resolve(srcPath);
  const resolvedOut = path.resolve(outPath);

  if (!fs.existsSync(resolvedSrc)) {
    throw new Error(`Source file not found: ${resolvedSrc}`);
  }
  if (startSec < 0) {
    throw new Error(`startSec must be non-negative, got ${startSec}`);
  }
  if (durSec <= 0) {
    throw new Error(`durSec must be positive, got ${durSec}`);
  }

  const tolerance = options?.tolerance ?? 0.05;
  const preset = options?.reencodePreset ?? 'fast';
  const crf = options?.reencodeCrf ?? '18';
  const aCodec = options?.reencodeAudioCodec ?? 'aac';

  await fs.promises.mkdir(path.dirname(resolvedOut), { recursive: true });

  const endSec = startSec + durSec;
  const kfs = await getKeyframes(resolvedSrc);

  const startAligned = kfs.some((k) => Math.abs(startSec - k) <= tolerance);
  const endAligned = kfs.some((k) => Math.abs(endSec - k) <= tolerance);

  // Case 1: Perfectly aligned with keyframes or no keyframes found -> Direct stream copy
  if ((startAligned && endAligned) || kfs.length === 0) {
    const copyArgs = [
      '-y',
      '-ss',
      startSec.toString(),
      '-i',
      resolvedSrc,
      '-t',
      durSec.toString(),
      '-c',
      'copy',
      '-avoid_negative_ts',
      'make_zero',
      resolvedOut,
    ];
    await runFFmpeg(copyArgs, 'lossless stream copy');
    return resolvedOut;
  }

  // Interior keyframes strictly between start and end
  const interiorKfs = kfs.filter((k) => startSec + tolerance < k && k < endSec - tolerance);

  // Case 2: No interior keyframes (cut is entirely inside one single GOP)
  if (interiorKfs.length === 0) {
    const reencodeArgs = [
      '-y',
      '-ss',
      startSec.toString(),
      '-i',
      resolvedSrc,
      '-t',
      durSec.toString(),
      '-c:v',
      'libx264',
      '-preset',
      preset,
      '-crf',
      crf,
      '-c:a',
      aCodec,
      '-avoid_negative_ts',
      'make_zero',
      resolvedOut,
    ];
    await runFFmpeg(reencodeArgs, 'single GOP boundary re-encode');
    return resolvedOut;
  }

  // Case 3: Cut crosses GOP boundaries (Head slice + Body stream copy + Tail slice)
  const firstK = interiorKfs[0];
  const lastK = interiorKfs[interiorKfs.length - 1];

  const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'smart-cut-'));

  try {
    const segments: string[] = [];
    let bodyStart: number;

    // Head slice: re-encode from startSec to firstK
    if (!startAligned && firstK - startSec > tolerance) {
      const headDur = firstK - startSec;
      const headPath = path.join(tempDir, 'head.mp4');
      const headArgs = [
        '-y',
        '-ss',
        startSec.toString(),
        '-i',
        resolvedSrc,
        '-t',
        headDur.toString(),
        '-c:v',
        'libx264',
        '-preset',
        preset,
        '-crf',
        crf,
        '-c:a',
        aCodec,
        '-avoid_negative_ts',
        'make_zero',
        headPath,
      ];
      await runFFmpeg(headArgs, 'head slice re-encode');
      segments.push(headPath);
      bodyStart = firstK;
    } else {
      bodyStart = startSec;
    }

    // Tail parameters
    let bodyEnd: number;
    let tailPath: string | null = null;
    let tailStart = 0;
    let tailDur = 0;

    if (!endAligned && endSec - lastK > tolerance) {
      tailStart = lastK;
      tailDur = endSec - lastK;
      tailPath = path.join(tempDir, 'tail.mp4');
      bodyEnd = lastK;
    } else {
      bodyEnd = endSec;
    }

    // Body slice: lossless stream copy
    const bodyDur = bodyEnd - bodyStart;
    if (bodyDur > tolerance) {
      const bodyPath = path.join(tempDir, 'body.mp4');
      const bodyArgs = [
        '-y',
        '-ss',
        bodyStart.toString(),
        '-i',
        resolvedSrc,
        '-t',
        bodyDur.toString(),
        '-c',
        'copy',
        '-avoid_negative_ts',
        'make_zero',
        bodyPath,
      ];
      await runFFmpeg(bodyArgs, 'body lossless stream copy');
      segments.push(bodyPath);
    }

    // Tail slice: re-encode from lastK to endSec
    if (tailPath && tailDur > 0) {
      const tailArgs = [
        '-y',
        '-ss',
        tailStart.toString(),
        '-i',
        resolvedSrc,
        '-t',
        tailDur.toString(),
        '-c:v',
        'libx264',
        '-preset',
        preset,
        '-crf',
        crf,
        '-c:a',
        aCodec,
        '-avoid_negative_ts',
        'make_zero',
        tailPath,
      ];
      await runFFmpeg(tailArgs, 'tail slice re-encode');
      segments.push(tailPath);
    }

    // Single segment fallback
    if (segments.length === 1) {
      const singleArgs = ['-y', '-i', segments[0], '-c', 'copy', resolvedOut];
      await runFFmpeg(singleArgs, 'single segment copy');
      return resolvedOut;
    }

    // Concatenate segments losslessly
    const concatTxt = path.join(tempDir, 'concat.txt');
    const concatContent = segments
      .map((seg) => {
        const safeSeg = seg.replace(/\\/g, '/').replace(/'/g, "'\\''");
        return `file '${safeSeg}'`;
      })
      .join('\n');

    await fs.promises.writeFile(concatTxt, concatContent, 'utf-8');

    const concatArgs = ['-y', '-f', 'concat', '-safe', '0', '-i', concatTxt, '-c', 'copy', resolvedOut];
    await runFFmpeg(concatArgs, 'segment lossless concat');

    return resolvedOut;
  } finally {
    try {
      await fs.promises.rm(tempDir, { recursive: true, force: true });
    } catch {
      // Best effort cleanup
    }
  }
}

// Direct CLI execution support
if (process.argv[1]) {
  try {
    const currentFilePath = fileURLToPath(import.meta.url);
    if (path.resolve(process.argv[1]) === path.resolve(currentFilePath)) {
      const args = process.argv.slice(2);
      if (args.length < 4) {
        console.log('Usage: npx tsx smart-cut.ts <input> <startSec> <durSec> <output> [tolerance]');
        process.exit(0);
      }
      const [src, start, dur, out, tol] = args;
      smartTrim(src, parseFloat(start), parseFloat(dur), out, {
        tolerance: tol ? parseFloat(tol) : 0.05,
      })
        .then((res) => {
          console.log(`[SMART-CUT] Saved to: ${res}`);
        })
        .catch((err) => {
          console.error(`[SMART-CUT ERROR]`, err);
          process.exit(1);
        });
    }
  } catch {
    // Ignore in non-direct CLI contexts
  }
}
