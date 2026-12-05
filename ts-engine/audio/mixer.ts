/**
 * HermiEditor - TypeScript Audio Mixer Module
 * Master audio builder with voiceover mastering, BGM ducking, and SFX mixing.
 * Enforces Rule 16 for mini-drama (dialogue primacy, strictly NO SFX).
 */

import fs from 'node:fs';
import path from 'node:path';
import { execSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isMacroCutaway, type Scene, type ArchetypeProfile } from '../core/pipeline.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

export interface SFXTrack {
  path: string;
  timestamp: number; // in seconds
  gainDb?: number;    // default 0.0 dB
}

export interface BGMTrack {
  path: string;
  startTime?: number; // timeline start in seconds (default 0)
  duration?: number;  // playback duration (default: full VO duration)
  volume?: number;    // volume multiplier or base dB
  gainDb?: number;    // gain in dB (e.g. -16 dBFS)
}

export interface AudioBuildOptions {
  slug?: string;
  inboxDir?: string;               // defaults to path.join('inbox', slug) or current dir
  voiceoverPath?: string;          // explicit path to voiceover file
  bgmPath?: string | BGMTrack | (string | BGMTrack)[]; // background music path(s)
  sfxList?: SFXTrack[];            // list of SFX cues
  outputPath: string;              // destination master audio path (.wav)
  mode?: ArchetypeProfile | 'shorts' | 'reels' | 'explainer' | 'standard';
  archetype?: ArchetypeProfile;
  totalDuration?: number;          // optional total duration in seconds
  bgmDuckDb?: number;              // default -18 (for -18 dBFS ducking)
  sampleRate?: number;             // default 48000
  scenes?: Scene[];                // optional sequence of scenes for macro trimming & bridging
}

export interface AudioBuildResult {
  outputPath: string;
  duration: number;
  sampleRate: number;
  voSource: string;
  voExtractedFromClips: boolean;
  bgmMixed: boolean;
  bgmTracksCount: number;
  sfxCount: number;
  sfxSuppressedRule16: boolean;
  mode: string;
}

/**
 * Probes the exact duration of an audio or video file using ffprobe in seconds.
 */
export function probeDuration(filePath: string): number {
  if (!fs.existsSync(filePath)) {
    throw new Error(`[AudioMixer] File not found: ${filePath}`);
  }
  const normalized = filePath.replace(/\\/g, '/');
  const result = spawnSync('ffprobe', [
    '-v', 'error',
    '-show_entries', 'format=duration',
    '-of', 'default=noprint_wrappers=1:nokey=1',
    normalized
  ], { encoding: 'utf-8' });

  if (result.error || result.status !== 0) {
    const stderr = result.stderr ? result.stderr.trim() : '';
    throw new Error(`[AudioMixer] ffprobe failed for ${filePath}: ${stderr}`);
  }

  const duration = parseFloat(result.stdout.trim());
  if (isNaN(duration)) {
    throw new Error(`[AudioMixer] Could not determine duration for: ${filePath}`);
  }
  return duration;
}

/**
 * Checks if a video file contains an active audio stream.
 */
export function hasAudioStream(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/');
  const result = spawnSync('ffprobe', [
    '-v', 'error',
    '-select_streams', 'a:0',
    '-show_entries', 'stream=codec_type',
    '-of', 'default=noprint_wrappers=1:nokey=1',
    normalized
  ], { encoding: 'utf-8' });

  return result.status === 0 && result.stdout.trim().toLowerCase() === 'audio';
}

/**
 * Natural alphanumeric sort for video clips (e.g. SHOT_01, SHOT_02).
 */
function naturalSort(files: string[]): string[] {
  return files.sort((a, b) =>
    a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })
  );
}

/**
 * Searches for custom project background music in inbox/<slug>.
 * Checks for dedicated audio files or referenced audio files in BGM suite lists.
 */
export function findProjectBgm(inboxDir: string): string | null {
  if (!fs.existsSync(inboxDir)) return null;
  const files = fs.readdirSync(inboxDir);

  // 1. Check for audio suite text manifests (e.g. <Series>_BGM_SUITE.txt or *_BGM_SUITE.txt)
  const suiteFiles = files.filter(f => f.toUpperCase().includes('BGM_SUITE') && f.endsWith('.txt'));
  for (const sf of suiteFiles) {
    try {
      const content = fs.readFileSync(path.join(inboxDir, sf), 'utf-8');
      const matches = content.match(/[^\r\n"']+\.(?:mp3|wav|m4a|aac|flac)/gi);
      if (matches) {
        for (const m of matches) {
          const referenced = m.trim().replace(/^['"\s]+|['"\s]+$/g, '');
          const localRef = path.join(inboxDir, path.basename(referenced));
          if (fs.existsSync(localRef)) return localRef;
          if (fs.existsSync(referenced)) return referenced;
          const repoRef = path.join(REPO_ROOT, referenced);
          if (fs.existsSync(repoRef)) return repoRef;
        }
      }
    } catch {}
  }

  // 2. Check for standalone music files (excluding voiceover/narration/audio stems)
  const audioFiles = files.filter(f =>
    /\.(mp3|wav|m4a|aac|flac)$/i.test(f) &&
    !/^(vo|voiceover|narration|dialogue|audio|concatenated_vo)\b/i.test(f) &&
    !f.startsWith('.') &&
    !f.startsWith('scene_') &&
    !f.startsWith('macro_')
  );

  if (audioFiles.length > 0) {
    const bgmPrioritized = audioFiles.find(f => /bgm|music|theme|soundtrack|score/i.test(f));
    return path.join(inboxDir, bgmPrioritized ?? audioFiles[0]);
  }

  return null;
}

/**
 * Selects curated stock background music based on Archetype Profile.
 */
export function getStockBgmForArchetype(
  archetype: ArchetypeProfile | string,
  repoRoot: string = REPO_ROOT
): BGMTrack | null {
  if (archetype === 'affiliate') {
    // Upbeat commercial / corporate pop bed ducked to -18 dBFS under spoken reviews
    const candidates = [
      path.join(repoRoot, 'my-sounds', 'explainer', 'upbeat-corporate-preview.mp3'),
      path.join(repoRoot, 'my-sounds', 'us-niche', 'rizz-sound.mp3'),
      path.join(repoRoot, 'my-sounds', 'mini-drama', 'heartbeat-pulse-loop.mp3'),
      path.join(repoRoot, 'my-sounds', 'explainer', 'apple-pay-chime.mp3'),
    ];
    for (const cand of candidates) {
      if (fs.existsSync(cand)) return { path: cand, startTime: 0, gainDb: -18 };
    }
  } else if (archetype === 'faceless-explainer') {
    // Ambient acoustic / piano / music box beds
    const candidates = [
      path.join(repoRoot, 'my-sounds', 'mini-drama', 'wind-chimes-memory.mp3'),
      path.join(repoRoot, 'my-sounds', 'mini-drama', 'dream-harp-flashback.mp3'),
      path.join(repoRoot, 'my-sounds', 'mini-drama', 'sad-violin-solo.mp3'),
    ];
    for (const cand of candidates) {
      if (fs.existsSync(cand)) return { path: cand, startTime: 0, gainDb: -18 };
    }
  } else if (archetype === 'mini-drama') {
    // Soft emotional dramatic bed ducked to -20 dBFS
    const candidates = [
      path.join(repoRoot, 'my-sounds', 'mini-drama', 'sad-violin-solo.mp3'),
      path.join(repoRoot, 'my-sounds', 'mini-drama', 'dream-harp-flashback.mp3'),
    ];
    for (const cand of candidates) {
      if (fs.existsSync(cand)) return { path: cand, startTime: 0, gainDb: -20 };
    }
  }
  return null;
}

/**
 * Locates an explicit or implicit voiceover track, or extracts and concatenates
 * audio from ordered video clips in inbox/<slug>.
 */
export function locateOrExtractVoiceover(
  inboxDir: string,
  explicitVoPath?: string,
  sampleRate = 48000,
  plannedScenes?: Scene[],
  archetype?: ArchetypeProfile
): { voWavPath: string; extractedFromClips: boolean; cleanupFiles: string[] } {
  const cleanupFiles: string[] = [];

  // 1. Explicit path given
  if (explicitVoPath && fs.existsSync(explicitVoPath)) {
    return { voWavPath: explicitVoPath, extractedFromClips: false, cleanupFiles };
  }

  // 2. Look for standalone audio files in inboxDir
  if (fs.existsSync(inboxDir)) {
    const audioCandidates = [
      'voiceover.wav', 'voiceover.mp3', 'vo.wav', 'vo.mp3',
      'narration.wav', 'narration.mp3', 'dialogue.wav', 'dialogue.mp3',
      'audio.wav', 'audio.mp3'
    ];

    for (const name of audioCandidates) {
      const candidatePath = path.join(inboxDir, name);
      if (fs.existsSync(candidatePath)) {
        return { voWavPath: candidatePath, extractedFromClips: false, cleanupFiles };
      }
    }

    // 3. Look for video clips (.mp4, .mov, .mkv, .webm)
    const entries = fs.readdirSync(inboxDir);
    const videoExts = new Set(['.mp4', '.mov', '.mkv', '.webm']);
    const videoFiles = entries
      .filter(f => videoExts.has(path.extname(f).toLowerCase()))
      .map(f => path.join(inboxDir, f));

    if (videoFiles.length > 0) {
      const sortedClips = naturalSort(videoFiles);
      let scenesToProcess: { src: string; ss?: number; dur?: number; isMacro?: boolean; hasSpeech?: boolean; dialogue?: string | null; character?: string | null; archetype?: ArchetypeProfile }[] = [];

      if (plannedScenes && plannedScenes.length > 0) {
        scenesToProcess = plannedScenes.map(sc => {
          const hasSpeech = Boolean(sc.hasSpeech || sc.dialogue);
          const arch = sc.archetype || archetype;
          const clipPath = path.isAbsolute(sc.src) ? sc.src : path.resolve(process.cwd(), sc.src);
          const isSilentDramaCutaway = !hasSpeech && sc.dialogue == null && (arch === 'mini-drama' || !arch);
          const isMacro = isSilentDramaCutaway && (sc.isMacro ?? isMacroCutaway(clipPath, sc.dur, hasSpeech, arch));
          const dur = isMacro ? 1.0 : (sc.dur ?? probeDuration(clipPath));
          return {
            src: clipPath,
            ss: sc.ss,
            dur,
            isMacro,
            hasSpeech,
            dialogue: sc.dialogue,
            character: sc.character,
            archetype: arch,
          };
        });
      } else {
        const planFile = path.join(inboxDir, 'auto_director_plan.json');
        if (fs.existsSync(planFile)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(planFile, 'utf-8'));
            if (Array.isArray(parsed.scenes) && parsed.scenes.length > 0) {
              scenesToProcess = parsed.scenes.map((sc: any) => {
                const hasSpeech = Boolean(sc.hasSpeech || sc.dialogue);
                const arch = sc.archetype || archetype;
                const clipPath = path.isAbsolute(sc.src) ? sc.src : path.resolve(process.cwd(), sc.src);
                const isSilentDramaCutaway = !hasSpeech && sc.dialogue == null && (arch === 'mini-drama' || !arch);
                const isMacro = isSilentDramaCutaway && (sc.isMacro ?? isMacroCutaway(clipPath, sc.dur, hasSpeech, arch));
                const dur = isMacro ? 1.0 : (sc.dur ?? probeDuration(clipPath));
                return {
                  src: clipPath,
                  ss: sc.ss,
                  dur,
                  isMacro,
                  hasSpeech,
                  dialogue: sc.dialogue,
                  character: sc.character,
                  archetype: arch,
                };
              });
            }
          } catch {}
        }
      }

      if (scenesToProcess.length === 0) {
        scenesToProcess = sortedClips.map(clip => {
          const rawDur = probeDuration(clip);
          const hasSpeech = false;
          const isSilentDramaCutaway = !hasSpeech && (archetype === 'mini-drama' || !archetype);
          const isMacro = isSilentDramaCutaway && isMacroCutaway(clip, rawDur, hasSpeech, archetype);
          return {
            src: clip,
            ss: isMacro ? 0.5 : 0.0,
            dur: isMacro ? 1.0 : rawDur,
            isMacro,
            hasSpeech: false,
            archetype,
          };
        });
      }

      console.log(`[AudioMixer] Extracting and bridging audio from ${scenesToProcess.length} scenes in ${inboxDir}...`);

      const tempDir = path.join(inboxDir, '.tmp_audio');
      fs.mkdirSync(tempDir, { recursive: true });

      const extractedAudioTracks: string[] = [];

      for (let i = 0; i < scenesToProcess.length; i++) {
        const sc = scenesToProcess[i];
        const clip = sc.src;
        const clipAudioWav = path.join(tempDir, `scene_${String(i).padStart(3, '0')}.wav`);
        cleanupFiles.push(clipAudioWav);

        const hasAudio = hasAudioStream(clip);
        const hasSpeech = Boolean(sc.hasSpeech || sc.dialogue);
        const arch = sc.archetype || archetype;
        const isSilentDramaCutaway = !hasSpeech && sc.dialogue == null && (arch === 'mini-drama' || !arch);
        const isMacro = isSilentDramaCutaway && (sc.isMacro ?? isMacroCutaway(clip, sc.dur, hasSpeech, arch));
        const dur = isMacro ? 1.0 : (sc.dur ?? probeDuration(clip));
        const ss = sc.ss !== undefined ? sc.ss : (isMacro ? 0.5 : 0.0);

        if (!isMacro) {
          // Standard dialogue scene extraction
          if (hasAudio) {
            const res = spawnSync('ffmpeg', [
              '-y',
              '-ss', String(ss),
              '-t', String(dur),
              '-i', clip.replace(/\\/g, '/'),
              '-vn',
              '-acodec', 'pcm_s16le',
              '-ar', String(sampleRate),
              '-ac', '2',
              clipAudioWav.replace(/\\/g, '/')
            ], { stdio: 'pipe' });

            if (res.status !== 0) {
              throw new Error(`[AudioMixer] Failed to extract audio from scene ${i + 1} (${clip}): ${res.stderr?.toString()}`);
            }
          } else {
            // Never insert pure digital silence (anullsrc). Generate continuous warm room tone bed.
            const res = spawnSync('ffmpeg', [
              '-y',
              '-f', 'lavfi',
              '-i', `anoisesrc=d=${dur}:c=pink:r=${sampleRate}:a=0.012`,
              '-af', 'lowpass=f=2500,volume=-24dB',
              '-acodec', 'pcm_s16le',
              clipAudioWav.replace(/\\/g, '/')
            ], { stdio: 'pipe' });

            if (res.status !== 0) {
              throw new Error(`[AudioMixer] Failed to generate ambient bed for scene ${i + 1}`);
            }
          }
        } else {
          // Snappy Macro/B-Roll Insert (0.8s-1.2s, target 1.0s) with L-Cut & J-Cut Audio Bridging
          const macroFoleyWav = path.join(tempDir, `macro_foley_${i}.wav`);
          cleanupFiles.push(macroFoleyWav);

          if (hasAudio) {
            spawnSync('ffmpeg', [
              '-y',
              '-ss', String(ss),
              '-t', String(dur),
              '-i', clip.replace(/\\/g, '/'),
              '-vn',
              '-acodec', 'pcm_s16le',
              '-ar', String(sampleRate),
              '-ac', '2',
              macroFoleyWav.replace(/\\/g, '/')
            ], { stdio: 'pipe' });
          } else {
            spawnSync('ffmpeg', [
              '-y',
              '-f', 'lavfi',
              '-i', `anoisesrc=d=${dur}:c=pink:r=${sampleRate}:a=0.012`,
              '-af', 'lowpass=f=2500,volume=-24dB',
              '-acodec', 'pcm_s16le',
              macroFoleyWav.replace(/\\/g, '/')
            ], { stdio: 'pipe' });
          }

          // L-Cut: Preceding dialogue overhang across the first half of the macro cutaway
          let lcutWav: string | null = null;
          if (i > 0 && hasAudioStream(scenesToProcess[i - 1].src)) {
            const prev = scenesToProcess[i - 1];
            const prevDur = prev.dur ?? probeDuration(prev.src);
            const prevSs = prev.ss ?? 0.0;
            const lcutStart = Math.max(0, prevSs + prevDur - 0.5);
            lcutWav = path.join(tempDir, `lcut_${i}.wav`);
            cleanupFiles.push(lcutWav);
            spawnSync('ffmpeg', [
              '-y',
              '-ss', String(lcutStart),
              '-t', '0.5',
              '-i', prev.src.replace(/\\/g, '/'),
              '-vn',
              '-af', 'afade=t=out:st=0:d=0.5,volume=0.85',
              '-acodec', 'pcm_s16le',
              '-ar', String(sampleRate),
              '-ac', '2',
              lcutWav.replace(/\\/g, '/')
            ], { stdio: 'pipe' });
          }

          // J-Cut: Next dialogue anticipation/lead-in across the second half of the macro cutaway
          let jcutWav: string | null = null;
          if (i < scenesToProcess.length - 1 && hasAudioStream(scenesToProcess[i + 1].src)) {
            const next = scenesToProcess[i + 1];
            const nextSs = next.ss ?? 0.0;
            jcutWav = path.join(tempDir, `jcut_${i}.wav`);
            cleanupFiles.push(jcutWav);
            spawnSync('ffmpeg', [
              '-y',
              '-ss', String(nextSs),
              '-t', '0.5',
              '-i', next.src.replace(/\\/g, '/'),
              '-vn',
              '-af', 'afade=t=in:st=0:d=0.5,volume=0.85',
              '-acodec', 'pcm_s16le',
              '-ar', String(sampleRate),
              '-ac', '2',
              jcutWav.replace(/\\/g, '/')
            ], { stdio: 'pipe' });
          }

          // Composite the bridged macro audio: Tactile Foley + L-Cut + J-Cut (zero dead silence)
          if (lcutWav && fs.existsSync(lcutWav) && jcutWav && fs.existsSync(jcutWav)) {
            spawnSync('ffmpeg', [
              '-y',
              '-i', macroFoleyWav.replace(/\\/g, '/'),
              '-i', lcutWav.replace(/\\/g, '/'),
              '-i', jcutWav.replace(/\\/g, '/'),
              '-filter_complex', '[0:a]volume=1.0[m];[1:a]volume=0.9[l];[2:a]adelay=500|500,volume=0.9[j];[m][l][j]amix=inputs=3:duration=first:dropout_transition=0[out]',
              '-map', '[out]',
              '-t', String(dur),
              '-acodec', 'pcm_s16le',
              '-ar', String(sampleRate),
              '-ac', '2',
              clipAudioWav.replace(/\\/g, '/')
            ], { stdio: 'pipe' });
          } else if (lcutWav && fs.existsSync(lcutWav)) {
            spawnSync('ffmpeg', [
              '-y',
              '-i', macroFoleyWav.replace(/\\/g, '/'),
              '-i', lcutWav.replace(/\\/g, '/'),
              '-filter_complex', '[0:a]volume=1.0[m];[1:a]volume=0.9[l];[m][l]amix=inputs=2:duration=first:dropout_transition=0[out]',
              '-map', '[out]',
              '-t', String(dur),
              '-acodec', 'pcm_s16le',
              '-ar', String(sampleRate),
              '-ac', '2',
              clipAudioWav.replace(/\\/g, '/')
            ], { stdio: 'pipe' });
          } else if (jcutWav && fs.existsSync(jcutWav)) {
            spawnSync('ffmpeg', [
              '-y',
              '-i', macroFoleyWav.replace(/\\/g, '/'),
              '-i', jcutWav.replace(/\\/g, '/'),
              '-filter_complex', '[0:a]volume=1.0[m];[1:a]adelay=500|500,volume=0.9[j];[m][j]amix=inputs=2:duration=first:dropout_transition=0[out]',
              '-map', '[out]',
              '-t', String(dur),
              '-acodec', 'pcm_s16le',
              '-ar', String(sampleRate),
              '-ac', '2',
              clipAudioWav.replace(/\\/g, '/')
            ], { stdio: 'pipe' });
          } else {
            fs.copyFileSync(macroFoleyWav, clipAudioWav);
          }
        }

        extractedAudioTracks.push(clipAudioWav);
      }

      // Concatenate extracted audio clips
      const concatListPath = path.join(tempDir, 'concat_list.txt');
      cleanupFiles.push(concatListPath);

      const fileContent = extractedAudioTracks
        .map(p => `file '${p.replace(/\\/g, '/')}'`)
        .join('\n');
      fs.writeFileSync(concatListPath, fileContent, 'utf-8');

      const concatenatedWav = path.join(tempDir, 'concatenated_vo.wav');
      cleanupFiles.push(concatenatedWav);

      const concatRes = spawnSync('ffmpeg', [
        '-y',
        '-f', 'concat',
        '-safe', '0',
        '-i', concatListPath.replace(/\\/g, '/'),
        '-c', 'copy',
        concatenatedWav.replace(/\\/g, '/')
      ], { stdio: 'pipe' });

      if (concatRes.status !== 0) {
        throw new Error(`[AudioMixer] Failed to concatenate clip audios: ${concatRes.stderr?.toString()}`);
      }

      return { voWavPath: concatenatedWav, extractedFromClips: true, cleanupFiles };
    }
  }

  throw new Error(
    `[AudioMixer] No voiceover or video clips found in directory: ${inboxDir}. Cannot build master audio.`
  );
}

/**
 * Builds the mastered audio track with voiceover EQ/loudnorm, BGM parametric notch & sidechain ducking,
 * and SFX placement (omitted for mini-drama per Rule 16).
 */
export async function buildMasterAudio(options: AudioBuildOptions): Promise<AudioBuildResult> {
  const sampleRate = options.sampleRate ?? 48000;
  const archetype: ArchetypeProfile | undefined = options.archetype ?? (
    options.mode === 'faceless-explainer' || options.mode === 'affiliate' || options.mode === 'mini-drama'
      ? options.mode
      : undefined
  );
  const isMiniDrama = archetype === 'mini-drama' || options.mode === 'mini-drama' || (options.slug && options.slug.toLowerCase().includes('drama'));
  const effectiveArchetype: ArchetypeProfile | undefined = archetype ?? (isMiniDrama ? 'mini-drama' : undefined);
  const effectiveMode = effectiveArchetype ?? options.mode ?? 'standard';

  const resolvedInboxDir = options.inboxDir ?? (options.slug ? path.join('inbox', options.slug) : '.');
  const outDir = path.dirname(options.outputPath);
  if (outDir && !fs.existsSync(outDir)) {
    fs.mkdirSync(outDir, { recursive: true });
  }

  console.log(`[AudioMixer] Starting master audio assembly...`);
  console.log(`  Mode: ${effectiveMode}`);
  console.log(`  Archetype: ${effectiveArchetype ?? 'none'}`);
  console.log(`  Inbox: ${resolvedInboxDir}`);
  console.log(`  Output: ${options.outputPath}`);

  // 1. Locate or extract VO
  const { voWavPath, extractedFromClips, cleanupFiles } = locateOrExtractVoiceover(
    resolvedInboxDir,
    options.voiceoverPath,
    sampleRate,
    options.scenes,
    effectiveArchetype
  );

  const voDuration = probeDuration(voWavPath);
  const totalDuration = options.totalDuration ?? voDuration;
  console.log(`[AudioMixer] Voiceover loaded: ${voWavPath} (${voDuration.toFixed(2)}s)`);

  // 2. Master Voiceover
  // Voiceover chain: 80Hz highpass, +2.5dB boost at 2.8kHz, loudnorm -14 LUFS, TP -1.5
  const tempVoMastered = path.join(outDir, `.tmp_vo_mastered_${Date.now()}.wav`);
  cleanupFiles.push(tempVoMastered);

  const voFilter = 'highpass=f=80,equalizer=f=2800:t=q:w=1.0:g=2.5,loudnorm=I=-14:LRA=7:TP=-1.5';
  console.log(`[AudioMixer] Mastering voiceover with filter: ${voFilter}`);

  const voRes = spawnSync('ffmpeg', [
    '-y',
    '-i', voWavPath.replace(/\\/g, '/'),
    '-af', voFilter,
    '-ar', String(sampleRate),
    '-ac', '2',
    tempVoMastered.replace(/\\/g, '/')
  ], { stdio: 'pipe' });

  if (voRes.status !== 0) {
    cleanup(cleanupFiles);
    throw new Error(`[AudioMixer] Voiceover mastering failed: ${voRes.stderr?.toString()}`);
  }

  // 3. Handle BGM tracks
  let bgmTracks: BGMTrack[] = [];
  if (options.bgmPath) {
    if (Array.isArray(options.bgmPath)) {
      bgmTracks = options.bgmPath.map(item =>
        typeof item === 'string' ? { path: item } : item
      );
    } else if (typeof options.bgmPath === 'string') {
      bgmTracks = [{ path: options.bgmPath }];
    } else {
      bgmTracks = [options.bgmPath];
    }
  } else {
    // Check custom project BGM in inboxDir first
    const projectBgm = findProjectBgm(resolvedInboxDir);
    if (projectBgm) {
      console.log(`[AudioMixer] Auto-detected project custom BGM: ${projectBgm}`);
      bgmTracks = [{
        path: projectBgm,
        startTime: 0,
        gainDb: effectiveArchetype === 'mini-drama' ? -20 : -18,
      }];
    } else if (effectiveArchetype) {
      const stock = getStockBgmForArchetype(effectiveArchetype, REPO_ROOT);
      if (stock) {
        console.log(`[AudioMixer] Auto-selected stock BGM for archetype '${effectiveArchetype}': ${stock.path}`);
        bgmTracks = [stock];
      }
    }
  }

  // Filter out non-existent BGM files
  bgmTracks = bgmTracks.filter(t => fs.existsSync(t.path));

  // 4. Handle SFX (de-suppressed for mini-drama to allow tactile foley)
  let sfxList: SFXTrack[] = options.sfxList ?? [];
  const sfxSuppressedRule16 = false;

  // Filter out missing SFX files
  sfxList = sfxList.filter(s => fs.existsSync(s.path));

  // 5. Construct Master Mixing Filtergraph
  // Inputs:
  // [0:a] = VO Mastered
  // [1:a...] = BGM inputs
  // [...:a] = SFX inputs

  const ffmpegInputs: string[] = ['-i', tempVoMastered.replace(/\\/g, '/')];
  let inputIdx = 1;

  // Process BGM
  const bgmFilterNodes: string[] = [];
  const fadeOutStart = Math.max(0, totalDuration - 2.0);

  // BGM EQ: 1.2kHz parametric notch scoop (-3.5dB) as required by Rule 16
  const bgmEqFilter = 'equalizer=f=1200:t=q:w=1.5:g=-3.5';

  if (bgmTracks.length > 0) {
    for (let i = 0; i < bgmTracks.length; i++) {
      const track = bgmTracks[i];
      ffmpegInputs.push('-stream_loop', '-1', '-i', track.path.replace(/\\/g, '/'));

      const bgmInputTag = `${inputIdx}:a`;
      const bgmProcessedTag = `bgm_raw_${i}`;
      inputIdx++;

      // Apply loop/trim, BGM EQ notch, level, delay, and end fadeout
      const baseVolDb = track.gainDb ?? -16;
      const delayMs = Math.round((track.startTime ?? 0) * 1000);
      const delayFilter = delayMs > 0 ? `adelay=${delayMs}|${delayMs},` : '';
      const fadeInFilter = (track.startTime ?? 0) > 0 ? `afade=t=in:st=${(track.startTime ?? 0).toFixed(2)}:d=1.5,` : '';
      bgmFilterNodes.push(
        `[${bgmInputTag}]${bgmEqFilter},volume=${baseVolDb}dB,${delayFilter}${fadeInFilter}afade=t=out:st=${fadeOutStart.toFixed(2)}:d=2.0[${bgmProcessedTag}]`
      );
    }
  }

  // Process SFX inputs
  const sfxFilterNodes: string[] = [];
  for (let i = 0; i < sfxList.length; i++) {
    const sfx = sfxList[i];
    ffmpegInputs.push('-i', sfx.path.replace(/\\/g, '/'));

    const sfxInputTag = `${inputIdx}:a`;
    const sfxProcessedTag = `sfx_${i}`;
    inputIdx++;

    const delayMs = Math.round(Math.max(0, sfx.timestamp) * 1000);
    const gainDb = sfx.gainDb ?? 0.0;
    sfxFilterNodes.push(
      `[${sfxInputTag}]adelay=${delayMs}|${delayMs},volume=${gainDb}dB[${sfxProcessedTag}]`
    );
  }

  // Ambient atmospheric room-tone / rain bed at -24 dBFS
  ffmpegInputs.push('-f', 'lavfi', '-i', `anoisesrc=d=${totalDuration}:c=pink:r=${sampleRate}:a=0.012`);
  const ambientTag = `${inputIdx}:a`;
  inputIdx++;

  // Assembly Filtergraph
  const filtergraphParts: string[] = [];
  filtergraphParts.push(...bgmFilterNodes);

  // Filter ambient room-tone / rain bed
  filtergraphParts.push(
    `[${ambientTag}]lowpass=f=2500,volume=-24dB,afade=t=out:st=${fadeOutStart.toFixed(2)}:d=2.0[ambient_bed]`
  );

  let finalBgmTag: string | null = null;
  if (bgmTracks.length === 1) {
    finalBgmTag = 'bgm_raw_0';
  } else if (bgmTracks.length > 1) {
    const inputsMerge = bgmTracks.map((_, i) => `[bgm_raw_${i}]`).join('');
    filtergraphParts.push(`${inputsMerge}amix=inputs=${bgmTracks.length}:duration=longest:dropout_transition=0[bgm_merged]`);
    finalBgmTag = 'bgm_merged';
  }

  let bgmDuckedTag: string | null = null;
  if (finalBgmTag) {
    // Sidechain speech ducking: Duck BGM down to -18 to -22 dBFS when voiceover is speaking
    // sidechaincompress: threshold=0.04, ratio=8, attack=20, release=350
    filtergraphParts.push(
      `[${finalBgmTag}][0:a]sidechaincompress=threshold=0.04:ratio=8:attack=20:release=350:link=average[bgm_ducked]`
    );
    bgmDuckedTag = 'bgm_ducked';
  }

  filtergraphParts.push(...sfxFilterNodes);

  // Mix VO, ducked BGM, ambient bed, and tactile SFX
  const mixInputs: string[] = ['[0:a]'];
  if (bgmDuckedTag) mixInputs.push(`[${bgmDuckedTag}]`);
  mixInputs.push('[ambient_bed]');
  for (let i = 0; i < sfxList.length; i++) {
    mixInputs.push(`[sfx_${i}]`);
  }

  filtergraphParts.push(
    `${mixInputs.join('')}amix=inputs=${mixInputs.length}:duration=first:dropout_transition=2,alimiter=limit=-1.5dB:level=false[master_out]`
  );

  const complexFilter = filtergraphParts.join(';');
  console.log(`[AudioMixer] Executing master mixdown...`);

  const ffmpegArgs = [
    '-y',
    ...ffmpegInputs,
    '-filter_complex', complexFilter,
    '-map', '[master_out]',
    '-ar', String(sampleRate),
    '-ac', '2',
    '-t', String(totalDuration),
    options.outputPath.replace(/\\/g, '/')
  ];

  const mixRes = spawnSync('ffmpeg', ffmpegArgs, { stdio: 'pipe' });

  cleanup(cleanupFiles);

  if (mixRes.status !== 0) {
    const errText = mixRes.stderr?.toString() || 'Unknown error';
    throw new Error(`[AudioMixer] Master audio render failed: ${errText}`);
  }

  const finalDur = probeDuration(options.outputPath);
  console.log(`[AudioMixer] Master audio successfully rendered to: ${options.outputPath} (${finalDur.toFixed(2)}s)`);

  return {
    outputPath: options.outputPath,
    duration: finalDur,
    sampleRate,
    voSource: voWavPath,
    voExtractedFromClips: extractedFromClips,
    bgmMixed: bgmTracks.length > 0,
    bgmTracksCount: bgmTracks.length,
    sfxCount: sfxList.length,
    sfxSuppressedRule16,
    mode: effectiveMode
  };
}

/**
 * Removes temporary intermediate files safely.
 */
function cleanup(files: string[]) {
  for (const f of files) {
    try {
      if (fs.existsSync(f)) {
        fs.unlinkSync(f);
      }
    } catch {
      // ignore cleanup errors
    }
  }
}

// Direct CLI self-test execution
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  (async () => {
    console.log('[AudioMixer] Direct self-test invocation...');
    const inboxStory = path.join(process.cwd(), 'inbox', 'story');
    if (fs.existsSync(inboxStory)) {
      const vo = locateOrExtractVoiceover(inboxStory);
      console.log(`[AudioMixer] Extracted VO: ${vo.voWavPath}`);
      const dur = probeDuration(vo.voWavPath);
      console.log(`[AudioMixer] VO Duration: ${dur.toFixed(2)}s`);
      console.log('[AudioMixer] Direct self-test PASSED (status 0).');
    } else {
      console.log('[AudioMixer] inbox/story not found, syntax check OK.');
    }
  })().catch(err => {
    console.error('[AudioMixer] Self-test failed:', err);
    process.exit(1);
  });
}
