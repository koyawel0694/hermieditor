#!/usr/bin/env node
/**
 * HermiEditor Unified TypeScript CLI Orchestrator.
 * High-speed video editing engine built on Node.js / TypeScript.
 *
 * Usage:
 *   npx tsx ts-engine/cli.ts --project inbox/story --drama
 *   npx tsx ts-engine/cli.ts --project inbox/demo --aspect-ratio 16:9
 *   npx tsx ts-engine/cli.ts --project inbox/parot --drama --dry-run      # read-only plan
 *   npx tsx ts-engine/cli.ts --project inbox/parot --drama --tiers        # also preview + hq
 *
 * Output layout (docs/CONTRACT.md section 6):
 *   <outbox>/<slug>/<slug>-final.mp4
 *   <outbox>/<slug>/sidecars/{<slug>.ass,<slug>.srt,<slug>_beat_map.csv,render_log.json}
 *   <outbox>/<slug>/variants/{<slug>-under20mb.mp4,<slug>-hq-48mb.mp4}   (only with --tiers)
 * Temp files live in <editorDir>/.tmp/<slug>-<runId>/ and are removed when the run ends.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import {
  detectBestEncoder,
  getEncoderProbeLog,
} from './core/hardware.js';
import {
  resolveOutboxPaths,
  ensureOutboxDirs,
  encodeTimeline,
  muxMaster,
  encodeTiers,
  resolveSceneTimingAndFilter,
  isMacroCutaway,
  type Scene,
  type ArchetypeProfile,
  type OutboxPaths,
} from './core/pipeline.js';
import {
  syncScriptToDirectorPlan,
  findAssetManifest,
  findScriptFile,
  parseMasterVideoScript,
  type ParsedScript,
} from './core/script-parser.js';
import { resolveStudioDirs, isValidSlug, promptPackDir } from './core/studio-paths.js';
import {
  computeSpeechTrim,
  computeReactionTrim,
  extractShotClipSpeech,
  computePacingReport,
  detectClipLetterbox,
  prependCropFilter,
  detectProjectLanguage,
  ensureAutoTranscript,
  type PacingReport,
  type CropBox,
} from './core/pacing.js';
import { probeMedia } from './core/ffmpeg.js';
import {
  locateOrExtractVoiceover,
  buildMasterAudio,
  measureLoudness,
  probeDuration,
  findProjectBgm,
  findNicheBgm,
  loadNicheMusicConfig,
  normalizeNicheName,
  getStockBgmForArchetype,
  type SFXTrack,
  type BGMTrack,
} from './audio/mixer.js';
import { generateSubtitles } from './subtitles/captions.js';
import {
  renderTitleCard,
  renderStatCard,
} from './motion/renderer.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

interface CliConfig {
  slug: string;
  story?: string;
  episode?: string;
  projectDir: string;
  outboxDir: string;
  archetype: ArchetypeProfile;
  isDrama: boolean;
  aspectRatio: '9:16' | '16:9';
  style: string;
  dryRun: boolean;
  maxWorkers: number;
  motionCards: boolean;
  tiers: boolean;
  noTrim: boolean;
  allowSlow: boolean;
}

function parseCliArgs(): CliConfig {
  const { values } = parseArgs({
    options: {
      project: { type: 'string', short: 'p' },
      slug: { type: 'string', short: 's' },
      story: { type: 'string' },
      episode: { type: 'string', short: 'e' },
      archetype: { type: 'string' },
      drama: { type: 'boolean', default: false },
      'aspect-ratio': { type: 'string', default: '9:16' },
      style: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      'max-workers': { type: 'string', default: '4' },
      'motion-cards': { type: 'boolean', default: false },
      tiers: { type: 'boolean', default: false },
      'no-trim': { type: 'boolean', default: false },
      'allow-slow': { type: 'boolean', default: false },
      inbox: { type: 'string' },
      outbox: { type: 'string' },
    },
    allowPositionals: true,
  });

  const explicitSlug = values.slug;
  let explicitStory = values.story;
  let detectedEpisode = values.episode;

  let projectDir = '';

  if (values.project) {
    const rawProject = values.project.replace(/^["']|["']$/g, '');
    projectDir = path.isAbsolute(rawProject) ? rawProject : path.resolve(REPO_ROOT, rawProject);
  } else if (values.inbox) {
    projectDir = path.resolve(values.inbox);
  } else {
    const initialSlug = explicitStory || explicitSlug || 'story';
    projectDir = path.resolve(REPO_ROOT, 'inbox', initialSlug);
  }

  // Check if projectDir basename itself matches episode pattern (e.g. inbox/parot/ep01)
  const baseProjectName = path.basename(projectDir);
  const parentProjectName = path.basename(path.dirname(projectDir));
  if (!detectedEpisode && /^(?:ep|episode|e)[-_]?\d+$/i.test(baseProjectName)) {
    detectedEpisode = baseProjectName;
    if (!explicitStory && !explicitSlug && parentProjectName && parentProjectName.toLowerCase() !== 'inbox') {
      explicitStory = parentProjectName;
    }
  }

  // Handle nested project subdirectories (e.g. inbox/parot/parot or inbox/demo/clips)
  if (fs.existsSync(projectDir)) {
    const files = fs.readdirSync(projectDir);
    const hasClips = files.some(f => /\.(mp4|mov|mkv|webm)$/i.test(f));
    if (!hasClips) {
      const preferredSub = explicitSlug || explicitStory || '';
      const nestedSlugDir = preferredSub ? path.join(projectDir, preferredSub) : '';
      if (nestedSlugDir && fs.existsSync(nestedSlugDir) && fs.readdirSync(nestedSlugDir).some(f => /\.(mp4|mov|mkv|webm)$/i.test(f))) {
        projectDir = nestedSlugDir;
      } else {
        const subDirs = files.filter(f => {
          const full = path.join(projectDir, f);
          return fs.statSync(full).isDirectory() && !f.startsWith('.');
        });
        for (const sub of subDirs) {
          const subPath = path.join(projectDir, sub);
          if (fs.readdirSync(subPath).some(f => /\.(mp4|mov|mkv|webm)$/i.test(f))) {
            if (/^(?:ep|episode|e)[-_]?\d+$/i.test(sub) && !detectedEpisode) {
              detectedEpisode = sub;
            }
            projectDir = subPath;
            break;
          }
        }
      }
    }
  }

  // If episode still not detected, scan file names in projectDir for episode indicators (e.g. ep_01, e01, ep01)
  if (!detectedEpisode && fs.existsSync(projectDir)) {
    const files = fs.readdirSync(projectDir);
    for (const f of files) {
      const m = f.match(/(?:^|[\b_-])(ep(?:isode)?[-_]?\d+|e\d+)(?:[\b_.-]|$)/i);
      if (m) {
        detectedEpisode = m[1].toLowerCase();
        break;
      }
    }
  }

  // Determine final slug and story
  let slug = explicitSlug || explicitStory;
  if (!slug) {
    if (detectedEpisode && /^(?:ep|episode|e)[-_]?\d+$/i.test(path.basename(projectDir))) {
      slug = path.basename(path.dirname(projectDir));
    } else {
      slug = path.basename(projectDir);
    }
  }
  if (!slug || slug.toLowerCase() === 'inbox' || slug === '.') {
    slug = 'story';
  }

  // CONTRACT v1 slug: ^[a-z0-9_]{3,64}$. An explicit bad slug is an error; a folder name is normalized.
  if (!isValidSlug(slug)) {
    if (explicitSlug || explicitStory) {
      throw new Error(`Slug "${slug}" is not valid. Use 3-64 characters from a-z, 0-9 and _.`);
    }
    const normalized = slug.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 64);
    if (!isValidSlug(normalized)) {
      throw new Error(`Cannot derive a valid slug from folder "${slug}". Pass --slug <a-z0-9_, 3-64 chars>.`);
    }
    console.warn(`[TS-ENGINE] Folder name "${slug}" is not a contract slug; using "${normalized}".`);
    slug = normalized;
  }
  if (detectedEpisode && !/^[A-Za-z0-9_-]{1,32}$/.test(detectedEpisode)) {
    throw new Error(`Episode "${detectedEpisode}" is not valid. Use 1-32 characters from A-Z, a-z, 0-9, _ and -.`);
  }
  if (!fs.existsSync(projectDir) || !fs.statSync(projectDir).isDirectory()) {
    throw new Error(`Project folder not found: ${projectDir}`);
  }

  const story = explicitStory || slug;
  const episode = detectedEpisode;

  const outboxDir = values.outbox
    ? path.resolve(values.outbox)
    : path.resolve(REPO_ROOT, 'outbox');

  const hasCliExplicit = Boolean(
    values.drama ||
    (typeof values.archetype === 'string' && values.archetype.trim().length > 0) ||
    (typeof values.style === 'string' && values.style.trim().length > 0)
  );

  let archetype: ArchetypeProfile = 'faceless-explainer';

  if (hasCliExplicit) {
    const rawStyle = (values.archetype || values.style || '').toLowerCase();
    if (values.drama || rawStyle === 'mini-drama' || rawStyle === 'drama') {
      archetype = 'mini-drama';
    } else if (rawStyle === 'affiliate' || rawStyle === 'ugc' || rawStyle === 'commercial' || rawStyle === 'e-commerce') {
      archetype = 'affiliate';
    } else if (rawStyle === 'faceless-explainer' || rawStyle === 'explainer' || rawStyle === 'papercraft' || rawStyle === 'documentary') {
      archetype = 'faceless-explainer';
    } else {
      archetype = values.drama ? 'mini-drama' : 'faceless-explainer';
    }
  } else {
    // Check ASSET_MANIFEST.json for Archetype Auto-Detection
    const manifestCandidates = [
      path.join(projectDir, 'ASSET_MANIFEST.json'),
      path.join(REPO_ROOT, 'inbox', slug, 'ASSET_MANIFEST.json'),
      path.join(path.dirname(projectDir), 'ASSET_MANIFEST.json'),
    ];
    let detectedArchetype: ArchetypeProfile | null = null;
    for (const manifestPath of manifestCandidates) {
      if (fs.existsSync(manifestPath)) {
        try {
          const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
          const targetStr = String(
            manifest.project_archetype || manifest.archetype || manifest.genre || ''
          );
          if (/affiliate|e-commerce/i.test(targetStr)) {
            detectedArchetype = 'affiliate';
            break;
          } else if (/papercraft|explainer|diorama/i.test(targetStr)) {
            detectedArchetype = 'faceless-explainer';
            break;
          } else if (/drama|live-action/i.test(targetStr)) {
            detectedArchetype = 'mini-drama';
            break;
          }
        } catch (err) {
          console.warn(`[TS-ENGINE] Warning parsing ASSET_MANIFEST.json at ${manifestPath}:`, err);
        }
      }
    }
    if (detectedArchetype) {
      archetype = detectedArchetype;
      console.log(`[TS-ENGINE] Auto-detected archetype '${archetype}' from ASSET_MANIFEST.json`);
    } else {
      archetype = 'faceless-explainer';
    }
  }

  const isDrama = archetype === 'mini-drama';
  const style = archetype;
  const rawAspect = values['aspect-ratio'] ?? '9:16';
  if (rawAspect !== '9:16' && rawAspect !== '16:9') {
    throw new Error(`--aspect-ratio must be 9:16 or 16:9 (got "${rawAspect}").`);
  }
  const aspectRatio: '9:16' | '16:9' = rawAspect;
  const dryRun = Boolean(values['dry-run']);
  const rawWorkers = values['max-workers'] ?? '4';
  const maxWorkers = Number(rawWorkers);
  if (!/^\d+$/.test(rawWorkers) || maxWorkers < 1 || maxWorkers > 32) {
    throw new Error(`--max-workers must be a whole number from 1 to 32 (got "${rawWorkers}").`);
  }

  return {
    slug,
    story,
    episode,
    projectDir,
    outboxDir,
    archetype,
    isDrama,
    aspectRatio,
    style,
    dryRun,
    maxWorkers,
    motionCards: Boolean(values['motion-cards']),
    tiers: Boolean(values.tiers),
    noTrim: Boolean(values['no-trim']),
    allowSlow: Boolean(values['allow-slow']),
  };
}

export function detectTactileSfx(
  scenes: Scene[],
  repoRoot: string,
  archetype?: string,
  directorPlan?: any
): SFXTrack[] {
  const sfxList: SFXTrack[] = [];
  const catalogPath = path.join(repoRoot, 'my-sounds', 'catalog.json');
  let catalog: any[] = [];

  if (fs.existsSync(catalogPath)) {
    try {
      catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf-8'));
    } catch (err) {
      console.warn('[TS-AUDIO] Warning reading my-sounds/catalog.json:', err);
    }
  }

  const findSound = (relSubPath: string): string | null => {
    const fullPath = path.join(repoRoot, 'my-sounds', relSubPath);
    if (fs.existsSync(fullPath)) return fullPath;
    const directRel = path.join(repoRoot, relSubPath);
    if (fs.existsSync(directRel)) return directRel;
    return null;
  };

  let timelineCursor = 0;

  for (let idx = 0; idx < scenes.length; idx++) {
    const sc = scenes[idx];
    const name = path.basename(sc.src).toLowerCase();
    const desc = (sc.description || '').toLowerCase();
    const foley = (sc.tactileFoley || '').toLowerCase();
    const cue = (sc.sfxCue || '').toLowerCase();
    const beat = (sc.stageBeat || '').toLowerCase();
    const tos = (sc.tosOverlay || '').toLowerCase();
    const stat = (sc.statCard || '').toLowerCase();
    const combined = `${name} ${desc} ${foley} ${cue} ${beat} ${tos} ${stat}`;

    let matchedSoundPath: string | null = null;
    let gainDb = -2.5;
    let offset = 0.1;

    // 1. Explicit sfxCue / tactileFoley match directly into catalog
    if (sc.sfxCue || sc.tactileFoley) {
      const explicitText = `${sc.sfxCue || ''} ${sc.tactileFoley || ''}`.toLowerCase();
      for (const item of catalog) {
        const itemBase = item.filename.replace(/\.mp3$/i, '').toLowerCase();
        if (explicitText.includes(itemBase)) {
          const p = findSound(item.rel_path);
          if (p) {
            matchedSoundPath = p;
            break;
          }
        }
      }
    }

    // 2. High-precision semantic categories:
    // a) Water / liquid / dissolve / pour / swirl / scoop / tea / drop
    if (!matchedSoundPath && /water|liquid|dissolve|pour|swirl|scoop|splash|droplet|bubble|fizzy/i.test(combined)) {
      matchedSoundPath = findSound('explainer/bubble-pop.mp3') || findSound('explainer/pop-clean.mp3');
      gainDb = -3.0;
      offset = 0.1;
    }
    // b) Cart / CTA / basket / shop / price / buy / deal / order / checkout / purchase
    else if (!matchedSoundPath && /cart|cta|basket|shop|price|buy|deal|checkout|discount|order|purchase|sale/i.test(combined)) {
      matchedSoundPath = findSound('explainer/cash-register-cha-ching.mp3') || findSound('explainer/apple-pay-chime.mp3');
      gainDb = -2.0;
      offset = 0.15;
    }
    // c) Hook / myth / reveal / stat / badge / fda / record / peak
    else if (!matchedSoundPath && /hook|myth|reveal|stat|badge|fda|record|breakthrough|micronized|truth|verified/i.test(combined)) {
      matchedSoundPath = findSound('explainer/whoosh-transition-fast.mp3') || findSound('explainer/ding-bell-subtle.mp3') || findSound('chinese-drama/achievement_chime_reveal.mp3');
      gainDb = -2.5;
      offset = 0.1;
    }
    // d) Lift / dumbbell / strength / thud / impact / slam / heavy / drop / weight / door
    else if (!matchedSoundPath && /lift|dumbbell|strength|thud|impact|slam|heavy|weight|gym|door|crash/i.test(combined)) {
      matchedSoundPath = findSound('explainer/cinematic-thud-metric.mp3') || findSound('mini-drama/heavy-door-slam.mp3') || findSound('chinese-drama/cinematic_deep_impact.mp3');
      gainDb = -2.0;
      offset = 0.05;
    }
    // e) Cliffhanger / twist / secret / betrayal / suspense / shock / gasp
    else if (!matchedSoundPath && /cliffhanger|twist|secret|betrayal|suspense|shock|gasp|mystery|tension|heartbeat/i.test(combined)) {
      matchedSoundPath = findSound('mini-drama/suspense-tension-riser.mp3') || findSound('mini-drama/heartbeat-pulse-loop.mp3') || findSound('mini-drama/sudden-suspense-hit.mp3');
      gainDb = -3.0;
      offset = 0.1;
    }
    // f) Paper / book / journal / cardstock / page / leaf / flip / origami
    else if (!matchedSoundPath && /journal|book|paper|fern|page|cardstock|leaf|origami|document/i.test(combined)) {
      matchedSoundPath = findSound('explainer/page-turn-flip.mp3');
      gainDb = -2.0;
      offset = 0.1;
    }
    // g) Glass / shatter / break / champagne
    else if (!matchedSoundPath && /glass|shatter|champagne|break|fragile|crack/i.test(combined)) {
      matchedSoundPath = findSound('mini-drama/broken-glass-shatter.mp3');
      gainDb = -1.5;
      offset = 0.05;
    }
    // h) Click / toggle / tap / watch / tick / clock / caliper
    else if (!matchedSoundPath && /pocketwatch|watch|clock|tick|microscope|coffee|brass|steam|caliper|click|toggle|tap/i.test(combined)) {
      matchedSoundPath = findSound('explainer/mouse-click-clean.mp3');
      gainDb = -3.0;
      offset = 0.1;
    }
    // i) Storm / thunder / rumble
    else if (!matchedSoundPath && /bulb|shadow|wire|humidity|meter|flip|weather|storm|gauge|digital|thunder|rumble/i.test(combined)) {
      matchedSoundPath = findSound('mini-drama/thunder-rumble.mp3');
      gainDb = -3.5;
      offset = 0.0;
    }

    // 3. Keyword / Tag scoring across all 69 sounds in catalog if still unmatched
    if (!matchedSoundPath && catalog.length > 0) {
      const words = combined.split(/[^a-z0-9_-]+/).filter(w => w.length >= 4);
      let bestScore = 0;
      let bestItem: any = null;

      for (const item of catalog) {
        const soundWords = item.filename.replace(/\.mp3$/i, '').toLowerCase().split(/[-_]+/);
        let score = 0;
        for (const w of words) {
          if (soundWords.some((sw: string) => sw.includes(w) || w.includes(sw))) {
            score += 2;
          }
        }
        if (score > bestScore) {
          bestScore = score;
          bestItem = item;
        }
      }

      if (bestItem && bestScore >= 2) {
        matchedSoundPath = findSound(bestItem.rel_path);
        gainDb = -2.5;
      }
    }

    // 4. Guaranteed at least 1 subtle transition/accent SFX on key hook/demo/CTA or macro beats
    if (!matchedSoundPath) {
      if (idx === 0) {
        matchedSoundPath = findSound('explainer/whoosh-transition-fast.mp3') || findSound('explainer/pop-clean.mp3');
        gainDb = -3.0;
        offset = 0.1;
      } else if (idx === scenes.length - 1 && (archetype === 'affiliate' || /cta|cart/i.test(beat))) {
        matchedSoundPath = findSound('explainer/apple-pay-chime.mp3') || findSound('explainer/cash-register-cha-ching.mp3');
        gainDb = -2.5;
        offset = 0.2;
      } else if (sc.isMacro) {
        matchedSoundPath = findSound('explainer/pop-clean.mp3') || findSound('explainer/mouse-click-clean.mp3');
        gainDb = -3.0;
        offset = 0.1;
      }
    }

    // Clamp gainDb strictly between -4.0 and -1.5 dB (Rule 16)
    const clampedGain = Math.max(-4.0, Math.min(-1.5, Number(gainDb.toFixed(1))));

    if (matchedSoundPath && fs.existsSync(matchedSoundPath)) {
      const timestamp = Number((timelineCursor + offset).toFixed(2));
      sfxList.push({
        path: matchedSoundPath,
        timestamp,
        gainDb: clampedGain,
      });
    }

    timelineCursor += sc.dur;
  }

  return sfxList;
}

// ─────────────────────────────────────────────────────────────────────────────
// Scene planning (read-only: probes clips, writes nothing)
// ─────────────────────────────────────────────────────────────────────────────

interface ScenePlan {
  scenes: Scene[];
  beatMapRows: string[];
  projectTitle: string;
  planData: any;
  transcriptPath: string | null;
  totalVisualDur: number;
  pacing: PacingReport;
  letterboxFixes: number;
}

function findInboxTranscript(config: CliConfig): string | null {
  const candidates = [
    // A transcript put in the inbox has real speech timing (for example from
    // tools/transcribe.mjs), so it wins over cached or script-sync estimates (D13).
    path.join(config.projectDir, `${config.slug}.json`),
    path.join(config.projectDir, `${path.basename(config.projectDir)}.json`),
    path.join(config.projectDir, 'transcript.json'),
  ];
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

function findTranscript(config: CliConfig, genDir?: string): string | null {
  const inboxHit = findInboxTranscript(config);
  if (inboxHit) return inboxHit;
  const cacheHit = path.join(config.projectDir, '.cache', 'transcript.json');
  if (fs.existsSync(cacheHit)) return cacheHit;
  const genCandidates = genDir
    ? [path.join(genDir, `${config.slug}.json`), path.join(genDir, 'transcript.json')]
    : [];
  return genCandidates.find((p) => fs.existsSync(p)) ?? null;
}

function readJsonFile(file: string, what: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch (err) {
    throw new Error(`Could not read ${what} at ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function listProjectClips(projectDir: string): string[] {
  return fs.readdirSync(projectDir)
    .filter((f) => /\.(mp4|mov|mkv|webm)$/i.test(f))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }))
    .map((f) => path.join(projectDir, f));
}

function detectProjectNiche(
  config: CliConfig,
  proDir: string | null,
  manifest: any,
  parsedScript: ParsedScript | null
): string | null {
  const direct = manifest?.niche || manifest?.episode?.niche;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();

  const candidateDirs = [config.projectDir, ...(proDir ? [promptPackDir(proDir, config.slug)] : [])];
  for (const dir of candidateDirs) {
    if (!fs.existsSync(dir)) continue;
    for (const name of ['03_WAVE3_FULL_VIDEO_BATCH.txt', '04_BATCH_FULL_VIDEO_MASTER.txt', '01_WAVE1_VIDEO_BATCH.txt']) {
      const p = path.join(dir, name);
      if (!fs.existsSync(p)) continue;
      const content = fs.readFileSync(p, 'utf-8');
      const nicheMatch = content.match(/^NICHE:\s*([^\r\n]+)/im);
      if (nicheMatch && nicheMatch[1].trim()) return nicheMatch[1].trim();
    }
  }

  const nicheCfg = loadNicheMusicConfig(REPO_ROOT);
  const genreCandidate = normalizeNicheName(manifest?.genre || manifest?.episode?.genre || parsedScript?.genre);
  if (genreCandidate && nicheCfg[genreCandidate]) {
    return genreCandidate;
  }
  return null;
}

function planScenes(
  config: CliConfig,
  genDir?: string,
  options?: { detectLetterbox?: boolean; parsedScript?: ParsedScript | null }
): ScenePlan {
  const clipFiles = listProjectClips(config.projectDir);

  if (clipFiles.length === 0) {
    throw new Error(`No video clips found in ${config.projectDir}`);
  }

  // Color grading & safe-zone scaling per archetype
  let colorFilter = 'eq=contrast=1.06:brightness=0.01:saturation=1.02';
  if (config.archetype === 'mini-drama') {
    colorFilter = "curves=m='0/0.04 0.25/0.22 0.75/0.82 1/0.98':r='0/0 0.5/0.48 1/1':b='0/0.05 0.5/0.5 1/0.95',eq=contrast=1.08:saturation=1.05";
  } else if (config.archetype === 'faceless-explainer') {
    colorFilter = 'eq=contrast=1.04:brightness=0.01:saturation=1.03';
  } else if (config.archetype === 'affiliate') {
    colorFilter = 'eq=contrast=1.08:brightness=0.02:saturation=1.12';
  }
  const safeCrop = config.aspectRatio === '9:16'
    ? 'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920'
    : 'scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080';
  const defaultVf = `${safeCrop},${colorFilter},fps=30`;

  const scenes: Scene[] = [];
  const rawDurations: number[] = [];
  const beatMapRows: string[] = ['beat_id,scene_src,duration_sec,filter'];
  const pushBeat = (i: number, baseName: string, dur: number, vf: string) => {
    beatMapRows.push(`B${String(i + 1).padStart(3, '0')},${baseName},${dur.toFixed(3)},"${vf.replace(/"/g, '""')}"`);
  };

  let projectTitle = '';
  let planData: any = null;
  // A plan generated this run (in the temp folder) wins over a hand-made one in the inbox.
  const genPlan = genDir ? path.join(genDir, 'auto_director_plan.json') : null;
  const planPath = genPlan && fs.existsSync(genPlan) ? genPlan : path.join(config.projectDir, 'auto_director_plan.json');
  const transcriptPath = findTranscript(config, genDir);
  const transcriptData: any = transcriptPath ? readJsonFile(transcriptPath, 'transcript') : null;
  const detectLetterbox = options?.detectLetterbox !== false && !config.dryRun;
  const cropCache = new Map<string, CropBox | null>();
  let letterboxFixes = 0;

  const maybeApplyLetterbox = (clipPath: string, vf: string, ss: number, dur: number): string => {
    if (!detectLetterbox) return vf;
    const key = `${clipPath}|${ss.toFixed(3)}|${dur.toFixed(3)}`;
    let cropBox = cropCache.get(key);
    if (cropBox === undefined) {
      const info = probeMedia(clipPath);
      const vid = info.streams.find((s) => s.codec_type === 'video');
      if (vid?.width && vid?.height) {
        cropBox = detectClipLetterbox(clipPath, vid.width, vid.height, ss, dur);
      } else {
        cropBox = null;
      }
      cropCache.set(key, cropBox);
    }
    if (cropBox) {
      letterboxFixes++;
      console.log(
        `[TS-VISUAL] Letterbox detected on ${path.basename(clipPath)}: ${cropBox.filter} -> scaling to ${config.aspectRatio}`
      );
      return prependCropFilter(vf, cropBox.filter);
    }
    return vf;
  };

  if (fs.existsSync(planPath)) {
    planData = readJsonFile(planPath, 'auto_director_plan.json');
    if (typeof planData.project_title === 'string' && !/^\s*untitled\s*$/i.test(planData.project_title)) {
      projectTitle = planData.project_title.trim();
    }
    if (planData.scenes !== undefined && !Array.isArray(planData.scenes)) {
      throw new Error(`auto_director_plan.json: "scenes" must be an array.`);
    }
  }

  if (planData && Array.isArray(planData.scenes) && planData.scenes.length > 0) {
    let rawCursor = 0;
    for (let i = 0; i < planData.scenes.length; i++) {
      const sc = planData.scenes[i];
      if (!sc || typeof sc.src !== 'string' || sc.src.length === 0) {
        throw new Error(`auto_director_plan.json: scene ${i + 1} has no "src".`);
      }
      let resolvedSrc = path.isAbsolute(sc.src) ? sc.src : path.resolve(REPO_ROOT, sc.src);
      if (!fs.existsSync(resolvedSrc)) {
        const localCandidate = path.join(config.projectDir, path.basename(resolvedSrc));
        if (fs.existsSync(localCandidate)) resolvedSrc = localCandidate;
      }
      if (!fs.existsSync(resolvedSrc)) {
        throw new Error(`auto_director_plan.json: scene ${i + 1} source not found: ${sc.src}`);
      }
      let vf = sc.zoom || sc.vf || defaultVf;
      const baseName = path.basename(resolvedSrc);
      const shotNum = typeof sc.shot === 'number' ? sc.shot : (i + 1);
      const hasVoicePlan = Boolean(sc.hasSpeech || sc.dialogue) || sc.dialogue != null;

      let rawDur = Number(sc.dur);
      if (!Number.isFinite(rawDur) || rawDur <= 0 || (hasVoicePlan && rawDur <= 1.2)) {
        rawDur = probeDuration(resolvedSrc);
      }
      rawDurations.push(rawDur);

      const isMacro = sc.isMacro !== undefined
        ? Boolean(sc.isMacro)
        : (config.archetype === 'faceless-explainer' || config.archetype === 'affiliate'
            ? false
            : isMacroCutaway(baseName, rawDur, false, config.archetype));

      let dur = rawDur;
      let ss = sc.ss !== undefined ? Number(sc.ss) : 0.0;
      if (!Number.isFinite(ss) || ss < 0) {
        throw new Error(`auto_director_plan.json: scene ${i + 1} has an invalid "ss" value.`);
      }
      let trimmed = false;
      let hasSpeech = hasVoicePlan;
      let dialogue: string | null = sc.dialogue ?? null;

      if (!config.noTrim) {
        const speechInfo = extractShotClipSpeech(transcriptData, shotNum, i, rawCursor, rawDur);
        if (speechInfo.hasSpeech && speechInfo.firstWordStart != null && speechInfo.lastWordEnd != null) {
          const trim = computeSpeechTrim(rawDur, speechInfo.firstWordStart, speechInfo.lastWordEnd);
          ss = trim.ss;
          dur = trim.dur;
          trimmed = true;
          hasSpeech = true;
          if (!dialogue && speechInfo.text) dialogue = speechInfo.text;
        } else if (hasVoicePlan && !transcriptData) {
          // Explicit dialogue in a manual plan with no transcript: preserve planned bounds.
          hasSpeech = true;
        } else {
          const scriptShot = options?.parsedScript?.shots.find((s) => s.shotNumber === shotNum);
          const scriptHold =
            scriptShot && scriptShot.durationRequested >= 0.8 && scriptShot.durationRequested <= 1.5
              ? scriptShot.durationRequested
              : null;
          const planHold =
            typeof sc.holdSec === 'number'
              ? sc.holdSec
              : (sc.dur >= 0.8 && sc.dur <= 1.5 && !genPlan ? sc.dur : null);
          const explicitSs = sc.ss !== undefined && sc.ss !== 0.5 && !genPlan ? Number(sc.ss) : null;
          const trim = computeReactionTrim(rawDur, planHold ?? scriptHold, explicitSs);
          ss = trim.ss;
          dur = trim.dur;
          trimmed = true;
          hasSpeech = false;
        }
      } else {
        if (isMacro && hasVoicePlan) {
          dur = rawDur;
          ss = 0.0;
        } else if (isMacro) {
          dur = rawDur > 1.2 ? 1.0 : rawDur;
          ss = sc.ss !== undefined ? Number(sc.ss) : 0.5;
        }
      }

      vf = maybeApplyLetterbox(resolvedSrc, vf, ss, dur);

      scenes.push({
        src: resolvedSrc,
        dur,
        ss,
        trimmed,
        zoom: vf,
        isMacro,
        hasSpeech,
        dialogue,
        character: sc.character,
        shot: shotNum,
        description: sc.description,
        archetype: config.archetype,
        tactileFoley: sc.tactileFoley || null,
        sfxCue: sc.sfxCue || null,
        tosOverlay: sc.tosOverlay || null,
        statCard: sc.statCard || null,
        stageBeat: sc.stageBeat || null,
      });
      pushBeat(i, baseName, dur, vf);
      rawCursor += rawDur;
    }
  } else {
    let rawCursor = 0;
    for (let i = 0; i < clipFiles.length; i++) {
      const clip = clipFiles[i];
      const baseName = path.basename(clip);
      const rawDur = probeDuration(clip);
      rawDurations.push(rawDur);
      const shotMatch = baseName.match(/SHOT_?(\d+)/i);
      const shotNum = shotMatch ? parseInt(shotMatch[1], 10) : (i + 1);

      let dialogue: string | null = null;
      let hasSpeech = false;
      let character: string | null = null;
      if (transcriptData && Array.isArray(transcriptData.shots)) {
        const matched = transcriptData.shots.find((s: any) => s.shot === shotNum || s.shotNumber === shotNum);
        if (matched) {
          dialogue = matched.text || matched.dialogue || null;
          hasSpeech = Boolean(matched.hasSpeech || dialogue);
          character = matched.character || null;
        }
      }

      const isMacro = config.archetype === 'faceless-explainer' || config.archetype === 'affiliate'
        ? false
        : isMacroCutaway(baseName, rawDur, false, config.archetype);

      let dur = rawDur;
      let ss = 0.0;
      let trimmed = false;

      if (!config.noTrim) {
        const speechInfo = extractShotClipSpeech(transcriptData, shotNum, i, rawCursor, rawDur);
        if (speechInfo.hasSpeech && speechInfo.firstWordStart != null && speechInfo.lastWordEnd != null) {
          const trim = computeSpeechTrim(rawDur, speechInfo.firstWordStart, speechInfo.lastWordEnd);
          ss = trim.ss;
          dur = trim.dur;
          trimmed = true;
          hasSpeech = true;
          if (!dialogue && speechInfo.text) dialogue = speechInfo.text;
          if (!character && speechInfo.character) character = speechInfo.character;
        } else {
          const trim = computeReactionTrim(rawDur);
          ss = trim.ss;
          dur = trim.dur;
          trimmed = true;
          hasSpeech = false;
        }
      } else if (isMacro && !hasSpeech && dialogue == null) {
        dur = rawDur > 1.2 ? 1.0 : rawDur;
        ss = 0.5;
      }

      const vf = maybeApplyLetterbox(clip, defaultVf, ss, dur);

      scenes.push({
        src: clip,
        dur,
        ss,
        trimmed,
        zoom: vf,
        isMacro,
        hasSpeech: Boolean(hasSpeech || dialogue != null),
        dialogue,
        character,
        shot: shotNum,
        archetype: config.archetype,
        tactileFoley: null,
        sfxCue: null,
        tosOverlay: null,
        statCard: null,
        stageBeat: null,
      });
      pushBeat(i, baseName, dur, vf);
      rawCursor += rawDur;
    }
  }

  // Timeline duration as the encoder will see it (trims applied).
  const totalVisualDur = scenes.reduce(
    (acc, sc, i) => acc + resolveSceneTimingAndFilter(sc, i, config.archetype).dur,
    0
  );
  const pacing = computePacingReport(scenes, transcriptData, config.allowSlow, rawDurations);

  return { scenes, beatMapRows, projectTitle, planData, transcriptPath, totalVisualDur, pacing, letterboxFixes };
}

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

function modeLabel(config: CliConfig): string {
  if (config.isDrama) return 'Mini-Drama (Mode A)';
  return config.archetype === 'affiliate' ? 'TikTok Affiliate (Mode C)' : 'Faceless Explainer (Mode B)';
}

function pickBgm(config: CliConfig, niche: string | null): BGMTrack | undefined {
  const gainDb = config.archetype === 'mini-drama' ? -20 : -18;
  const projectBgm = findProjectBgm(config.projectDir);
  if (projectBgm) {
    console.log(`[TS-AUDIO] Found project BGM: ${path.basename(projectBgm)}`);
    return { path: projectBgm, startTime: 0, gainDb };
  }
  if (niche) {
    const nicheBgm = findNicheBgm(niche, REPO_ROOT);
    if (nicheBgm) {
      console.log(`[TS-AUDIO] Using niche '${niche}' BGM: ${path.basename(nicheBgm.path)}`);
      return nicheBgm;
    }
    console.log(`[TS-AUDIO] No BGM match in my-sounds/ for niche '${niche}'; falling back to archetype stock BGM.`);
  }
  const stock = getStockBgmForArchetype(config.archetype, REPO_ROOT);
  if (stock) {
    console.log(`[TS-AUDIO] Using ${config.archetype} stock BGM: ${path.basename(stock.path)}`);
    return stock;
  }
  console.warn('[TS-AUDIO] No BGM found; mixing voice and SFX only.');
  return undefined;
}

/** FFMETADATA1 escaping: '=', ';', '#', '\' and newlines must be backslash-escaped. */
function escapeFfmeta(s: string): string {
  return s.replace(/[\\=;#\n]/g, (c) => (c === '\n' ? '\\\n' : `\\${c}`));
}

function buildChaptersMeta(scenes: Scene[], archetype: ArchetypeProfile, seriesTitle: string): string {
  const entries: string[] = [];
  let currentMs = 0;
  let chapterNum = 1;
  const durs = scenes.map((sc, i) => Math.round(resolveSceneTimingAndFilter(sc, i, archetype).dur * 1000));
  for (let i = 0; i < scenes.length; i++) {
    const sc = scenes[i];
    const startMs = currentMs;
    let endMs = startMs + durs[i];
    if (!sc.isMacro) {
      const label = sc.description
        ? sc.description.replace(/\s*\([^)]*\)/, '').trim()
        : `Shot ${sc.shot || (i + 1)}`;
      if (i + 1 < scenes.length && scenes[i + 1].isMacro) endMs += durs[i + 1];
      entries.push(
        `[CHAPTER]\nTIMEBASE=1/1000\nSTART=${startMs}\nEND=${endMs}\ntitle=${escapeFfmeta(`Chapter ${chapterNum}: ${label}`)}`
      );
      chapterNum++;
    }
    currentMs += durs[i];
  }
  return `;FFMETADATA1\ntitle=${escapeFfmeta(seriesTitle)}\n\n${entries.join('\n\n')}\n`;
}

/** Copies src to dest through a .partial file so a crash never leaves a half-written final. */
function publishFile(src: string, dest: string): void {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const partial = `${dest}.partial`;
  fs.copyFileSync(src, partial);
  fs.renameSync(partial, dest);
}

async function timed<T>(fn: () => Promise<T>): Promise<{ value: T; seconds: number }> {
  const t0 = performance.now();
  const value = await fn();
  return { value, seconds: (performance.now() - t0) / 1000 };
}

// ─────────────────────────────────────────────────────────────────────────────
// Dry run: plan only, write nothing
// ─────────────────────────────────────────────────────────────────────────────

function runDryRun(config: CliConfig, outboxPaths: OutboxPaths): void {
  console.log('[TS-DRY-RUN] Read-only plan. Nothing is written to the outbox or temp folders.');
  const plan = planScenes(config);
  const best = detectBestEncoder();
  console.log(`[TS-RENDER] Hardware Encoder: ${best.encoder} (${best.type})`);
  for (const line of getEncoderProbeLog()) console.log(`[TS-RENDER]   ${line}`);

  const cardCount = config.motionCards
    ? Math.max(1, plan.scenes.filter((s) => s.statCard || s.tosOverlay).length)
    : 0;
  const outputs = [
    outboxPaths.masterFinal,
    outboxPaths.assCaptions,
    outboxPaths.srtCaptions,
    outboxPaths.beatMapCsv,
    outboxPaths.renderLog,
    ...(config.tiers ? [outboxPaths.previewMob, outboxPaths.hqFinal] : []),
  ];
  console.log(JSON.stringify({
    status: 'dry-run',
    slug: config.slug,
    archetype: config.archetype,
    aspectRatio: config.aspectRatio,
    scenes: plan.scenes.length,
    visualDurationSec: Number(plan.totalVisualDur.toFixed(2)),
    transcript: plan.transcriptPath,
    pacing: plan.pacing,
    encoder: best.encoder,
    motionCards: cardCount,
    tiers: config.tiers,
    wouldWrite: outputs,
  }, null, 2));
}

// ─────────────────────────────────────────────────────────────────────────────
// Real render
// ─────────────────────────────────────────────────────────────────────────────

async function renderRun(config: CliConfig, outboxPaths: OutboxPaths, runTmp: string, proDir: string | null): Promise<void> {
  const t0 = performance.now();

  // 0. Sync 03_WAVE3 / 04_BATCH script into auto_director_plan.json. The generated plan and
  // transcript go in the run temp folder; the editor never writes into the inbox (CONTRACT section 6).
  const genDir = path.join(runTmp, 'plan');
  const manifest = findAssetManifest(config.projectDir, config.slug, proDir);
  let parsedScript: ParsedScript | null = null;
  try {
    const syncRes = syncScriptToDirectorPlan(config.projectDir, config.slug, proDir ?? undefined, genDir);
    if (syncRes) {
      parsedScript = syncRes.parsed;
      console.log(`[TS-SCRIPT] Script synced: ${syncRes.parsed.shots.length} shots.`);
    }
  } catch (err) {
    console.warn(`[TS-SCRIPT] Script sync skipped: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 0.5. Auto-transcript (B1): when no inbox transcript exists, run local faster-whisper and cache.
  if (!findInboxTranscript(config)) {
    const clipFiles = listProjectClips(config.projectDir);
    if (clipFiles.length > 0) {
      const language = detectProjectLanguage(config.projectDir, config.slug, proDir, manifest);
      ensureAutoTranscript({
        projectDir: config.projectDir,
        clipFiles,
        language,
        repoRoot: REPO_ROOT,
        manifest,
        parsedScript,
      });
    }
  }

  // 1. Visual plan (B2 speech trim + B5 letterbox auto-fix + B4 pacing report)
  console.log(`[TS-VISUAL] Planning timeline for '${config.slug}'...`);
  const plan = planScenes(config, genDir, { detectLetterbox: true, parsedScript });
  const { scenes, pacing } = plan;
  const beatMapTmp = path.join(runTmp, `${config.slug}_beat_map.csv`);
  fs.writeFileSync(beatMapTmp, plan.beatMapRows.join('\n') + '\n', 'utf-8');

  // 2. SFX cues
  const tactileSfx = detectTactileSfx(scenes, REPO_ROOT, config.archetype, plan.planData);
  if (tactileSfx.length > 0) {
    console.log(`[TS-AUDIO] Queued ${tactileSfx.length} SFX cues across ${scenes.length} scenes`);
  }

  // 3. Encoder
  const best = detectBestEncoder();
  const probeLog = getEncoderProbeLog();
  console.log(`[TS-RENDER] Hardware Encoder: ${best.encoder} (${best.type})`);
  for (const line of probeLog) console.log(`[TS-RENDER]   ${line}`);

  const playResX = config.aspectRatio === '9:16' ? 1080 : 1920;
  const playResY = config.aspectRatio === '9:16' ? 1920 : 1080;

  // 4. Captions
  const assTmp = path.join(runTmp, `${config.slug}.ass`);
  const srtTmp = path.join(runTmp, `${config.slug}.srt`);
  let hasCaptions = false;
  if (plan.transcriptPath) {
    generateSubtitles(plan.transcriptPath, assTmp, srtTmp, {
      archetype: config.archetype,
      mode: config.archetype,
      playResX,
      playResY,
      title: `${config.slug} Subtitles`,
      scenes,
    });
    hasCaptions = fs.existsSync(assTmp);
  } else {
    console.warn('[TS-CAPTIONS] No transcript found; rendering without captions.');
  }

  // 5. Motion cards (burned in after captions). Cards sit at the top so they never cover captions.
  const cardFiles: string[] = [];
  if (config.motionCards) {
    const cardsDir = path.join(runTmp, 'cards');
    fs.mkdirSync(cardsDir, { recursive: true });
    let cursor = 0;
    for (let i = 0; i < scenes.length; i++) {
      const sc = scenes[i];
      const sceneDur = resolveSceneTimingAndFilter(sc, i, config.archetype).dur;
      const duration = Math.min(3.0, sceneDur);
      if (sc.statCard) {
        const assFilePath = path.join(cardsDir, `stat_${i + 1}.ass`);
        await renderStatCard({
          value: sc.statCard,
          label: sc.description || `Scene ${i + 1}`,
          position: 'top-right',
          startTime: cursor,
          duration,
          playResX,
          playResY,
          assFilePath,
        });
        cardFiles.push(assFilePath);
      } else if (sc.tosOverlay) {
        const assFilePath = path.join(cardsDir, `title_${i + 1}.ass`);
        await renderTitleCard({
          title: sc.tosOverlay,
          subtitle: sc.description || undefined,
          position: 'top-left',
          startTime: cursor,
          duration,
          playResX,
          playResY,
          assFilePath,
        });
        cardFiles.push(assFilePath);
      }
      cursor += sceneDur;
    }
    if (cardFiles.length === 0) {
      // No card text in the plan or manifest: open with a title card so --motion-cards always shows.
      const assFilePath = path.join(cardsDir, 'title_open.ass');
      await renderTitleCard({
        title: plan.projectTitle || config.slug.replace(/_/g, ' ').toUpperCase(),
        position: 'top-left',
        startTime: 0.2,
        duration: Math.min(3.0, plan.totalVisualDur),
        playResX,
        playResY,
        assFilePath,
      });
      cardFiles.push(assFilePath);
    }
    console.log(`[TS-MOTION] Built ${cardFiles.length} motion card(s).`);
  }

  // 6. Voiceover and target duration
  const audioTmp = path.join(runTmp, 'audio');
  fs.mkdirSync(audioTmp, { recursive: true });
  const vo = await locateOrExtractVoiceover(config.projectDir, undefined, 48000, scenes, config.archetype, audioTmp);
  const audioDur = probeDuration(vo.voWavPath);
  const targetDur = audioDur > 0 ? audioDur : plan.totalVisualDur;

  // 7. BGM (B6: project BGM > niche BGM > archetype stock BGM)
  const niche = detectProjectNiche(config, proDir, manifest, parsedScript);
  const bgm = pickBgm(config, niche);

  // 8. Audio mix and video encode run at the same time
  console.log('[TS-RENDER] Mixing audio and encoding video in parallel...');
  const masterAudioPath = path.join(runTmp, `${config.slug}_master_audio.wav`);
  const videoTmp = path.join(runTmp, `${config.slug}-video.mp4`);
  const [audioSettled, videoSettled] = await Promise.allSettled([
    timed(() => buildMasterAudio({
      slug: config.slug,
      inboxDir: config.projectDir,
      voiceoverPath: vo.voWavPath,
      bgmPath: bgm,
      sfxList: tactileSfx,
      outputPath: masterAudioPath,
      totalDuration: audioDur,
      mode: config.archetype,
      archetype: config.archetype,
      scenes,
      tempDir: audioTmp,
    })),
    timed(() => encodeTimeline({
      scenes,
      workDir: runTmp,
      outPath: videoTmp,
      assFiles: [...(hasCaptions ? [assTmp] : []), ...cardFiles],
      targetDur,
      encoderType: best.type,
      archetype: config.archetype,
    })),
  ]);
  if (audioSettled.status === 'rejected') throw audioSettled.reason;
  if (videoSettled.status === 'rejected') throw videoSettled.reason;
  const audioRes = audioSettled.value;
  const videoRes = videoSettled.value;
  console.log(`[TS-AUDIO] Mix done in ${audioRes.seconds.toFixed(1)}s at ${audioRes.value.measuredLufs.toFixed(1)} LUFS`);
  console.log(`[TS-RENDER] Video encoded once with ${videoRes.value.encoder} in ${videoRes.seconds.toFixed(1)}s`);

  // 9. Chapters (mini-drama only)
  let chaptersMeta: string | undefined;
  if (config.archetype === 'mini-drama') {
    chaptersMeta = path.join(runTmp, 'chapters.txt');
    const seriesTitle = plan.projectTitle || `${config.slug.toUpperCase()}${config.episode ? `: ${config.episode}` : ''}`;
    fs.writeFileSync(chaptersMeta, buildChaptersMeta(scenes, config.archetype, seriesTitle), 'utf-8');
  }

  // 10. Mux (stream copy, no second video encode) and measure the final loudness
  const masterTmp = path.join(runTmp, `${config.slug}-final.mp4`);
  const mux = await timed(() => muxMaster({
    videoPath: videoRes.value.outPath,
    audioPath: masterAudioPath,
    outPath: masterTmp,
    targetDur,
    chaptersMeta,
  }));
  const finalLoudness = await measureLoudness(masterTmp);
  console.log(`[TS-AUDIO] Final master loudness: ${finalLoudness.integratedLufs.toFixed(1)} LUFS, true peak ${finalLoudness.truePeakDb.toFixed(1)} dBTP`);

  // 11. Optional preview / hq tiers
  let tiersSeconds: number | null = null;
  const previewTmp = path.join(runTmp, `${config.slug}-under20mb.mp4`);
  const hqTmp = path.join(runTmp, `${config.slug}-hq-48mb.mp4`);
  if (config.tiers) {
    const tiers = await timed(() => encodeTiers({
      masterPath: masterTmp,
      previewPath: previewTmp,
      hqPath: hqTmp,
      encoderType: videoRes.value.encoderType,
    }));
    tiersSeconds = tiers.seconds;
  }

  // 12. Publish to outbox/<slug>/ (CONTRACT section 6)
  ensureOutboxDirs(outboxPaths, config.tiers);
  publishFile(masterTmp, outboxPaths.masterFinal);
  publishFile(beatMapTmp, outboxPaths.beatMapCsv);
  if (hasCaptions) {
    publishFile(assTmp, outboxPaths.assCaptions);
    if (fs.existsSync(srtTmp)) publishFile(srtTmp, outboxPaths.srtCaptions);
  }
  if (config.tiers) {
    publishFile(previewTmp, outboxPaths.previewMob);
    publishFile(hqTmp, outboxPaths.hqFinal);
  }

  // 13. render_log.json
  const elapsedSec = (performance.now() - t0) / 1000;
  const renderLog = {
    schema: 'hermieditor.render_log.v1',
    createdAt: new Date().toISOString(),
    slug: config.slug,
    episode: config.episode ?? null,
    archetype: config.archetype,
    aspectRatio: config.aspectRatio,
    encoder: {
      name: videoRes.value.encoder,
      type: videoRes.value.encoderType,
      hwaccel: best.hwaccel ?? null,
      probeLog,
    },
    masterVideoEncodes: 1,
    audio: {
      targetLufs: -14,
      mixLufs: audioRes.value.measuredLufs,
      mixTruePeakDb: audioRes.value.truePeakDb,
      finalLufs: finalLoudness.integratedLufs,
      finalTruePeakDb: finalLoudness.truePeakDb,
      bgm: bgm ? path.basename(bgm.path) : null,
      sfxCount: tactileSfx.length,
    },
    durationSec: Number(targetDur.toFixed(3)),
    scenes: scenes.length,
    trimEnabled: !config.noTrim,
    jlCutsEnabled: !config.noTrim,
    letterboxFixes: plan.letterboxFixes,
    niche: niche ?? null,
    pacing,
    captions: hasCaptions,
    motionCards: cardFiles.length,
    tiers: config.tiers,
    timingsSec: {
      audioMix: Number(audioRes.seconds.toFixed(2)),
      videoEncode: Number(videoRes.seconds.toFixed(2)),
      mux: Number(mux.seconds.toFixed(2)),
      tiers: tiersSeconds === null ? null : Number(tiersSeconds.toFixed(2)),
      total: Number(elapsedSec.toFixed(2)),
    },
    outputs: {
      master: outboxPaths.masterFinal,
      ass: hasCaptions ? outboxPaths.assCaptions : null,
      srt: hasCaptions && fs.existsSync(outboxPaths.srtCaptions) ? outboxPaths.srtCaptions : null,
      beatMap: outboxPaths.beatMapCsv,
      preview: config.tiers ? outboxPaths.previewMob : null,
      hq: config.tiers ? outboxPaths.hqFinal : null,
    },
  };
  const logTmp = path.join(runTmp, 'render_log.json');
  fs.writeFileSync(logTmp, JSON.stringify(renderLog, null, 2) + '\n', 'utf-8');
  publishFile(logTmp, outboxPaths.renderLog);

  if (pacing.musicOnly) {
    console.log(`[TS-PACING] ${pacing.note}`);
  } else {
    console.log(
      `[TS-PACING] Speech share: ${pacing.speechSharePct}% (${pacing.speechDurationSec}s / ${pacing.totalDurationSec}s), max gap: ${pacing.longestSilenceGapSec}s, avg shot: ${pacing.averageShotLengthSec}s, shots: ${pacing.shotCount}`
    );
    if (pacing.note) {
      console.log(`[TS-PACING] ${pacing.note}`);
    }
  }

  console.log('============================================================');
  console.log(` [TS-EDITOR FINISHED] Elapsed: ${elapsedSec.toFixed(2)}s`);
  console.log(` Master:     ${outboxPaths.masterFinal}`);
  console.log(` Encoder:    ${videoRes.value.encoder} (1 video encode)`);
  console.log(` Loudness:   ${finalLoudness.integratedLufs.toFixed(1)} LUFS`);
  console.log(` Render log: ${outboxPaths.renderLog}`);
  console.log('============================================================');

  if (!pacing.gatePassed) {
    throw new Error(
      `FAIL: Pacing speech share ${pacing.speechSharePct}% is below 60% (${pacing.speechDurationSec}s / ${pacing.totalDurationSec}s). Pass --allow-slow to override.`
    );
  }
}

async function runTsEditor(): Promise<void> {
  const config = parseCliArgs();

  console.log('============================================================');
  console.log(` [TS-EDITOR] slug='${config.slug}'`);
  console.log(` Archetype: ${config.archetype} | Mode: ${modeLabel(config)} | Aspect: ${config.aspectRatio}`);
  console.log('============================================================');

  const outboxPaths = resolveOutboxPaths(config.outboxDir, config.slug, config.episode);

  if (config.dryRun) {
    runDryRun(config, outboxPaths);
    return;
  }

  const studio = resolveStudioDirs(REPO_ROOT);
  const runId = `${Date.now().toString(36)}${process.pid.toString(36)}`;
  const runTmp = path.join(studio.editorDir, '.tmp', `${config.slug}-${runId}`);
  fs.mkdirSync(runTmp, { recursive: true });

  const cleanup = () => {
    try {
      fs.rmSync(runTmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    } catch (err) {
      console.warn(`[TS-EDITOR] Could not remove temp folder ${runTmp}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const onSignal = (sig: NodeJS.Signals) => {
    console.error(`[TS-EDITOR] ${sig} received; removing temp folder.`);
    cleanup();
    process.exit(130);
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    await renderRun(config, outboxPaths, runTmp, studio.proDir);
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    cleanup();
  }
}

runTsEditor().catch((err) => {
  console.error(`[TS-EDITOR FATAL ERROR]: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
