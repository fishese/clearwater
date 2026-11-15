# Desktop feasibility checkpoint

This is an experiment, not a desktop release. The Electron shell loads the existing built editor in a separate profile. The independent video harness uses shared Balanced analysis and pixel correction, but does not use the production video worker, AI models, editor library, recipes or Save/Share workflow. Its fixed SDR/H.264/AAC settings are not a quality-parity promise. Do not use it for irreplaceable media: finalized results remain in an app-owned temporary directory and there is no Save As or crash recovery.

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
- Integrate real production video worker, user recipe/model semantics, file-backed source references and completed-result save without an output Blob or IndexedDB original copy. Test source changes, failure, disk full, relinking, collision, cleanup and finalization races.
- Extend production-path quality comparisons and measure native process-tree peak, long-run A/V drift and 5/15/60-minute scaling on Windows and a real Mac. No size limits have been raised.
- Keep larger photos behind a separate bounded decoder/encoder gate. No macOS, larger-file, long-video, or physical-device acceptance is claimed.
