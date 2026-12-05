/**
 * ASSET_MANIFEST.json v1 reader and validator (Studio Contract v1).
 */

import fs from 'node:fs';
import { isValidSlug } from './studio-paths.js';

export interface AssetManifestCardV1 {
  type: 'title' | 'stat';
  text: string;
}

export interface AssetManifestShotV1 {
  id: string;
  name?: string;
  durationSec: number;
  speaker?: string;
  line?: string;
  language?: string;
  silent?: boolean;
  card?: AssetManifestCardV1;
}

export interface AssetManifestV1 {
  contractVersion: 1;
  slug: string;
  aspectRatio?: string;
  shots: AssetManifestShotV1[];
}

const SHOT_ID_REGEX = /^SHOT_\d{2}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateManifestV1Object(
  obj: unknown
): { ok: true; value: AssetManifestV1 } | { ok: false; error: string } {
  if (!isPlainObject(obj)) {
    return { ok: false, error: 'Invalid ASSET_MANIFEST: root must be a JSON object.' };
  }

  if (obj.contractVersion !== 1) {
    return {
      ok: false,
      error: 'Invalid ASSET_MANIFEST field "contractVersion": expected 1.',
    };
  }

  if (typeof obj.slug !== 'string' || !isValidSlug(obj.slug)) {
    return {
      ok: false,
      error:
        'Invalid ASSET_MANIFEST field "slug": must be a string matching ^[a-z0-9_]{3,64}$.',
    };
  }

  if (obj.aspectRatio !== undefined && typeof obj.aspectRatio !== 'string') {
    return {
      ok: false,
      error: 'Invalid ASSET_MANIFEST field "aspectRatio": must be a string.',
    };
  }

  if (!Array.isArray(obj.shots)) {
    return {
      ok: false,
      error: 'Invalid ASSET_MANIFEST field "shots": must be an array.',
    };
  }

  for (let i = 0; i < obj.shots.length; i++) {
    const shot = obj.shots[i];
    if (!isPlainObject(shot)) {
      return {
        ok: false,
        error: `Invalid ASSET_MANIFEST field "shots[${i}]": must be an object.`,
      };
    }

    if (typeof shot.id !== 'string' || !SHOT_ID_REGEX.test(shot.id)) {
      return {
        ok: false,
        error: `Invalid ASSET_MANIFEST field "shots[${i}].id": must match ^SHOT_\\d{2}$.`,
      };
    }

    if (shot.name !== undefined && typeof shot.name !== 'string') {
      return {
        ok: false,
        error: `Invalid ASSET_MANIFEST field "shots[${i}].name": must be a string.`,
      };
    }

    if (
      typeof shot.durationSec !== 'number' ||
      !Number.isFinite(shot.durationSec) ||
      shot.durationSec <= 0
    ) {
      return {
        ok: false,
        error: `Invalid ASSET_MANIFEST field "shots[${i}].durationSec": must be a number > 0.`,
      };
    }

    if (shot.speaker !== undefined && typeof shot.speaker !== 'string') {
      return {
        ok: false,
        error: `Invalid ASSET_MANIFEST field "shots[${i}].speaker": must be a string.`,
      };
    }

    if (shot.line !== undefined && typeof shot.line !== 'string') {
      return {
        ok: false,
        error: `Invalid ASSET_MANIFEST field "shots[${i}].line": must be a string.`,
      };
    }

    if (shot.language !== undefined && typeof shot.language !== 'string') {
      return {
        ok: false,
        error: `Invalid ASSET_MANIFEST field "shots[${i}].language": must be a string.`,
      };
    }

    if (shot.silent !== undefined && typeof shot.silent !== 'boolean') {
      return {
        ok: false,
        error: `Invalid ASSET_MANIFEST field "shots[${i}].silent": must be a boolean.`,
      };
    }

    if (shot.card !== undefined) {
      if (!isPlainObject(shot.card)) {
        return {
          ok: false,
          error: `Invalid ASSET_MANIFEST field "shots[${i}].card": must be an object.`,
        };
      }
      if (shot.card.type !== 'title' && shot.card.type !== 'stat') {
        return {
          ok: false,
          error: `Invalid ASSET_MANIFEST field "shots[${i}].card.type": must be "title" or "stat".`,
        };
      }
      if (typeof shot.card.text !== 'string') {
        return {
          ok: false,
          error: `Invalid ASSET_MANIFEST field "shots[${i}].card.text": must be a string.`,
        };
      }
    }
  }

  return { ok: true, value: obj as unknown as AssetManifestV1 };
}

/**
 * Non-throwing type guard for CONTRACT v1 ASSET_MANIFEST objects.
 */
export function isAssetManifestV1(obj: unknown): obj is AssetManifestV1 {
  return validateManifestV1Object(obj).ok;
}

/**
 * Reads and validates a CONTRACT v1 ASSET_MANIFEST.json file.
 * Unknown fields are ignored. Throws an Error naming the bad field on validation failure.
 */
export function readAssetManifestV1(file: string): AssetManifestV1 {
  const raw = fs.readFileSync(file, 'utf-8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `Failed to parse ASSET_MANIFEST JSON at ${file}: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const result = validateManifestV1Object(parsed);
  if (!result.ok) {
    throw new Error(result.error);
  }
  return result.value;
}
