import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  buildMuxMasterArgs,
  buildTimelineArgs,
  buildTimelineFilterGraph,
  ensureOutboxDirs,
  formatFFmpegFilterPath,
  resolveOutboxPaths,
  type Scene,
} from '../ts-engine/core/pipeline.js';

test('buildTimelineFilterGraph produces single concat with exact scene count and ordered ass filters', () => {
  const scenes: Scene[] = [
    { src: 'C:\\clips\\shot1.mp4', dur: 3.0, hasSpeech: true },
    { src: 'C:\\clips\\shot2.mp4', dur: 2.5, hasSpeech: true },
    { src: 'C:\\clips\\shot3.mp4', dur: 4.0, hasSpeech: true },
  ];
  const captionsAss = "C:\\work\\user's_captions.ass";
  const cardsAss = 'C:\\work\\cards.ass';

  const fg = buildTimelineFilterGraph(scenes, [captionsAss, cardsAss], 'mini-drama');

  // Fade-in only on scene 0, setpts on every scene
  assert.match(fg, /\[0:v\].*fade=t=in:st=0:d=0\.35,setpts=PTS-STARTPTS\[v0\]/);
  assert.match(fg, /\[1:v\].*setpts=PTS-STARTPTS\[v1\]/);
  assert.doesNotMatch(fg, /\[1:v\].*fade=t=in/);
  assert.match(fg, /\[2:v\].*setpts=PTS-STARTPTS\[v2\]/);

  // Concat n= equals scene count
  assert.match(fg, /\[v0\]\[v1\]\[v2\]concat=n=3:v=1:a=0,format=yuv420p,/);

  // Two ass= filters in order (captions first, then cards)
  const assMatches = [...fg.matchAll(/ass='(.*?)'(?=,|\[vout\])/g)];
  assert.equal(assMatches.length, 2);
  assert.ok(assMatches[0][1].includes('captions.ass'));
  assert.ok(assMatches[1][1].includes('cards.ass'));
  assert.ok(fg.indexOf('captions.ass') < fg.indexOf('cards.ass'));

  // C: and single quote escaping
  assert.ok(assMatches[0][1].startsWith('C\\:/'));
  assert.ok(!assMatches[0][1].includes("user's"), 'raw unescaped single quote must not remain');
  assert.ok(assMatches[0][1].includes("user'\\\\\\''s_captions.ass"));
  assert.ok(assMatches[1][1].startsWith('C\\:/'));
  assert.ok(fg.endsWith('[vout]'));
});

test('formatFFmpegFilterPath escapes Windows drive colon and single quotes', () => {
  const escaped = formatFFmpegFilterPath("C:\\dir\\it's_here\\sub.ass");
  assert.ok(escaped.startsWith('C\\:/'));
  assert.ok(!escaped.includes('\\dir'));
  assert.ok(escaped.includes("it'\\\\\\''s_here/sub.ass"));
});

test('buildTimelineArgs emits exactly one -c:v encoder, -/filter_complex, -an, and no -hwaccel', () => {
  const scenes: Scene[] = [
    { src: 'C:\\clips\\a.mp4', dur: 2.0, hasSpeech: true },
    { src: 'C:\\clips\\b.mp4', dur: 1.5, hasSpeech: true },
  ];

  const args = buildTimelineArgs({
    scenes,
    filterScriptPath: 'C:\\tmp\\timeline_filtergraph.txt',
    outPath: 'C:\\tmp\\master_video.mp4',
    encoderType: 'qsv',
    targetDur: 3.5,
  });

  const cvCount = args.filter((a) => a === '-c:v').length;
  assert.equal(cvCount, 1, 'timeline args must contain exactly one -c:v encoder');
  assert.equal(args[args.indexOf('-c:v') + 1], 'h264_qsv');
  assert.ok(args.includes('-/filter_complex'));
  assert.ok(args.includes('-an'));
  assert.ok(!args.includes('-hwaccel'), 'decoding must stay on CPU (no -hwaccel)');
  const lastTIdx = args.lastIndexOf('-t');
  assert.ok(lastTIdx > args.indexOf('-an'), 'output -t must appear after -an');
  assert.equal(args[lastTIdx + 1], '3.5');
});

test('buildMuxMasterArgs uses -c:v copy, aac 192k, faststart, and chapters metadata when provided', () => {
  const withTarget = buildMuxMasterArgs({
    videoPath: 'C:\\tmp\\video.mp4',
    audioPath: 'C:\\tmp\\audio.wav',
    outPath: 'C:\\out\\slug-final.mp4',
    targetDur: 12.5,
    chaptersMeta: 'C:\\tmp\\chapters.txt',
  });

  assert.equal(withTarget[withTarget.indexOf('-c:v') + 1], 'copy');
  assert.equal(withTarget[withTarget.indexOf('-c:a') + 1], 'aac');
  assert.equal(withTarget[withTarget.indexOf('-b:a') + 1], '192k');
  assert.equal(withTarget[withTarget.indexOf('-movflags') + 1], '+faststart');
  assert.equal(withTarget[withTarget.indexOf('-map_metadata') + 1], '2');
  assert.equal(withTarget[withTarget.indexOf('-t') + 1], '12.5');
  assert.ok(!withTarget.includes('-shortest'));

  const withoutTarget = buildMuxMasterArgs({
    videoPath: 'C:\\tmp\\video.mp4',
    audioPath: 'C:\\tmp\\audio.wav',
    outPath: 'C:\\out\\slug-final.mp4',
  });
  assert.ok(withoutTarget.includes('-shortest'));
  assert.ok(!withoutTarget.includes('-map_metadata'));
});

test('resolveOutboxPaths puts master at <base>/<slug>/<slug>-final.mp4 and creates nothing on disk', () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'hermi-outbox-pure-'));
  const nonExistentBase = path.join(tmpBase, 'outbox_root');

  try {
    const paths = resolveOutboxPaths(nonExistentBase, 'my_story');
    assert.equal(paths.projectOutbox, path.join(nonExistentBase, 'my_story'));
    assert.equal(paths.masterFinal, path.join(nonExistentBase, 'my_story', 'my_story-final.mp4'));
    assert.equal(paths.previewMob, path.join(nonExistentBase, 'my_story', 'variants', 'my_story-under20mb.mp4'));
    assert.equal(paths.hqFinal, path.join(nonExistentBase, 'my_story', 'variants', 'my_story-hq-48mb.mp4'));
    assert.equal(paths.renderLog, path.join(nonExistentBase, 'my_story', 'sidecars', 'render_log.json'));
    assert.equal(fs.existsSync(nonExistentBase), false, 'resolveOutboxPaths must not create directories');

    ensureOutboxDirs(paths, false);
    assert.equal(fs.existsSync(paths.projectOutbox), true);
    assert.equal(fs.existsSync(paths.sidecarsDir), true);
    assert.equal(fs.existsSync(paths.variantsDir), false, 'variantsDir must only be created when requested');

    ensureOutboxDirs(paths, true);
    assert.equal(fs.existsSync(paths.variantsDir), true);
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});
