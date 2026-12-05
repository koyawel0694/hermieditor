/**
 * Unit & Integration Test for ts-engine/subtitles/captions.ts
 */

import fs from 'node:fs';
import path from 'node:path';
import { generateSubtitles } from '../ts-engine/subtitles/captions.js';

async function runTests() {
  console.log('=== TEST SUITE: TS CAPTIONS & SUBTITLES ===');

  const outboxDir = path.join(process.cwd(), 'outbox');
  if (!fs.existsSync(outboxDir)) fs.mkdirSync(outboxDir, { recursive: true });

  const transcriptPath = path.join(process.cwd(), 'inbox', 'story', 'story.json');

  // Test 1: Static Mini-Drama Subtitles (46pt Liberation Sans Bold, MarginV=280)
  console.log('\n[Test 1] Generating Static Mini-Drama Subtitles...');
  const dramaAssPath = path.join(outboxDir, 'test_drama_captions.ass');
  const dramaSrtPath = path.join(outboxDir, 'test_drama_captions.srt');

  const dramaResult = generateSubtitles(transcriptPath, dramaAssPath, dramaSrtPath, {
    mode: 'mini-drama',
    style: 'static'
  });

  console.log(`  ASS Path: ${dramaResult.assPath} (Cues: ${dramaResult.assCuesCount})`);
  console.log(`  SRT Path: ${dramaResult.srtPath} (Entries: ${dramaResult.srtEntriesCount})`);

  if (!fs.existsSync(dramaAssPath) || !fs.existsSync(dramaSrtPath)) {
    throw new Error('Test 1 failed: ASS or SRT file missing');
  }

  const assContent = fs.readFileSync(dramaAssPath, 'utf-8');
  if (!assContent.includes('46') || !assContent.includes('280') || !assContent.includes('Liberation Sans')) {
    throw new Error('Test 1 failed: ASS file missing 46pt, MarginV=280, or Liberation Sans');
  }

  const srtContent = fs.readFileSync(dramaSrtPath, 'utf-8');
  if (!srtContent.includes('-->') || (!srtContent.includes('Put these on') && !srtContent.includes('isuot mo') && !srtContent.includes('strawberry') && !srtContent.includes('Rivera'))) {
    throw new Error('Test 1 failed: SRT file content malformed');
  }
  console.log('  PASS: Test 1 (Static Drama Subtitles)');

  // Test 2: Dynamic Phrase Karaoke Subtitles for Shorts/Reels
  console.log('\n[Test 2] Generating Dynamic Phrase Karaoke Subtitles for Shorts/Reels...');
  const shortsAssPath = path.join(outboxDir, 'test_shorts_karaoke.ass');
  const shortsSrtPath = path.join(outboxDir, 'test_shorts_karaoke.srt');

  const shortsResult = generateSubtitles(transcriptPath, shortsAssPath, shortsSrtPath, {
    mode: 'shorts',
    style: 'karaoke',
    wordsPerChunk: 4
  });

  console.log(`  ASS Path: ${shortsResult.assPath} (Cues: ${shortsResult.assCuesCount})`);
  console.log(`  SRT Path: ${shortsResult.srtPath} (Entries: ${shortsResult.srtEntriesCount})`);

  if (!fs.existsSync(shortsAssPath) || !fs.existsSync(shortsSrtPath)) {
    throw new Error('Test 2 failed: Shorts ASS or SRT file missing');
  }

  const shortsAssContent = fs.readFileSync(shortsAssPath, 'utf-8');
  if (!shortsAssContent.includes('\\fscx110') || !shortsAssContent.includes('\\c&H0000D7FF&')) {
    throw new Error('Test 2 failed: Shorts ASS file missing dynamic word highlight tags');
  }
  console.log('  PASS: Test 2 (Dynamic Phrase Karaoke)');

  // Test 3: Faceless Explainer Subtitles (MarginV=260, 44pt, static lower-third)
  console.log('\n[Test 3] Generating Faceless Explainer Subtitles...');
  const explainerAssPath = path.join(outboxDir, 'test_explainer_captions.ass');
  const explainerSrtPath = path.join(outboxDir, 'test_explainer_captions.srt');

  const explainerResult = generateSubtitles(transcriptPath, explainerAssPath, explainerSrtPath, {
    archetype: 'faceless-explainer'
  });

  console.log(`  ASS Path: ${explainerResult.assPath} (Cues: ${explainerResult.assCuesCount})`);
  console.log(`  SRT Path: ${explainerResult.srtPath} (Entries: ${explainerResult.srtEntriesCount})`);

  if (!fs.existsSync(explainerAssPath) || !fs.existsSync(explainerSrtPath)) {
    throw new Error('Test 3 failed: Faceless Explainer ASS or SRT file missing');
  }

  const explainerAssContent = fs.readFileSync(explainerAssPath, 'utf-8');
  if (!explainerAssContent.includes('44') || !explainerAssContent.includes('260')) {
    throw new Error('Test 3 failed: Faceless Explainer ASS missing 44pt or MarginV=260');
  }
  console.log('  PASS: Test 3 (Faceless Explainer Subtitles)');

  // Test 4: TikTok Affiliate / E-Commerce Subtitles (MarginV=420, 56pt, yellow active accent &H0000FFFF&)
  console.log('\n[Test 4] Generating TikTok Affiliate Subtitles...');
  const affiliateAssPath = path.join(outboxDir, 'test_affiliate_captions.ass');
  const affiliateSrtPath = path.join(outboxDir, 'test_affiliate_captions.srt');

  const affiliateResult = generateSubtitles(transcriptPath, affiliateAssPath, affiliateSrtPath, {
    archetype: 'affiliate'
  });

  console.log(`  ASS Path: ${affiliateResult.assPath} (Cues: ${affiliateResult.assCuesCount})`);
  console.log(`  SRT Path: ${affiliateResult.srtPath} (Entries: ${affiliateResult.srtEntriesCount})`);

  if (!fs.existsSync(affiliateAssPath) || !fs.existsSync(affiliateSrtPath)) {
    throw new Error('Test 4 failed: Affiliate ASS or SRT file missing');
  }

  const affiliateAssContent = fs.readFileSync(affiliateAssPath, 'utf-8');
  if (!affiliateAssContent.includes('56') || !affiliateAssContent.includes('420') || !affiliateAssContent.includes('\\c&H0000FFFF&')) {
    throw new Error('Test 4 failed: Affiliate ASS missing 56pt, MarginV=420, or yellow &H0000FFFF& highlight');
  }
  console.log('  PASS: Test 4 (TikTok Affiliate Subtitles)');

  // Clean up test sidecars
  if (fs.existsSync(dramaAssPath)) fs.unlinkSync(dramaAssPath);
  if (fs.existsSync(dramaSrtPath)) fs.unlinkSync(dramaSrtPath);
  if (fs.existsSync(shortsAssPath)) fs.unlinkSync(shortsAssPath);
  if (fs.existsSync(shortsSrtPath)) fs.unlinkSync(shortsSrtPath);
  if (fs.existsSync(explainerAssPath)) fs.unlinkSync(explainerAssPath);
  if (fs.existsSync(explainerSrtPath)) fs.unlinkSync(explainerSrtPath);
  if (fs.existsSync(affiliateAssPath)) fs.unlinkSync(affiliateAssPath);
  if (fs.existsSync(affiliateSrtPath)) fs.unlinkSync(affiliateSrtPath);

  console.log('\n=== ALL CAPTIONS & SUBTITLE TESTS PASSED ===\n');
}

runTests().catch(err => {
  console.error('Captions Test Failed:', err);
  process.exit(1);
});
