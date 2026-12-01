# BiliShot (v1.0.0)

> Upgraded from **Bilibili Screenshot Button** (`v0.0.1`).

**BiliShot** is a lightweight Chrome extension for the Bilibili HTML5 web player:

- **Full-Resolution Screenshots (PNG / JPG / Clipboard)**: Native single-click player button, lossless PNG & adjustable JPG (70%–98%), one-click PNG clipboard copy, filename templates, fullscreen-safe toast notifications, and editable-field-safe keyboard shortcuts (`Alt+S`, `Alt+C`).
- **Subtitle Stitch / Dialogue Collage (`Shift+S`)**: Distraction-free frame queue (up to 20 frames) with an in-page two-column workbench — full main frame + bottom subtitle strips, global & per-frame draggable red crop lines, drag reorder, timestamp seek & re-capture, dual hard/external CC subtitle support with inline typo editing, automatic Canvas height safety scaling, and ObjectURL memory cleanup.
- **Public UGC Short Clip Capture (`Alt+X`)**: A-B range selector above the player progress bar for public UGC uploads (`/video/BV...`, `/list/watchlater`, up to 5 minutes). Uses DASH `sidx` keyframe-aligned Byte-Range fetching + lightweight pure-JS MP4 remuxing (zero `ffmpeg.wasm`), with `MediaRecorder` WebM fallback. Strictly blocks bangumi, paid courses (`/cheese/`), and DRM streams.

## Privacy & Permissions

- **100% Local Processing**: All screenshots, subtitle collages, and MP4 remuxing run locally in your browser.
- **Minimal Required Permissions**: Only `storage` and `https://*.bilibili.com/*`.
- **On-Demand Optional Permissions**: CDN hosts (`*.bilivideo.com`, `*.bilivideo.cn`, `*.hdslb.com`) and `declarativeNetRequestWithHostAccess` are requested only when you explicitly invoke clip capture.

## Development

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm build
pnpm package
```

Build output: `build/chrome-mv3-prod/` (load unpacked in `chrome://extensions`) and `build/chrome-mv3-prod.zip`.
