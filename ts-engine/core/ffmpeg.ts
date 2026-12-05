/**
 * Shared ffmpeg / ffprobe runners.
 *
 * Every call checks the exit code, has a timeout, and throws an Error that
 * carries the tail of ffmpeg's stderr. Use these instead of raw spawn calls.
 */

import { spawn, spawnSync } from 'node:child_process';

export const DEFAULT_FFMPEG_TIMEOUT_MS = 10 * 60 * 1000;
export const DEFAULT_FFPROBE_TIMEOUT_MS = 30 * 1000;
const STDERR_TAIL_CHARS = 4000;

export interface RunOptions {
  /** Short label used in error messages, e.g. "scene 3 audio extract". */
  desc: string;
  /** Kill the process after this many ms. Default 10 minutes. */
  timeoutMs?: number;
  /** Binary to run. Default 'ffmpeg'. */
  bin?: string;
}

export interface RunResult {
  stdout: string;
  stderr: string;
  seconds: number;
}

export class FfmpegError extends Error {
  constructor(
    message: string,
    public readonly desc: string,
    public readonly exitCode: number | null,
    public readonly stderrTail: string,
  ) {
    super(message);
    this.name = 'FfmpegError';
  }
}

function tail(text: string): string {
  const trimmed = text.trim();
  return trimmed.length > STDERR_TAIL_CHARS ? trimmed.slice(-STDERR_TAIL_CHARS) : trimmed;
}

function failure(opts: RunOptions, code: number | null, stderr: string, extra?: string): FfmpegError {
  const bin = opts.bin ?? 'ffmpeg';
  const why = extra ?? `exit code ${code}`;
  const t = tail(stderr);
  return new FfmpegError(`${bin} failed during ${opts.desc} (${why})${t ? `:\n${t}` : ''}`, opts.desc, code, t);
}

/** Runs ffmpeg (or ffprobe) asynchronously. Rejects on non-zero exit, spawn error or timeout. */
export function runFfmpeg(args: string[], opts: RunOptions): Promise<RunResult> {
  const bin = opts.bin ?? 'ffmpeg';
  const timeoutMs = opts.timeoutMs ?? DEFAULT_FFMPEG_TIMEOUT_MS;
  const t0 = performance.now();
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { windowsHide: true });
    const out: Buffer[] = [];
    let err = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => {
      err += d.toString();
      // Keep memory bounded on long encodes.
      if (err.length > STDERR_TAIL_CHARS * 4) err = err.slice(-STDERR_TAIL_CHARS * 2);
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(failure(opts, null, err, `could not start ${bin}: ${e.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) return reject(failure(opts, code, err, `timed out after ${timeoutMs} ms`));
      if (code !== 0) return reject(failure(opts, code, err));
      resolve({ stdout: Buffer.concat(out).toString(), stderr: err, seconds: (performance.now() - t0) / 1000 });
    });
  });
}

/** Synchronous variant for short probes. Same checks as runFfmpeg. */
export function runFfmpegSync(args: string[], opts: RunOptions): RunResult {
  const bin = opts.bin ?? 'ffmpeg';
  const timeoutMs = opts.timeoutMs ?? DEFAULT_FFMPEG_TIMEOUT_MS;
  const t0 = performance.now();
  const res = spawnSync(bin, args, {
    encoding: 'utf-8',
    timeout: timeoutMs,
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
  });
  const stderr = res.stderr ?? '';
  if (res.error) {
    const code = (res.error as NodeJS.ErrnoException).code;
    const why = code === 'ETIMEDOUT' ? `timed out after ${timeoutMs} ms` : `could not run ${bin}: ${res.error.message}`;
    throw failure(opts, res.status, stderr, why);
  }
  if (res.status !== 0) throw failure(opts, res.status, stderr);
  return { stdout: res.stdout ?? '', stderr, seconds: (performance.now() - t0) / 1000 };
}

export interface ProbeStream {
  index: number;
  codec_type: string;
  codec_name?: string;
  width?: number;
  height?: number;
  duration?: number;
}

export interface ProbeInfo {
  durationSec: number;
  streams: ProbeStream[];
  hasAudio: boolean;
  hasVideo: boolean;
}

/**
 * Validates raw ffprobe `-of json -show_format -show_streams` output.
 * Throws when the shape is wrong or the duration is missing or not a positive number.
 */
export function parseProbeJson(raw: string, file: string): ProbeInfo {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    throw new Error(`ffprobe returned invalid JSON for ${file}: ${(e as Error).message}`);
  }
  if (typeof data !== 'object' || data === null) {
    throw new Error(`ffprobe returned no object for ${file}`);
  }
  const obj = data as { format?: { duration?: unknown }; streams?: unknown };
  const streamsRaw = Array.isArray(obj.streams) ? obj.streams : [];
  const streams: ProbeStream[] = [];
  for (const s of streamsRaw) {
    if (typeof s !== 'object' || s === null) continue;
    const st = s as Record<string, unknown>;
    if (typeof st.codec_type !== 'string') continue;
    const dur = st.duration !== undefined ? Number(st.duration) : undefined;
    streams.push({
      index: typeof st.index === 'number' ? st.index : streams.length,
      codec_type: st.codec_type,
      codec_name: typeof st.codec_name === 'string' ? st.codec_name : undefined,
      width: typeof st.width === 'number' ? st.width : undefined,
      height: typeof st.height === 'number' ? st.height : undefined,
      duration: dur !== undefined && Number.isFinite(dur) ? dur : undefined,
    });
  }
  const durationSec = Number(obj.format?.duration);
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    throw new Error(`ffprobe gave no valid duration for ${file} (got ${String(obj.format?.duration)})`);
  }
  return {
    durationSec,
    streams,
    hasAudio: streams.some((s) => s.codec_type === 'audio'),
    hasVideo: streams.some((s) => s.codec_type === 'video'),
  };
}

/** Probes a media file and returns validated info. */
export function probeMedia(file: string, timeoutMs = DEFAULT_FFPROBE_TIMEOUT_MS): ProbeInfo {
  const { stdout } = runFfmpegSync(
    ['-v', 'error', '-of', 'json', '-show_format', '-show_streams', file],
    { desc: `ffprobe ${file}`, bin: 'ffprobe', timeoutMs },
  );
  return parseProbeJson(stdout, file);
}

/** One line for an ffmpeg concat-demuxer list. Escapes single quotes as ffmpeg expects. */
export function concatListLine(filePath: string): string {
  const p = filePath.replace(/\\/g, '/').replace(/'/g, "'\\''");
  return `file '${p}'`;
}
