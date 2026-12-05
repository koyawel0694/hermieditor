/**
 * Unit & Integration Test for HermiEditor Outbox Organization (Track A).
 * Verifies resolveOutboxPaths and ts-engine structured exports.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { resolveOutboxPaths, type OutboxPaths } from '../ts-engine/core/pipeline.js';

async function runTests() {
  console.log('=== TEST SUITE: TS OUTBOX PIPELINE & CLI HIERARCHY ===');

  const testRoot = path.join(process.cwd(), 'outbox', 'test_outbox_suite');
  if (fs.existsSync(testRoot)) {
    fs.rmSync(testRoot, { recursive: true, force: true });
  }

  // Test 1: resolveOutboxPaths without episode
  console.log('\n[Test 1] Testing resolveOutboxPaths without episode...');
  const paths1 = resolveOutboxPaths(testRoot, 'mystory');

  console.log(`  projectOutbox: ${paths1.projectOutbox}`);
  console.log(`  finalDir: ${paths1.finalDir}`);
  console.log(`  variantsDir: ${paths1.variantsDir}`);
  console.log(`  sidecarsDir: ${paths1.sidecarsDir}`);
  console.log(`  tmpDir: ${paths1.tmpDir}`);

  if (!fs.existsSync(paths1.finalDir)) throw new Error('finalDir does not exist');
  if (!fs.existsSync(paths1.variantsDir)) throw new Error('variantsDir does not exist');
  if (!fs.existsSync(paths1.sidecarsDir)) throw new Error('sidecarsDir does not exist');
  if (!fs.existsSync(paths1.tmpDir)) throw new Error('tmpDir does not exist');

  if (!paths1.masterFinal.endsWith(path.join('final', 'mystory-final.mp4'))) {
    throw new Error(`masterFinal path mismatch: ${paths1.masterFinal}`);
  }
  if (!paths1.previewMob.endsWith(path.join('variants', 'mystory-under20mb.mp4'))) {
    throw new Error(`previewMob path mismatch: ${paths1.previewMob}`);
  }
  if (!paths1.hqFinal.endsWith(path.join('variants', 'mystory-hq-48mb.mp4'))) {
    throw new Error(`hqFinal path mismatch: ${paths1.hqFinal}`);
  }
  if (!paths1.mobile45mb.endsWith(path.join('variants', 'mystory-final-45mb.mp4'))) {
    throw new Error(`mobile45mb path mismatch: ${paths1.mobile45mb}`);
  }
  if (!paths1.assCaptions.endsWith(path.join('sidecars', 'mystory.ass'))) {
    throw new Error(`assCaptions path mismatch: ${paths1.assCaptions}`);
  }
  if (!paths1.srtCaptions.endsWith(path.join('sidecars', 'mystory.srt'))) {
    throw new Error(`srtCaptions path mismatch: ${paths1.srtCaptions}`);
  }
  if (!paths1.beatMapCsv.endsWith(path.join('sidecars', 'mystory_beat_map.csv'))) {
    throw new Error(`beatMapCsv path mismatch: ${paths1.beatMapCsv}`);
  }
  console.log('  PASS: Test 1 (resolveOutboxPaths without episode)');

  // Test 2: resolveOutboxPaths with episode
  console.log('\n[Test 2] Testing resolveOutboxPaths with episode...');
  const paths2 = resolveOutboxPaths(testRoot, 'dramaseries', 'ep01');

  if (!paths2.projectOutbox.endsWith(path.join('dramaseries', 'ep01'))) {
    throw new Error(`projectOutbox missing episode: ${paths2.projectOutbox}`);
  }
  if (!fs.existsSync(paths2.finalDir)) throw new Error('ep01 finalDir does not exist');
  if (!fs.existsSync(paths2.variantsDir)) throw new Error('ep01 variantsDir does not exist');
  if (!fs.existsSync(paths2.sidecarsDir)) throw new Error('ep01 sidecarsDir does not exist');
  if (!fs.existsSync(paths2.tmpDir)) throw new Error('ep01 tmpDir does not exist');
  console.log('  PASS: Test 2 (resolveOutboxPaths with episode)');

  // Test 3: Idempotent baseOutbox normalization (no double-nesting)
  console.log('\n[Test 3] Testing normalization when baseOutbox ends in slug...');
  const existingProjectOutbox = path.join(testRoot, 'mystory');
  const paths3 = resolveOutboxPaths(existingProjectOutbox, 'mystory');
  if (paths3.projectOutbox !== existingProjectOutbox) {
    throw new Error(`Double-nesting detected: ${paths3.projectOutbox}`);
  }
  console.log('  PASS: Test 3 (Idempotent normalization)');

  // Test 4: CLI dry-run test
  console.log('\n[Test 4] Testing CLI dry-run with structured outbox...');
  const outJson = execFileSync('npx', [
    'tsx',
    'ts-engine/cli.ts',
    '--slug', 'story',
    '--project', 'inbox/story',
    '--outbox', testRoot,
    '--dry-run'
  ], {
    cwd: process.cwd(),
    encoding: 'utf-8',
    shell: process.platform === 'win32'
  });

  // Find JSON in output
  const jsonMatch = outJson.match(/\{[\s\S]*"status":\s*"success"[\s\S]*\}/);
  if (!jsonMatch) {
    throw new Error(`Could not parse JSON receipt from CLI output:\n${outJson}`);
  }
  const receipt = JSON.parse(jsonMatch[0]);
  console.log('  Parsed Receipt:');
  console.log(`    Slug: ${receipt.slug}`);
  console.log(`    Master: ${receipt.master}`);
  console.log(`    FinalDir: ${receipt.paths.finalDir}`);
  console.log(`    VariantsDir: ${receipt.paths.variantsDir}`);
  console.log(`    SidecarsDir: ${receipt.paths.sidecarsDir}`);

  if (!receipt.paths) throw new Error('Receipt missing paths object');
  if (!fs.existsSync(receipt.master)) throw new Error(`Master file not found at ${receipt.master}`);
  if (!fs.existsSync(receipt.preview)) throw new Error(`Preview file not found at ${receipt.preview}`);
  if (!fs.existsSync(receipt.hq)) throw new Error(`HQ file not found at ${receipt.hq}`);
  if (!fs.existsSync(receipt.mobileStream)) throw new Error(`MobileStream file not found at ${receipt.mobileStream}`);
  if (!receipt.master.includes(path.join('story', 'final'))) {
    throw new Error(`Master not in final/: ${receipt.master}`);
  }
  if (!receipt.mobileStream.includes(path.join('story', 'variants'))) {
    throw new Error(`Mobile stream not in variants/: ${receipt.mobileStream}`);
  }
  console.log('  PASS: Test 4 (CLI dry-run verified)');

  // Test 5: CLI dry-run with --story and --episode
  console.log('\n[Test 5] Testing CLI dry-run with --story and --episode...');
  const outJsonEp = execFileSync('npx', [
    'tsx',
    'ts-engine/cli.ts',
    '--story', 'parot',
    '--episode', 'ep01',
    '--project', 'inbox/story',
    '--outbox', testRoot,
    '--dry-run'
  ], {
    cwd: process.cwd(),
    encoding: 'utf-8',
    shell: process.platform === 'win32'
  });

  const jsonMatchEp = outJsonEp.match(/\{[\s\S]*"status":\s*"success"[\s\S]*\}/);
  if (!jsonMatchEp) {
    throw new Error(`Could not parse JSON receipt for episode:\n${outJsonEp}`);
  }
  const receiptEp = JSON.parse(jsonMatchEp[0]);
  console.log('  Parsed Episode Receipt:');
  console.log(`    Slug: ${receiptEp.slug}`);
  console.log(`    Episode: ${receiptEp.episode}`);
  console.log(`    Master: ${receiptEp.master}`);

  if (receiptEp.episode !== 'ep01') throw new Error(`Episode mismatch: ${receiptEp.episode}`);
  if (!receiptEp.master.includes(path.join('parot', 'ep01', 'final'))) {
    throw new Error(`Master not in parot/ep01/final: ${receiptEp.master}`);
  }
  console.log('  PASS: Test 5 (CLI dry-run with episode verified)');

  // Clean up testRoot
  if (fs.existsSync(testRoot)) {
    fs.rmSync(testRoot, { recursive: true, force: true });
  }

  console.log('\n=== ALL OUTBOX PIPELINE & CLI TESTS PASSED ===\n');
}

runTests().catch((err) => {
  console.error('Outbox Pipeline Test Failed:', err);
  process.exit(1);
});
