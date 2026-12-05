#!/usr/bin/env node
/**
 * HermiEditor Unified TypeScript CLI Orchestrator.
 * High-speed video editing engine built on Node.js / TypeScript.
 *
 * Usage:
 *   npx tsx ts-engine/cli.ts --project inbox/story --drama
 *   npx tsx ts-engine/cli.ts --project inbox/demo --aspect-ratio 16:9
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import {
  detectBestEncoder,
} from './core/hardware.js';
import {
  renderProjectFast,
  resolveOutboxPaths,
  isMacroCutaway,
  type Scene,
  type RenderOptions,
  type ArchetypeProfile,
  type OutboxPaths,
} from './core/pipeline.js';
import {
  syncScriptToDirectorPlan,
} from './core/script-parser.js';
import {
  locateOrExtractVoiceover,
  buildMasterAudio,
  probeDuration,
  type SFXTrack,
  type BGMTrack,
} from './audio/mixer.js';
import { generateSubtitles } from './subtitles/captions.js';
import {
  renderTitleCard,
  renderStatCard,
  renderInfoCard,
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
  const aspectRatio = values['aspect-ratio'] === '16:9' ? '16:9' : '9:16';
  const dryRun = Boolean(values['dry-run']);
  const maxWorkers = parseInt(values['max-workers'] || '4', 10);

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

async function runTsEditor(): Promise<void> {
  const config = parseCliArgs();
  const startTime = Date.now();

  console.log('============================================================');
  console.log(` [TS-EDITOR] Launching TypeScript Engine: slug='${config.slug}'`);
  console.log(` Archetype: ${config.archetype} | Mode: ${config.isDrama ? 'Mini-Drama (Mode A)' : (config.archetype === 'affiliate' ? 'TikTok Affiliate (Mode C)' : 'Faceless Explainer (Mode B)')} | Aspect: ${config.aspectRatio}`);
  console.log('============================================================');

  const outboxPaths = resolveOutboxPaths(config.outboxDir, config.slug, config.episode);
  const workDir = path.join(outboxPaths.tmpDir, `.${config.slug}_ts_tmp`);
  fs.mkdirSync(workDir, { recursive: true });

  // 0. Auto-sync script from 04_BATCH_FULL_VIDEO_MASTER.txt if present
  try {
    const syncRes = syncScriptToDirectorPlan(config.projectDir, config.slug);
    if (syncRes) {
      console.log(`[TS-SCRIPT] Successfully parsed 04_BATCH_FULL_VIDEO_MASTER.txt: ${syncRes.parsed.shots.length} shots synchronized.`);
    }
  } catch (err) {
    console.warn(`[TS-SCRIPT] Warning syncing script to director plan:`, err);
  }

  // 1. Prepare visual scene timeline & detect macro cutaways (Update A)
  console.log(`[TS-VISUAL] Preparing Visual Timeline for '${config.slug}'...`);
  const allFiles = fs.readdirSync(config.projectDir);
  const clipFiles = allFiles
    .filter((f) => /\.(mp4|mov|mkv|webm)$/i.test(f))
    .sort()
    .map((f) => path.join(config.projectDir, f));

  if (clipFiles.length === 0) {
    throw new Error(`No video clips found in ${config.projectDir}`);
  }

  // Color grading & safe-zone scaling per Archetype
  let colorFilter = 'eq=contrast=1.06:brightness=0.01:saturation=1.02';
  if (config.archetype === 'mini-drama') {
    // Filmic S-curve, lifted deep blacks, teal shadows, warm midtones
    colorFilter = "curves=m='0/0.04 0.25/0.22 0.75/0.82 1/0.98':r='0/0 0.5/0.48 1/1':b='0/0.05 0.5/0.5 1/0.95',eq=contrast=1.08:saturation=1.05";
  } else if (config.archetype === 'faceless-explainer') {
    // Natural warm papercraft enhancement, no harsh filmic curve
    colorFilter = 'eq=contrast=1.04:brightness=0.01:saturation=1.03';
  } else if (config.archetype === 'affiliate') {
    // Vibrant, crisp UGC smartphone enhancement
    colorFilter = 'eq=contrast=1.08:brightness=0.02:saturation=1.12';
  }

  const safeCrop = config.aspectRatio === '9:16'
    ? 'scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920'
    : 'scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080';

  const scenes: Scene[] = [];
  const beatMapRows: string[] = ['beat_id,scene_src,duration_sec,filter'];
  const planPath = path.join(config.projectDir, 'auto_director_plan.json');
  let projectTitle = '';
  let planData: any = null;

  if (fs.existsSync(planPath)) {
    try {
      planData = JSON.parse(fs.readFileSync(planPath, 'utf-8'));
      if (planData.project_title) projectTitle = planData.project_title;
      if (Array.isArray(planData.scenes) && planData.scenes.length > 0) {
        for (let i = 0; i < planData.scenes.length; i++) {
          const sc = planData.scenes[i];
          let resolvedSrc = path.isAbsolute(sc.src) ? sc.src : path.resolve(REPO_ROOT, sc.src);
          if (!fs.existsSync(resolvedSrc)) {
            const localCandidate = path.join(config.projectDir, path.basename(resolvedSrc));
            if (fs.existsSync(localCandidate)) {
              resolvedSrc = localCandidate;
            }
          }
          const vf = sc.zoom || sc.vf || `${safeCrop},${colorFilter},fps=30`;
          const baseName = path.basename(resolvedSrc);
          let rawDur = Number(sc.dur);
          if (!rawDur || isNaN(rawDur)) {
            try {
              rawDur = probeDuration(resolvedSrc);
            } catch {
              rawDur = 1.0;
            }
          }
          const hasSpeech = Boolean(sc.hasSpeech || sc.dialogue);
          const hasVoice = hasSpeech || sc.dialogue != null;

          // If the shot has speech or dialogue, probe duration if rawDur was clamped to <= 1.2s previously
          if (hasVoice && rawDur <= 1.2) {
            try {
              const probed = probeDuration(resolvedSrc);
              if (probed > 0) rawDur = probed;
            } catch {}
          }

          // Determine whether this shot is a macro cutaway
          const isMacro = sc.isMacro !== undefined
            ? Boolean(sc.isMacro)
            : (config.archetype === 'faceless-explainer' || config.archetype === 'affiliate'
                ? false
                : isMacroCutaway(baseName, rawDur, false, config.archetype));

          let dur = rawDur;
          let ss = sc.ss !== undefined ? Number(sc.ss) : 0.0;

          if (isMacro && (hasSpeech || sc.dialogue != null)) {
            // STRICTLY FORBIDDEN TO TRIM TO 1.0s! Preserve the full clip duration (dur = rawDur) and ss = 0.0.
            dur = rawDur;
            ss = 0.0;
          } else if (isMacro && !hasSpeech && sc.dialogue == null) {
            // The 1.0s trim must ONLY apply if the macro shot is pure silent B-roll without voice or dialogue.
            dur = rawDur > 1.2 ? 1.0 : rawDur;
            ss = sc.ss !== undefined ? Number(sc.ss) : 0.5;
          }

          const shotNum = typeof sc.shot === 'number' ? sc.shot : (i + 1);

          scenes.push({
            src: resolvedSrc,
            dur,
            ss,
            zoom: vf,
            isMacro,
            hasSpeech: hasVoice,
            dialogue: sc.dialogue,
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
          beatMapRows.push(`B${String(i + 1).padStart(3, '0')},${baseName},${dur.toFixed(3)},"${vf.replace(/"/g, '""')}"`);
        }
      }
    } catch (err) {
      console.warn(`[TS-VISUAL] Warning reading auto_director_plan.json, falling back:`, err);
    }
  }

  if (scenes.length === 0) {
    const transcriptJson = path.join(config.projectDir, `${config.slug}.json`);
    const fallbackTranscript = path.join(config.projectDir, 'transcript.json');
    const transcriptPath = fs.existsSync(transcriptJson) ? transcriptJson : (fs.existsSync(fallbackTranscript) ? fallbackTranscript : null);
    let transcriptData: any = null;
    if (transcriptPath) {
      try {
        transcriptData = JSON.parse(fs.readFileSync(transcriptPath, 'utf-8'));
      } catch {}
    }

    for (let i = 0; i < clipFiles.length; i++) {
      const clip = clipFiles[i];
      const baseName = path.basename(clip);
      const rawDur = probeDuration(clip);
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

      if (isMacro && (hasSpeech || dialogue != null)) {
        // STRICTLY FORBIDDEN TO TRIM TO 1.0s! Preserve the full clip duration (dur = rawDur) and ss = 0.0.
        dur = rawDur;
        ss = 0.0;
      } else if (isMacro && !hasSpeech && dialogue == null) {
        // The 1.0s trim must ONLY apply if the macro shot is pure silent B-roll without voice or dialogue.
        dur = rawDur > 1.2 ? 1.0 : rawDur;
        ss = 0.5;
      }

      const vf = `${safeCrop},${colorFilter},fps=30`;

      scenes.push({
        src: clip,
        dur,
        ss,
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

      beatMapRows.push(`B${String(i + 1).padStart(3, '0')},${baseName},${dur.toFixed(3)},"${vf.replace(/"/g, '""')}"`);
    }
  }

  const beatMapCsv = outboxPaths.beatMapCsv;
  fs.writeFileSync(beatMapCsv, beatMapRows.join('\n') + '\n', 'utf-8');
  const totalVisualDur = scenes.reduce((acc, s) => acc + s.dur, 0);

  // 2. Build tactile / semantic SFX cues across all 69 sounds
  const tactileSfx = detectTactileSfx(scenes, REPO_ROOT, config.archetype, planData);
  if (tactileSfx.length > 0) {
    console.log(`[TS-AUDIO] Queued ${tactileSfx.length} tactical/semantic SFX cues across ${scenes.length} scenes`);
  }

  // 2b. Procedural Motion Cards generation if requested via --motion-cards
  if (config.motionCards) {
    console.log(`[TS-MOTION] Generating procedural motion cards for '${config.slug}'...`);
    for (let i = 0; i < scenes.length; i++) {
      const sc = scenes[i];
      if (sc.statCard) {
        const cardPath = path.join(outboxPaths.sidecarsDir, `${config.slug}_stat_card_scene_${i + 1}.ass`);
        await renderStatCard({
          value: sc.statCard,
          label: sc.description || `Scene ${i + 1}`,
          position: 'top-right',
          duration: Math.min(3.0, sc.dur),
          assFilePath: cardPath,
        });
      } else if (sc.tosOverlay) {
        const cardPath = path.join(outboxPaths.sidecarsDir, `${config.slug}_title_card_scene_${i + 1}.ass`);
        await renderTitleCard({
          title: sc.tosOverlay,
          subtitle: sc.description || undefined,
          position: 'lower-third',
          duration: Math.min(3.0, sc.dur),
          assFilePath: cardPath,
        });
      }
    }
  }

  // 3. Parallel Task A: Audio Track Construction (with L-Cut / J-Cut bridging & 00:00 BGM bed)
  const audioPromise = (async () => {
    console.log(`[TS-AUDIO] Processing Audio Track for '${config.slug}'...`);
    const voResult = locateOrExtractVoiceover(config.projectDir, undefined, 48000, scenes, config.archetype);
    const voPath = voResult.voWavPath;
    const audioDur = probeDuration(voPath);

    // Look for background music in project folder or BGM suite manifest
    let bgmConfig: any = undefined;
    const projectFiles = fs.existsSync(config.projectDir) ? fs.readdirSync(config.projectDir) : [];
    let customBgmPath: string | null = null;

    // Check for audio suite text manifests (e.g. *_BGM_SUITE*.txt)
    const suiteFiles = projectFiles.filter(f => f.toUpperCase().includes('BGM_SUITE') && f.endsWith('.txt'));
    for (const sf of suiteFiles) {
      try {
        const content = fs.readFileSync(path.join(config.projectDir, sf), 'utf-8');
        const match = content.match(/([^\r\n"']+\.(?:mp3|wav|m4a|aac|flac))/i);
        if (match) {
          const referenced = match[1].trim();
          const localRef = path.join(config.projectDir, path.basename(referenced));
          if (fs.existsSync(localRef)) {
            customBgmPath = localRef;
            break;
          }
          if (fs.existsSync(referenced)) {
            customBgmPath = referenced;
            break;
          }
        }
      } catch {}
    }

    // Check for custom audio files (.mp3, .wav, etc.) not starting with vo/narration/dialogue
    if (!customBgmPath) {
      const customBgm = projectFiles.find((f) =>
        /\.(mp3|wav|m4a|aac|flac)$/i.test(f) &&
        !/^(vo|voiceover|narration|dialogue|audio|concatenated_vo)\b/i.test(f) &&
        !f.startsWith('.') &&
        !f.startsWith('scene_') &&
        !f.startsWith('macro_')
      );
      if (customBgm) {
        customBgmPath = path.join(config.projectDir, customBgm);
      }
    }

    if (customBgmPath) {
      console.log(`[TS-AUDIO] Found custom project BGM: ${path.basename(customBgmPath)}`);
      bgmConfig = {
        path: customBgmPath,
        startTime: 0.0,
        gainDb: config.archetype === 'mini-drama' ? -20 : -18,
      };
    } else {
      // Fallback based on archetype:
      let fallbackBgmPath: string | null = null;
      const gainDb = config.archetype === 'mini-drama' ? -20 : -18;

      if (config.archetype === 'mini-drama') {
        const p = path.join(REPO_ROOT, 'my-sounds', 'mini-drama', 'sad-violin-solo.mp3');
        if (fs.existsSync(p)) fallbackBgmPath = p;
      } else if (config.archetype === 'faceless-explainer') {
        const p1 = path.join(REPO_ROOT, 'my-sounds', 'mini-drama', 'wind-chimes-memory.mp3');
        const p2 = path.join(REPO_ROOT, 'my-sounds', 'mini-drama', 'dream-harp-flashback.mp3');
        if (fs.existsSync(p1)) fallbackBgmPath = p1;
        else if (fs.existsSync(p2)) fallbackBgmPath = p2;
      } else if (config.archetype === 'affiliate') {
        const p1 = path.join(REPO_ROOT, 'my-sounds', 'explainer', 'upbeat-corporate-preview.mp3');
        const p2 = path.join(REPO_ROOT, 'my-sounds', 'us-niche', 'rizz-sound.mp3');
        if (fs.existsSync(p1)) fallbackBgmPath = p1;
        else if (fs.existsSync(p2)) fallbackBgmPath = p2;
      }

      if (fallbackBgmPath) {
        console.log(`[TS-AUDIO] Using archetype (${config.archetype}) fallback BGM: ${path.basename(fallbackBgmPath)}`);
        bgmConfig = {
          path: fallbackBgmPath,
          startTime: 0.0,
          gainDb,
        };
      }
    }

    const masterAudioPath = path.join(workDir, `${config.slug}_master_audio.wav`);
    const masterAudioSidecar = path.join(outboxPaths.sidecarsDir, `${config.slug}_master_audio.wav`);
    if (config.dryRun) {
      fs.writeFileSync(masterAudioPath, Buffer.alloc(128));
      fs.writeFileSync(masterAudioSidecar, Buffer.alloc(128));
    } else {
      await buildMasterAudio({
        voiceoverPath: voPath,
        bgmPath: bgmConfig,
        sfxList: tactileSfx,
        outputPath: masterAudioPath,
        totalDuration: audioDur,
        mode: config.archetype,
        archetype: config.archetype,
        scenes,
      });
      if (fs.existsSync(masterAudioPath)) {
        fs.copyFileSync(masterAudioPath, masterAudioSidecar);
      }
    }

    // Captions (ASS & SRT) with dynamic recalculation for trimmed macro cutaways (Update D)
    const transcriptJson = path.join(config.projectDir, `${config.slug}.json`);
    const fallbackTranscript = path.join(config.projectDir, 'transcript.json');
    const transcriptPath = fs.existsSync(transcriptJson) ? transcriptJson : fallbackTranscript;

    const assOut = outboxPaths.assCaptions;
    const srtOut = outboxPaths.srtCaptions;

    if (fs.existsSync(transcriptPath)) {
      generateSubtitles(transcriptPath, assOut, srtOut, {
        archetype: config.archetype,
        mode: config.archetype,
        playResX: config.aspectRatio === '9:16' ? 1080 : 1920,
        playResY: config.aspectRatio === '9:16' ? 1920 : 1080,
        title: `${config.slug} Subtitles`,
        scenes,
      });
    } else if (config.dryRun) {
      if (!fs.existsSync(assOut)) fs.writeFileSync(assOut, '; dry-run\n', 'utf-8');
      if (!fs.existsSync(srtOut)) fs.writeFileSync(srtOut, '1\n00:00:00,000 --> 00:00:01,000\ndry-run\n', 'utf-8');
    }

    return {
      voPath,
      masterAudioPath,
      audioDur,
      assOut: fs.existsSync(assOut) ? assOut : undefined,
      srtOut: fs.existsSync(srtOut) ? srtOut : undefined,
    };
  })();

  const [audioRes] = await Promise.all([audioPromise]);

  const targetDur = audioRes.audioDur || totalVisualDur;
  const bestEncoder = detectBestEncoder();
  console.log(`[TS-RENDER] Hardware Encoder: ${bestEncoder.encoder} (${bestEncoder.type})`);

  let masterFinal = outboxPaths.masterFinal;
  let previewMob = outboxPaths.previewMob;
  let hqFinal = outboxPaths.hqFinal;
  let mobile45mb = outboxPaths.mobile45mb;

  if (config.dryRun) {
    for (const p of [masterFinal, previewMob, hqFinal, mobile45mb]) {
      fs.writeFileSync(p, Buffer.alloc(128));
    }
  } else {
    // 4. Single-pass high-speed GPU multi-tier render
    const renderRes = await renderProjectFast({
      scenes,
      masterAudio: audioRes.masterAudioPath,
      assCaptions: audioRes.assOut,
      targetDur,
      outboxDir: config.outboxDir,
      outboxPaths,
      slug: config.slug,
      episode: config.episode,
      maxWorkers: config.maxWorkers,
      archetype: config.archetype,
    });

    masterFinal = renderRes.master;
    previewMob = renderRes.preview;
    hqFinal = renderRes.hq;

    // Multi-episode compilation & MP4 chapter markers (Rule 8)
    if (config.archetype === 'mini-drama' && fs.existsSync(masterFinal)) {
      const chaptersMeta = path.join(outboxPaths.sidecarsDir, 'chapters.txt');

      let currentMs = 0;
      let chapterNum = 1;
      const chapterEntries: string[] = [];

      for (let i = 0; i < scenes.length; i++) {
        const sc = scenes[i];
        const sceneDurMs = Math.round(sc.dur * 1000);
        const startMs = currentMs;
        let endMs = startMs + sceneDurMs;

        if (!sc.isMacro) {
          let chapterTitle = sc.description
            ? `Chapter ${chapterNum}: ${sc.description.replace(/\s*\([^)]*\)/, '')}`
            : `Chapter ${chapterNum}: Shot ${sc.shot || (i + 1)}`;
          if (config.slug === 'parot') {
            if (sc.shot === 1) chapterTitle = 'Chapter 1: The Innocent Question';
            else if (sc.shot === 3) chapterTitle = 'Chapter 2: The Feast of Praise';
            else if (sc.shot === 5) chapterTitle = 'Chapter 3: The Abandonment in the Storm';
            else if (sc.shot === 7) chapterTitle = 'Chapter 4: The Golden Rule';
            else if (sc.shot === 8) chapterTitle = 'Chapter 5: Tested by Fire';
          }

          if (i + 1 < scenes.length && scenes[i + 1].isMacro) {
            endMs += Math.round(scenes[i + 1].dur * 1000);
          }

          chapterEntries.push(`[CHAPTER]\nTIMEBASE=1/1000\nSTART=${startMs}\nEND=${endMs}\ntitle=${chapterTitle}`);
          chapterNum++;
        }
        currentMs += sceneDurMs;
      }

      const seriesTitle = projectTitle || (config.slug === 'parot'
        ? "The False Friend's Shadow: Episode 01 - Gold Tested by Fire"
        : `${config.slug.toUpperCase()}: Episode 01`);
      const metaContent = `;FFMETADATA1\ntitle=${seriesTitle}\n\n${chapterEntries.join('\n\n')}\n`;
      fs.writeFileSync(chaptersMeta, metaContent, 'utf-8');
      const taggedMaster = path.join(workDir, `${config.slug}_with_chapters.mp4`);
      try {
        execFileSync('ffmpeg', [
          '-y',
          '-i', masterFinal,
          '-i', chaptersMeta,
          '-map_metadata', '1',
          '-codec', 'copy',
          taggedMaster
        ], { stdio: 'pipe' });
        if (fs.existsSync(taggedMaster)) {
          fs.copyFileSync(taggedMaster, masterFinal);
          fs.copyFileSync(taggedMaster, path.join(outboxPaths.sidecarsDir, `${config.slug}_with_chapters.mp4`));
        }
      } catch (err) {
        console.warn('[TS-RENDER] Warning: could not inject MP4 chapter metadata:', err);
      }
    }

    // Telegram stream copy
    if (fs.existsSync(previewMob)) {
      fs.copyFileSync(previewMob, mobile45mb);
    }
  }

  const elapsedSec = (Date.now() - startTime) / 1000;

  console.log('============================================================');
  console.log(` [TS-EDITOR FINISHED] Elapsed: ${elapsedSec.toFixed(2)}s`);
  console.log(` Master:  ${masterFinal}`);
  console.log(` Captions: ${audioRes.assOut || 'None'}`);
  console.log('============================================================\n');

  const receipt = {
    status: 'success',
    engine: 'typescript',
    slug: config.slug,
    story: config.story,
    episode: config.episode,
    archetype: config.archetype,
    isDrama: config.isDrama,
    aspectRatio: config.aspectRatio,
    durationSec: Number(targetDur.toFixed(2)),
    elapsedSec: Number(elapsedSec.toFixed(2)),
    gpuEncoder: bestEncoder.encoder,
    gpuType: bestEncoder.type,
    paths: {
      projectOutbox: outboxPaths.projectOutbox,
      finalDir: outboxPaths.finalDir,
      variantsDir: outboxPaths.variantsDir,
      sidecarsDir: outboxPaths.sidecarsDir,
      tmpDir: outboxPaths.tmpDir,
      masterFinal,
      previewMob,
      hqFinal,
      mobile45mb,
      assCaptions: audioRes.assOut,
      srtCaptions: audioRes.srtOut,
      beatMapCsv,
    },
    master: masterFinal,
    preview: previewMob,
    hq: hqFinal,
    mobileStream: mobile45mb,
    captionsAss: audioRes.assOut,
    captionsSrt: audioRes.srtOut,
    beatMapCsv: beatMapCsv,
    scenesCount: scenes.length,
  };

  console.log(JSON.stringify(receipt, null, 2));
}

runTsEditor().catch((err) => {
  console.error('[TS-EDITOR FATAL ERROR]:', err);
  process.exit(1);
});
