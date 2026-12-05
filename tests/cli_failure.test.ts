/**
 * CLI reliability tests (PLAN fix 8):
 *  - a failed ffmpeg call stops the render with the ffmpeg error and removes the run temp folder
 *  - a broken input stops the render with the ffprobe error and removes the run temp folder
 *  - bad numeric / enum CLI args are rejected before any work starts
 *  - --dry-run writes nothing
 *
 * Every run uses a temp inbox, a temp outbox and STUDIO_EDITOR_DIR pointing at a temp folder,
 * so the real outbox/ and .tmp/ are never touched.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(REPO_ROOT, 'ts-engine', 'cli.ts');

let root = '';
let editorDir = '';
let outbox = '';

function runCli(args: string[]) {
  const res = spawnSync(process.execPath, ['--import', 'tsx', CLI, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf-8',
    env: { ...process.env, STUDIO_EDITOR_DIR: editorDir },
    timeout: 180_000,
  });
  return { code: res.status, out: `${res.stdout}\n${res.stderr}` };
}

function makeClip(file: string): void {
  execFileSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=30:duration=2',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', file,
  ]);
}

function listTree(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { recursive: true }) as string[];
}

describe('cli reliability', () => {
  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'hermieditor-cli-test-'));
    editorDir = path.join(root, 'editor');
    outbox = path.join(root, 'outbox');
    fs.mkdirSync(editorDir, { recursive: true });
  });

  after(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  it('stops on an ffmpeg failure, prints the ffmpeg error and removes the temp folder', () => {
    const inbox = path.join(root, 'bad_filter');
    fs.mkdirSync(inbox, { recursive: true });
    const clip = path.join(inbox, 'SHOT_01.mp4');
    makeClip(clip);
    fs.writeFileSync(path.join(inbox, 'auto_director_plan.json'), JSON.stringify({
      project_title: 'Bad Filter',
      scenes: [{ src: clip, dur: 2, zoom: 'this_filter_does_not_exist=1', dialogue: 'hello' }],
    }));

    const { code, out } = runCli(['--project', inbox, '--outbox', outbox]);
    assert.notEqual(code, 0, out);
    assert.match(out, /ffmpeg failed/i, out);
    assert.match(out, /this_filter_does_not_exist/, out);
    assert.deepEqual(listTree(path.join(editorDir, '.tmp')), [], 'run temp folder must be removed');
    assert.equal(fs.existsSync(path.join(outbox, 'bad_filter', 'bad_filter-final.mp4')), false);
  });

  it('stops on a broken clip with the ffprobe error and removes the temp folder', () => {
    const inbox = path.join(root, 'broken_clip');
    fs.mkdirSync(inbox, { recursive: true });
    fs.writeFileSync(path.join(inbox, 'SHOT_01.mp4'), 'not a video');

    const { code, out } = runCli(['--project', inbox, '--outbox', outbox]);
    assert.notEqual(code, 0, out);
    assert.match(out, /ffprobe failed/i, out);
    assert.deepEqual(listTree(path.join(editorDir, '.tmp')), []);
  });

  it('rejects bad numeric and enum arguments', () => {
    const inbox = path.join(root, 'args_case');
    fs.mkdirSync(inbox, { recursive: true });
    for (const [flag, value, pattern] of [
      ['--max-workers', 'abc', /--max-workers must be a whole number/],
      ['--max-workers', '0', /--max-workers must be a whole number/],
      ['--aspect-ratio', '4:3', /--aspect-ratio must be 9:16 or 16:9/],
      ['--slug', 'Bad Slug!', /is not valid/],
    ] as const) {
      const { code, out } = runCli(['--project', inbox, '--outbox', outbox, flag, value]);
      assert.notEqual(code, 0, `${flag} ${value}: ${out}`);
      assert.match(out, pattern, out);
    }
  });

  it('--dry-run writes nothing', () => {
    const inbox = path.join(root, 'dry_case');
    fs.mkdirSync(inbox, { recursive: true });
    makeClip(path.join(inbox, 'SHOT_01.mp4'));
    const before = listTree(inbox).sort();

    const { code, out } = runCli(['--project', inbox, '--outbox', outbox, '--dry-run', '--motion-cards']);
    assert.equal(code, 0, out);
    assert.match(out, /"status": "dry-run"/, out);
    assert.equal(fs.existsSync(path.join(outbox, 'dry_case')), false, 'no outbox folder');
    assert.deepEqual(listTree(path.join(editorDir, '.tmp')), [], 'no temp folder');
    assert.deepEqual(listTree(inbox).sort(), before, 'inbox untouched');
  });
});
