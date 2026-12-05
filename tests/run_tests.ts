/**
 * HermiEditor Central TypeScript Test Runner
 * Runs all unit & integration test suites.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const testSuites = [
  'tests/test_captions.ts',
  'tests/test_motion_renderer.ts',
  'tests/test_audio_mixer.ts',
  'tests/test_pipeline_outbox.ts',
];

const nodeTestSuites = [
  'tests/mixer_args.test.ts',
  'tests/pipeline_args.test.ts',
  'tests/studio_paths.test.ts',
  'tests/cli_failure.test.ts',
  'tests/plan_no_inbox_write.test.ts',
  'tests/script_parser_dialogue.test.ts',
  'tests/pacing_trim.test.ts',
];

console.log('============================================================');
console.log(' [TEST RUNNER] Running HermiEditor TypeScript Test Suites');
console.log('============================================================\n');

let failed = 0;

for (const suite of testSuites) {
  const fullPath = path.resolve(REPO_ROOT, suite);
  console.log(`>>> RUNNING: ${suite}`);
  const startTime = Date.now();
  try {
    execFileSync('npx', ['tsx', fullPath], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });
    const dur = ((Date.now() - startTime) / 1000).toFixed(2);
    console.log(`<<< PASSED: ${suite} (${dur}s)\n`);
  } catch (err: any) {
    const dur = ((Date.now() - startTime) / 1000).toFixed(2);
    console.error(`<<< FAILED: ${suite} (${dur}s)\n`);
    failed++;
  }
}

for (const suite of nodeTestSuites) {
  const fullPath = path.resolve(REPO_ROOT, suite);
  if (!fs.existsSync(fullPath)) {
    console.log(`>>> SKIPPED: ${suite} (file does not exist yet)\n`);
    continue;
  }
  console.log(`>>> RUNNING (node:test): ${suite}`);
  const startTime = Date.now();
  try {
    execFileSync('npx', ['tsx', '--test', fullPath], {
      cwd: REPO_ROOT,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });
    const dur = ((Date.now() - startTime) / 1000).toFixed(2);
    console.log(`<<< PASSED: ${suite} (${dur}s)\n`);
  } catch (err) {
    const dur = ((Date.now() - startTime) / 1000).toFixed(2);
    console.error(`<<< FAILED: ${suite} (${dur}s):`, err instanceof Error ? err.message : String(err));
    failed++;
  }
}

console.log('============================================================');
if (failed === 0) {
  console.log(' [TEST RUNNER SUCCESS] All test suites passed cleanly!');
  console.log('============================================================');
  process.exit(0);
} else {
  console.error(` [TEST RUNNER FAILURE] ${failed} test suite(s) failed!`);
  console.log('============================================================');
  process.exit(1);
}
