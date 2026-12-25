# ClearWater photo and video editor

A local-first photo and video editor built with React, TypeScript and Vite, available as a web/PWA app and a Capacitor Android app. Correction and video processing run in dedicated workers.

## Run locally

Requires Node.js 20.19+ or 22.12+ and npm.

```powershell
cd D:\Projects\ClearWater\editor
npm install
npm run dev
```

Open http://127.0.0.1:5173. Import files with Open files or drag and drop. Development-only fixtures are excluded from production assets.

## Included

- JPEG, PNG, HEIC and HEIF import; multi-photo library and local IndexedDB persistence.
- Select multiple images in one file-picker operation; Previous/Next controls browse the imported library with a position counter and retain each photo's edits. Newest additions appear first, with order retained after reload. Android folder browsing lazily loads supported entries without decoding the whole folder at once.
- Automatic, adjustable classical colour correction, including severe red deficiency, red/magenta filter casts and conservative haze/contrast treatment.
- Original RGB-average heuristic as an alternative engine for comparison.
- WWE-UIE, Five A+ and Shallow-UWnet local ONNX inference, plus a generic ONNX adapter requiring the user's own compatible local model. New photos default to WWE-UIE plus a 30% Balanced after AI pass; existing edits remain unchanged. New videos default to Five A+ sampled colour. Live camera uses GPU Balanced with optional sampled Five A+ global colour assistance, not full per-frame neural restoration.
- Surface/underwater, red-filter, blue/green water and approximate-depth hints.
- Before/after divider, hold for original, zoom, undo, redo and reset.
- Warmth, green/magenta tint, signed red correction, vibrance, exposure, highlights, shadows, contrast and haze controls.
- Neutral-point eyedropper and versioned JSON recipe save/load.
- Full-resolution JPEG or PNG export from the decoded source, using the same deterministic processing function as the preview. Export is cancellable.
- Wide screens use compact collapsible groups with vertical colour sliders and five side-by-side Light & clarity controls. Narrow screens show Correction / Enhancement / Export tabs, then Engine / Dive conditions or Colour / Light / Clarity / Effects, with one group visible at a time. Tabs share the existing image and workers. Primary tabs use an underline and secondary choices sit in an inset segmented row. Effects uses a distinct outline with a neutral panel and adds optional brightness alongside contrast and detail finishing. Optional photo-only Natural and Vivid finishes start Off, with one amount control and an explicit Update finish action. Analysis is always shown below Restoration strength. Touch areas are wider than the icon artwork; the narrowest layouts keep toolbar controls separate without horizontal overflow. Installable PWA manifest, offline asset caching and file share target for supporting browsers.

Files and recipes remain in the browser profile. Remove a photo with the X on its library tile to delete that app copy. Clearing browser site data removes the library. Local storage can be evicted or run out of space; keep originals and export results you want to retain.

## Production / offline test

```powershell
npm run build
npm run preview -- --port 4173
```

Open http://127.0.0.1:4173. Offline support is enabled only in production builds. Let the first service-worker installation finish before going offline; it includes the lazy-loaded HEIC decoder. HTTPS or localhost is required for service workers. A phone cannot reach the computer's loopback address; phone testing needs a secure hosted/staged build or an Android package.

PWA share intake is implemented as a manifest share target and local service-worker multipart POST handler. Whether it appears in the system share menu depends on the browser, platform and installed-app status. Real Android OS share-menu testing remains to be done.

### iPhone Photos and sharing

In Photos, choose **Edit → More → ClearWater** to edit a still photo in place. New edits in this extension start with Balanced to reduce memory use while opening the preview. WWE-UIE and Five A+ remain available in the engine picker. Reopening an existing ClearWater edit restores its saved settings.

To add a copy to the main editor, share one JPEG, PNG, HEIC, HEIF, DNG, MP4 or MOV from Photos or Files. Choose **ClearWater** in the share sheet (check **More** if hidden), wait for confirmation, then open ClearWater. The editor's usual media limits and codec checks still apply. Apps offering **Open In** can also send a supported file directly to ClearWater.

For installation, keep both embedded extensions. The Share extension and containing app need signing profiles that authorize the same [App Group](https://developer.apple.com/documentation/xcode/configuring-app-groups), `group.com.fishese.clearwater`. An unsigned IPA alone does not grant that access. If a sideloading tool removes the group entitlement, use **Open In** where offered or import from inside ClearWater.

## Checks

```powershell
npm test
npm run build
```

Tests cover classical correction, neural strength/manual finishing, source-detail transfer, strip/full-buffer equivalence, recipe validation, transparent input and safe export naming/writing.

Browser integration scripts use Playwright with Microsoft Edge. Generated fixtures and screenshots belong in gitignored analysis directories; see MAINTENANCE.md for the check matrix.



## Processing contract and limits

With an output folder selected, exports use `[original stem].jpg` or `.png`, adding a number for collisions. The top Export action selects an output folder if needed and reuses it for the session; it never checks whether that folder contains the original. Browser downloads and sharing without a selected folder use `[original stem]-restore.jpg` or `.png`. Save as explicitly chooses another destination. Edit presets have separate JSON save/load controls below the file actions.

All app-managed folder saves, including **Save as…**, add ` (1)`, ` (2)` etc. when a filename exists. Save As uses an editable filename and a folder picker so the app can avoid overwriting existing files; it no longer uses the native save-file picker, which cannot choose a numbered sibling without parent-folder access. When directory pickers are unavailable, or when **Download instead** is chosen, the browser controls download location and disk-level collision handling. The app cannot inspect existing files in Downloads without folder access. Write failures fall back to downloading the rendered image. Picker cancellation stops before rendering.

`node scripts/browsing-check.mjs` verifies multi-file import, Previous/Next boundaries, per-photo edits and reload ordering, source-resolution exports, collision naming, Save As, cancellation and failed-write fallback. The test emulates native picker handles; real OS picker dialogs and Android storage still require device testing. Browser/OS support controls whether folder and Save As options appear. The Android host uses native Storage Access Framework document-tree handles for folder browsing and exports.

Choose a model under **Correction Engine**. Each model runs directly on the original, independently of classical correction. Inference runs once per photo/model in a worker using ONNX Runtime Web WASM; strength and manual changes reuse its result. WWE-UIE is about 0.9 MB, Five A+ about 81 KB, Shallow-UWnet about 230 KB, and the shared WASM runtime 14.2 MB (uncompressed). Installed PWAs cache all three by default, about 15 MB including the runtime. Regular browser tabs download on demand or through the manual Settings control. Required app installation does not wait for model downloads; wait for Models ready offline before relying on offline inference. No model or image requests go to third-party inference services.

AI currently predicts a 256×256 image. For photos, its RGB residual is lifted with a colour guided filter and added to the source. Luma of the departure from bilinear is kept at one half; chroma is kept in full. Strength then blends in linear light before manual finishing. This preserves source resolution/detail but is an experimental colour-transfer approach, **not full-resolution neural dehazing, denoising or super-resolution**. Preview and striped export use the same field and coordinates. Dive hints affect Balanced restoration and the optional photo-only Balanced after AI pass, rather than the pretrained network itself. The follow-up analyses a cached 256px AI-strength blend before manual edits, uses one suggestion across export strips, and adds no model inference. Its RGB adjustment is fused into the existing pixel loop. It may overcorrect already balanced results, so its separate strength can be lowered or the pass disabled. For surface red-filter photos, prefer Balanced restoration; underwater networks can worsen the cast.

**Load other ONNX model** accepts self-contained models up to 64 MB with one RGB float32 NCHW image input and output compatible with `[1,3,256,256]`. Symbolic dimensions are allowed, then validated by a trial run. Models using BGR, NHWC, mean/std normalization, extra inputs/outputs, external weight files, or different output sizes need additional adapters. Choose the author's documented input and output ranges independently (`0..1` or `-1..1`). Invalid shapes, types or non-finite output are rejected with an error in the loader. The loaded model filename, SHA-256 and range settings are stored in recipes. With **Save on this device** enabled, the editor saves up to ten validated models locally. IndexedDB v3 keeps library metadata separate from model blobs. The editor loads the bytes when a recipe or explicit selection needs them. A validated worker session can be reused across photos with the same model and ranges. The original Downloads file can be moved without affecting that copy. If a saved model is unavailable, retry the read, choose a replacement, or switch to Balanced. Cancelling retains the recipe and blocks media export until the model is available or the engine changes. A remove-saved-model control deletes the remembered copy. Browser data clearing/eviction and Android app-data clearing or uninstalling remove saved models; ordinary app updates retain Android app storage. The historical `wave` recipe ID now denotes this custom slot, preserving compatibility with earlier recipes.


Dive conditions use compact radio buttons in two columns, plus a `0..100 m` depth slider and an Unsure of depth checkbox beneath the slider (unknown depth differs from zero). Correction Engine is first and collapsed; Auto restore sits beside strength. `node scripts/controls-check.mjs` checks these controls, undo, mobile overflow, incompatible files, generic loading with unit/signed model ranges, and prompting for the file after reload.

This is an SDR, 8-bit prototype, not a physically calibrated restoration tool. RGB correction is tuned in display-encoded sRGB; automatic strength blending and exposure use linear-light conversion. Preview and export share `src/core/engine.ts`. A reduced preview is used for analysis; normal-sized photos retain their decoded bitmap for export; large photos defer the export-sized decode until saving. Exports use bounded strips for working pixels, but still need a full output canvas. Device memory matters for large images.

Native browser decoding applies orientation and colour conversion. Unsupported HEIC falls back to libheif via heic-to/next. Arbitrary HDR HEIC, gain maps and unusual colour profiles are not guaranteed. Compatible DNG uses a separate decoder. JPEG/PNG exports preserve supported EXIF/GPS by default; transparent PNG retains alpha.

Photo import now uses 60 MB / 45 MP as soft recommendations. Larger files are accepted up to the 512 MB / 200 MP / 32,768-pixel safety ceilings, with resolution options; see DNG and large photos below. These are guards, not a promise that all devices can handle the maximum. Mobile memory, thermal behaviour, browser compatibility and quality require real-device testing.

Red reconstruction estimates plausible appearance from the remaining channels; it cannot recover physically missing colour information. Haze control is bounded global veil/contrast reduction, not depth-based Sea-Thru reconstruction or learned dehazing. Depth is a weak suggestion hint, not camera-to-subject range. Review the suggested edit visually, especially for sunsets, strobes and naturally red subjects.

## Next milestones

1. Review sample results and tune correction strength/foreground behaviour with the user.
2. Validate full-resolution colour/noise on representative Android hardware.
3. Validate Android folder and share workflows on additional devices.
4. Review the three model results, benchmark Android performance, and evaluate full-resolution/tiled inference or improved colour transfer. Consider ADCCA-GAN if verified artifacts become available.
5. Extend HDR/device compatibility, add video playback, native/GPU processing and full temporal neural restoration.

The parent `IMPLEMENTATION_PLAN.md` and `analysis/ADCCA_GAN_REVIEW.md` contain the research and longer-term architecture.


## Video (first version)

Open MP4 or MOV from the file picker, Android folder browser, or Android share menu. Scrub the timeline to choose a frame, use Auto restore or manual adjustments, and export an MP4. Balanced and RGB use one fixed correction recipe across the clip. For these engines, use a representative frame for Auto restore. There is frame preview, but no continuous playback yet.

- SDR H.264 and HEVC input work when the browser/device has the matching WebCodecs decoder. MOV is a container; it does not guarantee codec support. iPhone rotation is baked into the exported pixels.
- Compatible Android 10+ devices can tone-map supported HDR/PQ/HLG and iPhone Dolby Vision clips to an SDR working copy using Media3. The original is retained; preview and export are SDR. The web version and unsupported devices still require an SDR copy.
- Input: up to 10 minutes, 512 MB and 34 megapixels per frame. Output: H.264 MP4 in 8-bit SDR. Compact defaults to up to 1080p (portrait or landscape) and 30 fps / 256 MiB, with reduced bitrate for long clips. Optional Source preserves display dimensions and frame timestamps when supported, targets up to 36 Mbps and caps output at 512 MiB; oversized estimates are refused rather than reducing quality. Originals are preserved.
- Primary audio is retained as compatible AAC or converted when supported. Unsupported audio prompts the user to turn off Keep audio; it is never silently dropped. Additional audio tracks, subtitles and descriptive/GPS metadata are not exported.
- Balanced, RGB, WWE-UIE, Five A+, Shallow-UWnet and compatible custom ONNX engines are supported. New videos start on Five A+. Balanced after AI is photo-only and cannot be applied to video recipes. AI video uses sampled global colour fitting, described below; it does not run a spatial correction map over moving subjects. Long exports can take time; keep the app open. Export and sample analysis can be cancelled.
- All decoding/correction/encoding runs locally. Large clips are stored in the local library, and encoded output is buffered in memory. These limits do not guarantee every phone can process the largest clip.

Video uses unmodified Mediabunny (MPL-2.0); licence and corresponding source links are included under `public/licenses/`. To reproduce the integration check, install `imageio-ffmpeg` in an optional Python environment, run `python scripts/create-video-fixtures.py`, start the app, then run `node scripts/video-check.mjs`. Fixtures and exported test clips are ignored by Git. `CHECK_URL` selects a production/Pages preview. The check covers MP4/MOV, rotation, audio, seeking, correction, cancellation, HDR rejection, codec availability, mobile fit and returning to photos.

### Sampled AI video colour

Select Five A+, Shallow-UWnet, WWE-UIE or a compatible custom ONNX model under Correction Engine. **Sampled AI colour** defaults to one sample every 5 seconds; 2 or 10 seconds are also available. Each sample runs the existing 256x256 model once. A regularized affine RGB transform is fitted between the original and the model result; per-pixel spatial residuals are not reused across moving video subjects. The fitted global transforms interpolate between sample times, followed by the same strength and manual adjustment renderer used for photos. This approximates model colour; it does not transfer local dehazing, denoising or reconstructed details.

Colour histograms flag strongly different sampled scenes. At those boundaries, each frame chooses the closer sampled scene's transform instead of blending the two. Brief scenes entirely between sample points can be missed; a shorter interval can help. This is a heuristic, not full shot detection or optical-flow tracking.

**Fixed selected frame** fits one AI transform from the selected frame and applies it throughout the clip. Use the current-frame button to change the reference. Balanced and RGB remain the original low-cost whole-clip alternatives. Mode, interval and reference time are saved in recipes and each file's edits.

Preview analyses only the surrounding samples. Export analyses the remaining samples first (0-20% progress), then renders all frames (20-95%). Completed analysis is cached for the active video/model and reused for manual edits, strength changes, seeking and repeated export. Caches are discarded when changing files; the saved custom model is revalidated and restored after an app reload when available. Inference is serialized to avoid concurrent sessions competing for memory. A 10-minute clip at 5-second spacing has 121 samples, so mobile export preparation can take significant time even though models do not run on every output frame.

`node scripts/video-ai-check.mjs` checks sampled and fixed Shallow correction, inference reuse, cancelling sample analysis, Five A+ and generic ONNX video exports, custom model handoff to photos, mobile layout, a complete 10-minute export, and rejection above 10 minutes. Generate fixtures with `python scripts/create-video-fixtures.py` first. Set `CHECK_URL` for a production/Pages build; `CHECK_OFFLINE=1` verifies cached Shallow inference and export offline after warming the model.

## About & guide

Open **About & guide** in the desktop header or below the adjustment controls. The bundled, offline-capable page credits WWE-UIE, Five A+ and Shallow-UWnet with author, paper, repository and licence or permission links; explains the colour-transfer approach and compatible user-supplied ONNX files; and describes editing controls, video modes, saving and privacy. Model cards are ordered WWE-UIE, Five A+, Shallow-UWnet, then the built-in engines, and the default-engine note sits below every card. Navigation uses `#about` and section hashes while keeping the editor mounted so opening the guide retains the active edit and model session. `node scripts/about-check.mjs` checks navigation, local licence links, model order, the note position, mobile layout and edit preservation.

## Web app updates

The small, unframed update icon beside the ClearWater brand explicitly checks for a new service worker, downloads it, activates it and reloads the app. The current file and edit recipe are saved before checking and again before reloading. Updating is disabled during export/saving. No library data or browser storage is cleared; session-only folder grants need to be supplied again after reload; the saved custom model and range settings are retained. When offline, checking fails with a message and leaves the current version usable. The icon is hidden in the bundled Android APK, which is updated by installing a new APK.

A previously cached version may not contain the icon. Open `update.html` under the app's hosted base URL (for Pages: https://fishese.github.io/clearwater/update.html) and select Update and open. This independent recovery page activates the current web worker without clearing IndexedDB. The test `node scripts/update-check.mjs` starts a local server with an old cached app, verifies recovery, explicit activation, edit preservation, compact mobile layout and offline failure.

The Export section shows a processing-time notice for videos at least two minutes long or 100 MB, including approximate sampled-AI analysis count where applicable. Input limits remain 10 minutes / 512 MiB; output is capped at 256 MiB in Compact and 512 MiB in Source. Start/end trimming before import remains future work; it must precede duration rejection and processing, while larger input files also need a separate storage/import strategy on Android.

## Photo metadata

Single-photo export has a **Keep EXIF/GPS metadata** checkbox, on by default and independent of the edit recipe. The worker reads the original imported JPEG, PNG, HEIC/HEIF or DNG using exifr, rebuilds supported standard EXIF using Piexifjs, and inserts JPEG APP1 or PNG eXIf metadata without changing the rendered image data. Capture dates (including supported subsecond/timezone tags), camera/lens settings, author/copyright and GPS are retained where available. Orientation is set to 1 because decoding already applies it; dimensions and sRGB tags describe the exported pixels. Old thumbnails, proprietary MakerNotes, XMP/IPTC, source ICC profiles and unsupported fields are excluded. Standard EXIF fractions are reconstructed with bounded precision. Metadata parse/write failures leave the export usable and show a message; no missing GPS or capture dates are fabricated. Turning the checkbox off bypasses source metadata entirely. Video metadata remains unsupported.

This applies to single-photo import and save routes, including Android folder browsing and sharing, provided the supplying app/browser delivers metadata in the file bytes. Metadata stripped before import cannot be restored; PNG EXIF is not displayed by every viewer. The About guide documents this behaviour. `npm test` checks EXIF and GPS, orientation/dimensions, JPEG/PNG round trips, CRC and failure behaviour; `node scripts/metadata-check.mjs` checks actual browser worker exports and opt-out. Dependency MIT notices are shipped under `public/licenses`.

## Batch photos

Batch processing keeps supported photo metadata by default and excludes EXIF GPS unless **Keep photo location (GPS)** is selected. On Android, select that option before adding photos to request original location data from the provider. Turning off metadata excludes GPS as well.

Individual photo errors allow the batch to continue. A worker failure or output write error stops the run and reports skipped items separately. **Retry failed photos** retries only the failed items. Folder output prompts for a destination again. The ZIP retains completed entries across retries, including after a partial cancellation. Download or share it before changing the selection or processing settings, which clears the previous result.

## DNG and large photos

Compatible DNG (Android RAW / Apple ProRAW) is developed locally by `@colorhythm/libraw-wasm` 1.1.1 / LibRaw 0.22.1 into 8-bit sRGB using as-shot white balance. This is actual sensor/linear DNG development, not embedded JPEG extraction. JPEG-XL DNG and other codec/camera variants unsupported by this build report an error. Full high-bit-depth RAW editing and exact Apple computational tone mapping are outside this pipeline.

The standard path is unchanged for files **at or below 45 MP and 60 MiB**: no resource notice and no automatic export downscaling. Only larger photos (or a failed processing attempt) expose resolution controls. A failed ordinary photo can also be explicitly retried reduced. File extension/MIME filters, Android folder/share imports and PWA share targets accept DNG and the new 512 MiB file ceiling. Video limits remain unchanged.

Headers are examined before pixel decoding where supported; RAW uses LibRaw's header metadata before unpacking. Larger photos open as previews up to 1600 pixels on the long edge; export decoding occurs on demand. Auto caps larger output at 24 MP for phones/coarse-pointer or devices reporting <=4 GB, 45 MP without memory information, or 80 MP for desktops reporting >=8 GB. Full attempts the original dimensions; Reduced caps at 12 MP. LibRaw half-size development halves each axis before further resizing (48 MP can become 12 MP). It never upscales a reduced decode. Some RAW/HEIC decoders still allocate full intermediate buffers, so this cannot guarantee against browser/process OOM.

Each RAW decode has a dedicated worker that is terminated after transferring its bitmap, including cancellation/failure. Large export bitmaps and canvases are released after saving. A processing failure offers a reduced retry without discarding the source or recipe; resolution choices are per-file for the session. A photo worker error recreates that worker for retry. JavaScript cannot recover a whole browser/app process killed by the OS.

`python scripts/create-photo-fixtures.py` generates ignored synthetic Bayer/linear DNGs and 12/48 MP PNGs. `node scripts/photo-check.mjs` verifies ordinary-file behaviour, true RAW development, EXIF/rotation, JPEG/PNG export, large-photo full/reduced export, edit retention and decoder failure/retry. Set `CHECK_URL` for a production/Pages build. Optional phone-fixture checks are documented in the ignored local notes. Dependency notices and the pinned LibRaw/binding source archives are bundled under `public/licenses`, linked from About.

## Languages

The editor and About guide support English, Hong Kong Traditional Chinese and Japanese. Choose a language in Settings; the choice persists locally without changing files or recipes. Browser preference supplies the initial default. Common processing messages are translated; unknown system/library diagnostics and original licence documents retain their original text. See the Languages section in ../MAINTENANCE.md for catalogue conventions and checks.

## Optional photo finishing

Effects (photo enhancement) is independent of the correction engine and restoration strength. Auto enhance analyses the corrected preview, uses 0.5/99.5-percentile luminance with bounded black/white points (maximum stretch 1.7×), and suggests contrast, local contrast and mild sharpening. It does not stretch RGB channels separately. Local contrast and thresholded sharpening protect deep shadows/highlights and cap overshoot; they can still emphasise noise/backscatter. Defaults are off, including existing recipes. Brightness raises or lowers midtones with a bounded gamma adjustment in the existing luminance pass; its optional recipe field defaults to zero. Auto enhance is outlined with a sparkle before application and filled with a check after its nonzero suggestion is applied. An optional `autoApplied` recipe marker preserves this visual state; manual Effects adjustments clear it. It does not change processing. All four sliders, clear, undo/redo, reset and JSON recipes are supported. Auto restore and Reset manual edits clear finishing. This pass is photo-only; videos ignore it.

Spatial blur radii scale relative to the selected output size. Exports use neighbouring rows around each strip and crop to the valid centre, avoiding strip seams without a full-resolution float working image. Preview is an approximation of fine detail because it is downsampled; inspect the exported photo at 100%. Tests cover alpha/hue, flat/noisy patches, backwards-compatible recipes, halo-strip equivalence and PNG preview/export parity at equal dimensions. Run node scripts/enhancement-check.mjs; optional local comparisons are described in the ignored notes.

Android HDR import uses Media3 1.11.1 to create an SDR working copy on compatible Android 10+ devices. Input originals remain in the collection unchanged; comparison previews and exports use SDR. Conversion is cancellable and requires extra temporary storage. The web version continues to require an SDR input. Physical-device tone mapping and audio/rotation checks remain essential before promising compatibility with a camera format.

Clear collection removes imported thumbnails, app copies and saved edits after confirmation, leaving originals and exported files on the device untouched. The button gains a subtle highlight at 100 items. Pending web shares survive a clear; saved models, language and output-folder choice are retained.

Expanded Fit aligns the photo near the top with a small inset while retaining corner zoom, pinch and pan controls. Android Back dismisses the current safe view before leaving the editor; root exit requires two presses within two seconds. Active work remains open. Reset all uses the current photo/video defaults; Auto restore retains the chosen engine and follow-up choice.

### Camera capture

The Android app uses native CameraX still/video capture through 'src/native-camera.ts'; the web build uses browser getUserMedia. Photos use native ImageCapture dimensions on Android, actual stream dimensions on the web. Preview size is not the native photo size. Native High/Standard video targets FHD/HD; web High/Standard targets 1080p30 at 12 Mbps / 720p30 at 5 Mbps. Portrait and landscape are supported; RAW/HDR capture is not. Device capabilities determine actual dimensions and codecs.

Balanced live correction runs on the GPU. Optional Five A+ colour assist samples raw 256px frames at most once per second, off-thread, and reuses a global affine colour change. It does not run full spatial restoration per frame. The recipe retains that matrix for photo editing. Red-filter/depth hints apply to Balanced when AI assist is off. White-balance picks replace earlier picks. Recording freezes correction and stores enhanced video only, importing at zero strength. The linked Android gallery photo shows the enhancement, while the untouched photo and settings remain private. Camera mode stays open after shots; duration and file-size guards remain configurable.

Zoom cycles supported ratios; long press opens actual lens/zoom options, including ultra-wide when exposed. Native Auto chooses a suitable reported optical module plus digital crop; a manual lens stays selected until Auto is chosen again. Lens switching is unavailable during recording. Android launcher shortcuts or 'clearwater://camera' / 'clearwater://edit' open the selected mode. PWA shortcuts use '?mode=camera|edit'. iOS uses AVFoundation and supports home-screen quick actions and App Shortcuts; see the root IOS_PLAN.md.

Native camera builds compile, but physical-device camera/GL parity, front/rear orientation, lens switching and long-recording thermal/audio checks remain necessary. Browser fake-camera checks do not satisfy that acceptance gate.

## Settings and Android install link

Open the gear beside the brand for language and web offline model preferences. Automatic downloading applies to installed/Home Screen launches and can use mobile data; disable it for manual-only downloading. Individual model checkboxes control caching. Unchecking removes that cached model without changing photos, recipes or custom ONNX storage; using the model again can download it on demand. Completed files survive interruption and unchanged files are reused across updates. Browser retention is best effort; check readiness before travel.

Web Settings includes PWA installation and links to the latest signed Android APK and unsigned sideload IPA, with release notes. Stable releases must include the constant filenames `clearwater-release.apk` and `clearwater-unsigned.ipa` under GitHub's `releases/latest/download/` endpoint. Native shells hide this web Install section; experimental artifacts keep separate names.

### Linked camera gallery photos

New Android camera JPEGs appear enhanced in Pictures/ClearWater, using the selected Balanced correction and white balance. The app keeps untouched originals and editable settings in private storage. Save to gallery updates that same image; Save as exports a separate copy, and Export original makes an unchanged backup. New videos show the correction immediately; the private editing source is the same enhanced capture. Later edits can update that gallery file. Older captures are left unchanged because no gallery URI was recorded.

Clear collection preserves linked camera originals/edits. Restore camera collection in Settings recovers their entries without duplicating gallery images. Confirmed deletion of a linked capture removes its gallery image and private original; ordinary imports still remove only the app copy. On Android 11+, gallery trash hides entries while keeping recovery data. Confirmed permanent deletion cleans up originals and settings; inaccessible providers or missing permissions retain data. Source checks work only where a usable Android URI is known. Back up originals before uninstalling/clearing app data.

The collection shows newest additions first. Preview text and controls suppress long-press selection without changing compare, zoom or picker gestures.


Export quality: JPEG High requests .95, Maximum .99; PNG is lossless for the rendered 8-bit sRGB result. UserComment bytes in JPEG EXIF are retained where readable. Optional video metadata preserves supported title/description/comment/date fields and source MP4 creation headers; it is not a complete metadata copy. Source export does not recover detail/range already lost during HDR working-copy conversion.

### Optional photo finish

Off keeps the selected restoration and manual edits. Natural combines restrained colour balance and tone; Vivid adds a stronger warm colour-separation and contrast look. All correction engines, including compatible custom ONNX, share the same finish logic. New analyses store algorithmVersion 2; earlier versionless saved fits retain their original rendering. One validated fit is stored in the version-1 recipe and reused for preview/export strips. Amount changes reuse the model inference and fit. Engine, restoration strength, dive hints, Balanced follow-up or white balance changes clear the fit; ordinary light/detail edits retain it until Update finish. Absence, zero amount and inactive/identity fits preserve the legacy path. Reset/Auto restore/Clear enhancement clear the finish, and undo/redo/presets retain the saved fit.

The finish follows restoration/manual colour and tone, and precedes spatial detail finishing. It replaces automatically applied Auto enhance contrast to avoid stacking stretches; deliberate manual contrast remains available. Red-filter context, weak-red evidence, cool water, shadows and highlights receive conservative protection. This estimates a look, not missing true colour. Video/live camera do not use it. Shared imported/capture editor photos use the same worker; iOS captured Photos copies remain independent and edited captures use normal export/share.

Run scripts/photo-finish-check.mjs against the dev or production preview for focused lifecycle/preset/PNG parity/supersession checks. The isolated comparison runner is documented in scripts/adaptive-finish/README.md; all personal comparisons stay ignored. Desktop warm microbenchmarks still exceed the initial 10% extra-render target, especially Vivid. Full export/mobile cost and human/device acceptance remain separate P4 gates in IMPLEMENTATION_PLAN.md. No release is implied.
