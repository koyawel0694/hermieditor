import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  computeSpeechTrim,
  computeReactionTrim,
  extractShotClipSpeech,
  computePacingReport,
  parseCropDetectLines,
  prependCropFilter,
  normalizeLanguageCode,
} from '../ts-engine/core/pacing.js';
import {
  computeSceneAudioWindows,
  buildJlMixFiltergraph,
  findNicheBgm,
} from '../ts-engine/audio/mixer.js';
import { generateSubtitles } from '../ts-engine/subtitles/captions.js';
import type { Scene } from '../ts-engine/core/pipeline.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('speech trim and reaction hold math (B2)', () => {
  it('trims 0.25s before first word to 0.35s after last word', () => {
    const s1 = computeSpeechTrim(8.01, 1.94, 4.56);
    assert.equal(s1.ss, 1.69);
    assert.equal(s1.end, 4.91);
    assert.equal(s1.dur, 3.22);

    const s2 = computeSpeechTrim(8.01, 2.9, 5.0);
    assert.equal(s2.ss, 2.65);
    assert.equal(s2.end, 5.35);
    assert.equal(s2.dur, 2.7);
  });

  it('clamps speech trim to clip boundaries [0, rawDur]', () => {
    const startClamp = computeSpeechTrim(5.0, 0.1, 1.5);
    assert.equal(startClamp.ss, 0);
    assert.equal(startClamp.end, 1.85);
    assert.equal(startClamp.dur, 1.85);

    const endClamp = computeSpeechTrim(5.0, 3.0, 4.9);
    assert.equal(endClamp.ss, 2.75);
    assert.equal(endClamp.end, 5.0);
    assert.equal(endClamp.dur, 2.25);
  });

  it('holds non-speaking reaction clips 0.8-1.5s (default 1.2s from middle)', () => {
    const def = computeReactionTrim(8.0);
    assert.equal(def.dur, 1.2);
    assert.equal(def.ss, 3.4);

    const clampedMin = computeReactionTrim(8.0, 0.2);
    assert.equal(clampedMin.dur, 0.8);
    assert.equal(clampedMin.ss, 3.6);

    const clampedMax = computeReactionTrim(8.0, 3.0);
    assert.equal(clampedMax.dur, 1.5);
    assert.equal(clampedMax.ss, 3.25);

    const shortClip = computeReactionTrim(0.5);
    assert.equal(shortClip.dur, 0.5);
    assert.equal(shortClip.ss, 0);

    const explicit = computeReactionTrim(8.0, 1.4, 1.0);
    assert.equal(explicit.dur, 1.4);
    assert.equal(explicit.ss, 1.0);
  });

  it('extracts clip-local speech from both inbox shots and auto-transcript shots', () => {
    const inboxStyle = {
      shots: [
        { shot: 1, text: 'Hello', inShotStart: 1.94, inShotEnd: 4.56, start: 1.94, end: 4.56 },
        { shot: 2, text: 'World', inShotStart: 2.9, inShotEnd: 5.0, start: 10.91, end: 13.01 },
      ],
      words: [
        { text: 'Hello', start: 1.94, end: 4.56 },
        { text: 'World', start: 10.91, end: 13.01 },
      ],
    };
    const shot2 = extractShotClipSpeech(inboxStyle, 2, 1, 8.01, 8.01);
    assert.equal(shot2.hasSpeech, true);
    assert.equal(shot2.firstWordStart, 2.9);
    assert.equal(shot2.lastWordEnd, 5.0);

    const autoStyle = {
      shots: [
        {
          shot: 1,
          text: 'Line one',
          inShotStart: 1.2,
          inShotEnd: 3.1,
          start: 1.2,
          end: 3.1,
          words: [
            { text: 'Line', start: 1.2, end: 1.8 },
            { text: 'one', start: 2.4, end: 3.1 },
          ],
        },
      ],
    };
    const shot1 = extractShotClipSpeech(autoStyle, 1, 0, 0, 8.0);
    assert.equal(shot1.words.length, 2);
    assert.equal(shot1.firstWordStart, 1.2);
    assert.equal(shot1.lastWordEnd, 3.1);
  });
});

describe('pacing report and 60% gate (B4)', () => {
  const transcript = {
    shots: [
      { shot: 1, text: 'Ikaw na naman, sige isang bulaklak lang.', inShotStart: 1.94, inShotEnd: 4.56, start: 1.94, end: 4.56 },
      { shot: 2, text: 'Hindi ako pumunta dito para sa bulaklak.', inShotStart: 2.9, inShotEnd: 5.0, start: 10.91, end: 13.01 },
    ],
    words: [
      { text: 'Ikaw', start: 1.94, end: 2.58 },
      { text: 'na', start: 2.58, end: 2.7 },
      { text: 'naman,', start: 2.7, end: 3.06 },
      { text: 'sige', start: 3.54, end: 3.68 },
      { text: 'isang', start: 3.68, end: 3.92 },
      { text: 'bulaklak', start: 3.92, end: 4.42 },
      { text: 'lang.', start: 4.42, end: 4.56 },
      { text: 'Hindi', start: 10.91, end: 11.45 },
      { text: 'ako', start: 11.45, end: 11.57 },
      { text: 'pumunta', start: 11.57, end: 11.91 },
      { text: 'dito', start: 11.91, end: 12.21 },
      { text: 'para', start: 12.21, end: 12.43 },
      { text: 'sa', start: 12.43, end: 12.59 },
      { text: 'bulaklak.', start: 12.59, end: 13.01 },
    ],
  };

  it('fails gate when untrimmed cut speech share < 60% unless allowSlow is set', () => {
    const slowScenes: Scene[] = [
      { src: 's1.mp4', ss: 0, dur: 8.01, shot: 1, hasSpeech: true },
      { src: 's2.mp4', ss: 0, dur: 8.01, shot: 2, hasSpeech: true },
    ];
    const report = computePacingReport(slowScenes, transcript, false, [8.01, 8.01]);
    assert.equal(report.shotCount, 2);
    assert.equal(report.averageShotLengthSec, 8.01);
    assert.ok(report.speechShare < 0.6);
    assert.ok(report.longestSilenceGapSec > 6.0);
    assert.equal(report.meetsTarget, false);
    assert.equal(report.gatePassed, false);

    const allowed = computePacingReport(slowScenes, transcript, true, [8.01, 8.01]);
    assert.equal(allowed.gatePassed, true);
    assert.equal(allowed.meetsTarget, false);
  });

  it('passes gate when speech-trimmed cut achieves >= 60% and <= 1.0s gap', () => {
    const trimmedScenes: Scene[] = [
      { src: 's1.mp4', ss: 1.69, dur: 3.22, trimmed: true, shot: 1, hasSpeech: true },
      { src: 's2.mp4', ss: 2.65, dur: 2.7, trimmed: true, shot: 2, hasSpeech: true },
    ];
    const report = computePacingReport(trimmedScenes, transcript, false, [8.01, 8.01]);
    assert.equal(report.shotCount, 2);
    assert.equal(report.totalDurationSec, 5.92);
    assert.equal(report.averageShotLengthSec, 2.96);
    assert.ok(report.speechShare >= 0.75, `expected >= 0.75, got ${report.speechShare}`);
    assert.ok(report.longestSilenceGapSec <= 0.65, `expected <= 0.65, got ${report.longestSilenceGapSec}`);
    assert.equal(report.gatePassed, true);
  });

  it('skips gate with a note for music-only projects', () => {
    const silentScenes: Scene[] = [
      { src: 'r1.mp4', ss: 3.4, dur: 1.2, trimmed: true, shot: 1, hasSpeech: false },
      { src: 'r2.mp4', ss: 3.4, dur: 1.2, trimmed: true, shot: 2, hasSpeech: false },
    ];
    const report = computePacingReport(silentScenes, null, false, [8, 8]);
    assert.equal(report.musicOnly, true);
    assert.equal(report.gatePassed, true);
    assert.match(report.note || '', /music-only/i);
  });
});

describe('caption sync, J/L cuts, letterbox, and niche BGM (B1-B6)', () => {
  it('keeps static ASS captions in sync with trimmed scene ss offsets', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hermi-trim-cap-'));
    try {
      const assPath = path.join(tmp, 'out.ass');
      const srtPath = path.join(tmp, 'out.srt');
      generateSubtitles(
        {
          shots: [
            { shot: 1, text: 'Line one', inShotStart: 1.94, inShotEnd: 4.56, start: 1.94, end: 4.56 },
            { shot: 2, text: 'Line two', inShotStart: 2.9, inShotEnd: 5.0, start: 10.91, end: 13.01 },
          ],
        },
        assPath,
        srtPath,
        {
          archetype: 'mini-drama',
          scenes: [
            { dur: 3.22, ss: 1.69, shot: 1 },
            { dur: 2.7, ss: 2.65, shot: 2 },
          ],
        }
      );
      const ass = fs.readFileSync(assPath, 'utf-8');
      assert.match(ass, /Dialogue: 0,0:00:00\.25,0:00:02\.87,.*Line one/);
      assert.match(ass, /Dialogue: 0,0:00:03\.47,0:00:05\.57,.*Line two/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('builds 0.2s J/L cut windows and amix normalize=0 filtergraph', () => {
    const { windows, totalDuration } = computeSceneAudioWindows(
      [
        { src: 's1.mp4', ss: 1.69, dur: 3.22, hasSpeech: true },
        { src: 's2.mp4', ss: 2.65, dur: 2.7, hasSpeech: true },
      ],
      [8.01, 8.01],
      [true, true]
    );
    assert.equal(totalDuration, 5.92);
    assert.equal(windows[1].jLeadSec, 0.2);
    assert.equal(windows[1].timelineStart, 3.02);
    assert.equal(windows[1].extractStart, 2.45);
    assert.equal(windows[1].extractDur, 2.9);

    const fg = buildJlMixFiltergraph(windows);
    assert.ok(fg.includes('afade=t=out:st=3.020:d=0.200'));
    assert.ok(fg.includes('afade=t=in:st=0:d=0.200,adelay=3020|3020'));
    assert.ok(fg.includes('amix=inputs=2:duration=longest:dropout_transition=0:normalize=0[out]'));
  });

  it('selects largest black-bar area from cropdetect samples and skips barless clips', () => {
    const shrinkingBarsStderr = [
      '[Parsed_cropdetect_1 @ 0x1] w:720 h:960 x:0 y:160 pts:1 t:0.5 crop=720:960:0:160',
      '[Parsed_cropdetect_1 @ 0x1] w:720 h:1120 x:0 y:80 pts:4 t:2.0 crop=720:1120:0:80',
      '[Parsed_cropdetect_1 @ 0x1] w:720 h:1280 x:0 y:0 pts:8 t:4.0 crop=720:1280:0:0',
      '[Parsed_cropdetect_1 @ 0x1] w:16 h:16 x:0 y:0 pts:9 t:4.5 crop=16:16:0:0',
    ].join('\n');
    const box = parseCropDetectLines(shrinkingBarsStderr, 720, 1280);
    assert.ok(box);
    assert.equal(box!.filter, 'crop=720:960:0:160');
    assert.equal(
      prependCropFilter('scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920', box!.filter),
      'crop=720:960:0:160,scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920'
    );

    const noBars = parseCropDetectLines('crop=720:1280:0:0', 720, 1280);
    assert.equal(noBars, null);
  });

  it('resolves per-niche BGM from my-sounds/ and returns null on unknown niche', () => {
    for (const niche of ['us_thriller', 'ph_kababalaghan', 'ph_teleserye']) {
      const track = findNicheBgm(niche, REPO_ROOT);
      assert.ok(track && fs.existsSync(track.path), `expected BGM for ${niche}`);
    }
    assert.equal(findNicheBgm('unknown_niche_xyz', REPO_ROOT), null);
    assert.equal(normalizeLanguageCode('Tagalog'), 'tl');
    assert.equal(normalizeLanguageCode('English'), 'en');
    assert.equal(normalizeLanguageCode('unknown'), null);
  });
});
