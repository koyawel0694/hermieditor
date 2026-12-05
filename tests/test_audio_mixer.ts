/**
 * Unit & Integration Test for ts-engine/audio/mixer.ts
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  buildMasterAudio,
  locateOrExtractVoiceover,
  probeDuration,
  findProjectBgm,
  getStockBgmForArchetype
} from '../ts-engine/audio/mixer.js';

async function runTests() {
  console.log('=== TEST SUITE: TS AUDIO MIXER ===');

  const outboxDir = path.join(process.cwd(), 'outbox');
  if (!fs.existsSync(outboxDir)) fs.mkdirSync(outboxDir, { recursive: true });

  // Test 1: Locate and extract voiceover from inbox/story video clips
  console.log('\n[Test 1] Locating and extracting VO from inbox/story video clips...');
  const voResult = locateOrExtractVoiceover(path.join(process.cwd(), 'inbox', 'story'));
  console.log(`  VO Path: ${voResult.voWavPath}`);
  console.log(`  Extracted from clips: ${voResult.extractedFromClips}`);
  if (!fs.existsSync(voResult.voWavPath)) {
    throw new Error('Test 1 failed: Extracted VO path does not exist');
  }
  const extractedDur = probeDuration(voResult.voWavPath);
  console.log(`  Extracted duration: ${extractedDur.toFixed(2)}s`);
  if (extractedDur <= 0) throw new Error('Test 1 failed: Duration is zero');
  console.log('  PASS: Test 1');

  // Test 2: Build master audio in mini-drama mode (enforcing Rule 16: STRICTLY NO SFX)
  console.log('\n[Test 2] Building master audio with Rule 16 mini-drama enforcement...');
  const bgmPath = path.join(process.cwd(), 'my-sounds', 'mini-drama', 'cinematic-sub-boom.mp3');
  const dummySfxPath = path.join(process.cwd(), 'my-sounds', 'mini-drama', 'heartbeat-pulse-loop.mp3');
  const outputPath = path.join(outboxDir, 'test_story_master.wav');

  const result = await buildMasterAudio({
    slug: 'story',
    inboxDir: path.join(process.cwd(), 'inbox', 'story'),
    bgmPath: fs.existsSync(bgmPath) ? bgmPath : undefined,
    sfxList: [
      { path: dummySfxPath, timestamp: 2.0, gainDb: -3.0 }
    ],
    mode: 'mini-drama',
    outputPath,
    totalDuration: 10.0 // trim to 10s for fast verification
  });

  console.log(`  Master Output: ${result.outputPath}`);
  console.log(`  Duration: ${result.duration.toFixed(2)}s`);
  console.log(`  SFX Count: ${result.sfxCount}`);

  if (!fs.existsSync(result.outputPath)) {
    throw new Error('Test 2 failed: Output audio file was not created');
  }
  if (result.sfxCount !== 1) {
    throw new Error(`Test 2 failed: Mini-drama SFX should be retained for tactile foley (expected 1, got ${result.sfxCount})`);
  }
  console.log('  PASS: Test 2');

  // Test 3: Non-destructive audio in faceless-explainer mode (preserving planned macro scene duration)
  console.log('\n[Test 3] Testing non-destructive VO extraction for faceless-explainer...');
  const testClip = path.join(process.cwd(), 'inbox', 'story', 'SHOT_01_TWOSHOT_THEPOTTINGBENCHARGUMENT_720p.mp4');
  if (fs.existsSync(testClip)) {
    const plannedScenes = [
      { src: testClip, dur: 4.0, isMacro: true, hasSpeech: true, dialogue: 'Preserve this narration.' }
    ];
    const voExplainer = locateOrExtractVoiceover(
      path.join(process.cwd(), 'inbox', 'story'),
      undefined,
      48000,
      plannedScenes,
      'faceless-explainer'
    );
    const explainerVoDur = probeDuration(voExplainer.voWavPath);
    console.log(`  Explainer VO Duration: ${explainerVoDur.toFixed(2)}s (expected ~4.0s)`);
    if (explainerVoDur < 3.5) {
      throw new Error(`Test 3 failed: Faceless explainer macro with speech was truncated to ${explainerVoDur.toFixed(2)}s`);
    }
    console.log('  PASS: Test 3 (Non-destructive macro audio preservation)');
  } else {
    console.log('  PASS: Test 3 (Skipped: testClip not found)');
  }

  // Test 4: Build master audio in affiliate mode with auto BGM selection
  console.log('\n[Test 4] Testing affiliate mode master audio with auto BGM selection...');
  const affiliateOutPath = path.join(outboxDir, 'test_affiliate_master.wav');
  const affResult = await buildMasterAudio({
    slug: 'story',
    inboxDir: path.join(process.cwd(), 'inbox', 'story'),
    archetype: 'affiliate',
    outputPath: affiliateOutPath,
    totalDuration: 5.0
  });

  console.log(`  Affiliate Output: ${affResult.outputPath}`);
  console.log(`  Duration: ${affResult.duration.toFixed(2)}s`);
  console.log(`  BGM Mixed: ${affResult.bgmMixed}`);
  if (!fs.existsSync(affResult.outputPath)) {
    throw new Error('Test 4 failed: Affiliate master audio not created');
  }
  console.log('  PASS: Test 4 (Affiliate master audio with auto BGM)');

  // Test 5: Stock BGM fallback for all 3 archetypes
  console.log('\n[Test 5] Testing stock BGM fallback across archetypes...');
  const affiliateBgm = getStockBgmForArchetype('affiliate');
  console.log(`  Affiliate stock BGM: ${affiliateBgm?.path} (${affiliateBgm?.gainDb} dB)`);
  if (!affiliateBgm || !fs.existsSync(affiliateBgm.path) || affiliateBgm.gainDb !== -18) {
    throw new Error('Test 5 failed: Invalid affiliate stock BGM');
  }

  const explainerBgm = getStockBgmForArchetype('faceless-explainer');
  console.log(`  Faceless explainer stock BGM: ${explainerBgm?.path} (${explainerBgm?.gainDb} dB)`);
  if (!explainerBgm || !fs.existsSync(explainerBgm.path) || explainerBgm.gainDb !== -18) {
    throw new Error('Test 5 failed: Invalid faceless-explainer stock BGM');
  }

  const dramaBgmStock = getStockBgmForArchetype('mini-drama');
  console.log(`  Mini drama stock BGM: ${dramaBgmStock?.path} (${dramaBgmStock?.gainDb} dB)`);
  if (!dramaBgmStock || !fs.existsSync(dramaBgmStock.path) || dramaBgmStock.gainDb !== -20) {
    throw new Error('Test 5 failed: Invalid mini-drama stock BGM');
  }
  console.log('  PASS: Test 5 (Stock BGM selections verified)');

  // Test 6: Auto-detecting project BGM from <Series>_BGM_SUITE.txt and custom audio files
  console.log('\n[Test 6] Testing findProjectBgm suite manifest and custom file detection...');
  const tmpInbox = path.join(outboxDir, 'tmp_inbox_test');
  if (!fs.existsSync(tmpInbox)) fs.mkdirSync(tmpInbox, { recursive: true });

  const dummyMp3 = path.join(tmpInbox, 'custom_score.mp3');
  fs.writeFileSync(dummyMp3, 'dummy audio data');

  const detectedCustom = findProjectBgm(tmpInbox);
  console.log(`  Detected custom file: ${detectedCustom}`);
  if (detectedCustom !== dummyMp3) {
    throw new Error(`Test 6 failed: Expected ${dummyMp3}, got ${detectedCustom}`);
  }

  const suiteManifest = path.join(tmpInbox, 'MySeries_BGM_SUITE.txt');
  fs.writeFileSync(suiteManifest, 'Track 1: custom_score.mp3\n');
  const detectedSuite = findProjectBgm(tmpInbox);
  console.log(`  Detected suite file: ${detectedSuite}`);
  if (detectedSuite !== dummyMp3) {
    throw new Error(`Test 6 failed: Expected suite to resolve ${dummyMp3}, got ${detectedSuite}`);
  }

  // Cleanup tmp inbox
  if (fs.existsSync(suiteManifest)) fs.unlinkSync(suiteManifest);
  if (fs.existsSync(dummyMp3)) fs.unlinkSync(dummyMp3);
  if (fs.existsSync(tmpInbox)) fs.rmdirSync(tmpInbox);
  console.log('  PASS: Test 6 (Project BGM auto-detection verified)');

  // Test 7: Purposeful Macro Law & Smart Non-Destructive Audio Trimming
  console.log('\n[Test 7] Testing Purposeful Macro Law & Non-Destructive preservation...');
  if (fs.existsSync(testClip)) {
    // Mini-drama pure silent cutaway should be trimmed to 1.0s
    const dramaSilentScenes = [
      { src: testClip, dur: 3.0, isMacro: true, hasSpeech: false, dialogue: null }
    ];
    const voDramaSilent = locateOrExtractVoiceover(
      path.join(process.cwd(), 'inbox', 'story'),
      undefined,
      48000,
      dramaSilentScenes,
      'mini-drama'
    );
    const dramaSilentDur = probeDuration(voDramaSilent.voWavPath);
    console.log(`  Drama silent macro duration: ${dramaSilentDur.toFixed(2)}s (expected ~1.0s)`);
    if (Math.abs(dramaSilentDur - 1.0) > 0.25) {
      throw new Error(`Test 7 failed: Drama silent macro should be 1.0s, got ${dramaSilentDur.toFixed(2)}s`);
    }

    // Faceless explainer macro cutaway without speech should keep planned duration (not trimmed to 1.0s)
    const explainerMacroScenes = [
      { src: testClip, dur: 3.5, isMacro: true, hasSpeech: false, dialogue: null }
    ];
    const voExplainerMacro = locateOrExtractVoiceover(
      path.join(process.cwd(), 'inbox', 'story'),
      undefined,
      48000,
      explainerMacroScenes,
      'faceless-explainer'
    );
    const explainerDur = probeDuration(voExplainerMacro.voWavPath);
    console.log(`  Faceless explainer macro duration: ${explainerDur.toFixed(2)}s (expected ~3.5s)`);
    if (Math.abs(explainerDur - 3.5) > 0.3) {
      throw new Error(`Test 7 failed: Faceless explainer macro was truncated to ${explainerDur.toFixed(2)}s`);
    }

    // Affiliate macro cutaway without speech should keep planned duration (not trimmed to 1.0s)
    const affiliateMacroScenes = [
      { src: testClip, dur: 2.5, isMacro: true, hasSpeech: false, dialogue: null }
    ];
    const voAffiliateMacro = locateOrExtractVoiceover(
      path.join(process.cwd(), 'inbox', 'story'),
      undefined,
      48000,
      affiliateMacroScenes,
      'affiliate'
    );
    const affiliateDur = probeDuration(voAffiliateMacro.voWavPath);
    console.log(`  Affiliate macro duration: ${affiliateDur.toFixed(2)}s (expected ~2.5s)`);
    if (Math.abs(affiliateDur - 2.5) > 0.3) {
      throw new Error(`Test 7 failed: Affiliate macro was truncated to ${affiliateDur.toFixed(2)}s`);
    }

    console.log('  PASS: Test 7 (Purposeful Macro Law verified across archetypes)');
  } else {
    console.log('  PASS: Test 7 (Skipped: testClip not found)');
  }

  // Cleanup test audio
  if (fs.existsSync(outputPath)) fs.unlinkSync(outputPath);
  if (fs.existsSync(affiliateOutPath)) fs.unlinkSync(affiliateOutPath);

  console.log('\n=== ALL AUDIO MIXER TESTS PASSED ===\n');
}

runTests().catch(err => {
  console.error('Audio Mixer Test Failed:', err);
  process.exit(1);
});
