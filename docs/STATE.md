# State

Last updated: 2026-12-05. Branch: `feat/balanced-rebuild` (not pushed, not merged).

## Done (balanced rebuild, editor part of SPEC-balanced / PLAN section 3)

| # | Fix | Where |
|---|---|---|
| 1 | Audio at -14 LUFS (`amix normalize=0`, measure, one correction pass) | `ts-engine/audio/mixer.ts` |
| 2 | `--dry-run` is read-only | `ts-engine/cli.ts` (`runDryRun`) |
| 3 | QSV probe 8 s timeout plus one retry; encoder printed and written to `render_log.json` | `ts-engine/core/hardware.ts`, `cli.ts` |
| 4 | Master encodes each frame once; tiers behind `--tiers` | `ts-engine/core/pipeline.ts` |
| 5 | Audio mix and video encode run in parallel | `cli.ts` (`renderRun`, step 8) |
| 6 | `--motion-cards` burned into the final video | `cli.ts` step 5, `core/script-parser.ts` |
| 7 | Groq whisper-large-v3 with `language=tl` | `tools/transcribe.mjs` |
| 8 | Checked ffmpeg runner with timeouts, one temp folder per run, concat escaping, no empty catches, arg and ffprobe validation | `ts-engine/core/ffmpeg.ts`, `cli.ts`, `mixer.ts` |
| 9 | Python engine and `smart-cut.ts` moved to `archive/` | `archive/` |
| 10 | Contract paths, 03/04 script lookup, ASSET_MANIFEST v1 | `core/studio-paths.ts`, `core/manifest.ts`, `core/script-parser.ts` |

## Measured on this laptop (i3-6100U, HD 520), `inbox/parot`, 8 clips

- Encoder: `h264_qsv` (nvenc not present), one video encode, about 53-60 s; total render 75-89 s.
- Final master: -14.0 LUFS integrated (ffmpeg ebur128), true peak about -2.1 dBTP, 52.29 s.
- Tests: `npm run ts:test`, 8 suites passing, including `tests/cli_failure.test.ts`.

## Next

- See Open items O1-O3 in `docs/DECISIONS.md` (script sync writes into the inbox and mis-parses character names; card box size; proposed contract changes).
- HyperFrames / Chrome paths were not touched or run.
- Merge to main needs the user's approval.
