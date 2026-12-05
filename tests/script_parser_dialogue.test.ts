import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { parseMasterVideoScript } from '../ts-engine/core/script-parser.js';

// pro's shot template writes dialogue without quote marks (FLOW_GUIDE "Dialogue").
const SCRIPT = [
  'PROJECT: Test Episode',
  'GENRE: mini-drama',
  '='.repeat(60),
  'SHOT 01: KITCHEN_HOOK',
  'DURATION: 8.0 seconds',
  'PROMPT:',
  'Slow push-in close-up, eye level.',
  '@Lira in her yellow jacket holds a flower.',
  'Lira says in Tagalog, softly and teasing: Ikaw na naman? Sige, isang bulaklak lang.',
  'Audio: rain on the tin roof.',
  'No subtitles.',
  '='.repeat(60),
  'SHOT 02: DOOR_EXIT',
  'DURATION: 6.0 seconds',
  'PROMPT:',
  'Silent macro of a door closing.',
  'Audio: door latch click.',
  '',
].join('\n');

describe('script parser reads unquoted "<Name> says in <Language>:" dialogue', () => {
  it('extracts speaker and line from the pro shot template', () => {
    const parsed = parseMasterVideoScript(SCRIPT);
    const s1 = parsed.shots.find((s) => s.shotNumber === 1)!;
    assert.equal(s1.dialogue, 'Ikaw na naman? Sige, isang bulaklak lang.');
    assert.equal(s1.speaker, 'Lira');
  });

  it('leaves a shot without a says-line silent', () => {
    const parsed = parseMasterVideoScript(SCRIPT);
    const s2 = parsed.shots.find((s) => s.shotNumber === 2)!;
    assert.equal(s2.dialogue, null);
  });
});
