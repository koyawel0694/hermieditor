/**
 * Unit & Integration Test for ts-engine/motion/renderer.ts
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  renderMotionCard,
  renderTitleCard,
  renderStatCard,
  renderInfoCard
} from '../ts-engine/motion/renderer.js';

async function runTests() {
  console.log('=== TEST SUITE: TS MOTION CARD RENDERER ===');

  const outboxDir = path.join(process.cwd(), 'outbox');
  if (!fs.existsSync(outboxDir)) fs.mkdirSync(outboxDir, { recursive: true });

  // Test 1: Procedural Title Card generation
  console.log('\n[Test 1] Generating Procedural Title Card (ASS)...');
  const titleAssPath = path.join(outboxDir, 'test_title_card.ass');
  const titleResult = await renderTitleCard({
    title: 'THE DISCOVERY OF THE RIFT',
    subtitle: 'Chapter 2: Servitude or Peer Equality',
    badge: 'SCENE 01',
    category: 'MINI-DRAMA',
    position: 'lower-third',
    duration: 3.0,
    animation: 'slide-up',
    assFilePath: titleAssPath
  });

  console.log(`  Title Card ASS: ${titleResult.assPath}`);
  if (!fs.existsSync(titleAssPath)) throw new Error('Test 1 failed: Title ASS not generated');
  const titleAss = fs.readFileSync(titleAssPath, 'utf-8');
  if (!titleAss.includes('THE DISCOVERY OF THE RIFT') || !titleAss.includes('\\move(')) {
    throw new Error('Test 1 failed: ASS content missing title text or animation movement');
  }
  console.log('  PASS: Test 1 (Title Card ASS)');

  // Test 2: Procedural Stat Card with Alpha-Channel Video Export (.mov with qtrle for instant alpha)
  console.log('\n[Test 2] Generating Stat Card with Alpha-Channel Video...');
  const statAssPath = path.join(outboxDir, 'test_stat_card.ass');
  const statAlphaPath = path.join(outboxDir, 'test_stat_card_alpha.mov');

  const statResult = await renderStatCard({
    value: '+142%',
    label: 'AFFINITY SURGE',
    sublabel: 'Soul pact stabilization',
    badge: '▲ CRITICAL PEAK',
    position: 'top-right',
    duration: 1.5,
    animation: 'slide-down',
    assFilePath: statAssPath,
    alphaVideoPath: statAlphaPath
  });

  console.log(`  Stat Alpha Video: ${statResult.alphaVideoPath}`);
  if (!fs.existsSync(statAlphaPath)) throw new Error('Test 2 failed: Alpha video file not found');
  const statStat = fs.statSync(statAlphaPath);
  console.log(`  Alpha Video Size: ${statStat.size} bytes`);
  if (statStat.size <= 0) throw new Error('Test 2 failed: Alpha video file is empty');
  console.log('  PASS: Test 2 (Stat Card with Alpha Channel)');

  // Test 3: Direct Video Overlay onto test clip
  console.log('\n[Test 3] Testing Direct Video Overlay onto video clip...');
  const sampleClip = path.join(
    process.cwd(),
    'inbox',
    'story',
    'SHOT_01_ERICKHALLWAY_THEHOODIEOFFERING_720p.mp4'
  );
  const overlaidVideoPath = path.join(outboxDir, 'test_shot01_overlaid.mp4');

  if (fs.existsSync(sampleClip)) {
    const overlayResult = await renderInfoCard({
      title: 'ERICK & PEARL',
      body: 'Offering warmth in a drafty corridor',
      badge: 'CHARACTER FOCUS',
      position: 'top-left',
      startTime: 0.5,
      duration: 2.0,
      animation: 'slide-left',
      inputVideoPath: sampleClip,
      outputVideoPath: overlaidVideoPath
    });

    console.log(`  Overlaid Video Output: ${overlayResult.outputVideoPath}`);
    if (!fs.existsSync(overlaidVideoPath)) throw new Error('Test 3 failed: Overlaid video file not found');
    const overlayStat = fs.statSync(overlaidVideoPath);
    console.log(`  Overlaid Video Size: ${overlayStat.size} bytes`);
    if (overlayStat.size <= 0) throw new Error('Test 3 failed: Overlaid video is empty');
    console.log('  PASS: Test 3 (Direct Video Overlay)');
  } else {
    console.log('  [Test 3] Skipped: sample clip not found');
  }

  // Cleanup test artifacts
  if (fs.existsSync(titleAssPath)) fs.unlinkSync(titleAssPath);
  if (fs.existsSync(statAssPath)) fs.unlinkSync(statAssPath);
  if (fs.existsSync(statAlphaPath)) fs.unlinkSync(statAlphaPath);
  if (fs.existsSync(overlaidVideoPath)) fs.unlinkSync(overlaidVideoPath);

  console.log('\n=== ALL MOTION RENDERER TESTS PASSED ===\n');
}

runTests().catch(err => {
  console.error('Motion Renderer Test Failed:', err);
  process.exit(1);
});
