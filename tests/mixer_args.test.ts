import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildConcatList,
  buildLoudnessCorrectionArgs,
  buildMacroBridgeArgs,
  buildMacroBridgeFilter,
  buildMasterMixArgs,
  buildMasterMixFiltergraph,
  buildVoMasterArgs,
  parseLoudnessSummary,
} from '../ts-engine/audio/mixer.js';
import { concatListLine } from '../ts-engine/core/ffmpeg.js';

function assertAllAmixNormalizeZero(filtergraph: string) {
  const amixMatches = filtergraph.match(/amix=[^;\]]+/g) ?? [];
  assert.ok(amixMatches.length > 0, 'expected at least one amix filter in filtergraph');
  for (const amixClause of amixMatches) {
    assert.ok(
      amixClause.includes('normalize=0'),
      `expected normalize=0 in "${amixClause}"`
    );
  }
}

test('macro bridge amix filters always include normalize=0', () => {
  const cases: Array<[boolean, boolean, number]> = [
    [true, true, 3],
    [true, false, 2],
    [false, true, 2],
  ];

  for (const [hasLcut, hasJcut, expectedInputs] of cases) {
    const filter = buildMacroBridgeFilter(hasLcut, hasJcut);
    assert.ok(filter, `expected non-null filter for lcut=${hasLcut}, jcut=${hasJcut}`);
    assert.ok(filter.includes(`amix=inputs=${expectedInputs}:`));
    assertAllAmixNormalizeZero(filter);
  }

  assert.equal(buildMacroBridgeFilter(false, false), null);
  assert.equal(
    buildMacroBridgeArgs({
      macroFoleyWav: 'C:/tmp/macro.wav',
      outputWav: 'C:/tmp/out.wav',
      duration: 1.0,
      sampleRate: 48000,
    }),
    null
  );

  const threeWayArgs = buildMacroBridgeArgs({
    macroFoleyWav: 'C:\\tmp\\macro.wav',
    lcutWav: 'C:\\tmp\\lcut.wav',
    jcutWav: 'C:\\tmp\\jcut.wav',
    outputWav: 'C:\\tmp\\out.wav',
    duration: 1.0,
    sampleRate: 48000,
  });
  assert.ok(threeWayArgs);
  const fcIdx = threeWayArgs.indexOf('-filter_complex');
  assert.notEqual(fcIdx, -1);
  assertAllAmixNormalizeZero(threeWayArgs[fcIdx + 1]);
});

test('concatListLine and buildConcatList escape single quotes and backslashes', () => {
  const trickyPath = "C:\\user's clips\\shot'01\\scene_000.wav";
  const line = concatListLine(trickyPath);
  assert.equal(line, "file 'C:/user'\\''s clips/shot'\\''01/scene_000.wav'");

  const list = buildConcatList([trickyPath, '/tmp/plain.wav']);
  assert.equal(
    list,
    "file 'C:/user'\\''s clips/shot'\\''01/scene_000.wav'\nfile '/tmp/plain.wav'"
  );
});

test('master filtergraph for 1 BGM + 2 SFX has inputs=5 and normalize=0', () => {
  const fg = buildMasterMixFiltergraph({
    bgmTracks: [{ path: 'bgm/theme.mp3', gainDb: -20 }],
    sfxList: [
      { path: 'sfx/whoosh.wav', timestamp: 1.2, gainDb: -3 },
      { path: 'sfx/hit.wav', timestamp: 3.5, gainDb: 0 },
    ],
    totalDuration: 12,
    sampleRate: 48000,
  });

  // Inputs to final amix: [0:a] VO + [bgm_ducked] + [ambient_bed] + [sfx_0] + [sfx_1] = 5
  assert.ok(
    fg.includes('[0:a][bgm_ducked][ambient_bed][sfx_0][sfx_1]amix=inputs=5:'),
    `unexpected final amix in: ${fg}`
  );
  assertAllAmixNormalizeZero(fg);

  const { args, filterComplex } = buildMasterMixArgs({
    voMasteredPath: 'tmp/vo.wav',
    bgmTracks: [{ path: 'bgm/theme.mp3', gainDb: -20 }],
    sfxList: [
      { path: 'sfx/whoosh.wav', timestamp: 1.2, gainDb: -3 },
      { path: 'sfx/hit.wav', timestamp: 3.5, gainDb: 0 },
    ],
    totalDuration: 12,
    sampleRate: 48000,
    outputPath: 'tmp/master.wav',
  });
  assert.equal(filterComplex, fg);
  assert.ok(args.includes('-stream_loop'));
  assert.ok(args.includes('-filter_complex'));
});

test('master filtergraph for 2 BGM + 1 SFX sets normalize=0 on both amix nodes', () => {
  const fg = buildMasterMixFiltergraph({
    bgmTracks: [
      { path: 'bgm/a.mp3', gainDb: -18 },
      { path: 'bgm/b.mp3', startTime: 5, gainDb: -18 },
    ],
    sfxList: [{ path: 'sfx/chime.wav', timestamp: 2.0 }],
    totalDuration: 15,
    sampleRate: 48000,
  });

  assert.ok(fg.includes('[bgm_raw_0][bgm_raw_1]amix=inputs=2:'));
  assert.ok(fg.includes('[0:a][bgm_ducked][ambient_bed][sfx_0]amix=inputs=4:'));
  assertAllAmixNormalizeZero(fg);
});

test('master filtergraph for 0 BGM + 0 SFX mixes VO and ambient_bed with inputs=2 and normalize=0', () => {
  const fg = buildMasterMixFiltergraph({
    bgmTracks: [],
    sfxList: [],
    totalDuration: 8,
    sampleRate: 48000,
  });

  assert.ok(fg.includes('[0:a][ambient_bed]amix=inputs=2:'));
  assertAllAmixNormalizeZero(fg);
});

test('parseLoudnessSummary parses ffmpeg ebur128 Summary block and rejects missing summary', () => {
  const sampleStderr = [
    '[Parsed_ebur128_0 @ 00001] t: 5.999 M:-30.0 S:-16.2 I: -18.5 LUFS LRA: 4.0 LU FTPK: -3.2 dBFS TPK: -2.1 dBFS',
    '[Parsed_ebur128_0 @ 00001] Summary:',
    '  Integrated loudness:',
    '    I:         -14.2 LUFS',
    '    Threshold: -24.5 LUFS',
    '  Loudness range:',
    '    LRA:         3.8 LU',
    '  True peak:',
    '    Peak:       -1.5 dBFS',
  ].join('\n');

  const parsed = parseLoudnessSummary(sampleStderr, 'test.wav');
  assert.equal(parsed.integratedLufs, -14.2);
  assert.equal(parsed.truePeakDb, -1.5);

  assert.throws(() => parseLoudnessSummary('no summary here', 'bad.wav'), /Summary block not found/);
});

test('VO master and loudness correction arg builders format expected filter chains', () => {
  const voArgs = buildVoMasterArgs('C:\\tmp\\vo.wav', 'C:\\tmp\\vo_m.wav', 48000);
  assert.ok(voArgs.includes('highpass=f=80,equalizer=f=2800:t=q:w=1.0:g=2.5,loudnorm=I=-14:LRA=7:TP=-1.5'));

  const corrArgs = buildLoudnessCorrectionArgs('C:\\tmp\\in.wav', 'C:\\tmp\\corr.wav', 3.45, 48000);
  assert.ok(corrArgs.includes('volume=3.45dB,alimiter=limit=-1.5dB:level=false'));
});
