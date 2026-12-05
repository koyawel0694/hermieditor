/**
 * Studio repository path resolution and slug/pack helpers (Studio Contract v1).
 */

import fs from 'node:fs';
import path from 'node:path';

export type StudioDirsSource = 'env' | 'studio.json' | 'default';

export interface StudioDirs {
  proDir: string | null;
  editorDir: string;
  source: StudioDirsSource;
}

const SLUG_REGEX = /^[a-z0-9_]{3,64}$/;

/**
 * Validates a project slug against Studio Contract v1 (`^[a-z0-9_]{3,64}$`).
 */
export function isValidSlug(s: string): boolean {
  return typeof s === 'string' && SLUG_REGEX.test(s);
}

/**
 * Returns the prompt pack directory `<proDir>/prompts/<slug>`.
 */
export function promptPackDir(proDir: string, slug: string): string {
  return path.join(proDir, 'prompts', slug);
}

function existingDirOrNull(dirPath: string): string | null {
  try {
    if (fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory()) {
      return dirPath;
    }
  } catch (err) {
    console.warn(`[STUDIO-PATHS] Failed to stat directory ${dirPath}:`, err);
  }
  return null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Resolves `pro` and `video-editor` directories per Studio Contract v1 section 3:
 * 1. Env vars `STUDIO_PRO_DIR`, `STUDIO_EDITOR_DIR`
 * 2. `studio.json` in the parent directory of `editorRepoRoot`
 * 3. Default sibling `<parent>/pro` and `editorRepoRoot`
 *
 * `proDir` is `null` if the resolved directory does not exist.
 */
export function resolveStudioDirs(editorRepoRoot: string): StudioDirs {
  const resolvedEditorRoot = path.resolve(editorRepoRoot);
  const parentDir = path.dirname(resolvedEditorRoot);

  const envProRaw = process.env.STUDIO_PRO_DIR?.trim();
  const envEditorRaw = process.env.STUDIO_EDITOR_DIR?.trim();

  if (envProRaw || envEditorRaw) {
    const proCandidate = envProRaw
      ? path.resolve(envProRaw)
      : path.join(parentDir, 'pro');
    const editorDir = envEditorRaw
      ? path.resolve(envEditorRaw)
      : resolvedEditorRoot;

    return {
      proDir: existingDirOrNull(proCandidate),
      editorDir,
      source: 'env',
    };
  }

  const studioJsonPath = path.join(parentDir, 'studio.json');
  if (fs.existsSync(studioJsonPath)) {
    try {
      const raw = fs.readFileSync(studioJsonPath, 'utf-8');
      const parsed: unknown = JSON.parse(raw);

      if (!isPlainObject(parsed)) {
        console.warn(
          `[STUDIO-PATHS] Ignoring ${studioJsonPath}: expected a JSON object with string fields.`
        );
      } else {
        const hasValidPro =
          parsed.proDir === undefined || typeof parsed.proDir === 'string';
        const hasValidEditor =
          parsed.editorDir === undefined || typeof parsed.editorDir === 'string';
        const hasAtLeastOneField =
          typeof parsed.proDir === 'string' || typeof parsed.editorDir === 'string';

        if (!hasValidPro || !hasValidEditor || !hasAtLeastOneField) {
          console.warn(
            `[STUDIO-PATHS] Ignoring ${studioJsonPath}: "proDir" and "editorDir" must be strings.`
          );
        } else {
          const proCandidate =
            typeof parsed.proDir === 'string' && parsed.proDir.trim().length > 0
              ? path.resolve(parentDir, parsed.proDir.trim())
              : path.join(parentDir, 'pro');
          const editorDir =
            typeof parsed.editorDir === 'string' && parsed.editorDir.trim().length > 0
              ? path.resolve(parentDir, parsed.editorDir.trim())
              : resolvedEditorRoot;

          return {
            proDir: existingDirOrNull(proCandidate),
            editorDir,
            source: 'studio.json',
          };
        }
      }
    } catch (err) {
      console.warn(`[STUDIO-PATHS] Failed to parse ${studioJsonPath}:`, err);
    }
  }

  const defaultProDir = path.join(parentDir, 'pro');
  return {
    proDir: existingDirOrNull(defaultProDir),
    editorDir: resolvedEditorRoot,
    source: 'default',
  };
}
