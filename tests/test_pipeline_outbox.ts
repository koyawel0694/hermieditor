/**
 * Unit Test for HermiEditor Outbox Organization (Contract v1 Section 6).
 * Verifies resolveOutboxPaths (pure path math) and ensureOutboxDirs using os.tmpdir().
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureOutboxDirs, resolveOutboxPaths } from '../ts-engine/core/pipeline.js';

async function runTests() {
  console.log('=== TEST SUITE: TS OUTBOX PATHS & DIRECTORY CREATION ===');

  const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hermi-outbox-suite-'));

  try {
    // Test 1: resolveOutboxPaths without episode (pure path math, no dirs created)
    console.log('\n[Test 1] Testing resolveOutboxPaths without episode...');
    const base1 = path.join(testRoot, 'case1');
    const paths1 = resolveOutboxPaths(base1, 'mystory');

    assert.equal(paths1.projectOutbox, path.join(base1, 'mystory'));
    assert.equal(paths1.masterFinal, path.join(base1, 'mystory', 'mystory-final.mp4'));
    assert.equal(paths1.previewMob, path.join(base1, 'mystory', 'variants', 'mystory-under20mb.mp4'));
    assert.equal(paths1.hqFinal, path.join(base1, 'mystory', 'variants', 'mystory-hq-48mb.mp4'));
    assert.equal(paths1.assCaptions, path.join(base1, 'mystory', 'sidecars', 'mystory.ass'));
    assert.equal(paths1.srtCaptions, path.join(base1, 'mystory', 'sidecars', 'mystory.srt'));
    assert.equal(paths1.beatMapCsv, path.join(base1, 'mystory', 'sidecars', 'mystory_beat_map.csv'));
    assert.equal(paths1.renderLog, path.join(base1, 'mystory', 'sidecars', 'render_log.json'));

    // Removed legacy fields must not exist
    assert.equal('tmpDir' in paths1, false, 'tmpDir must be removed from OutboxPaths');
    assert.equal('finalDir' in paths1, false, 'finalDir must be removed from OutboxPaths');
    assert.equal('mobile45mb' in paths1, false, 'mobile45mb must be removed from OutboxPaths');

    // Must NOT create anything on disk
    assert.equal(fs.existsSync(base1), false, 'resolveOutboxPaths must not create directories');
    console.log('  PASS: Test 1 (resolveOutboxPaths without episode)');

    // Test 2: ensureOutboxDirs creates projectOutbox + sidecars, and variants only when requested
    console.log('\n[Test 2] Testing ensureOutboxDirs...');
    ensureOutboxDirs(paths1, false);
    assert.equal(fs.existsSync(paths1.projectOutbox), true, 'projectOutbox should exist');
    assert.equal(fs.existsSync(paths1.sidecarsDir), true, 'sidecarsDir should exist');
    assert.equal(fs.existsSync(paths1.variantsDir), false, 'variantsDir should not exist by default');

    ensureOutboxDirs(paths1, true);
    assert.equal(fs.existsSync(paths1.variantsDir), true, 'variantsDir should exist when requested');
    console.log('  PASS: Test 2 (ensureOutboxDirs)');

    // Test 3: resolveOutboxPaths with episode
    console.log('\n[Test 3] Testing resolveOutboxPaths with episode...');
    const base2 = path.join(testRoot, 'case2');
    const paths2 = resolveOutboxPaths(base2, 'dramaseries', 'ep01');

    assert.equal(paths2.projectOutbox, path.join(base2, 'dramaseries', 'ep01'));
    assert.equal(paths2.masterFinal, path.join(base2, 'dramaseries', 'ep01', 'dramaseries-final.mp4'));
    assert.equal(fs.existsSync(base2), false, 'resolveOutboxPaths with episode must not create directories');

    ensureOutboxDirs(paths2);
    assert.equal(fs.existsSync(paths2.projectOutbox), true);
    assert.equal(fs.existsSync(paths2.sidecarsDir), true);
    assert.equal(fs.existsSync(paths2.variantsDir), false);
    console.log('  PASS: Test 3 (resolveOutboxPaths with episode)');

    // Test 4: Idempotent baseOutbox normalization (no double-nesting)
    console.log('\n[Test 4] Testing normalization when baseOutbox already ends in slug...');
    const existingProjectOutbox = path.join(base1, 'mystory');
    const paths3 = resolveOutboxPaths(existingProjectOutbox, 'mystory');
    assert.equal(paths3.projectOutbox, existingProjectOutbox, 'Double-nesting detected');

    const paths4 = resolveOutboxPaths(existingProjectOutbox, 'mystory', 'ep02');
    assert.equal(paths4.projectOutbox, path.join(existingProjectOutbox, 'ep02'));

    const existingEpOutbox = path.join(base2, 'dramaseries', 'ep01');
    const paths5 = resolveOutboxPaths(existingEpOutbox, 'dramaseries', 'ep01');
    assert.equal(paths5.projectOutbox, existingEpOutbox, 'Episode double-nesting detected');
    console.log('  PASS: Test 4 (Idempotent normalization)');

    console.log('\n=== ALL OUTBOX PATH TESTS PASSED ===\n');
  } finally {
    fs.rmSync(testRoot, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error('Outbox Pipeline Test Failed:', err);
  process.exit(1);
});
