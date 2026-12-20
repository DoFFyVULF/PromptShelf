<div align="center">
  <sub><b><a href="README.md">English</a> · <a href="README.ru.md">Русский</a></b></sub>
</div>

<div align="center">
  <img src="docs/banner.png" alt="PromptShelf — a shelf for your prompts" width="100%">

  **A local prompt & LoRA library for macOS and Windows.**<br>
  Every card is a prompt plus its result images. Browse CivitAI without leaving the app,
  save what you like, and keep everything on your disk: no clouds, no accounts.

  <p>
    <img src="https://img.shields.io/badge/macOS_%C2%B7_Windows-3f3f46?style=flat-square&labelColor=18181b" alt="macOS · Windows">
    <img src="https://img.shields.io/badge/Tauri-2-3f3f46?style=flat-square&labelColor=18181b" alt="Tauri 2">
    <img src="https://img.shields.io/badge/React-18-3f3f46?style=flat-square&labelColor=18181b" alt="React 18">
    <img src="https://img.shields.io/badge/TypeScript-5-3f3f46?style=flat-square&labelColor=18181b" alt="TypeScript 5">
    <img src="https://img.shields.io/badge/Rust-1.77%2B-3f3f46?style=flat-square&labelColor=18181b" alt="Rust">
    <img src="https://img.shields.io/badge/SQLite-bundled-3f3f46?style=flat-square&labelColor=18181b" alt="SQLite">
  </p>

  <img src="docs/PromptShelf_preview.png" alt="PromptShelf UI: a grid of cards with images, prompts and tags" width="100%">
</div>

---

## Why

Good prompts on CivitAI tend to disappear. Authors delete images or posts, clean up
galleries, or leave the platform altogether. You save a link to come back to the prompt
later, and by then it is gone — together with the negative prompt and every generation
parameter. LoRAs suffer the same fate: a description with settings, trigger words and
usage tips can vanish any moment.

PromptShelf exists for exactly this case. One import from CivitAI — and the image, prompt,
negative prompt, LoRAs, parameters (seed, sampler, steps, CFG), author and tags stay in
your library on disk. One import of a model page — and its description, trigger words and
usage tips stay too. The other person's page no longer matters: everything is local and
nothing deletes it.

<div align="center">
  <img src="docs/PromptShelf_Card_preview.png" alt="Prompt card detail view: image, full prompt, LoRAs, author and generation parameters" width="100%">
  <sub>An imported card: the photo, full prompt, LoRAs, author and generation parameters — all on your disk</sub>
</div>

## Features

- **Cards** — a multiline prompt, one or more images, a note, tags, a star rating, dates.
- **Negative prompt** — a separate field in the editor; shown under the prompt in the
  detail view and copied with one click.
- **Prompt translation** — translate the open prompt into the language chosen in settings
  (Google Translate, no key needed). The translation is only rendered: the stored text is
  never modified, and ⌘C copies exactly what is on screen.
- **CivitAI card import** — paste a link to a CivitAI image and the app downloads it and fills
  the card in: prompt, negative prompt, author, checkpoint, LoRAs, generation parameters
  (seed, sampler, steps, CFG) and post tags. The popular community tags come through a
  CivitAI API key (set in settings).
- **LoRA mode (the LoraShelf)** — a second shelf next to prompts, switched in the header.
  A LoRA card holds a cover, base model, publish date, rating, tags and its own groups.
  LoRA tiles support the same multi-select, drag & drop into groups, search and filters
  as prompts.
- **CivitAI LoRA import** — paste a model page link: the app pulls the name, base model,
  publish date, trigger words, usage tips (Strength, Clip skip and other version settings,
  read from CivitAI's tRPC payload and kept at the recommended strength), the primary tag,
  tags and preview images (how many previews to fetch is configurable in settings).
- **CivitAI page links** — a CivitAI model link on a prompt or LoRA card opens a compact
  chooser: view the model card and its gallery inside the app, or open civitai.com in the
  system browser. Links that are not model pages open in the browser directly.
- **ComfyUI model downloads** — install a model straight from Explore into your ComfyUI
  `models/` folder. Files stream under a `.part` name and are renamed on completion, so
  ComfyUI never sees a half-written model; pause drops the connection and resume continues
  with an HTTP Range request. Files are routed by type (`checkpoints/`, `loras/`,
  `controlnet/`, `embeddings/`, `upscale_models/`, `vae/`, `clip_vision/`,
  `diffusion_models/`; GGUF always goes to `unet/`). The **Downloads** popover in the Explore
  header shows the queue, progress, pause/resume/cancel/retry, "Show in folder" and a
  history of the last 50 downloads (clearing history keeps active downloads running). Paid
  (Buzz) versions show their price and cannot be downloaded yet. Optional "Automatically
  add downloaded loras to LoraShelf"; a LoRA that was installed this way wears a
  *Downloaded* seal on hover.
- **Explore CivitAI** — a browsing room of its own (the compass in the header): **Images**
  and **Models** tabs, a masonry wall of covers, a filter sheet and a detail panel with one
  button to save. See [Explore](#explore) below.
- **Background imports** — every pasted link parks a placeholder tile in the grid while it
  downloads; failures can be retried or dismissed, and an auto-imported card arrives with a
  receipt and an *Undo*.
- **Trigger words** — shown in the LoRA card as violet chips: click a chip to copy the word,
  the button at the bottom (or ⌘C) copies all of them comma-separated.
- **Rich LoRA descriptions** — the CivitAI description is kept as markup (a sanitizer with a
  strict allow-list): headings, lists, inline code, the author's colored highlights and
  highlighted links that open in the browser. Long descriptions fold behind "Show more".
  Manually typed descriptions are stored as paragraphs and render just as tidy.
- **Duplicate protection** — both import kinds check for duplicates and offer to keep the
  existing card or create a new one.
- **Smart compression on import** — an image is downscaled to the long-side limit
  (1200 px by default) and re-encoded to JPEG or WebP at a configurable quality (75% by default).
  Originals are not kept (optionally enable "keep originals" in settings). A thumbnail is
  generated as well for the fast grid.
- **Browsing** — a thumbnail grid plus a detail view (large photo, full prompt, one-click
  copy), arrow-key navigation, click-to-zoom fullscreen. Each card has a LoRA list with quick
  editing and delete-on-hover.
- **Two card languages** — settings → *Card layout* switches both shelves between the classic
  paper card (cover, prompt, tags, footer) and *Explore*, the image-first wall the browser is
  built on: every tile is cropped to its cover's aspect ratio, and the prompt, tags and meta
  arrive on hover. Both are windowed the same way — only the rows (or wall tiles) in view
  exist in the DOM.
- **Appearance** — light, dark or follow the system, plus two night tones: *Classic* slate and
  *Gallery*, the near-black palette Explore itself uses. Switches apply instantly, no restart.
- **Pinned cards** — pin any card or LoRA to the top of its shelf; a pinned tile gets a gilded
  rim, a gold seal and a bloom when it lands. A LoRA deck pins all of its variants at once.
- **LoRA families** — a model kept in several variants (another CivitAI version, another base
  model) folds into one deck tile instead of scattering across the shelf: open the deck to
  pick a variant, or split it back into separate cards.
- **ComfyUI workflows** — an imported card that carries a graph shows a node-count seal; the
  full JSON can be archived into the library's `Workflows` folder and opened from there.
- **Search & filters** — full-text search across prompts, notes and tags; a tag filter that can
  match any or all selected tags; sorting by date, rating, prompt-variant count or
  lora-version count.
- **Groups** — every card lives in exactly one group (each shelf has its own groups). The
  default group ("Home"/"Домашняя") cannot be deleted. The groups panel opens from a chip in
  the filter bar: create, rename, delete (cards of a deleted group return to the default one),
  switch by clicking, per-group card counters. The current group is highlighted in emerald —
  the only color accent in the UI (on the LoRA shelf the violet trigger-word chips echo it).
  Appearance is per group: a preset color or your own hue/shade (HEX or the native picker), plus
  an icon. Every row keeps the same slots, so names and counters line up with Home.
- **Multi-select** — a "select" toggle in the filter bar; clicking tiles adds or removes cards.
  A selection bar appears at the bottom: count, "Move to…", "Clear", "Done".
- **Drag & drop cards into groups** — pick up a card and the groups panel slides out
  automatically. A shrunken copy of the card with its photo follows the cursor (with a count
  badge when multiple cards are selected); the tile on the shelf shrinks and dims. During the drag
  untouched groups stay quiet (keeping their own Appearance colour where set) — only the row under
  the cursor lights up as the drop target (emerald, or the group's own Appearance colour), with a
  matching arrow cue. Drop — the cards move over.
  Selected cards can also be moved with the
  "Move here" button in the panel.
- **Paste from clipboard** — ⌘V / Ctrl+V pastes a screenshot or a copied image file straight
  into a new card; prompt text pastes into the field as usual.
- **Drag & drop files** — drop images into the window and a new card opens (file intake uses
  HTML5 webview events, which lets it coexist with card dragging).
- **Import/export** — the whole library (prompts and LoRAs) exports to a single `.promptshelf`
  file (zip: SQLite + images) for backup or moving to another machine. Import replaces the
  current library.
- **Library location** — copy the library to any folder and switch to it from settings
  (applies after a restart; the old copy stays untouched).
- **Update check** — a button in settings tells you about a new version and installs it:
  download and restart, two clicks.
- **Interface languages** — English and Russian, with a switcher in the header.

## LoraShelf

<div align="center">
  <img src="docs/LoraShelf_preview.png" alt="LoraShelf: a grid of LoRA cards with base models, category badges and tags" width="100%">
  <sub>The second shelf: LoRA cards with base model, category badge and tags</sub>

  <img src="docs/PromptShelf_LoraCard_preview.png" alt="LoRA card detail view: trigger words, rich description and preview images" width="100%">
  <sub>Inside a LoRA card: violet trigger-word chips, the author's description with original markup, previews and one-click copy</sub>
</div>

## Explore

<div align="center">
  <img src="docs/Explore_CivitAi_preview.png" alt="Explore CivitAI: a masonry wall of images with the filter pill, the Images/Models tabs and an Add to PromptShelf button on the hovered tile" width="100%">
  <sub>Explore CivitAI inside the app: a masonry wall, a filter pill with the active count, and one click to save a prompt or a model</sub>
</div>

The compass in the header opens **Explore** — a room of its own rather than a dialog, so it
keeps its own header, filters and scroll position. Two tabs, **Images** and **Models**, over a
masonry wall: every tile is cropped to its own aspect ratio (portrait renders stay portrait),
images load lazily, and the prompt, author and stats appear on hover.

The filter sheet collects media type (images and videos), sort, period, content rating, base
models and tags — both searchable and multi-select — plus model type, technique and modifiers.
Filters survive leaving the room, so coming back does not mean starting over. The search pill
next to **Filters** works on both tabs: image queries go through CivitAI's semantic image
search and model queries through model search, always together with the selected filters
rather than replacing them.

Clicking a tile opens the photo with its prompt, negative prompt, resources (names resolved
through the model API instead of raw ids), generation parameters and tags, with ← / → to walk
the wall and a copy button for the prompt. One click turns it into a card — **Add to
PromptShelf** for an image, **Add to LoraShelf** for a model — and the normal import pipeline
(compression, duplicate check) takes it from there. Videos play in place.

Opening a model in Explore shows a preview carousel drawn from that version's image feed:
slides are framed in uniform portrait cards, ← / → step through them, and each slide carries
its own reactions with live counts. The model card mirrors the rows CivitAI prints on the
model page — **Training** (steps, epochs) and **Usage tips** as a compact spec card
(Strength highlighted, Clip skip, VAE, Perception, Precision, Velocity…) — for the selected
version. Paid versions show their Buzz price, with sale and "until" dates when they apply.

A version switcher floats over the card with a search field for versions and files. Each
version lists its files nested underneath — size, format, a *Primary* marker and every file
variant — and picking one reloads the previews and the tips for that version. **Open
gallery** turns the preview into an animated gallery of the version's images with its own
sort, period, media-type and **Metadata only** (images published with generation params)
filters, remembered between openings; **Back to card** returns to the detail panel.

The **Downloads** popover in the Explore header queues model installs into ComfyUI: progress
per file, pause/resume/cancel/retry, "Show in folder", and a clearable history. A paid
version, a missing folder or a refused key each get their own message. The models folder
and the "auto-add downloaded loras to LoraShelf" switch live in settings → *ComfyUI models*.

A CivitAI API key is optional: browsing works without one, and the key only unlocks gated or
region-locked content (on import it also brings the popular community tags). Everything
Explore shows lives in the panel until you save it — nothing is written to your library
without that click. Downloaded models are the one thing that does leave the library: they
go straight into your ComfyUI folder, and `.promptshelf` exports do not include them.

<div align="center">
  <img src="docs/Explore_CivitAi_Account_preview.png" alt="CivitAI account dialog: Buzz balance in three pools (blue, green, yellow), the Claim 25 Buzz button and the daily hearts run" width="100%">
  <sub>Your CivitAI account inside Explore: the three Buzz pools, the daily 25 Buzz and a run of 50 hearts</sub>
</div>

The avatar in the Explore header opens **your CivitAI account**: the three Buzz pools (blue,
green, yellow) with a refresh button, and below them the two daily routines that earn Buzz
without leaving the app — **Claim 25 Buzz** once a day (resets at 00:00 GMT) and **Daily
hearts**, which reacts to today's 50 most collected images two seconds apart. Single reactions
work too: a Like, Heart, Laugh or Cry on any image in Explore brings 2 Buzz, up to the daily
limit of 50. Buzz earned today is counted per pool, and the UTC date of the last claim is
remembered — a restart never collects the same bonus twice.

## Installation

### Ready-made builds

Grab a package from the [releases page](https://github.com/DoFFyVULF/PromptShelf/releases/latest):
a universal `.dmg` for macOS and `.msi` / `setup.exe` for Windows.

### Build from source

```bash
npm install
npm run tauri build
```

Distribution artifacts land in `src-tauri/target/release/bundle/`:

| Platform | File                                 | Folder   |
| -------- | ------------------------------------ | -------- |
| macOS    | `PromptShelf_<version>_aarch64.dmg`  | `dmg/`   |
| macOS    | `PromptShelf.app`                    | `macos/` |
| Windows  | `PromptShelf_<version>_x64_en-US.msi`| `msi/`   |
| Windows  | `PromptShelf_<version>_x64-setup.exe`| `nsis/`  |

**macOS** — open the `.dmg` and drag PromptShelf into Applications.

The app is not signed with an Apple Developer certificate, so Gatekeeper may block the first
launch. Options:

- System Settings → Privacy & Security → "Open Anyway";
- or in Terminal: `xattr -cr /Applications/PromptShelf.app`.

**Windows** — run the `.msi` (or `-setup.exe`) and follow the installer. SmartScreen may warn
about an unknown publisher: "More info" → "Run anyway".

### Without installing (development mode)

```bash
npm run tauri dev
```

## Keyboard shortcuts

| Keys             | Action                                              |
| ---------------- | --------------------------------------------------- |
| ⌘/Ctrl + N       | New card or new LoRA — depends on the active shelf   |
| ⌘/Ctrl + V       | Paste image from clipboard                           |
| ⌘/Ctrl + F       | Focus search                                         |
| ⌘/Ctrl + C       | Copy the prompt; on the LoRA shelf — the card's trigger words |
| ⌘/Ctrl + ,       | Settings                                             |
| Ctrl + Tab       | Next group of the active shelf (Shift + Ctrl + Tab — previous) |
| ← / →            | Previous / next card                                 |
| Esc              | Close groups panel → viewer → dialog/zoom            |

## Storage

The library lives in the standard application data directory
(the location can be changed in settings — the app copies the library to the folder
you pick):

- macOS: `~/Library/Application Support/app.promptshelf.desktop/`
- Windows: `%APPDATA%\app.promptshelf.desktop\`

```
library.db            # SQLite (cards, LoRAs, images, tags, groups, settings, download history)
images/<uuid>.jpg     # compressed images (prompts and LoRAs)
images/<uuid>.t.webp  # thumbnails
images/originals/     # optional originals
Workflows/            # ComfyUI graphs saved from imported cards
```

Export: `.promptshelf` = ZIP with a snapshot of `library.db` + the `images` folder.

Downloaded models are not stored in the library: they land in the ComfyUI models folder you
pick in settings, while `library.db` keeps only the download history (`model_downloads`) and
the timestamp of the last history clear. Export and library moves do not carry those files.

## Development

Requirements: Node 20+, Rust 1.77+ (on Windows — MSVC Build Tools).

```bash
npm install
npm run tauri dev      # run in development mode
npm run build          # type check + frontend build
npm run tauri build    # build .app / .dmg / .msi / .exe
npm run icons          # regenerate the icon set from app-icon.png
```

Frontend only (no native window): `npm run dev` → http://localhost:5173

Tests (compression pipeline, cards & LoRAs, groups, migrations, the description sanitizer,
CivitAI link parsing and dedup, the Explore payloads and the ComfyUI download manager; 107 of
them, 8 live networked ones marked `#[ignore]` and run manually):

```bash
cd src-tauri && cargo test --lib
```

## Stack

| Layer    | Technologies                                                                                                                                       |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Shell    | **Tauri 2** — native window, IPC, dialogs. File drag & drop runs via HTML5 inside the webview (Tauri's native handler is off via `dragDropEnabled: false`); drag ghost bitmaps stay under WebView2's ~300 px drag-image ceiling |
| Backend  | **Rust**: `rusqlite` (bundled SQLite), `image` + `webp` (compression, EXIF rotation), `ureq` (CivitAI API, Explore payloads and streaming model downloads), `translators` (prompt translation), `arboard` (clipboard), `zip` (export), `kamadak-exif`, `sha2` + `unicode-normalization` (duplicate fingerprints), `ammonia` (LoRA description HTML sanitizer) |
| Frontend | **React 18 + TypeScript + Vite + Tailwind CSS 4**, icons by Lucide, fonts Inter (UI) and Manrope (header wordmark), served locally, Cyrillic + Latin; `motion` for transitions, `anime.js` for the gallery, downloads popover and seal animations |

---

<div align="center">
  <sub>PromptShelf — keep your prompts and LoRAs on your own shelf</sub>
</div>
