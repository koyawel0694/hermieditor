# Studio contract (pro, FlowPilot, HermiEditor)

Version 1, 2026-12-05. A copy lives at `docs/CONTRACT.md` in each repo. Change it in all three at once, and bump the version.

The three tools pass files to each other. They share no code. This file is the only agreement between them.

## 1. Flow of files

```
pro/prompts/<slug>/            written by pro, read by FlowPilot and HermiEditor
video-editor/inbox/<slug>/     clips written by FlowPilot, read by HermiEditor
video-editor/outbox/<slug>/    finals written by HermiEditor
```

## 2. Slug

- The slug is the `slug:` field in `episode.yaml`. When it is missing, it is the pack folder name.
- Format: lowercase letters, digits and `_` only; 3-64 chars (`^[a-z0-9_]{3,64}$`).
- Every tool uses the same slug for its folder. No tool invents a new one (no `story`, no `parot` default).

## 3. Where each repo is

Each tool finds the others in this order:
1. Environment variables `STUDIO_PRO_DIR`, `STUDIO_EDITOR_DIR`.
2. A `studio.json` file next to the repo folders (on Desktop today):
   `{ "proDir": "...", "editorDir": "..." }`
3. Default: sibling folders named `pro` and `video-editor` next to the tool's own repo folder.

No source file may contain a user path such as `C:/Users/EURIE/...`. Config files in the user's own machine may.

## 4. Prompt pack (pro writes)

`pro/prompts/<slug>/` holds:

| File | Required | Meaning |
|---|---|---|
| `episode.yaml` | yes | Source of truth: slug, niche, characters, shots, dialogue |
| `ASSET_MANIFEST.json` | yes | See below |
| `01_WAVE1_FOUNDATIONS_BATCH.txt` | yes | Stage 1 prompts (environments, products) |
| `02_WAVE2_PORTRAITS_BATCH.txt` | yes | Stage 2 prompts (character reference images) |
| `03_WAVE3_FULL_VIDEO_BATCH.txt` | yes | Stage 3 video shot prompts, one per shot, in order |
| `ALL_IN_ONE_GUIDE.txt`, `AGENT_INSTRUCTIONS.txt` | optional | Human and agent notes |

Old packs may use `04_BATCH_FULL_VIDEO_MASTER.txt`. Readers accept it as a fallback for the Stage 3 file and log a warning.

`ASSET_MANIFEST.json` (version 1):

```json
{
  "contractVersion": 1,
  "slug": "married_on_paper_ep01",
  "aspectRatio": "9:16",
  "shots": [
    {
      "id": "SHOT_01",
      "name": "KITCHEN_LIRA_CONFRONTS",
      "durationSec": 8,
      "speaker": "Lira",
      "line": "Pangatlong beses ka nang late.",
      "language": "tl",
      "silent": false,
      "card": { "type": "title", "text": "Ep 1" }
    }
  ]
}
```

- `shots` is in play order. `id` is `SHOT_` plus a 2-digit number.
- `card` is optional: `{ "type": "title" | "stat", "text": "..." }`.
- `silent: true` marks a shot with no dialogue (b-roll, macro).
- Readers ignore unknown fields. Writers never remove a field from this version.

## 5. Clips (FlowPilot writes)

- Folder: `<editorDir>/inbox/<slug>/`.
- File name: `<SHOT_ID>_<NAME>_<res>.mp4`, for example `SHOT_01_KITCHEN_LIRA_CONFRONTS_720p.mp4`.
- `<res>` is the real height of the saved file (`720p`, `1080p`). Never a label the file does not match.
- A retry that gives a better take saves as `..._take2_720p.mp4`. The editor uses the highest take number.
- FlowPilot also writes `<editorDir>/inbox/<slug>/run_log.jsonl`: one JSON line per shot with `shotId`, `status` (`ok`, `failed`, `skipped`), `credits`, `file`, `ts`.

## 6. Finals (HermiEditor writes)

- Folder: `<editorDir>/outbox/<slug>/`.
- Master: `<slug>-final.mp4`. Optional tiers on a flag: `variants/<slug>-under20mb.mp4`, `variants/<slug>-hq-48mb.mp4`.
- Sidecars: `sidecars/<slug>.srt`, `sidecars/<slug>.ass`, `sidecars/render_log.json` (encoder used, LUFS measured, durations).
- Temp files go in `<editorDir>/.tmp/<slug>-<runId>/` and are removed when the run ends, even on error.

## 7. Clip QA log (pro reads and writes)

`pro/prompts/<slug>/clip_log.jsonl`, one line per checked clip:
`{ "shotId", "file", "checks": { "sceneCuts": n, "silenceSec": n }, "tags": ["mid_clip_cut", ...], "ts" }`.
pro's post-render check writes it after FlowPilot finishes. Failure tags are lowercase snake_case.
