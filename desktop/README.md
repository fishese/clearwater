# Desktop feasibility checkpoint

This is an experiment, not a desktop release. The Electron shell loads the existing built editor in a separate profile. The independent video harness uses shared Balanced analysis and pixel correction, but does not use the production video worker, AI models, editor library, recipes or Save/Share workflow. Its fixed SDR/H.264/AAC settings are not a quality-parity promise. Do not use it for irreplaceable media: finalized results remain in an app-owned temporary directory and there is no Save As or crash recovery.

From the repository root, install the existing editor dependencies and run `npm run build` in `editor`, then `npm ci` in `desktop`. Run `npm test` in `desktop`. For the synthetic video experiment, install Python `imageio-ffmpeg` separately, then run:

```powershell
node desktop/build-feasibility.mjs
node desktop/video-smoke.mjs
python desktop/check-video-timing.py
```

The scripts generate synthetic input and ignored evidence under `desktop/test-results`; they require a working Electron GUI and Playwright from the editor dependencies. The shell's `npm run smoke` attempts the unchanged editor photo flow; its completion has not been established on the test machine. No private media is needed.

## Verified 15 November 2026

Windows x64, AMD Ryzen 7 H 255, 32 GB RAM, Node 24.18.0, Electron 45.3.2. The built editor opens to its photo input; the full photo/model smoke did not complete. Four desktop unit tests passed. The separate harness generated a two-second 320×240, 12 fps H.264/AAC fixture. A held disk write was cancelled, its partial file removed, and retry on the same worker produced 24 frames and a 217,643-byte playable MP4 in 948 ms; source SHA-256 was unchanged. FFmpeg decoded both streams, found equal decoded video/audio timestamps and equal relative A/V endpoints, and verified the creation date. This is not a perceptual quality or long-duration sync comparison.

Nine 100 ms Electron app-metric samples during retry reached a maximum aggregate working set of 737,112 KiB. This sampled sum can miss peaks and double-count shared memory; it is not a native process-tree peak or a bounded-growth measurement. The harness uses positioned writes, at most 1 MiB per request, a bounded IPC queue and awaited backpressure. Cancellation ends when finalization starts; cancellation during finalization has not been race-tested. The muxer sample tables can still grow with duration.

## Open gates

- Establish full editor photo and model/worker compatibility and preview/export latency; diagnose the stalled smoke.
- Integrate real production video worker, user recipe/model semantics, file-backed source references and completed-result save without an output Blob or IndexedDB original copy. Test source changes, failure, disk full, relinking, collision, cleanup and finalization races.
- Compare output quality against the production path and measure native process-tree peak, long-run A/V drift and 5/15/60-minute scaling on Windows and a real Mac. No size limits have been raised.
- Keep larger photos behind a separate bounded decoder/encoder gate. No macOS, larger-file, long-video, or physical-device acceptance is claimed.
