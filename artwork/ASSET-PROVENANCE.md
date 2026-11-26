# Public geometric icons

These icons were created for the public edition from the geometric specification returned by Antigravity Neon on 2026-11-26. The specification lists only filled polygons, circles and strokes. The exporter renders those shapes from scratch. The design and export used no imported images, fonts, external libraries or previous artwork.

The seven PNGs and one SVG map directly to their release paths below. `geometry-source.json` contains the portable 64-unit vector specification and render settings. The icons are supplied with the project under the project's non-commercial personal-use and modification license.

| Asset | Output | Canvas |
| --- | --- | --- |
| Web hub | `public/app-icon.png` | 512 × 512 PNG with a rounded background and transparent corners |
| Android adaptive-icon foreground | `android/app/src/main/res/drawable-nodpi/ic_launcher_foreground_art.png` | 432 × 432 transparent PNG |
| Chief, builder, reviewer, strategist and observer | `public/avatars/` | 256 × 256 opaque PNG per role |
| User | `public/avatars/user.svg` | 128 × 128 self-contained SVG |

The PNGs contain only image data and standard display chunks. The Web icon uses a 12-unit (96-pixel) corner radius so every corner pixel is fully transparent and the center and straight edges stay opaque. The decoded Android foreground stays within a centered 132-pixel-radius safe circle. The outermost nonzero-alpha pixel is 119.802 pixels from the center. `asset-verification.json` records the source receipt and rendered file hashes. On this host, exporting twice produced byte-identical files.
