/**
 * Hardware Encoder Detection & Configuration Module.
 * Part of HermiEditor TypeScript High-Speed Video Rendering Engine.
 *
 * Detects NVIDIA (NVENC), Intel (QSV), AMD (AMF), or CPU (libx264)
 * and provides optimized encoding flags across export tiers with 0ms cached lookups.
 */

import { spawnSync } from 'node:child_process';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

export type EncoderType = 'nvenc' | 'qsv' | 'amf' | 'cpu';
export type ExportTier = 'master' | 'preview' | 'hq';

export interface BestEncoderInfo {
  type: EncoderType;
  encoder: string;
  hwaccel: string | null;
}

export interface FpmpegCapabilities {
  encoders: string[];
  hwaccels: string[];
}

export const ENCODER_FLAG_PROFILES: Record<EncoderType, Record<ExportTier, string[]>> = {
  cpu: {
    master: ['-c:v', 'libx264', '-preset', 'medium', '-crf', '17', '-pix_fmt', 'yuv420p'],
    preview: ['-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-maxrate', '5000k', '-bufsize', '10000k', '-pix_fmt', 'yuv420p'],
    hq: ['-c:v', 'libx264', '-preset', 'slow', '-crf', '16', '-maxrate', '12000k', '-bufsize', '24000k', '-pix_fmt', 'yuv420p'],
  },
  nvenc: {
    master: ['-c:v', 'h264_nvenc', '-preset', 'p5', '-cq', '19', '-pix_fmt', 'yuv420p'],
    preview: ['-c:v', 'h264_nvenc', '-preset', 'p3', '-cq', '23', '-b:v', '5000k', '-maxrate', '5000k', '-bufsize', '10000k', '-pix_fmt', 'yuv420p'],
    hq: ['-c:v', 'h264_nvenc', '-preset', 'p6', '-cq', '17', '-b:v', '12000k', '-maxrate', '12000k', '-bufsize', '24000k', '-pix_fmt', 'yuv420p'],
  },
  qsv: {
    master: ['-c:v', 'h264_qsv', '-preset', 'medium', '-global_quality', '20', '-pix_fmt', 'nv12'],
    preview: ['-c:v', 'h264_qsv', '-preset', 'fast', '-global_quality', '25', '-b:v', '5000k', '-maxrate', '5000k', '-bufsize', '10000k', '-pix_fmt', 'nv12'],
    hq: ['-c:v', 'h264_qsv', '-preset', 'slow', '-global_quality', '18', '-b:v', '12000k', '-maxrate', '12000k', '-bufsize', '24000k', '-pix_fmt', 'nv12'],
  },
  amf: {
    master: ['-c:v', 'h264_amf', '-quality', 'quality', '-rc', 'cqp', '-qp_i', '19', '-qp_p', '19', '-pix_fmt', 'yuv420p'],
    preview: ['-c:v', 'h264_amf', '-quality', 'speed', '-rc', 'vbr_latency', '-b:v', '5000k', '-maxrate', '5000k', '-bufsize', '10000k', '-pix_fmt', 'yuv420p'],
    hq: ['-c:v', 'h264_amf', '-quality', 'high_quality', '-rc', 'cqp', '-qp_i', '16', '-qp_p', '16', '-b:v', '12000k', '-maxrate', '12000k', '-bufsize', '24000k', '-pix_fmt', 'yuv420p'],
  },
};

export const SUPPORTED_TIERS: readonly ExportTier[] = ['master', 'preview', 'hq'] as const;

export const CODEC_TO_TYPE: Record<string, EncoderType> = {
  h264_nvenc: 'nvenc',
  nvenc: 'nvenc',
  h264_qsv: 'qsv',
  qsv: 'qsv',
  h264_amf: 'amf',
  amf: 'amf',
  libx264: 'cpu',
  cpu: 'cpu',
};

let cachedBestEncoder: BestEncoderInfo | null = null;
let encoderProbeLog: string[] = [];

const ENCODER_PROBE_TIMEOUT_MS = 8000;
const ENCODER_PROBE_INPUT = 'color=c=black:s=256x256:d=0.1';

/**
 * Returns the probe log from the most recent detectBestEncoder() run,
 * explaining why each candidate was accepted or rejected.
 */
export function getEncoderProbeLog(): string[] {
  return [...encoderProbeLog];
}

function summarizeProbeStderr(stderr: string | undefined): string {
  if (!stderr) return '';
  const collapsed = stderr.replace(/\s+/g, ' ').trim();
  return collapsed.length > 300 ? collapsed.slice(0, 300) + '...' : collapsed;
}

function probeEncoderOnce(encoder: string): { ok: boolean; reason: string } {
  try {
    const res = spawnSync(
      'ffmpeg',
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        ENCODER_PROBE_INPUT,
        '-c:v',
        encoder,
        '-f',
        'null',
        '-',
      ],
      {
        encoding: 'utf-8',
        timeout: ENCODER_PROBE_TIMEOUT_MS,
        windowsHide: true,
      }
    );

    if (res.error) {
      const code = (res.error as NodeJS.ErrnoException).code;
      const reason =
        code === 'ETIMEDOUT'
          ? `timed out after ${ENCODER_PROBE_TIMEOUT_MS} ms`
          : `spawn error: ${res.error.message}`;
      const detail = summarizeProbeStderr(res.stderr);
      return { ok: false, reason: detail ? `${reason} (${detail})` : reason };
    }

    if (res.status === 0) {
      return { ok: true, reason: 'ok' };
    }

    const detail = summarizeProbeStderr(res.stderr);
    return {
      ok: false,
      reason: `exit code ${res.status}${detail ? `: ${detail}` : ''}`,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, reason: `exception: ${msg}` };
  }
}

function verifyEncoderWithRetry(encoder: string): { ok: boolean; logEntry: string } {
  const first = probeEncoderOnce(encoder);
  if (first.ok) {
    return { ok: true, logEntry: `${encoder}: accepted (functional on attempt 1)` };
  }

  const second = probeEncoderOnce(encoder);
  if (second.ok) {
    return {
      ok: true,
      logEntry: `${encoder}: accepted on retry (attempt 1 failed: ${first.reason})`,
    };
  }

  return {
    ok: false,
    logEntry: `${encoder}: rejected (attempt 1: ${first.reason}; retry: ${second.reason})`,
  };
}

/**
 * Probes FFmpeg for available encoders and hardware acceleration methods.
 */
export function probeFFmpegCapabilities(): FpmpegCapabilities {
  const encoders: string[] = [];
  const hwaccels: string[] = [];

  try {
    const encRes = spawnSync('ffmpeg', ['-encoders'], {
      encoding: 'utf-8',
      timeout: 5000,
      windowsHide: true,
    });

    if (encRes.error) {
      console.warn(`[hardware] ffmpeg -encoders error: ${encRes.error.message}`);
    } else if (encRes.status === 0 && encRes.stdout) {
      const lines = encRes.stdout.split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        const match = trimmed.match(/^[VAFS.]+\s+([a-zA-Z0-9_\-]+)/);
        if (match && match[1]) {
          encoders.push(match[1]);
        }
      }
    } else if (encRes.status !== 0) {
      console.warn(`[hardware] ffmpeg -encoders exited with code ${encRes.status}`);
    }
  } catch (err: unknown) {
    console.warn(`[hardware] Failed to probe ffmpeg encoders: ${err instanceof Error ? err.message : String(err)}`);
    encoders.push('libx264');
  }

  try {
    const hwRes = spawnSync('ffmpeg', ['-hwaccels'], {
      encoding: 'utf-8',
      timeout: 5000,
      windowsHide: true,
    });

    if (hwRes.error) {
      console.warn(`[hardware] ffmpeg -hwaccels error: ${hwRes.error.message}`);
    } else if (hwRes.status === 0 && hwRes.stdout) {
      const lines = hwRes.stdout.split(/\r?\n/);
      let readingMethods = false;
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (line.includes('Hardware acceleration methods:')) {
          readingMethods = true;
          continue;
        }
        if (readingMethods && line.length > 0) {
          hwaccels.push(line.toLowerCase());
        }
      }
    } else if (hwRes.status !== 0) {
      console.warn(`[hardware] ffmpeg -hwaccels exited with code ${hwRes.status}`);
    }
  } catch (err: unknown) {
    console.warn(`[hardware] Failed to probe ffmpeg hwaccels: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (encoders.length === 0) {
    encoders.push('libx264');
  }

  return { encoders, hwaccels };
}

/**
 * Verifies if a specific encoder can initialize and encode a short dummy stream.
 * Uses an 8000ms timeout and retries once on failure/timeout to handle QSV cold starts.
 */
export function isEncoderFunctional(encoder: string): boolean {
  return verifyEncoderWithRetry(encoder).ok;
}

/**
 * Detects the best available video encoder in priority order:
 * 1. NVIDIA NVENC (h264_nvenc)
 * 2. Intel QSV (h264_qsv)
 * 3. AMD AMF (h264_amf)
 * 4. CPU fallback (libx264)
 *
 * Caches the result in memory for 0ms subsequent calls and records probe reasons.
 */
export function detectBestEncoder(forceRefresh = false, verifyFunctional = true): BestEncoderInfo {
  if (cachedBestEncoder !== null && !forceRefresh) {
    return cachedBestEncoder;
  }

  encoderProbeLog = [];

  const caps = probeFFmpegCapabilities();
  const availableEncoders = new Set(caps.encoders);
  const availableHwaccels = new Set(caps.hwaccels);

  const candidates: Array<{ type: EncoderType; encoder: string; hwaccel: string | null }> = [
    {
      type: 'nvenc',
      encoder: 'h264_nvenc',
      hwaccel: availableHwaccels.has('cuda') ? 'cuda' : availableHwaccels.has('d3d11va') ? 'd3d11va' : 'cuda',
    },
    {
      type: 'qsv',
      encoder: 'h264_qsv',
      hwaccel: 'qsv',
    },
    {
      type: 'amf',
      encoder: 'h264_amf',
      hwaccel: availableHwaccels.has('d3d11va') ? 'd3d11va' : availableHwaccels.has('amf') ? 'amf' : 'd3d11va',
    },
  ];

  let selected: BestEncoderInfo | null = null;

  for (const cand of candidates) {
    if (!availableEncoders.has(cand.encoder)) {
      encoderProbeLog.push(`${cand.encoder}: rejected (not listed in ffmpeg -encoders)`);
      continue;
    }

    if (!verifyFunctional) {
      encoderProbeLog.push(`${cand.encoder}: accepted (functional verification skipped)`);
      selected = cand;
      break;
    }

    const probe = verifyEncoderWithRetry(cand.encoder);
    encoderProbeLog.push(probe.logEntry);
    if (probe.ok) {
      selected = cand;
      break;
    }
  }

  if (!selected) {
    selected = {
      type: 'cpu',
      encoder: 'libx264',
      hwaccel: null,
    };
    encoderProbeLog.push('libx264: selected as CPU fallback');
  }

  cachedBestEncoder = selected;
  return selected;
}

/**
 * Returns exact FFmpeg flags for a given target tier and encoder type.
 *
 * @param tier 'master' | 'preview' | 'hq'
 * @param encoderType 'nvenc' | 'qsv' | 'amf' | 'cpu' or codec string (e.g. 'h264_nvenc').
 *                    If omitted, automatically uses detectBestEncoder().
 */
export function getEncoderFlags(tier: ExportTier, encoderType?: string): string[] {
  if (!SUPPORTED_TIERS.includes(tier)) {
    throw new Error(`Invalid export tier '${tier}'. Must be one of: ${SUPPORTED_TIERS.join(', ')}`);
  }

  let normType: EncoderType;
  if (!encoderType) {
    const detected = detectBestEncoder();
    normType = detected.type;
  } else {
    const mapped = CODEC_TO_TYPE[encoderType.toLowerCase()];
    if (!mapped || !(mapped in ENCODER_FLAG_PROFILES)) {
      throw new Error(`Unsupported encoderType '${encoderType}'. Must be one of: ${Object.keys(ENCODER_FLAG_PROFILES).join(', ')}`);
    }
    normType = mapped;
  }

  return [...ENCODER_FLAG_PROFILES[normType][tier]];
}

// Direct CLI execution support
if (process.argv[1]) {
  try {
    const currentFilePath = fileURLToPath(import.meta.url);
    if (path.resolve(process.argv[1]) === path.resolve(currentFilePath)) {
      const best = detectBestEncoder(true);
      const caps = probeFFmpegCapabilities();
      const tiers: Record<string, string[]> = {};
      for (const t of SUPPORTED_TIERS) {
        tiers[t] = getEncoderFlags(t, best.type);
      }

      const output = {
        bestEncoder: best,
        availableEncoders: caps.encoders,
        availableHwaccels: caps.hwaccels,
        tiers,
      };
      console.log(JSON.stringify(output, null, 2));
    }
  } catch (err: unknown) {
    console.warn(`[hardware] Direct CLI check failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}
