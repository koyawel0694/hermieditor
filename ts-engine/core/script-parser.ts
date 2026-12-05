/**
 * HermiEditor Master Script Parser
 * Parses 03_WAVE3_FULL_VIDEO_BATCH.txt (or legacy 04_BATCH_FULL_VIDEO_MASTER.txt fallback)
 * to extract shot metadata, dialogue, voiceover L-cuts, and duration requirements before editing.
 */

import fs from 'node:fs';
import path from 'node:path';
import { probeDuration, hasAudioStream } from '../audio/mixer.js';
import { promptPackDir } from './studio-paths.js';

export interface ParsedShot {
  shotNumber: number;
  shotTitle: string;
  exactCanvasCardName: string;
  outputAssetName: string;
  durationRequested: number;
  isMacro: boolean;
  hasSpeech: boolean;
  speaker: string | null;
  dialogue: string | null;
  audioLineRaw: string;
  tactileFoley: string | null;
  sfxCue?: string | null;
  tosOverlay?: string | null;
  statCard?: string | null;
  stageBeat?: string | null;
}

export interface ParsedScript {
  projectTitle: string;
  genre: string;
  shots: ParsedShot[];
  manifest?: any;
}

/**
 * Searches for ASSET_MANIFEST.json in projectDir, then promptPackDir(proDir, slug) when proDir is given.
 */
export function findAssetManifest(
  projectDir: string,
  slug?: string,
  proDir?: string | null
): any | null {
  const candidates: string[] = [
    path.join(projectDir, 'ASSET_MANIFEST.json'),
  ];
  if (proDir && slug) {
    candidates.push(path.join(promptPackDir(proDir, slug), 'ASSET_MANIFEST.json'));
  }
  for (const cand of candidates) {
    if (fs.existsSync(cand)) {
      try {
        return JSON.parse(fs.readFileSync(cand, 'utf-8'));
      } catch (err) {
        console.warn(`[TS-PARSER] Warning reading manifest at ${cand}:`, err);
      }
    }
  }
  return null;
}

/**
 * Searches for the stage-3 script file in projectDir, then promptPackDir(proDir, slug) when proDir is given.
 * Prefers 03_WAVE3_FULL_VIDEO_BATCH.txt; falls back to 04_BATCH_FULL_VIDEO_MASTER.txt with a warning.
 */
export function findScriptFile(
  projectDir: string,
  slug: string,
  proDir?: string | null
): string | null {
  const searchDirs: string[] = [projectDir];
  if (proDir && slug) {
    searchDirs.push(promptPackDir(proDir, slug));
  }

  for (const dir of searchDirs) {
    const wave3Path = path.join(dir, '03_WAVE3_FULL_VIDEO_BATCH.txt');
    if (fs.existsSync(wave3Path)) {
      return wave3Path;
    }
  }

  for (const dir of searchDirs) {
    const legacyMasterPath = path.join(dir, '04_BATCH_FULL_VIDEO_MASTER.txt');
    if (fs.existsSync(legacyMasterPath)) {
      console.warn(
        `[TS-PARSER] Fallback to legacy 04_BATCH_FULL_VIDEO_MASTER.txt at ${legacyMasterPath}; prefer 03_WAVE3_FULL_VIDEO_BATCH.txt (CONTRACT v1).`
      );
      return legacyMasterPath;
    }
  }

  // Check any *BATCH_FULL_VIDEO_MASTER*.txt in projectDir
  if (fs.existsSync(projectDir)) {
    const entries = fs.readdirSync(projectDir);
    for (const e of entries) {
      if (e.includes('BATCH_FULL_VIDEO_MASTER') && e.endsWith('.txt')) {
        const legacyWildcardPath = path.join(projectDir, e);
        console.warn(
          `[TS-PARSER] Fallback to legacy script ${e} at ${legacyWildcardPath}; prefer 03_WAVE3_FULL_VIDEO_BATCH.txt (CONTRACT v1).`
        );
        return legacyWildcardPath;
      }
    }
  }

  return null;
}

/**
 * Parses the raw text of 04_BATCH_FULL_VIDEO_MASTER.txt.
 */
export function parseMasterVideoScript(scriptContent: string, manifest?: any): ParsedScript {
  const lines = scriptContent.split(/\r?\n/);
  let projectTitle = manifest?.project_title || manifest?.title || 'Untitled';
  let genre = manifest?.genre || manifest?.project_archetype || manifest?.archetype || 'General';

  if (projectTitle === 'Untitled') {
    const titleMatch = scriptContent.match(/PROJECT:\s*(.+)/i);
    if (titleMatch) projectTitle = titleMatch[1].trim();
  }

  if (genre === 'General') {
    const genreMatch = scriptContent.match(/GENRE:\s*(.+)/i);
    if (genreMatch) genre = genreMatch[1].trim();
  }

  const shots: ParsedShot[] = [];
  const shotBlocks = scriptContent.split(/={40,}\s*\r?\n\s*SHOT\s+(\d+)(?:\s*[:|]|\s+SCENE)/i);

  // Note: shotBlocks[0] is preamble. Subsequent items alternate: [shotNum, content, shotNum, content...]
  for (let i = 1; i < shotBlocks.length; i += 2) {
    const shotNum = parseInt(shotBlocks[i], 10);
    const block = shotBlocks[i + 1] || '';

    // Title line is first line of block
    const firstLine = block.split(/\r?\n/)[0]?.trim() || '';
    const shotTitle = firstLine.replace(/^[-\s:|]+/, '');

    // EXACT_CANVAS_CARD_NAME
    const cardMatch = block.match(/EXACT_CANVAS_CARD_NAME:\s*([^\r\n]+)/i);
    const cardName = cardMatch ? cardMatch[1].trim() : `SHOT_${String(shotNum).padStart(2, '0')}`;

    // OUTPUT ASSET NAME
    const assetMatch = block.match(/OUTPUT ASSET NAME:\s*([^\r\n]+)/i);
    const assetName = assetMatch ? assetMatch[1].trim() : cardName;

    // DURATION
    const durMatch = block.match(/DURATION:\s*(\d+(?:\.\d+)?)\s*(?:s|sec|seconds?)/i);
    const durationRequested = durMatch ? parseFloat(durMatch[1]) : 8;

    // Check macro
    const isMacro = /macro|b-roll|insert|cutaway/i.test(`${cardName} ${shotTitle}`);

    // Audio extraction
    let hasSpeech = false;
    let speaker: string | null = null;
    let dialogue: string | null = null;
    let audioLineRaw = '';
    let tactileFoley: string | null = null;
    let sfxCue: string | null = null;
    let tosOverlay: string | null = null;
    let statCard: string | null = null;
    let stageBeat: string | null = null;

    // Per-shot overlays and cues from block text
    const tosMatch = block.match(/(?:TEXT ON SCREEN|TOS OVERLAY|TOS_OVERLAY|\[TOS\]|\[Text on Screen\]|TOS):\s*([^\r\n]+)/i);
    if (tosMatch) tosOverlay = tosMatch[1].trim().replace(/^["“]|["”]$/g, '');

    const statMatch = block.match(/(?:STAT CARD|STAT_CARD|\[STAT CARD\]|STAT|METRIC):\s*([^\r\n]+)/i);
    if (statMatch) statCard = statMatch[1].trim().replace(/^["“]|["”]$/g, '');

    const beatMatch = block.match(/(?:STAGE BEAT|STAGE_BEAT|\[STAGE BEAT\]|SCENE BEAT|BEAT):\s*([^\r\n]+)/i);
    if (beatMatch) stageBeat = beatMatch[1].trim();

    // pro's shot template: `Lira says in Tagalog, sharply: line` (no quote marks).
    const saysMatch = block.match(/^@?([A-Za-z][A-Za-z0-9_]*) says in [A-Za-z]+(?:,[^:\r\n]*)?:\s*(.+?)\s*$/m);
    if (saysMatch) {
      hasSpeech = true;
      speaker = saysMatch[1];
      dialogue = saysMatch[2].replace(/^["“]|["”]$/g, '').trim();
    }

    const audioMatch = block.match(/AUDIO[^\r\n:]*:([\s\S]*?)(?:NEGATIVE PROMPT:|$)/i);
    if (audioMatch) {
      audioLineRaw = audioMatch[1].trim();

      const isExplicitZeroDialogue = /zero spoken dialogue|strictly zero dialogue/i.test(audioLineRaw);
      const quoteMatch = audioLineRaw.match(/["“]([^"“”]+)["”]/);

      if (!saysMatch && quoteMatch && !isExplicitZeroDialogue) {
        hasSpeech = true;
        dialogue = quoteMatch[1].trim();

        const textBeforeSpeech = audioLineRaw.slice(0, quoteMatch.index);

        // Dynamic Speaker Extraction:
        // 1. Bracketed speaker e.g. [Julian's Dialogue]: or [Julian's Voiceover]: or [Julian]:
        const bracketMatch = textBeforeSpeech.match(/\[([A-Za-z0-9_\s]+?)(?:'s)?(?:\s+(?:Dialogue|Voiceover|Audio|Line|Speech))?\]/i);
        if (bracketMatch && bracketMatch[1].trim()) {
          const candidate = bracketMatch[1].trim();
          if (!/^(?:dialogue|voiceover|audio|line|spoken|diegetic|bleed|sfx|tactile)$/i.test(candidate)) {
            speaker = candidate;
          }
        }

        // 2. CharacterName (...) : format e.g. Julian (whispering): or Julian:
        if (!speaker) {
          const colonMatch = textBeforeSpeech.match(/([A-Za-z0-9_\s]+?)(?:\s*\([^)]*\))?\s*:\s*$/m);
          if (colonMatch && colonMatch[1].trim()) {
            const candidate = colonMatch[1].trim().replace(/^\[|\]$/g, '');
            if (!/^(?:dialogue|voiceover|audio|line|spoken|diegetic|bleed|note|action)$/i.test(candidate)) {
              speaker = candidate;
            }
          }
        }

        // 3. Fallback to intro line phrasing
        if (!speaker) {
          const introLine = textBeforeSpeech.split(/\r?\n/).pop() || textBeforeSpeech;
          const cleanIntro = introLine
            .replace(/^(?:\[[^\]]*\]|(?:Diegetic Dialogue|Voiceover L-Cut Dialogue Bleed|Voiceover|Dialogue|Spoken Dialogue)):?\s*/i, '')
            .replace(/^[:\s]+/, '')
            .trim();

          const spkIntroMatch = cleanIntro.match(/^([A-Za-z0-9_\s]+?)(?:'s|\s+speaks|\s+continues|\s+begins|\s+delivers|\s+narrates|\s+concludes|:)/i);
          if (spkIntroMatch && spkIntroMatch[1].trim()) {
            const candidate = spkIntroMatch[1].trim();
            if (!/^(?:dialogue|voiceover|audio|line|spoken)$/i.test(candidate)) {
              speaker = candidate;
            }
          }
        }

        // 4. Fallback to SUBJECT: header in the shot block
        if (!speaker) {
          const subjectMatch = block.match(/SUBJECT:\s*([^\r\n]+)/i);
          if (subjectMatch) {
            const subjectText = subjectMatch[1];
            const tagMatch = subjectText.match(/@([A-Za-z0-9_]+)_(?:Landscape|Portrait|HalfBody|FullBody)/i);
            if (tagMatch) {
              speaker = tagMatch[1].replace(/_/g, ' ').trim();
            } else {
              const genericTagMatch = subjectText.match(/@([A-Za-z0-9_]+)/i);
              if (genericTagMatch && !/^(?:Env|Props|Location|Background|Scene|Style|Texture|Mechanisms|Elements|Product)/i.test(genericTagMatch[1])) {
                speaker = genericTagMatch[1].replace(/_/g, ' ').trim();
              }
            }
          }
        }

        // 5. Default to Narrator
        if (!speaker) {
          speaker = 'Narrator';
        }
      }

      const foleyMatch = audioLineRaw.match(/(?:\[Tactile Foley\]|Tactile Foley):\s*([^\r\n]+)/i) ||
                         block.match(/(?:\[Tactile Foley\]|Tactile Foley):\s*([^\r\n]+)/i);
      if (foleyMatch) {
        tactileFoley = foleyMatch[1].trim();
      }

      const sfxMatch = audioLineRaw.match(/(?:\[SFX Cue\]|\[SFX\]|SFX Cue|SFX):\s*([^\r\n]+)/i) ||
                       block.match(/(?:\[SFX Cue\]|\[SFX\]|SFX Cue|SFX):\s*([^\r\n]+)/i);
      if (sfxMatch) {
        sfxCue = sfxMatch[1].trim();
      }
    }

    // Merge from manifest if available
    if (manifest && Array.isArray(manifest.shots)) {
      const contractId = `SHOT_${String(shotNum).padStart(2, '0')}`;
      const mShot = manifest.shots.find((s: any) =>
        s.shot === shotNum || s.shotNumber === shotNum || s.shot_number === shotNum || s.id === contractId
      );
      if (mShot) {
        // CONTRACT v1: shots[].card = { type: 'title' | 'stat', text }
        if (mShot.card && typeof mShot.card.text === 'string') {
          if (mShot.card.type === 'stat' && !statCard) statCard = mShot.card.text;
          if (mShot.card.type === 'title' && !tosOverlay) tosOverlay = mShot.card.text;
        }
        if (!tactileFoley && (mShot.tactileFoley || mShot.tactile_foley)) tactileFoley = mShot.tactileFoley || mShot.tactile_foley;
        if (!sfxCue && (mShot.sfxCue || mShot.sfx_cue)) sfxCue = mShot.sfxCue || mShot.sfx_cue;
        if (!tosOverlay && (mShot.tosOverlay || mShot.tos_overlay || mShot.text_on_screen)) tosOverlay = mShot.tosOverlay || mShot.tos_overlay || mShot.text_on_screen;
        if (!statCard && (mShot.statCard || mShot.stat_card)) statCard = mShot.statCard || mShot.stat_card;
        if (!stageBeat && (mShot.stageBeat || mShot.stage_beat || mShot.beat)) stageBeat = mShot.stageBeat || mShot.stage_beat || mShot.beat;
        if (!speaker && (mShot.speaker || mShot.character)) speaker = mShot.speaker || mShot.character;
      }
    }

    shots.push({
      shotNumber: shotNum,
      shotTitle,
      exactCanvasCardName: cardName,
      outputAssetName: assetName,
      durationRequested,
      isMacro,
      hasSpeech,
      speaker,
      dialogue,
      audioLineRaw,
      tactileFoley,
      sfxCue,
      tosOverlay,
      statCard,
      stageBeat,
    });
  }

  return { projectTitle, genre, shots, manifest };
}

/**
 * Synchronizes the script with auto_director_plan.json and transcript.json.
 * Guarantees that macro shots with voice-over/dialogue are NOT cut short,
 * and generates complete transcript subtitles for all spoken lines.
 */
export function syncScriptToDirectorPlan(
  projectDir: string,
  slug: string,
  proDir?: string | null,
  outDir: string = projectDir
): { planPath: string; transcriptPath: string; parsed: ParsedScript } | null {
  const scriptPath = findScriptFile(projectDir, slug, proDir);
  if (!scriptPath) return null;

  const manifest = findAssetManifest(projectDir, slug, proDir);
  const scriptContent = fs.readFileSync(scriptPath, 'utf-8');
  const parsed = parseMasterVideoScript(scriptContent, manifest);

  // Discover actual video clips in projectDir
  const allFiles = fs.readdirSync(projectDir);
  const clipFiles = allFiles
    .filter((f) => /\.(mp4|mov|mkv|webm)$/i.test(f))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
    .map((f) => path.join(projectDir, f));

  if (clipFiles.length === 0) return null;

  // Build scenes list
  const scenes: any[] = [];
  const transcriptShots: any[] = [];
  const transcriptWords: any[] = [];
  let timelineCursor = 0.0;

  for (let i = 0; i < clipFiles.length; i++) {
    const clipPath = clipFiles[i];
    const baseName = path.basename(clipPath);
    const rawDur = probeDuration(clipPath);
    const hasAudio = hasAudioStream(clipPath);

    // Match to shot number from filename (e.g. SHOT_01) or index
    const shotMatch = baseName.match(/SHOT_?(\d+)/i);
    const shotNum = shotMatch ? parseInt(shotMatch[1], 10) : (i + 1);

    const scriptShot = parsed.shots.find((s) => s.shotNumber === shotNum);
    const isMacro = scriptShot ? scriptShot.isMacro : /macro|broll|insert/i.test(baseName);
    const hasSpeech = scriptShot ? scriptShot.hasSpeech : false;
    const dialogue = scriptShot?.dialogue || null;
    const hasVoice = Boolean(hasSpeech || dialogue != null || hasAudio);

    // Rule: When a clip is a macro cutaway (isMacro === true) BUT has dialogue or voice-over
    // (hasSpeech === true or has audio stream), STRICTLY FORBIDDEN TO TRIM TO 1.0s! Preserve full duration.
    // The 1.0s trim must ONLY apply if the macro shot is pure silent B-roll with no voice or speech.
    let dur = rawDur;
    let ss = 0.0;

    if (isMacro && !hasVoice) {
      dur = rawDur > 1.2 ? 1.0 : rawDur;
      ss = 0.5;
    } else {
      dur = rawDur;
      ss = 0.0;
    }

    const sceneDesc = scriptShot ? scriptShot.shotTitle : `Shot ${shotNum}`;
    const speaker = scriptShot?.speaker || (hasVoice ? 'Narrator' : null);

    scenes.push({
      beat_id: `B${String(i + 1).padStart(3, '0')}`,
      shot: shotNum,
      src: clipPath,
      ss,
      dur: Number(dur.toFixed(2)),
      description: sceneDesc,
      dialogue,
      character: speaker,
      isMacro: isMacro && !hasVoice,
      hasSpeech: hasVoice,
      tactileFoley: scriptShot?.tactileFoley || null,
      sfxCue: scriptShot?.sfxCue || null,
      tosOverlay: scriptShot?.tosOverlay || null,
      statCard: scriptShot?.statCard || null,
      stageBeat: scriptShot?.stageBeat || null,
    });

    // Add to transcript if there is dialogue
    if (dialogue) {
      // Typically speech starts ~0.5s to 1.5s into the clip and finishes ~0.5s before end
      const inShotStart = isMacro ? 0.2 : 1.5;
      const speechDur = Math.max(1.0, dur - inShotStart - 0.5);
      const inShotEnd = Number((inShotStart + speechDur).toFixed(2));

      const shotStart = Number((timelineCursor + inShotStart).toFixed(2));
      const shotEnd = Number((timelineCursor + inShotEnd).toFixed(2));

      transcriptShots.push({
        shot: shotNum,
        character: speaker || 'Narrator',
        text: dialogue,
        inShotStart,
        inShotEnd,
        start: shotStart,
        end: shotEnd,
      });

      // Split words for dynamic timing
      const words = dialogue.split(/\s+/).filter(Boolean);
      const wordDur = (shotEnd - shotStart) / Math.max(1, words.length);
      for (let wIdx = 0; wIdx < words.length; wIdx++) {
        const wStart = Number((shotStart + wIdx * wordDur).toFixed(2));
        const wEnd = Number((wStart + wordDur).toFixed(2));
        transcriptWords.push({
          text: words[wIdx],
          start: wStart,
          end: wEnd,
        });
      }
    }

    timelineCursor += dur;
  }

  // Construct auto_director_plan.json
  const safeCrop = 'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920';
  const colorFilter = "curves=m='0/0.04 0.25/0.22 0.75/0.82 1/0.98':r='0/0 0.5/0.48 1/1':b='0/0.05 0.5/0.5 1/0.95',eq=contrast=1.08:saturation=1.05";
  const defaultVf = `${safeCrop},${colorFilter},fps=30`;

  const detectedStyle = manifest?.project_archetype || manifest?.archetype ||
    (/affiliate|commercial|ugc/i.test(parsed.genre) ? 'affiliate' :
     /explainer|papercraft|diorama/i.test(parsed.genre) ? 'faceless-explainer' : 'mini-drama');

  const planData = {
    format: '9:16',
    style: detectedStyle,
    aspect_ratio: '9:16',
    total_dur: Number(timelineCursor.toFixed(2)),
    project_title: manifest?.project_title || manifest?.title || parsed.projectTitle,
    genre: manifest?.genre || parsed.genre,
    scenes: scenes.map((sc) => ({
      ...sc,
      zoom: defaultVf,
    })),
  };

  fs.mkdirSync(outDir, { recursive: true });
  const planPath = path.join(outDir, 'auto_director_plan.json');
  fs.writeFileSync(planPath, JSON.stringify(planData, null, 2), 'utf-8');

  // Construct transcript.json only if transcript shots were successfully extracted
  const transcriptPath = path.join(outDir, 'transcript.json');
  const slugTranscriptPath = path.join(outDir, `${slug}.json`);
  if (transcriptShots.length > 0) {
    const fullText = transcriptShots.map((s) => s.text).join(' ');
    const transcriptData = {
      text: fullText,
      audio_duration_secs: Number(timelineCursor.toFixed(2)),
      shots: transcriptShots,
      words: transcriptWords,
    };
    fs.writeFileSync(transcriptPath, JSON.stringify(transcriptData, null, 2), 'utf-8');
    fs.writeFileSync(slugTranscriptPath, JSON.stringify(transcriptData, null, 2), 'utf-8');
  }

  return { planPath, transcriptPath, parsed };
}
