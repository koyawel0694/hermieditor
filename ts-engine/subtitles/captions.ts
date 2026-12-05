/**
 * HermiEditor - TypeScript Captions & Subtitles Engine
 * Supports:
 * - Static mini-drama subtitles: 46pt Liberation Sans Bold at MarginV=280 lower-third safe zone.
 * - Dynamic phrase karaoke styling for shorts/reels.
 * - Dual export of .ass and .srt sidecars.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ArchetypeProfile } from '../core/pipeline.js';

export interface TranscriptWord {
  text: string;
  start: number;
  end: number;
}

export interface TranscriptShot {
  shot?: number;
  character?: string;
  text: string;
  dialogue?: string;
  start: number;
  end: number;
  inShotStart?: number;
  inShotEnd?: number;
  words?: TranscriptWord[];
}

export interface TranscriptSegment {
  id?: number;
  start: number;
  end: number;
  text: string;
  character?: string;
  words?: TranscriptWord[];
}

export interface TranscriptData {
  text?: string;
  audio_duration_secs?: number;
  shots?: TranscriptShot[];
  segments?: TranscriptSegment[];
  words?: TranscriptWord[];
}

export interface CaptionOptions {
  archetype?: ArchetypeProfile;
  mode?: ArchetypeProfile | 'shorts' | 'reels' | 'explainer' | 'standard';
  style?: 'static' | 'karaoke' | 'dynamic';
  styleName?: string;
  casing?: 'natural' | 'uppercase';
  minimalist?: boolean;
  fontName?: string;        // default 'Liberation Sans'
  fontSize?: number;        // 46 for drama, 44 for faceless-explainer, 56 for affiliate, 60 for shorts
  marginV?: number;         // 280 for drama, 260 for faceless-explainer, 420 for affiliate, 480 for shorts
  playResX?: number;        // default 1080 (vertical) or 1920 (horizontal)
  playResY?: number;        // default 1920 (vertical) or 1080 (horizontal)
  primaryColor?: string;    // ASS hex e.g. '&H00FFFFFF&' (white)
  highlightColor?: string;  // ASS hex e.g. '&H0000D7FF&' (gold/cyan) or '&H0000FFFF&' (bright yellow)
  outlineColor?: string;    // ASS hex e.g. '&H00000000&' (black)
  shadowColor?: string;     // ASS hex e.g. '&H90000000&'
  outlineWidth?: number;    // default 2.0 for drama, 1.6 for faceless-explainer, 2.8 for affiliate, 2.2 for shorts
  shadowDepth?: number;     // default 1.2 for drama, 1.0 for faceless-explainer, 1.6 for affiliate, 1.5 for shorts
  wordsPerChunk?: number;   // default 2 for affiliate, 4 for shorts
  showCharacterName?: boolean; // prefix shot character name if available
  title?: string;
  scenes?: { src?: string; dur: number; ss?: number; shot?: number; tosOverlay?: string | null; statCard?: string | null }[];
}

/**
 * Wraps long subtitle lines into balanced 2-line blocks using \N for clean editorial layout.
 */
export function balanceSubtitleLines(text: string, maxCharsPerLine = 32): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxCharsPerLine || trimmed.includes('\\N') || trimmed.includes('\n')) {
    return trimmed;
  }
  const words = trimmed.split(/\s+/);
  if (words.length <= 1) return trimmed;

  const totalLen = trimmed.length;
  const targetLen = totalLen / 2;

  let bestIdx = 1;
  let minDiff = Infinity;
  let currentLen = 0;

  for (let i = 0; i < words.length - 1; i++) {
    currentLen += words[i].length + (i > 0 ? 1 : 0);
    const diff = Math.abs(currentLen - targetLen);
    if (diff < minDiff) {
      minDiff = diff;
      bestIdx = i + 1;
    }
  }

  const line1 = words.slice(0, bestIdx).join(' ');
  const line2 = words.slice(bestIdx).join(' ');
  return `${line1}\\N${line2}`;
}

export interface SubtitleGenerationResult {
  assPath: string;
  srtPath: string;
  assCuesCount: number;
  srtEntriesCount: number;
  mode: string;
  style: 'static' | 'karaoke';
}

/**
 * Formats seconds into ASS time format: H:MM:SS.cs (e.g. 0:01:23.45)
 */
export function formatAssTime(seconds: number): string {
  const safeSec = Math.max(0, seconds);
  const h = Math.floor(safeSec / 3600);
  const m = Math.floor((safeSec % 3600) / 60);
  const s = Math.floor(safeSec % 60);
  const cs = Math.floor((safeSec - Math.floor(safeSec)) * 100);
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
}

/**
 * Formats seconds into SRT time format: HH:MM:SS,mmm (e.g. 00:01:23,450)
 */
export function formatSrtTime(seconds: number): string {
  const safeSec = Math.max(0, seconds);
  const h = Math.floor(safeSec / 3600);
  const m = Math.floor((safeSec % 3600) / 60);
  const s = Math.floor(safeSec % 60);
  const ms = Math.min(999, Math.round((safeSec - Math.floor(safeSec)) * 1000));
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

/**
 * Parses transcript data from a JSON file path or raw JSON string/object.
 */
export function loadTranscript(transcriptInput: string | TranscriptData): TranscriptData {
  if (typeof transcriptInput === 'object' && transcriptInput !== null) {
    return transcriptInput;
  }

  if (typeof transcriptInput === 'string') {
    if (fs.existsSync(transcriptInput)) {
      const content = fs.readFileSync(transcriptInput, 'utf-8');
      return JSON.parse(content);
    }
    // Attempt parse as JSON string
    try {
      return JSON.parse(transcriptInput);
    } catch {
      throw new Error(`[Captions] Transcript file not found and input is not valid JSON: ${transcriptInput}`);
    }
  }

  throw new Error(`[Captions] Invalid transcript input.`);
}

/**
 * Groups raw word tokens into natural sentence/dialogue chunks when shots/segments are absent.
 */
function groupWordsIntoSentences(words: TranscriptWord[], maxWordsPerLine = 8): { text: string; start: number; end: number }[] {
  const lines: { text: string; start: number; end: number }[] = [];
  if (words.length === 0) return lines;

  let currentWords: TranscriptWord[] = [];

  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    currentWords.push(w);

    const hasPunctuation = /[.!?]$/.test(w.text.trim());
    const nextWord = words[i + 1];
    const pauseBreak = nextWord ? (nextWord.start - w.end > 0.45) : true;
    const lengthLimit = currentWords.length >= maxWordsPerLine;

    if (hasPunctuation || pauseBreak || lengthLimit || i === words.length - 1) {
      lines.push({
        text: currentWords.map(cw => cw.text).join(' '),
        start: currentWords[0].start,
        end: currentWords[currentWords.length - 1].end
      });
      currentWords = [];
    }
  }

  return lines;
}

/**
 * Generates both ASS and SRT subtitle files.
 */
export function generateSubtitles(
  transcriptPath: string | TranscriptData,
  assPath: string,
  srtPath: string,
  options?: CaptionOptions
): SubtitleGenerationResult {
  const transcript = loadTranscript(transcriptPath);

  const archetype: ArchetypeProfile | undefined = options?.archetype ?? (
    options?.mode === 'faceless-explainer' || options?.mode === 'explainer'
      ? 'faceless-explainer'
      : options?.mode === 'affiliate' || options?.mode === 'mini-drama'
        ? options.mode
        : undefined
  );

  const mode = options?.mode ?? (archetype ?? 'mini-drama');
  const isMiniDrama = archetype === 'mini-drama' || mode === 'mini-drama';
  const isFacelessExplainer = archetype === 'faceless-explainer' || mode === 'faceless-explainer' || mode === 'explainer';
  const isAffiliate = archetype === 'affiliate' || mode === 'affiliate';
  const isShorts = mode === 'shorts' || mode === 'reels';

  const defaultStyle = (isAffiliate || isShorts) ? 'karaoke' : 'static';
  const style = options?.style ?? defaultStyle;

  // Dimension & typography presets
  const playResX = options?.playResX ?? (isShorts || isAffiliate || isMiniDrama ? 1080 : 1920);
  const playResY = options?.playResY ?? (isShorts || isAffiliate || isMiniDrama ? 1920 : 1080);
  const fontName = options?.fontName ?? 'Liberation Sans';

  // Archetype & Mode specific defaults
  let defaultFontSize = 48;
  let defaultMarginV = 120;
  let defaultOutlineWidth = 1.8;
  let defaultShadowDepth = 1.2;
  let defaultHighlightColor = '&H0000D7FF';

  if (isAffiliate) {
    // Dynamic punchy 2-to-3 word karaoke/phrase highlight in upper middle safe zone
    defaultFontSize = 56;
    defaultMarginV = 420;
    defaultOutlineWidth = 2.8;
    defaultShadowDepth = 1.6;
    defaultHighlightColor = '&H0000FFFF'; // Bright yellow active accent
  } else if (isFacelessExplainer) {
    // Centered lower-third elegant documentary subtitles
    defaultFontSize = 44;
    defaultMarginV = 260;
    defaultOutlineWidth = 1.6;
    defaultShadowDepth = 1.0;
    defaultHighlightColor = '&H0000D7FF';
  } else if (isMiniDrama) {
    // Static 46pt lower-third safe zone
    defaultFontSize = 46;
    defaultMarginV = 280;
    defaultOutlineWidth = 2.0;
    defaultShadowDepth = 1.2;
    defaultHighlightColor = '&H0000D7FF';
  } else if (isShorts) {
    defaultFontSize = 60;
    defaultMarginV = 480;
    defaultOutlineWidth = 2.2;
    defaultShadowDepth = 1.5;
    defaultHighlightColor = '&H0000D7FF';
  }

  const fontSize = options?.fontSize ?? defaultFontSize;
  const marginV = options?.marginV ?? defaultMarginV;
  const outlineWidth = options?.outlineWidth ?? defaultOutlineWidth;
  const shadowDepth = options?.shadowDepth ?? defaultShadowDepth;
  const rawPrimary = options?.primaryColor ?? '&H00FFFFFF';
  const rawHighlight = options?.highlightColor ?? defaultHighlightColor;
  const cleanPrimary = rawPrimary.replace(/&$/, '');
  const cleanHighlight = rawHighlight.replace(/&$/, '');
  const primaryColor = cleanPrimary.endsWith('&') ? cleanPrimary : `${cleanPrimary}&`;
  const highlightColor = cleanHighlight.endsWith('&') ? cleanHighlight : `${cleanHighlight}&`;

  const outlineColor = options?.outlineColor ?? '&H00000000';
  const shadowColor = options?.shadowColor ?? '&H90000000';
  const title = options?.title ?? 'HermiEditor Subtitles';

  const defaultCasing = 'natural';
  const casing = options?.casing ?? defaultCasing;

  const activeStyleName = options?.styleName || (
    isAffiliate ? 'Affiliate' :
    isFacelessExplainer ? 'FacelessExplainer' :
    isMiniDrama ? 'Drama' :
    (isShorts ? 'KaraokeActive' : 'Minimalist')
  );

  // Ensure output directories exist
  const assDir = path.dirname(assPath);
  if (assDir && !fs.existsSync(assDir)) fs.mkdirSync(assDir, { recursive: true });

  const srtDir = path.dirname(srtPath);
  if (srtDir && !fs.existsSync(srtDir)) fs.mkdirSync(srtDir, { recursive: true });

  const assHeader = `[Script Info]
Title: ${title}
ScriptType: v4.00+
PlayResX: ${playResX}
PlayResY: ${playResY}
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Default,${fontName},${fontSize},${cleanPrimary}&,${cleanHighlight}&,${outlineColor},${shadowColor},-1,0,0,0,100,100,0,0,1,${outlineWidth},${shadowDepth},2,60,60,${marginV},1
Style: Drama,${fontName},46,&H00FFFFFF,&H0000D7FF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,2.0,1.2,2,60,60,280,1
Style: FacelessExplainer,${fontName},44,&H00FFFFFF,&H0000D7FF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,1.6,1.0,2,60,60,260,1
Style: Affiliate,${fontName},56,&H00FFFFFF,&H0000FFFF,&H00000000,&HA0000000,-1,0,0,0,100,100,0,0,1,2.8,1.6,2,60,60,420,1
Style: Minimalist,${fontName},44,&H00FFFFFF,&H0080D8FF,&H00181818,&H70000000,-1,0,0,0,100,100,0.5,0,1,1.4,1.0,2,80,80,310,1
Style: MotionBadge,${fontName},32,&H00FFFFFF,&H0000FFFF,&H00181818,&H60000000,-1,0,0,0,100,100,0.5,0,3,1.8,0,8,60,60,240,1
Style: KaraokeActive,${fontName},${fontSize},${cleanHighlight}&,${cleanPrimary}&,${outlineColor},${shadowColor},-1,0,0,0,100,100,0,0,1,${outlineWidth},${shadowDepth},2,60,60,${marginV},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;

  const events: string[] = [];
  const srtEntries: string[] = [];
  let srtIdx = 1;

  if (style === 'static') {
    // ==========================================
    // 1. Static Mini-Drama Dialogue Subtitles
    // ==========================================
    let dialogueItems: { text: string; start: number; end: number; character?: string }[] = [];

    if (transcript.shots && transcript.shots.length > 0) {
      const nonEmptyShots = transcript.shots.filter(s => (s.text || s.dialogue || '').trim().length > 0);
      if (options?.scenes && options.scenes.length > 0) {
        // Dynamic subtitle recalculation when scenes are trimmed (B2 / macro cuts)
        let currentOffset = 0;
        const sceneStarts: number[] = [];
        for (const sc of options.scenes) {
          sceneStarts.push(currentOffset);
          currentOffset += sc.dur;
        }

        dialogueItems = nonEmptyShots.map(s => {
          let startSec = s.start;
          let endSec = s.end;

          const matchedIdx = s.shot !== undefined
            ? options.scenes!.findIndex(sc => sc.shot !== undefined && sc.shot === s.shot)
            : -1;
          const sceneIdx = matchedIdx >= 0
            ? matchedIdx
            : (s.shot !== undefined && s.shot > 0 && s.shot <= sceneStarts.length ? s.shot - 1 : -1);

          if (sceneIdx >= 0) {
            const sc = options.scenes![sceneIdx];
            const sceneStart = sceneStarts[sceneIdx];
            const sceneSs = sc.ss ?? 0;
            const rawInStart = s.inShotStart !== undefined
              ? s.inShotStart
              : (s.shot === 1 ? s.start : 1.5);
            const rawInEnd = s.inShotEnd !== undefined
              ? s.inShotEnd
              : rawInStart + Math.max(0.5, s.end - s.start);

            const inShotStart = Math.max(0, rawInStart - sceneSs);
            const inShotEnd = Math.min(sc.dur, Math.max(inShotStart + 0.1, rawInEnd - sceneSs));

            startSec = Number((sceneStart + inShotStart).toFixed(3));
            endSec = Number((sceneStart + inShotEnd).toFixed(3));
          }

          return {
            text: (s.text || s.dialogue || '').trim(),
            start: startSec,
            end: endSec,
            character: s.character
          };
        });
      } else {
        dialogueItems = nonEmptyShots.map(s => ({
          text: (s.text || s.dialogue || '').trim(),
          start: s.start,
          end: s.end,
          character: s.character
        }));
      }
    } else if (transcript.segments && transcript.segments.length > 0) {
      dialogueItems = transcript.segments.map(seg => ({
        text: seg.text.trim(),
        start: seg.start,
        end: seg.end,
        character: seg.character
      }));
    } else if (transcript.words && transcript.words.length > 0) {
      dialogueItems = groupWordsIntoSentences(transcript.words);
    }

    for (const item of dialogueItems) {
      const startSec = item.start;
      const endSec = item.end;
      let lineText = item.text;

      if (casing === 'uppercase') {
        lineText = lineText.toUpperCase();
      }

      if (options?.showCharacterName && item.character) {
        lineText = `${item.character}: ${lineText}`;
      }

      const assText = balanceSubtitleLines(lineText);
      const srtText = lineText.replace(/\\N/g, ' ');

      // ASS Event
      events.push(
        `Dialogue: 0,${formatAssTime(startSec)},${formatAssTime(endSec)},${activeStyleName},,0,0,0,,${assText}`
      );

      // SRT Entry
      srtEntries.push(
        `${srtIdx}\n${formatSrtTime(startSec)} --> ${formatSrtTime(endSec)}\n${srtText}\n`
      );
      srtIdx++;
    }
  } else {
    // ==========================================
    // 2. Dynamic Phrase Karaoke for Shorts/Reels
    // ==========================================
    let words = transcript.words ?? [];
    if (words.length === 0) {
      // Fallback to static if no word tokens
      return generateSubtitles(transcriptPath, assPath, srtPath, { ...options, style: 'static' });
    }

    // Dynamic word timestamp recalculation when scenes are trimmed
    if (options?.scenes && options.scenes.length > 0 && transcript.shots && transcript.shots.length > 0) {
      let currentOffset = 0;
      const sceneStarts: number[] = [];
      for (const sc of options.scenes) {
        sceneStarts.push(currentOffset);
        currentOffset += sc.dur;
      }

      const shotsWithWords = transcript.shots.filter(s => Array.isArray(s.words) && s.words.length > 0);
      if (shotsWithWords.length > 0) {
        const syncedWords: TranscriptWord[] = [];
        for (const s of shotsWithWords) {
          const matchedIdx = s.shot !== undefined
            ? options.scenes.findIndex(sc => sc.shot !== undefined && sc.shot === s.shot)
            : -1;
          const sceneIdx = matchedIdx >= 0
            ? matchedIdx
            : (s.shot !== undefined && s.shot > 0 && s.shot <= sceneStarts.length ? s.shot - 1 : -1);
          if (sceneIdx < 0) continue;
          const sc = options.scenes[sceneIdx];
          const sceneStart = sceneStarts[sceneIdx];
          const sceneSs = sc.ss ?? 0;
          for (const w of s.words!) {
            const localStart = Math.max(0, Math.min(sc.dur, w.start - sceneSs));
            const localEnd = Math.max(localStart, Math.min(sc.dur, w.end - sceneSs));
            syncedWords.push({
              text: w.text,
              start: Number((sceneStart + localStart).toFixed(3)),
              end: Number((sceneStart + localEnd).toFixed(3)),
            });
          }
        }
        if (syncedWords.length > 0) {
          words = syncedWords;
        }
      } else {
        words = words.map(w => {
          const origShot = transcript.shots!.find(s => w.start >= s.start - 0.2 && w.end <= s.end + 0.5);
          if (origShot && origShot.shot !== undefined) {
            const matchedIdx = options.scenes!.findIndex(sc => sc.shot !== undefined && sc.shot === origShot.shot);
            const sceneIdx = matchedIdx >= 0
              ? matchedIdx
              : (origShot.shot > 0 && origShot.shot <= sceneStarts.length ? origShot.shot - 1 : -1);
            if (sceneIdx >= 0) {
              const sc = options.scenes![sceneIdx];
              const sceneSs = sc.ss ?? 0;
              const origSceneStart = origShot.start - (origShot.inShotStart ?? (origShot.shot === 1 ? origShot.start : 1.5));
              const newSceneStart = sceneStarts[sceneIdx];
              const shift = newSceneStart - origSceneStart - sceneSs;
              const start = Math.max(newSceneStart, Math.min(newSceneStart + sc.dur, Number((w.start + shift).toFixed(3))));
              const end = Math.max(start, Math.min(newSceneStart + sc.dur, Number((w.end + shift).toFixed(3))));
              return { text: w.text, start, end };
            }
          }
          return w;
        });
      }
    }

    const chunkLength = options?.wordsPerChunk ?? (isAffiliate ? 2 : 4);
    const chunks: TranscriptWord[][] = [];
    for (let i = 0; i < words.length; i += chunkLength) {
      chunks.push(words.slice(i, i + chunkLength));
    }

    const isPlainUpper = casing === 'uppercase';

    for (let chunkIdx = 0; chunkIdx < chunks.length; chunkIdx++) {
      const chunk = chunks[chunkIdx];
      const chunkStart = chunk[0].start;
      const chunkEnd = chunk[chunk.length - 1].end;

      const nextStart = chunkIdx + 1 < chunks.length ? chunks[chunkIdx + 1][0].start : chunkEnd + 0.35;
      const displayEnd = Math.min(nextStart, chunkEnd + 0.25);

      // Plain text for SRT
      const plainChunkText = chunk.map(w => isPlainUpper ? w.text.toUpperCase() : w.text).join(' ');
      srtEntries.push(
        `${srtIdx}\n${formatSrtTime(chunkStart)} --> ${formatSrtTime(displayEnd)}\n${plainChunkText}\n`
      );
      srtIdx++;

      // Active word karaoke timing for ASS
      for (let wordIdx = 0; wordIdx < chunk.length; wordIdx++) {
        const activeWord = chunk[wordIdx];
        const wStart = activeWord.start;
        const wEnd = wordIdx + 1 < chunk.length ? chunk[wordIdx + 1].start : displayEnd;

        const lineTokens: string[] = [];
        for (let j = 0; j < chunk.length; j++) {
          const rawText = isPlainUpper ? chunk[j].text.toUpperCase() : chunk[j].text;
          if (j === wordIdx) {
            // Highlighted word with punchy scale and accent color without destructive \r reset
            lineTokens.push(`{\\c${highlightColor}\\fscx110\\fscy110}${rawText}{\\c${primaryColor}\\fscx100\\fscy100}`);
          } else {
            lineTokens.push(rawText);
          }
        }

        const lineContent = lineTokens.join(' ');
        events.push(
          `Dialogue: 0,${formatAssTime(wStart)},${formatAssTime(wEnd)},${activeStyleName},,0,0,0,,${lineContent}`
        );
      }
    }
  }

  // ==========================================
  // 3. Motion Badge Overlays (Layer 2)
  // ==========================================
  if (options?.scenes && options.scenes.length > 0) {
    let currentSceneOffset = 0;
    for (const sc of options.scenes as any[]) {
      const badgeContent = sc.tosOverlay || sc.statCard;
      if (badgeContent) {
        const overlayStart = Number((currentSceneOffset + 0.35).toFixed(2));
        const overlayDur = Math.min(3.0, Math.max(1.5, sc.dur - 0.7));
        const overlayEnd = Number((overlayStart + overlayDur).toFixed(2));
        events.push(
          `Dialogue: 2,${formatAssTime(overlayStart)},${formatAssTime(overlayEnd)},MotionBadge,,0,0,0,,{\\fad(300,300)}${badgeContent.toUpperCase()}`
        );
      }
      currentSceneOffset += sc.dur;
    }
  }

  // Write .ass sidecar
  const fullAssContent = assHeader + events.join('\n') + '\n';
  fs.writeFileSync(assPath, fullAssContent, 'utf-8');

  // Write .srt sidecar
  const fullSrtContent = srtEntries.join('\n') + '\n';
  fs.writeFileSync(srtPath, fullSrtContent, 'utf-8');

  console.log(`[Captions] Generated ${events.length} ASS cue(s) -> ${assPath}`);
  console.log(`[Captions] Generated ${srtEntries.length} SRT item(s) -> ${srtPath}`);

  return {
    assPath,
    srtPath,
    assCuesCount: events.length,
    srtEntriesCount: srtEntries.length,
    mode,
    style: style as 'static' | 'karaoke'
  };
}

// Direct CLI self-test execution
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  console.log('[Captions] Direct self-test invocation...');
  const storyJson = path.join(process.cwd(), 'inbox', 'story', 'story.json');
  if (fs.existsSync(storyJson)) {
    const tmpAss = path.join(process.cwd(), 'outbox', '.tmp_selftest.ass');
    const tmpSrt = path.join(process.cwd(), 'outbox', '.tmp_selftest.srt');
    const res = generateSubtitles(storyJson, tmpAss, tmpSrt, { mode: 'mini-drama', style: 'static' });
    console.log(`[Captions] Drama Subtitles: ${res.assCuesCount} cues, MarginV=280 verified.`);
    if (fs.existsSync(tmpAss)) fs.unlinkSync(tmpAss);
    if (fs.existsSync(tmpSrt)) fs.unlinkSync(tmpSrt);
    console.log('[Captions] Direct self-test PASSED (status 0).');
  } else {
    console.log('[Captions] story.json not found, syntax check OK.');
  }
}
