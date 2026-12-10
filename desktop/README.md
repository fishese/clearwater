# Desktop feasibility checkpoint

## Windows linked-video limits and recovery (10 December 2026)

The experimental Windows **Open video…** route accepts inputs up to 1 GiB and 15 minutes. Disk exports allow up to 1 GiB in Compact mode and 5 GiB in Source mode; Source retains its existing bitrate target, while Compact requests up to 8 Mbps for this route. Browser and mobile imports, desktop **Open files**, and Blob-based Share retain their previous limits. These are experimental caps, not guarantees of device capacity. Hashing imports reads the entire source; saving temporarily needs space for a managed output and a destination-volume staging copy.

On Windows, a synthetic 900-second 640×360/12 fps H.264/AAC input of 627,434,456 bytes (619,252,016 bytes of non-filler encoded video payload) opened in 1.325 s and exported with Balanced/Source in 292.793 s, producing 368,180,965 bytes. The aggregate Electron working-set baseline was 894,200 KiB and sampled maximum 1,024,656 KiB across 1,122 samples. FFmpeg found matching timestamps across 10,800 video and 42,188 audio frames, with unchanged relative A/V endpoints and creation date; the source hash remained unchanged. This is one low-resolution synthetic run, not a true peak, a proof of bounded growth, or evidence for 4K, AI models, near-1-GiB inputs or near-5-GiB outputs. Reproduce with `node desktop/production-large-payload-scale.mjs` (requires substantial temporary disk space and CPU time).

The completed desktop output remains available during this session when Save As is cancelled or fails, allowing another destination without re-encoding; Discard explicitly removes it. Synthetic recovery tests cover cancellation during write/finalization, partial writes, disk-full and unavailable-destination errors, name collisions, and staging cleanup/retry. The Electron UI test `node desktop/save-recovery-smoke.mjs` passes cancel → collision → injected disk full → successful save with one export. The original remains untouched. These are injected failures, not physical drive-disconnect or full-disk tests. A crash can leave temporary files; automatic crash-remnant recovery is not yet implemented. Save As still requires hard-link support.

315 shared tests, 23 desktop tests and the production build pass. Windows Electron smoke covers linked import/relink, output parity and cancellation. macOS, more codecs and models, larger frame sizes, physical storage failure, process-tree peaks and the separate large-photo decoder/encoder gate remain open. No release, deployment or packaging approval is implied.

## File-backed video library checkpoint (10 December 2026)

Desktop **Open video…** stores a private local reference and recipe, reads the selected MP4/MOV in bounded ranges through the production worker, and uses the disk-backed export and native Save As. The selected original is not copied to IndexedDB. ClearWater hashes a selected original so relinking a moved or changed file accepts only identical content; this adds an initial full-file read. It retains the same entry and edits when the source is unavailable. Removing the entry does not delete the original. Unsupported saved recipes are preserved and can be downloaded; editing and export stay disabled until opened in a compatible version.

The normal **Open files** route remains the existing browser library and copies its imports into IndexedDB; desktop Share, when available, remains Blob-based. Filesystem paths and recipe metadata are stored locally in the desktop profile. Network or disconnected drives may delay library checks. At this checkpoint input and output limits were unchanged; newer Windows linked-video limits and Save As retry are described above. There is no new larger-photo support.

On Windows, `node desktop/native-library-smoke.mjs` generated synthetic media and verified file-backed import without IndexedDB rows, edited-recipe restart, missing/changed source, rejection of a same-size different file, successful same-content relink, preservation on removal, and matching decoded frames, audio, timestamps and creation date against the legacy path. It also exercised an unsupported recipe without overwriting it. Production held-write cancellation and retry passed with a native source. 311 shared tests, 11 desktop tests and production build passed. These are controlled short-video tests; large-file capacity, long-duration memory, macOS, and full codec/model coverage remain open.

`node desktop/production-video-scale.mjs` ran a separate five-minute synthetic 320×240/12 fps H.264/AAC linked video through Balanced/Source production export on Windows. Input was 10,056,466 bytes, output 40,636,567 bytes; import took 0.905 s and export plus save 21.598 s. Aggregate Electron working set was 897,224 KiB at baseline and at most 1,266,760 KiB over 83 samples about 250 ms apart; samples may miss peaks and double-count shared pages. FFmpeg found matching 3,600 decoded video and 14,063 audio timestamps, unchanged relative A/V endpoints, creation date and source hash. This low-resolution single run does not prove bounded memory or large-file capacity. A 15-minute production run would exceed the existing 600-second guard, which was not changed.

## Production video output checkpoint (10 December 2026)

The desktop branch includes main through `c132a8e`. The existing editor's video worker can now write its MP4 output to a managed disk file and offer a native Save As; its recipe, processing, audio, metadata and size limits remain shared with web/mobile. The save stages on the destination volume and publishes exclusively: it will not replace an existing file, and requires hard-link support. A cancelled or failed Save As discards the managed output, so a retry currently re-encodes. The existing Share action, when available, still uses the browser Blob route.

Windows synthetic tests: 310 shared tests, 8 desktop tests (run outside the restricted sandbox for Windows hard links), production build and default-model photo export pass. A two-second 320×240 Balanced/Source production-worker disk export saved in 926 ms, with nine sampled aggregate Electron working-set observations peaking at 921,184 KiB; this is not a true process-tree peak. The output's 24 decoded RGB frames, decoded audio and timestamps match the prior disk harness. A held real write followed by cancellation and immediate retry on the same worker removed the partial and produced an independently decoded result while preserving the original hash. Run `node desktop/production-cancel-retry.mjs` for that synthetic test; smoke and parity scripts use new uniquely named profiles/evidence.

At this earlier checkpoint, editor video import still used the browser File/IndexedDB path. The newer file-backed import and relink are described above. Output limits remain unchanged. macOS, longer/larger inputs, real process-tree peak, finalization race, custom models and broad codec/recipe quality remain unverified. Keep the separate photo decoder/encoder gate. Do not ship this as a finished desktop release.

This is an experiment, not a desktop release. The Electron shell loads the existing built editor in a separate profile. The independent video harness uses shared Balanced analysis and pixel correction, but does not use the production video worker, AI models, editor library, recipes or Save/Share workflow. Its fixed SDR/H.264/AAC settings are not a quality-parity promise. The separate harness retains finalized results in a temporary directory and has no Save As or crash recovery; the production editor's new Save As is described above.

From the repository root, install the existing editor dependencies and run `npm run build` in `editor`, then `npm ci` in `desktop`. Run `npm test` in `desktop`. For the synthetic video experiment, install Python `imageio-ffmpeg` separately, then run:

```powershell
node desktop/build-feasibility.mjs
node desktop/video-smoke.mjs
python desktop/check-video-timing.py
node desktop/quality-parity.mjs
```

The scripts generate synthetic input and ignored evidence under `desktop/test-results`; they require a working Electron GUI and Playwright from the editor dependencies. Run `npm run smoke` in `desktop` for the unchanged editor photo flow. No private media is needed.

## Verified 15 November 2026

Windows x64, AMD Ryzen 7 H 255, 32 GB RAM, Node 24.18.0, Electron 45.3.2. The built editor passed synthetic photo import, default WWE-UIE model inference/rendering and completed JPEG download; photo readiness took 1.764 seconds. Secure-origin worker OffscreenCanvas/WebCodecs, renderer sandbox/no Node, and blocked external networking checks passed. The apparent initial stall was a download-observer mismatch: the shell uses a separate Electron session partition, while Playwright's default-context download event never arrived. The smoke now observes native download completion on the window's actual session. Four desktop unit tests passed. The separate harness generated a two-second 320×240, 12 fps H.264/AAC fixture. A held disk write was cancelled, its partial file removed, and retry on the same worker produced 24 frames and a 217,643-byte playable MP4 in 948 ms; source SHA-256 was unchanged. FFmpeg decoded both streams, found equal decoded video/audio timestamps and equal relative A/V endpoints, and verified the creation date. This is not a perceptual quality or long-duration sync comparison.

Nine 100 ms Electron app-metric samples during retry reached a maximum aggregate working set of 737,112 KiB. This sampled sum can miss peaks and double-count shared memory; it is not a native process-tree peak or a bounded-growth measurement. The harness uses positioned writes, at most 1 MiB per request, a bounded IPC queue and awaited backpressure. Cancellation ends when finalization starts; cancellation during finalization has not been race-tested. The muxer sample tables can still grow with duration.

Fresh synthetic 5/30/120-second runs at the same 320×240/12 fps settings exported in 2.290/4.889/15.291 seconds; maximum sampled aggregate working sets were 714/880/931 MiB. All decoded audio/video timestamps and creation dates matched their inputs. Run with `CW_VIDEO_SECONDS`, `CW_VIDEO_REPORT_PREFIX`, and `CW_VIDEO_SKIP_CANCEL=1` to reproduce separate scale reports. These low-resolution single runs do not prove bounded memory or large-file capacity.

For a separate two-second synthetic input, the production video worker in the editor and the disk harness used Balanced correction and Source quality in the same Electron runtime. All 24 independently decoded RGB frames and decoded audio were byte-identical, video timestamps matched and the source hash remained unchanged. This does not establish parity for other recipes, models, codecs, resolutions or durations.

## Open gates

- Extend editor photo/model coverage to custom models, all bundled engines, larger fixtures and macOS; benchmark preview/export latency. The default-model synthetic Windows path passes. `CLEARWATER_SMOKE_ENGINE=balanced` is an optional diagnostic worker-recipe override; leave it unset to test the unchanged default.
- Extend file-backed source and relink checks to more codecs, storage providers and failures including disk full and finalization races. The production worker output and native Save As are integrated for ordinary video export; Share remains Blob-based.
- Extend production-path quality comparisons and measure native process-tree peak, long-run A/V drift and 5/15/60-minute scaling on Windows and a real Mac. No size limits have been raised.
- Keep larger photos behind a separate bounded decoder/encoder gate. No macOS, larger-file, long-video, or physical-device acceptance is claimed.
