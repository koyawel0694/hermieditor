/**
 * HermiEditor Central TypeScript Test Runner
 * Runs all unit & integration test suites.
 */

import { execFileSync } from 'node:child_process';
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
