/**
 * HermiEditor - TypeScript Motion Card Renderer
 * Procedural motion design engine for title cards, stat cards, and info cards.
 * Supports:
 * - Alpha-channel transparent video export (.webm / .mov).
 * - Direct video overlay with smooth animated entrance/exit transitions.
 * - Dynamic typography, glassmorphism, accent badges, and metric highlights.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { formatAssTime } from '../subtitles/captions.js';

export type CardPosition =
  | 'top-left'
  | 'top-right'
  | 'bottom-left'
  | 'bottom-right'
  | 'lower-third'
  | 'center'
  | { x: number; y: number };

export type CardAnimation = 'slide-up' | 'slide-down' | 'slide-left' | 'fade' | 'none';

export interface MotionCardBaseOptions {
  cardWidth?: number;
  cardHeight?: number;
  startTime?: number;     // start timestamp in seconds (default: 0)
  duration?: number;      // active duration in seconds (default: 3)
  fadeDuration?: number;  // fade / slide transition in seconds (default: 0.35)
  animation?: CardAnimation;
  position?: CardPosition;

  // Theming & Palette
  backgroundColor?: string; // hex e.g. '#1e1e2e'
  borderColor?: string;     // hex e.g. '#89b4fa'
  accentColor?: string;     // hex e.g. '#00d7ff' or '#a6e3a1'
  textColor?: string;       // hex e.g. '#ffffff'
  fontFamily?: string;      // default 'Liberation Sans' or 'Arial'
  playResX?: number;        // default 1920 (horizontal) or 1080 (vertical)
  playResY?: number;        // default 1080 (horizontal) or 1920 (vertical)
  borderWidth?: number;     // default 2
  borderRadius?: number;    // default 16
  bgOpacity?: number;       // default 0.85 (0.0 to 1.0)

  // Direct overlay onto footage
  inputVideoPath?: string;
  outputVideoPath?: string;

  // Alpha-channel standalone video deliverable
  alphaVideoPath?: string;

  // Explicit ASS destination path
  assFilePath?: string;
}

export interface TitleCardOptions extends MotionCardBaseOptions {
  type: 'title';
  title: string;
  subtitle?: string;
  badge?: string;
  category?: string;
}

export interface StatCardOptions extends MotionCardBaseOptions {
  type: 'stat';
  value: string;         // e.g. "+142%", "$45,000", "8:15 AM"
  label: string;         // e.g. "PRODUCTIVITY SURGE"
  sublabel?: string;     // e.g. "Q4 Benchmark"
  badge?: string;        // e.g. "▲ LIVE" or "NEW RECORD"
  trend?: 'up' | 'down' | 'neutral';
}

export interface InfoCardOptions extends MotionCardBaseOptions {
  type: 'info';
  title: string;
  body: string;
  badge?: string;
  tag?: string;
}

export type MotionCardOptions = TitleCardOptions | StatCardOptions | InfoCardOptions;

export interface MotionRenderResult {
  assPath: string;
  alphaVideoPath?: string;
  outputVideoPath?: string;
  width: number;
  height: number;
  duration: number;
  type: 'title' | 'stat' | 'info';
}

/**
 * Converts standard CSS Hex (#RRGGBB or #RGB) into ASS BGR format &H00BBGGRR&.
 */
export function hexToAssColor(hex: string, alphaByte = '00'): string {
  let cleaned = hex.replace(/^#/, '').trim();
  if (cleaned.length === 3) {
    cleaned = cleaned.split('').map(c => c + c).join('');
  }
  if (cleaned.length !== 6) {
    return `&H${alphaByte}FFFFFF&`;
  }
  const r = cleaned.substring(0, 2).toUpperCase();
  const g = cleaned.substring(2, 4).toUpperCase();
  const b = cleaned.substring(4, 6).toUpperCase();
  const a = alphaByte.toUpperCase().padStart(2, '0');
  return `&H${a}${b}${g}${r}&`;
}

/**
 * Converts a float opacity (0.0 to 1.0) into an ASS alpha byte hex (00=opaque, FF=transparent).
 */
export function opacityToAssAlpha(opacity: number): string {
  const clamped = Math.max(0, Math.min(1, opacity));
  const transparency = Math.round((1 - clamped) * 255);
  return transparency.toString(16).padStart(2, '0').toUpperCase();
}

/**
 * Calculates absolute top-left (x, y) coordinates for the card based on position presets.
 */
export function calculateCoordinates(
  position: CardPosition,
  cardW: number,
  cardH: number,
  canvasW: number,
  canvasH: number
): { x: number; y: number } {
  if (typeof position === 'object') {
    return { x: position.x, y: position.y };
  }

  const marginX = Math.round(canvasW * 0.05); // 5% safe zone margin
  const marginY = Math.round(canvasH * 0.06);

  switch (position) {
    case 'top-left':
      return { x: marginX, y: marginY };
    case 'top-right':
      return { x: canvasW - cardW - marginX, y: marginY };
    case 'bottom-left':
      return { x: marginX, y: canvasH - cardH - marginY };
    case 'bottom-right':
      return { x: canvasW - cardW - marginX, y: canvasH - cardH - marginY };
    case 'center':
      return { x: Math.round((canvasW - cardW) / 2), y: Math.round((canvasH - cardH) / 2) };
    case 'lower-third':
    default:
      return { x: marginX, y: canvasH - cardH - marginY - 60 };
  }
}

/**
 * Generates an ASS vector drawing path for a rectangle with optional rounded corners.
 */
function createRoundedRectVector(w: number, h: number, r: number): string {
  const safeR = Math.min(r, Math.floor(w / 2), Math.floor(h / 2));
  if (safeR <= 0) {
    return `m 0 0 l ${w} 0 l ${w} ${h} l 0 ${h}`;
  }
  // Rounded rectangle using ASS bezier control curves
  return `m ${safeR} 0 ` +
    `l ${w - safeR} 0 ` +
    `b ${w} 0 ${w} ${safeR} ${w} ${safeR} ` +
    `l ${w} ${h - safeR} ` +
    `b ${w} ${h} ${w - safeR} ${h} ${w - safeR} ${h} ` +
    `l ${safeR} ${h} ` +
    `b 0 ${h} 0 ${h - safeR} 0 ${h - safeR} ` +
    `l 0 ${safeR} ` +
    `b 0 0 ${safeR} 0 ${safeR} 0`;
}

/**
 * Builds the ASS script string for the motion card.
 */
export function generateMotionCardAss(options: MotionCardOptions): string {
  const canvasW = options.playResX ?? 1920;
  const canvasH = options.playResY ?? 1080;
  const fontName = options.fontFamily ?? 'Arial';

  const defaultW = options.type === 'stat' ? 520 : 640;
  const defaultH = options.type === 'stat' ? 240 : 220;

  const cardW = options.cardWidth ?? defaultW;
  const cardH = options.cardHeight ?? defaultH;
  const positionPreset = options.position ?? (options.type === 'stat' ? 'top-right' : 'lower-third');
  const { x, y } = calculateCoordinates(positionPreset, cardW, cardH, canvasW, canvasH);

  const startTime = options.startTime ?? 0.0;
  const duration = options.duration ?? 3.5;
  const endTime = startTime + duration;
  const fadeDuration = options.fadeDuration ?? 0.35;
  const fadeMs = Math.round(fadeDuration * 1000);
  const animation = options.animation ?? 'slide-up';

  // Colors
  const bgHex = options.backgroundColor ?? '#181825';
  const borderHex = options.borderColor ?? '#89b4fa';
  const textHex = options.textColor ?? '#ffffff';
  const accentHex = options.accentColor ?? (options.type === 'stat' ? '#a6e3a1' : '#00d7ff');
  const bgOpacity = options.bgOpacity ?? 0.88;

  const bgAlpha = opacityToAssAlpha(bgOpacity);
  const assBgColor = hexToAssColor(bgHex, bgAlpha);
  const assBorderColor = hexToAssColor(borderHex, '00');
  const assTextColor = hexToAssColor(textHex, '00');
  const assAccentColor = hexToAssColor(accentHex, '00');
  const assSubtextColor = hexToAssColor('#a6adc8', '00');
  const assShadowColor = '&H90000000';

  // Animation movement tag
  let moveTag = '';
  let posTag = '';

  switch (animation) {
    case 'slide-up':
      moveTag = `\\move(${x},${y + 40},${x},${y},0,${fadeMs})`;
      break;
    case 'slide-down':
      moveTag = `\\move(${x},${y - 40},${x},${y},0,${fadeMs})`;
      break;
    case 'slide-left':
      moveTag = `\\move(${x + 50},${y},${x},${y},0,${fadeMs})`;
      break;
    case 'fade':
    case 'none':
    default:
      posTag = `\\pos(${x},${y})`;
      break;
  }

  const animBase = moveTag ? `${moveTag}\\fad(${fadeMs},${fadeMs})` : `${posTag}\\fad(${fadeMs},${fadeMs})`;

  // Vector card shape
  const cardVector = createRoundedRectVector(cardW, cardH, options.borderRadius ?? 16);

  const startAss = formatAssTime(startTime);
  const endAss = formatAssTime(endTime);

  const assLines: string[] = [];

  assLines.push(`[Script Info]`);
  assLines.push(`Title: Procedural Motion Card`);
  assLines.push(`ScriptType: v4.00+`);
  assLines.push(`PlayResX: ${canvasW}`);
  assLines.push(`PlayResY: ${canvasH}`);
  assLines.push(`ScaledBorderAndShadow: yes`);
  assLines.push(``);
  assLines.push(`[V4+ Styles]`);
  assLines.push(`Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding`);
  assLines.push(`Style: CardBase,${fontName},10,${assBgColor},&H00000000,${assBorderColor},${assShadowColor},-1,0,0,0,100,100,0,0,1,${options.borderWidth ?? 2},4,7,0,0,0,1`);
  assLines.push(`Style: BadgeStyle,${fontName},18,${assAccentColor},&H00000000,&H00000000,&H00000000,-1,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1`);
  assLines.push(`Style: TitleStyle,${fontName},34,${assTextColor},&H00000000,&H00000000,${assShadowColor},-1,0,0,0,100,100,0,0,1,0.5,2,7,0,0,0,1`);
  assLines.push(`Style: SubStyle,${fontName},20,${assSubtextColor},&H00000000,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1`);
  assLines.push(`Style: StatNumStyle,${fontName},52,${assAccentColor},&H00000000,&H00000000,${assShadowColor},-1,0,0,0,100,100,0,0,1,1,2,7,0,0,0,1`);
  assLines.push(``);
  assLines.push(`[Events]`);
  assLines.push(`Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text`);

  // Layer 0: Background Card
  assLines.push(`Dialogue: 0,${startAss},${endAss},CardBase,,0,0,0,,{${animBase}\\p1}${cardVector}{\\p0}`);

  // Layer 1: Content Elements
  if (options.type === 'title') {
    const titleOpts = options as TitleCardOptions;
    let textCursorY = y + 28;

    if (titleOpts.badge || titleOpts.category) {
      const badgeText = (titleOpts.badge || titleOpts.category || '').toUpperCase();
      const badgeAnim = animBase.replace(new RegExp(`\\b${y}\\b`, 'g'), String(textCursorY));
      assLines.push(`Dialogue: 1,${startAss},${endAss},BadgeStyle,,0,0,0,,{${badgeAnim}\\pos(${x + 32},${textCursorY})}${badgeText}`);
      textCursorY += 32;
    }

    const titleAnim = animBase.replace(new RegExp(`\\b${y}\\b`, 'g'), String(textCursorY));
    assLines.push(`Dialogue: 1,${startAss},${endAss},TitleStyle,,0,0,0,,{${titleAnim}\\pos(${x + 32},${textCursorY})}${titleOpts.title}`);

    if (titleOpts.subtitle) {
      textCursorY += 46;
      const subAnim = animBase.replace(new RegExp(`\\b${y}\\b`, 'g'), String(textCursorY));
      assLines.push(`Dialogue: 1,${startAss},${endAss},SubStyle,,0,0,0,,{${subAnim}\\pos(${x + 32},${textCursorY})}${titleOpts.subtitle}`);
    }
  } else if (options.type === 'stat') {
    const statOpts = options as StatCardOptions;
    let textCursorY = y + 26;

    if (statOpts.badge) {
      const badgeAnim = animBase.replace(new RegExp(`\\b${y}\\b`, 'g'), String(textCursorY));
      assLines.push(`Dialogue: 1,${startAss},${endAss},BadgeStyle,,0,0,0,,{${badgeAnim}\\pos(${x + 32},${textCursorY})}${statOpts.badge}`);
      textCursorY += 28;
    }

    // Big Stat Number
    const numAnim = animBase.replace(new RegExp(`\\b${y}\\b`, 'g'), String(textCursorY));
    assLines.push(`Dialogue: 1,${startAss},${endAss},StatNumStyle,,0,0,0,,{${numAnim}\\pos(${x + 32},${textCursorY})}${statOpts.value}`);

    // Stat Label & Sublabel
    textCursorY += 60;
    const labelAnim = animBase.replace(new RegExp(`\\b${y}\\b`, 'g'), String(textCursorY));
    assLines.push(`Dialogue: 1,${startAss},${endAss},TitleStyle,,0,0,0,,{${labelAnim}\\fs24\\pos(${x + 34},${textCursorY})}${statOpts.label.toUpperCase()}`);

    if (statOpts.sublabel) {
      textCursorY += 32;
      const subAnim = animBase.replace(new RegExp(`\\b${y}\\b`, 'g'), String(textCursorY));
      assLines.push(`Dialogue: 1,${startAss},${endAss},SubStyle,,0,0,0,,{${subAnim}\\fs18\\pos(${x + 34},${textCursorY})}${statOpts.sublabel}`);
    }
  } else if (options.type === 'info') {
    const infoOpts = options as InfoCardOptions;
    let textCursorY = y + 28;

    if (infoOpts.badge || infoOpts.tag) {
      const badgeText = (infoOpts.badge || infoOpts.tag || '').toUpperCase();
      const badgeAnim = animBase.replace(new RegExp(`\\b${y}\\b`, 'g'), String(textCursorY));
      assLines.push(`Dialogue: 1,${startAss},${endAss},BadgeStyle,,0,0,0,,{${badgeAnim}\\pos(${x + 32},${textCursorY})}${badgeText}`);
      textCursorY += 30;
    }

    const titleAnim = animBase.replace(new RegExp(`\\b${y}\\b`, 'g'), String(textCursorY));
    assLines.push(`Dialogue: 1,${startAss},${endAss},TitleStyle,,0,0,0,,{${titleAnim}\\pos(${x + 32},${textCursorY})}${infoOpts.title}`);

    textCursorY += 46;
    const bodyAnim = animBase.replace(new RegExp(`\\b${y}\\b`, 'g'), String(textCursorY));
    assLines.push(`Dialogue: 1,${startAss},${endAss},SubStyle,,0,0,0,,{${bodyAnim}\\pos(${x + 32},${textCursorY})}${infoOpts.body}`);
  }

  return assLines.join('\n') + '\n';
}

function toFfmpegFilterPath(filePath: string): string {
  const rel = path.relative(process.cwd(), filePath).replace(/\\/g, '/');
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
    return rel;
  }
  return filePath.replace(/\\/g, '/').replace(/:/g, '\\:');
}

/**
 * Main procedural motion card renderer.
 * Outputs ASS file and can render transparent alpha-channel video or direct video overlay.
 */
export async function renderMotionCard(options: MotionCardOptions): Promise<MotionRenderResult> {
  const canvasW = options.playResX ?? 1920;
  const canvasH = options.playResY ?? 1080;
  const duration = (options.startTime ?? 0) + (options.duration ?? 3.5);

  const assContent = generateMotionCardAss(options);
  const assPath = options.assFilePath ?? path.join('outbox', `.tmp_motion_card_${Date.now()}.ass`);

  const assDir = path.dirname(assPath);
  if (assDir && !fs.existsSync(assDir)) {
    fs.mkdirSync(assDir, { recursive: true });
  }

  fs.writeFileSync(assPath, assContent, 'utf-8');
  console.log(`[MotionRenderer] Procedural ASS script generated -> ${assPath}`);
  const filterAssPath = toFfmpegFilterPath(assPath);

  // 1. Direct overlay onto video if requested
  if (options.inputVideoPath && options.outputVideoPath) {
    if (!fs.existsSync(options.inputVideoPath)) {
      throw new Error(`[MotionRenderer] Input video not found: ${options.inputVideoPath}`);
    }

    const outDir = path.dirname(options.outputVideoPath);
    if (outDir && !fs.existsSync(outDir)) {
      fs.mkdirSync(outDir, { recursive: true });
    }

    console.log(`[MotionRenderer] Overlaying motion card onto: ${options.inputVideoPath}...`);
    const assFilter = `ass=filename='${filterAssPath}'`;

    const res = spawnSync('ffmpeg', [
      '-y',
      '-i', options.inputVideoPath.replace(/\\/g, '/'),
      '-vf', assFilter,
      '-c:a', 'copy',
      options.outputVideoPath.replace(/\\/g, '/')
    ], { stdio: 'pipe' });

    if (res.status !== 0) {
      throw new Error(`[MotionRenderer] Direct video overlay failed: ${res.stderr?.toString()}`);
    }
    console.log(`[MotionRenderer] Video with card overlay rendered to: ${options.outputVideoPath}`);
  }

  // 2. Alpha-channel transparent video export if requested
  if (options.alphaVideoPath) {
    const alphaDir = path.dirname(options.alphaVideoPath);
    if (alphaDir && !fs.existsSync(alphaDir)) {
      fs.mkdirSync(alphaDir, { recursive: true });
    }

    const assFilter = `ass=filename='${filterAssPath}'`;
    const ext = path.extname(options.alphaVideoPath).toLowerCase();
    let ffmpegArgs: string[];

    if (ext === '.mov') {
      // ProRes 4444 or QuickTime Animation (qtrle) for instant transparent alpha
      ffmpegArgs = [
        '-y',
        '-f', 'lavfi',
        '-i', `color=c=black@0.0:s=${canvasW}x${canvasH}:d=${duration},format=rgba`,
        '-vf', assFilter,
        '-c:v', 'qtrle',
        options.alphaVideoPath.replace(/\\/g, '/')
      ];
    } else {
      // WebM VP9 with yuva420p transparent alpha
      ffmpegArgs = [
        '-y',
        '-f', 'lavfi',
        '-i', `color=c=black@0.0:s=${canvasW}x${canvasH}:d=${duration},format=rgba`,
        '-vf', assFilter,
        '-c:v', 'libvpx-vp9',
        '-pix_fmt', 'yuva420p',
        '-deadline', 'realtime',
        '-cpu-used', '8',
        options.alphaVideoPath.replace(/\\/g, '/')
      ];
    }

    console.log(`[MotionRenderer] Rendering alpha-channel video: ${options.alphaVideoPath}...`);
    const alphaRes = spawnSync('ffmpeg', ffmpegArgs, { stdio: 'pipe' });
    if (alphaRes.status !== 0) {
      throw new Error(`[MotionRenderer] Alpha video render failed: ${alphaRes.stderr?.toString()}`);
    }
    console.log(`[MotionRenderer] Alpha video rendered -> ${options.alphaVideoPath}`);
  }

  return {
    assPath,
    alphaVideoPath: options.alphaVideoPath,
    outputVideoPath: options.outputVideoPath,
    width: canvasW,
    height: canvasH,
    duration,
    type: options.type
  };
}

/**
 * Convenience helper to render a Title / Chapter card.
 */
export async function renderTitleCard(options: Omit<TitleCardOptions, 'type'>): Promise<MotionRenderResult> {
  return renderMotionCard({ ...options, type: 'title' });
}

/**
 * Convenience helper to render a Metric / Stat card.
 */
export async function renderStatCard(options: Omit<StatCardOptions, 'type'>): Promise<MotionRenderResult> {
  return renderMotionCard({ ...options, type: 'stat' });
}

/**
 * Convenience helper to render an Info / Callout card.
 */
export async function renderInfoCard(options: Omit<InfoCardOptions, 'type'>): Promise<MotionRenderResult> {
  return renderMotionCard({ ...options, type: 'info' });
}

// Direct CLI self-test execution
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  (async () => {
    console.log('[MotionRenderer] Direct self-test invocation...');
    const tmpAss = path.join(process.cwd(), 'outbox', '.tmp_motion_selftest.ass');
    const res = await renderTitleCard({
      title: 'HERMIEDITOR TS MOTION ENGINE',
      subtitle: 'Self-test verification run',
      badge: 'VERIFIED',
      duration: 2.0,
      assFilePath: tmpAss
    });
    console.log(`[MotionRenderer] Generated motion card ASS: ${res.assPath}`);
    if (fs.existsSync(tmpAss)) fs.unlinkSync(tmpAss);
    console.log('[MotionRenderer] Direct self-test PASSED (status 0).');
  })().catch(err => {
    console.error('[MotionRenderer] Self-test failed:', err);
    process.exit(1);
  });
}
