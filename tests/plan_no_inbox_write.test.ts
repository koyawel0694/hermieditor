import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import { syncScriptToDirectorPlan } from '../ts-engine/core/script-parser.js';

const SCRIPT = [
  'PROJECT: Test Episode',
  'GENRE: mini-drama',
  '='.repeat(60),
  'SHOT 01: KITCHEN_HOOK',
  'Duration: 8s',
  'Lira says in Tagalog, sharply: Pangatlong beses ka nang late.',
  '='.repeat(60),
  'SHOT 02: DOOR_EXIT',
  'Duration: 6s',
  'Silent macro of a door closing.',
  '',
].join('\n');

function listTree(dir: string): string[] {
  return fs.readdirSync(dir).sort();
}

describe('script sync honours CONTRACT section 6 (no writes into inbox)', () => {
  it('writes the generated plan and transcript into outDir, not the inbox', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermieditor-plan-test-'));
    try {
      const inbox = path.join(root, 'inbox', 'test_ep');
      const outDir = path.join(root, '.tmp', 'test_ep-run', 'plan');
      fs.mkdirSync(inbox, { recursive: true });
      fs.writeFileSync(path.join(inbox, '03_WAVE3_FULL_VIDEO_BATCH.txt'), SCRIPT, 'utf-8');
      // Tiny real clips: the sync probes each clip's duration.
      for (const name of ['SHOT_01_KITCHEN_HOOK_720p.mp4', 'SHOT_02_DOOR_EXIT_720p.mp4']) {
        execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=black:s=72x128:d=1',
          '-c:v', 'libx264', '-pix_fmt', 'yuv420p', path.join(inbox, name)]);
      }
      const before = listTree(inbox);

      const res = syncScriptToDirectorPlan(inbox, 'test_ep', null, outDir);

      assert.ok(res, 'sync should find the stage 3 script');
      assert.deepEqual(listTree(inbox), before, 'inbox must not change');
      assert.equal(path.dirname(res!.planPath), outDir);
      assert.ok(fs.existsSync(path.join(outDir, 'auto_director_plan.json')));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
