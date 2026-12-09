# Repository Guidelines (`@falcontechnix/falcon-reach`)

## Keep README Screenshots Current

Whenever you modify any map layout, CSS theme, loupe overlay, sparkline canvas, or brand icon (`src/core/loupeGeometry.ts`, `src/core/sparklineCanvas.ts`, `src/core/brandMark.ts`, `src/react/`, `src/styles.css`, or `demo/`):

1. Run `npm run screenshots` to rebuild `demo-dist/` and regenerate all PNGs in `docs/screenshots/`.
2. Open and inspect the updated PNGs in `docs/screenshots/` to verify clean rendering with zero clipping or contrast issues.
3. Commit the updated `docs/screenshots/*.png` files alongside your code changes.

## Backend Parity

The primary Rust backend (`backends/rust/`) and the backup Go backend (`backends/go/`) must keep identical SQLite schema (`visits`), `HMAC-SHA256` 16-hex `uid` derivation, JSON field names, and `FALCON_REACH_*` environment variables so operators can swap runtimes against the same SQLite file.

## PII Scrub Gate

Run `npm run pii-check` before committing or releasing to verify no personal identifiers, internal hostnames, or raw secrets appear in source files or binary asset headers.
