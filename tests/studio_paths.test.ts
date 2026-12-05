import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  resolveStudioDirs,
  isValidSlug,
  promptPackDir,
} from '../ts-engine/core/studio-paths.js';
import {
  findScriptFile,
  findAssetManifest,
} from '../ts-engine/core/script-parser.js';
import {
  readAssetManifestV1,
  isAssetManifestV1,
} from '../ts-engine/core/manifest.js';

function makeTempTree(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'hermieditor-studio-test-'));
}

describe('studio-paths, script-parser stage-3 lookup, and manifest v1', () => {
  const tempDirs: string[] = [];
  let savedProDir: string | undefined;
  let savedEditorDir: string | undefined;

  beforeEach(() => {
    savedProDir = process.env.STUDIO_PRO_DIR;
    savedEditorDir = process.env.STUDIO_EDITOR_DIR;
    delete process.env.STUDIO_PRO_DIR;
    delete process.env.STUDIO_EDITOR_DIR;
  });

  afterEach(() => {
    if (savedProDir === undefined) {
      delete process.env.STUDIO_PRO_DIR;
    } else {
      process.env.STUDIO_PRO_DIR = savedProDir;
    }
    if (savedEditorDir === undefined) {
      delete process.env.STUDIO_EDITOR_DIR;
    } else {
      process.env.STUDIO_EDITOR_DIR = savedEditorDir;
    }

    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir && fs.existsSync(dir)) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('env override wins over studio.json and sibling default', () => {
    const root = makeTempTree();
    tempDirs.push(root);

    const editorRepo = path.join(root, 'video-editor');
    const siblingPro = path.join(root, 'pro');
    const studioPro = path.join(root, 'studio-pro');
    const envPro = path.join(root, 'env-pro');
    const envEditor = path.join(root, 'env-editor');

    fs.mkdirSync(editorRepo, { recursive: true });
    fs.mkdirSync(siblingPro, { recursive: true });
    fs.mkdirSync(studioPro, { recursive: true });
    fs.mkdirSync(envPro, { recursive: true });
    fs.mkdirSync(envEditor, { recursive: true });

    fs.writeFileSync(
      path.join(root, 'studio.json'),
      JSON.stringify({ proDir: studioPro, editorDir: editorRepo }),
      'utf-8'
    );

    process.env.STUDIO_PRO_DIR = envPro;
    process.env.STUDIO_EDITOR_DIR = envEditor;

    const resolved = resolveStudioDirs(editorRepo);
    assert.equal(resolved.source, 'env');
    assert.equal(resolved.proDir, path.resolve(envPro));
    assert.equal(resolved.editorDir, path.resolve(envEditor));

    // Non-existent env proDir resolves to null
    process.env.STUDIO_PRO_DIR = path.join(root, 'missing-pro');
    const resolvedMissing = resolveStudioDirs(editorRepo);
    assert.equal(resolvedMissing.source, 'env');
    assert.equal(resolvedMissing.proDir, null);
  });

  it('uses studio.json when env vars are unset and warns on bad JSON', () => {
    const root = makeTempTree();
    tempDirs.push(root);

    const editorRepo = path.join(root, 'video-editor');
    const customPro = path.join(root, 'custom-pro');
    const customEditor = path.join(root, 'custom-editor');
    const siblingPro = path.join(root, 'pro');

    fs.mkdirSync(editorRepo, { recursive: true });
    fs.mkdirSync(customPro, { recursive: true });
    fs.mkdirSync(customEditor, { recursive: true });
    fs.mkdirSync(siblingPro, { recursive: true });

    fs.writeFileSync(
      path.join(root, 'studio.json'),
      JSON.stringify({ proDir: './custom-pro', editorDir: './custom-editor' }),
      'utf-8'
    );

    const resolved = resolveStudioDirs(editorRepo);
    assert.equal(resolved.source, 'studio.json');
    assert.equal(resolved.proDir, path.resolve(customPro));
    assert.equal(resolved.editorDir, path.resolve(customEditor));

    // Malformed studio.json must warn and fall back to default
    fs.writeFileSync(path.join(root, 'studio.json'), '{bad json', 'utf-8');
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    };
    try {
      const fallback = resolveStudioDirs(editorRepo);
      assert.equal(fallback.source, 'default');
      assert.equal(fallback.proDir, path.resolve(siblingPro));
      assert.equal(warnings.length > 0, true);
    } finally {
      console.warn = origWarn;
    }

    // Invalid field types in studio.json must warn and fall back to default
    fs.writeFileSync(
      path.join(root, 'studio.json'),
      JSON.stringify({ proDir: 123, editorDir: true }),
      'utf-8'
    );
    const typeWarnings: string[] = [];
    console.warn = (...args: unknown[]) => {
      typeWarnings.push(args.map(String).join(' '));
    };
    try {
      const fallback2 = resolveStudioDirs(editorRepo);
      assert.equal(fallback2.source, 'default');
      assert.equal(typeWarnings.length > 0, true);
    } finally {
      console.warn = origWarn;
    }
  });

  it('defaults to sibling pro when env and studio.json are absent', () => {
    const root = makeTempTree();
    tempDirs.push(root);

    const editorRepo = path.join(root, 'video-editor');
    const siblingPro = path.join(root, 'pro');
    fs.mkdirSync(editorRepo, { recursive: true });

    // Before sibling pro exists -> proDir is null
    const withoutPro = resolveStudioDirs(editorRepo);
    assert.equal(withoutPro.source, 'default');
    assert.equal(withoutPro.proDir, null);
    assert.equal(withoutPro.editorDir, path.resolve(editorRepo));

    // Once sibling pro exists -> resolves to it
    fs.mkdirSync(siblingPro, { recursive: true });
    const withPro = resolveStudioDirs(editorRepo);
    assert.equal(withPro.source, 'default');
    assert.equal(withPro.proDir, path.resolve(siblingPro));
    assert.equal(withPro.editorDir, path.resolve(editorRepo));
  });

  it('validates slugs and builds promptPackDir', () => {
    assert.equal(isValidSlug('married_on_paper_ep01'), true);
    assert.equal(isValidSlug('abc'), true);
    assert.equal(isValidSlug('a'.repeat(64)), true);

    assert.equal(isValidSlug('ab'), false);
    assert.equal(isValidSlug('a'.repeat(65)), false);
    assert.equal(isValidSlug('Married_On_Paper'), false);
    assert.equal(isValidSlug('married-on-paper'), false);
    assert.equal(isValidSlug('../escape'), false);
    assert.equal(isValidSlug(''), false);

    const pack = promptPackDir('/tmp/pro', 'married_on_paper_ep01');
    assert.equal(pack, path.join('/tmp/pro', 'prompts', 'married_on_paper_ep01'));
  });

  it('prefers 03_WAVE3_FULL_VIDEO_BATCH.txt over 04_BATCH_FULL_VIDEO_MASTER.txt and warns on 04 fallback', () => {
    const root = makeTempTree();
    tempDirs.push(root);

    const slug = 'married_on_paper_ep01';
    const proDir = path.join(root, 'pro');
    const packDir = promptPackDir(proDir, slug);
    const projectDir = path.join(root, 'video-editor', 'inbox', slug);

    fs.mkdirSync(packDir, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });

    const wave3File = path.join(packDir, '03_WAVE3_FULL_VIDEO_BATCH.txt');
    const legacy04File = path.join(packDir, '04_BATCH_FULL_VIDEO_MASTER.txt');

    // Only 04 exists -> uses 04 and logs a warning
    fs.writeFileSync(legacy04File, 'SHOT 1', 'utf-8');
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    };
    try {
      const foundFallback = findScriptFile(projectDir, slug, proDir);
      assert.equal(foundFallback, legacy04File);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /04_BATCH_FULL_VIDEO_MASTER\.txt/);
    } finally {
      console.warn = origWarn;
    }

    // Both 03 and 04 exist -> prefers 03 with no warning
    fs.writeFileSync(wave3File, 'SHOT 1', 'utf-8');
    const warningsWhen03 = [];
    console.warn = (...args: unknown[]) => {
      warningsWhen03.push(args.map(String).join(' '));
    };
    try {
      const foundPreferred = findScriptFile(projectDir, slug, proDir);
      assert.equal(foundPreferred, wave3File);
      assert.equal(warningsWhen03.length, 0);
    } finally {
      console.warn = origWarn;
    }

    // Legacy manifest without contractVersion still loads via findAssetManifest
    fs.writeFileSync(
      path.join(packDir, 'ASSET_MANIFEST.json'),
      JSON.stringify({ title: 'Legacy Pack', shots: [] }),
      'utf-8'
    );
    const legacyManifest = findAssetManifest(projectDir, slug, proDir);
    assert.deepEqual(legacyManifest, { title: 'Legacy Pack', shots: [] });
    assert.equal(isAssetManifestV1(legacyManifest), false);
  });

  it('readAssetManifestV1 accepts the CONTRACT example and rejects invalid id or missing contractVersion', () => {
    const root = makeTempTree();
    tempDirs.push(root);

    const validManifest = {
      contractVersion: 1,
      slug: 'married_on_paper_ep01',
      aspectRatio: '9:16',
      extraTopField: 'ignored',
      shots: [
        {
          id: 'SHOT_01',
          name: 'KITCHEN_LIRA_CONFRONTS',
          durationSec: 8,
          speaker: 'Lira',
          line: 'Pangatlong beses ka nang late.',
          language: 'tl',
          silent: false,
          card: { type: 'title', text: 'Ep 1' },
          extraShotField: 42,
        },
      ],
    };

    const validPath = path.join(root, 'valid_manifest.json');
    fs.writeFileSync(validPath, JSON.stringify(validManifest), 'utf-8');

    const parsed = readAssetManifestV1(validPath);
    assert.equal(parsed.contractVersion, 1);
    assert.equal(parsed.slug, 'married_on_paper_ep01');
    assert.equal(parsed.shots.length, 1);
    assert.equal(parsed.shots[0].id, 'SHOT_01');
    assert.equal(isAssetManifestV1(parsed), true);

    // Reject id: "SHOT_1"
    const badIdPath = path.join(root, 'bad_id_manifest.json');
    const badIdManifest = {
      ...validManifest,
      shots: [{ ...validManifest.shots[0], id: 'SHOT_1' }],
    };
    fs.writeFileSync(badIdPath, JSON.stringify(badIdManifest), 'utf-8');
    assert.throws(
      () => readAssetManifestV1(badIdPath),
      (err: Error) => err instanceof Error && /id/.test(err.message)
    );
    assert.equal(isAssetManifestV1(badIdManifest), false);

    // Reject missing contractVersion
    const missingVersionPath = path.join(root, 'missing_version_manifest.json');
    const { contractVersion: _omitted, ...missingVersionManifest } = validManifest;
    fs.writeFileSync(missingVersionPath, JSON.stringify(missingVersionManifest), 'utf-8');
    assert.throws(
      () => readAssetManifestV1(missingVersionPath),
      (err: Error) => err instanceof Error && /contractVersion/.test(err.message)
    );
    assert.equal(isAssetManifestV1(missingVersionManifest), false);
  });
});
