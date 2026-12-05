# Decisions

Status words: **Locked by user** (do not change; raise concerns and wait), **Decided on delegation** (working answer; propose changes with a reason), **Open** (needs the user).

## Locked by user

- L1. Stay on TypeScript and ffmpeg. No Rust, no new frameworks. (SPEC-balanced, 2026-12-05)
- L2. The studio contract is `docs/CONTRACT.md` (copy of the root `CONTRACT.md`, unchanged). Changes are proposed, not made here.
- L3. Old code is moved to `archive/`, never deleted.
- L4. Captions are transcribed with Groq whisper-large-v3 and `language=tl` (Taglish). The key comes from the environment only.
- L5. Master audio target is -14 LUFS.

## Decided on delegation

- D1. **Single encode.** `encodeTimeline` renders all scenes plus burned-in ASS (captions, then cards) in one ffmpeg process to a video-only file. `muxMaster` joins it with the audio by stream copy. Change in `ts-engine/core/pipeline.ts`.
- D2. **Tiers are opt-in** with `--tiers`; they are encoded from the finished master. The old 45 MB Telegram copy and the master `.wav` sidecar are dropped. Change in `ts-engine/cli.ts` (`renderRun`, step 11-12).
- D3. **Loudness.** `amix normalize=0`, then ebur128 measurement and one gain correction pass when the mix is more than 0.5 LU off -14. The final MP4 is measured again and both values go to `render_log.json`. Change in `ts-engine/audio/mixer.ts`.
- D4. **Dry run is fully read-only.** It skips the script sync, creates no temp folder and writes no outbox files; it plans scenes, probes the encoder and prints the outputs it would write.
- D5. **Temp folder** is `<editorDir>/.tmp/<slug>-<runId>/`, removed in `finally` and on SIGINT/SIGTERM. Finals are copied to the outbox through a `.partial` file and a rename, only after every step succeeded.
- D6. **Encoder probe** tests `h264_nvenc`, then `h264_qsv`, with an 8 s timeout and one retry each, falling back to `libx264`. The probe writes to `-f null -` (no files). Change in `ts-engine/core/hardware.ts`.
- D7. **Motion cards sit top-left**, so they never cover captions. If no scene has `tosOverlay` / `statCard` (plan) or `shots[].card` (manifest), one opening title card shows the project title (or the slug, upper-cased). A `project_title` of "Untitled" counts as missing.
- D8. **Manifest cards.** `ASSET_MANIFEST` v1 `shots[].card = {type: 'title'|'stat', text}` maps to `tosOverlay` / `statCard`, matched by `id: SHOT_NN` or shot number. Change in `ts-engine/core/script-parser.ts`.
- D9. **Slug handling.** An explicit `--slug` / `--story` that breaks `^[a-z0-9_]{3,64}$` is an error. A slug taken from a folder name is normalized (lowercase, other characters become `_`) with a warning, so `inbox/k-drama` renders as `k_drama`.
- D10. **Studio dirs** resolve from `STUDIO_PRO_DIR` / `STUDIO_EDITOR_DIR`, then `../studio.json`, then a sibling `pro/` folder. No user path is hardcoded.
- D11. **Chapters** (mini-drama) are built from scene descriptions for every slug; the parot-only chapter titles and series title were removed. Text is escaped for FFMETADATA.
- D12. `--max-workers` is kept for compatibility (validated 1-32) but has no effect under the single encode.
- D13 (Decided on delegation, 2026-12-05). A transcript in `inbox/<slug>/` (`<slug>.json`, `<clip>.json` or `transcript.json`) now wins over the script sync's generated one in `.tmp/`, because it carries real speech timing while the sync only estimates. This narrows D-plan, which preferred generated files. Change in `ts-engine/cli.ts` (`findTranscript`).
- D14 (Decided on delegation, 2026-12-05). The script parser also reads pro's unquoted dialogue template, `Lira says in Tagalog, softly: line`. Before this, those shots had no captions. Change in `ts-engine/core/script-parser.ts`. Test: `tests/script_parser_dialogue.test.ts`.
- D15 (Decided on delegation, 2026-12-05). The mixer runs up to 3 loudness correction passes instead of 1. The limiter in a pass eats gain on peaky mixes, so one pass undershot (-14.8 LUFS seen). Change in `ts-engine/audio/mixer.ts` (`MAX_LOUDNESS_PASSES`).

## Open

- O1. The parser takes voice-direction text as the character name (seen on parot: "Young Pip speaks with bright earnest childhood curiosity"). Options: (a) fix the parser's character field (small), (b) leave as is. Recommendation: (a).
- D-plan (Decided on delegation, 2026-12-05). The script sync now writes `auto_director_plan.json` and the transcript to `.tmp/<slug>-<runId>/plan/`, never into `inbox/<slug>/` (CONTRACT v1.1 section 6). A hand-made plan in the inbox is still read when no generated one exists. Change in `ts-engine/cli.ts` (`renderRun`, `planScenes`). Test: `tests/plan_no_inbox_write.test.ts`.
- O2. Motion card box size is the renderer default (wide, mostly empty for short titles). Options: auto-size the box to text length (small) or keep. Recommendation: auto-size.
- O3. Contract changes proposed in the report (beat map location, slug normalization rule, `render_log.json`, `.tmp/`). Needs the user to accept before `CONTRACT.md` is edited.
