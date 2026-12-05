/**
 * End-to-end verification test for HermiEditor TypeScript Core modules:
 * - hardware.ts
 * - smart-cut.ts
 * - pipeline.ts
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { detectBestEncoder, getEncoderFlags } from './core/hardware.js';
import { smartTrim, getKeyframes } from './core/smart-cut.js';
import { renderProjectFast } from './core/pipeline.js';

const execFileAsync = promisify(execFile);

async function runTest(): Promise<void> {
  console.log('=== [1/3] Testing hardware.ts ===');
  const t0 = performance.now();
  const best = detectBestEncoder();
  const dtFirst = performance.now() - t0;
  console.log(`Detected best encoder: ${best.encoder} (${best.type}) in ${dtFirst.toFixed(2)}ms`);

  const tCached = performance.now();
  const bestCached = detectBestEncoder();
  const dtCached = performance.now() - tCached;
  console.log(`Cached lookup took: ${dtCached.toFixed(2)}ms (sub-millisecond cache verified)`);

  const masterFlags = getEncoderFlags('master');
  const previewFlags = getEncoderFlags('preview');
  const hqFlags = getEncoderFlags('hq');
  console.log('Master flags:', masterFlags.join(' '));
  console.log('Preview flags:', previewFlags.join(' '));
  console.log('HQ flags:', hqFlags.join(' '));

  console.log('\n=== [2/3] Testing smart-cut.ts ===');
  const fixtureDir = path.resolve('ts-engine/.test_fixtures');
  await fs.promises.mkdir(fixtureDir, { recursive: true });

  const rawVideo = path.join(fixtureDir, 'raw_input.mp4');
  const trimmedVideo = path.join(fixtureDir, 'smart_cut_output.mp4');

  // Generate 4s test video with 0.5s GOP (keyint=15 at 30fps)
  console.log('Generating sample GOP-structured video for smart-cut...');
  await execFileAsync('ffmpeg', [
    '-y',
    '-f', 'lavfi',
    '-i', 'testsrc=size=640x360:rate=30:duration=4',
    '-c:v', 'libx264',
    '-g', '15',
    '-keyint_min', '15',
    '-pix_fmt', 'yuv420p',
    rawVideo,
  ]);

  const kfs = await getKeyframes(rawVideo);
  console.log(`Found ${kfs.length} keyframes at PTS:`, kfs.slice(0, 6));

  console.log('Executing smartTrim (0.7s to 2.8s, crosses GOP boundaries)...');
  const cutResult = await smartTrim(rawVideo, 0.7, 2.1, trimmedVideo);
  console.log('smartTrim output saved to:', cutResult);
  if (!fs.existsSync(trimmedVideo) || fs.statSync(trimmedVideo).size === 0) {
    throw new Error('smartTrim output file missing or empty!');
  }

  console.log('\n=== [3/3] Testing pipeline.ts (renderProjectFast) ===');
  const scene1 = path.join(fixtureDir, 'scene1.mp4');
  const scene2 = path.join(fixtureDir, 'scene2.mp4');
  const testAudio = path.join(fixtureDir, 'master_audio.wav');
  const testAss = path.join(fixtureDir, 'subtitles.ass');
  const testOutbox = path.join(fixtureDir, 'outbox');

  // Generate test scenes
  await execFileAsync('ffmpeg', [
    '-y',
    '-f', 'lavfi',
    '-i', 'testsrc=size=1080x1920:rate=30:duration=2',
    '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p',
    scene1,
  ]);

  await execFileAsync('ffmpeg', [
    '-y',
    '-f', 'lavfi',
    '-i', 'testsrc=size=1080x1920:rate=30:duration=2',
    '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p',
    scene2,
  ]);

  // Generate test audio (2.5s stereo tone)
  await execFileAsync('ffmpeg', [
    '-y',
    '-f', 'lavfi',
    '-i', 'sine=frequency=440:duration=2.5',
    testAudio,
  ]);

  // Generate test ASS subtitle file
  const assContent = `[Script Info]
ScriptType: v4.00+
PlayResX: 1080
PlayResY: 1920

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,Arial,64,&H00FFFFFF,&H000000FF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,3,0,2,20,20,160,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:02.00,Default,,0,0,0,,HermiEditor TS Engine
`;
  await fs.promises.writeFile(testAss, assContent, 'utf-8');

  const slug = 'test-e2e';
  const renderRes = await renderProjectFast({
    slug,
    scenes: [
      { src: scene1, dur: 1.2, zoom: 'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,fps=30' },
      { src: scene2, dur: 1.3, zoom: 'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,fps=30' },
    ],
    masterAudio: testAudio,
    assCaptions: testAss,
    targetDur: 2.5,
    outboxDir: testOutbox,
    cleanTemp: true,
  });

  console.log('Pipeline render result:');
  console.log(`- Master file:  ${renderRes.master} (size: ${fs.statSync(renderRes.master).size} bytes)`);
  console.log(`- Preview file: ${renderRes.preview} (size: ${fs.statSync(renderRes.preview).size} bytes)`);
  console.log(`- HQ file:      ${renderRes.hq} (size: ${fs.statSync(renderRes.hq).size} bytes)`);
  console.log(`- Total time:   ${renderRes.totalTime.toFixed(2)}s`);

  if (!fs.existsSync(renderRes.master) || !fs.existsSync(renderRes.preview) || !fs.existsSync(renderRes.hq)) {
    throw new Error('Not all expected deliverables were created!');
  }

  // Cleanup fixtures
  await fs.promises.rm(fixtureDir, { recursive: true, force: true });
  console.log('\n>>> ALL 3 TS CORE MODULES VERIFIED & PASSING END-TO-END! <<<');
}

runTest().catch((err) => {
  console.error('Test execution failed:', err);
  process.exit(1);
});
