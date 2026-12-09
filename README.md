# FalconReach by Falcon Technix (`@falcontechnix/falcon-reach`)

Standalone, privacy-first visitor map ledger and anonymous traffic telemetry stack with a primary Rust backend, a full-parity Go backup backend, React and zero-framework DOM clients, and an interactive deployment CLI.

**Product Home:** <https://falcontechnix.com/#falcon-reach>

## What Is Included

- **US flag-fabric choropleth and world reach map ([UsFlagMap.tsx](src/react/UsFlagMap.tsx), [WorldChoropleth.tsx](src/react/WorldChoropleth.tsx))**: Renders a backlit flag-fabric texture behind the 50 US states plus DC with square-root veil scaling and two-tier star overlays, paired with a global country choropleth and self-hosted PNG flags under [assets/flags/](assets/flags/).
- **Dynamic tangent loupe callout ([loupeGeometry.ts](src/core/loupeGeometry.ts))**: Measures live DOM bounds with `ResizeObserver` and solves exact upper and lower tangent lines connecting the US zoom ellipse to the US circle on the world map.
- **24-hour 144-slice traffic sparkline ([VisitorSparkline.tsx](src/react/VisitorSparkline.tsx), [sparklineCanvas.ts](src/core/sparklineCanvas.ts))**: Inline 10-minute bucket sparkline that expands on hover or click into a pinned detail popover with views bars, peak marker, uniques overlay line, hover crosshair, and top 24h countries/states.
- **Zero-framework vanilla mount + React bindings ([mountVanilla.ts](src/core/mountVanilla.ts), [FalconReachMap.tsx](src/react/FalconReachMap.tsx))**: Use `@falcontechnix/falcon-reach` in React 18/19 or mount directly into any static HTML page via `mountFalconReach()`.
- **Special network badges and unlocated traffic handling ([geo.ts](src/core/geo.ts), [SpecialRegionIcon.tsx](src/react/SpecialRegionIcon.tsx))**: Sorts real ISO countries ahead of special network codes (`T1` rendered as `TOR` with an onion emblem, `A1` as `PROXY`, `A2` as `SAT`) and `??` rendered at the tail as `Unlocated` (configurable via `unknownDisplay="trailing" | "footnote" | "hide"`).
- **Primary Rust backend ([backends/rust/](backends/rust/))**: Axum + Tokio + bundled SQLite (WAL mode) server (`falcon-reach-server`) with a self-updating local MaxMind-format MMDB database, auto-updating Tor exit list (`T1`), CIDR-aware reverse proxy trust (`private,cloudflare`), multi-CDN edge geolocation header extraction, private IP filtering, same-`uid` history inheritance, per-IP token bucket rate limiting, bot/prefetch filtering, `1x1` pixel beacon, live concurrent presence (`/api/live`), Prometheus `/metrics`, and bearer-authenticated admin endpoints.
- **Full-parity Go backup backend ([backends/go/](backends/go/))**: Pure-Go (`CGO_ENABLED=0` via `modernc.org/sqlite` and `maxminddb-golang`) server and embeddable package (`github.com/sworrl/falcon-reach/backends/go`) with identical SQLite schema, `HMAC-SHA256` visitor ID derivation, JSON schema, and `FALCON_REACH_*` configuration.
- **Three-size vector emblem set and footer notice ([brandMark.ts](src/core/brandMark.ts), [AttributionFooter.tsx](src/react/AttributionFooter.tsx))**: Progressive icons at `sm` (20px), `md` (40px), and `lg` (88px) plus a closed Shadow DOM attribution badge required under AGPL-3.0 Section 7(b) (overridable with a commercial key).

## Previews

All screenshots below are captured from the built demo workbench via `npm run screenshots`.

### Default Obsidian + Amber Visitor Map (`?theme=obsidian&accent=amber`)

![FalconReach default obsidian dark visitor map showing country chips, US flag-fabric loupe, world choropleth, and state pills](docs/screenshots/hero-visitor-map.png)

### Pinned 24-Hour Activity Popover (`?theme=obsidian&accent=amber&pin=1`)

![FalconReach 24h sparkline popover showing 144 10-minute bars, uniques overlay line, peak tile, and 24h country breakdown](docs/screenshots/sparkline-popover.png)

### Light Theme + Cyan Accent (`?theme=light&accent=cyan`)

![FalconReach light theme with cyan accent and brand icon tiers](docs/screenshots/light-theme-cyan.png)

## Install

Install from GitHub (`prepare` builds `./dist` on install):

```bash
npm install github:sworrl/falcon-reach
```

Peer dependencies (`react` and `react-dom` >= 18) are optional. Importing `@falcontechnix/falcon-reach/core` loads zero React modules.

## React Quickstart

```tsx
import '@falcontechnix/falcon-reach/styles.css';
import { FalconReachMap } from '@falcontechnix/falcon-reach';

export function Footer() {
  return (
    <FalconReachMap
      apiBase="https://reach.example.com"
      site="docs"
      assetBase="/falcon-reach-assets"
      theme="obsidian"
      accent="amber"
    />
  );
}
```

## Vanilla HTML Quickstart

```html
<link rel="stylesheet" href="/falcon-reach-runtime.css" />
<div id="visitor-map"></div>
<script type="module">
  import { mountFalconReach } from '/falcon-reach-runtime.js';

  mountFalconReach(document.getElementById('visitor-map'), {
    apiBase: '',
    site: 'main',
    assetBase: '/falcon-reach-assets',
  });
</script>
```

Copy `assets/flags/`, `assets/maps/`, and `assets/icons/` to your static `/falcon-reach-assets` path, or set `FALCON_REACH_STATIC_DIR` on the backend to serve them from `/assets/`.

## Primary Rust Backend

Run directly from [backends/rust/](backends/rust/):

```bash
cd backends/rust
cargo test
FALCON_REACH_LISTEN_ADDR=127.0.0.1:8096 \
FALCON_REACH_DB_PATH=./data/falcon-reach.sqlite \
cargo run --release
```

## Go Backup Backend

Drop-in replacement using pure Go with zero CGO dependencies in [backends/go/](backends/go/):

```bash
cd backends/go
go test -v ./...
FALCON_REACH_LISTEN_ADDR=127.0.0.1:8096 \
FALCON_REACH_DB_PATH=./data/falcon-reach.sqlite \
go run ./cmd/falcon-reach-server
```

Both backends read and write the exact same SQLite database schema and derive identical `uid` hashes (`HMAC-SHA256(salt, ip)` truncated to 16 lowercase hex chars).

## HTTP API

| Endpoint | Method | Description |
| :--- | :--- | :--- |
| `/healthz` | `GET` | Liveness check returning `{"ok": true}` |
| `/api/visit` | `POST` | Records an anonymous visit (`?site=slug` or JSON `{"site":"slug"}`) |
| `/api/pixel.gif` | `GET` | Records an anonymous visit and returns a `1x1` transparent GIF (`Cache-Control: no-store`) |
| `/api/visitors` | `GET` | Returns aggregate totals, country/US state breakdowns, 144 rolling 10-min buckets, 24h stats, and `unknown_views` (`?site=slug` or `?site=all`, optional `&exclude_unknown=1`) |
| `/api/live` | `GET` | Updates 60s anonymous session presence (`?sid=<id>`) and returns `{"online": n, "others": n-1}` |
| `/api/export` | `GET` | Exports visit rows as JSON (requires `Authorization: Bearer <FALCON_REACH_ADMIN_TOKEN>`) |
| `/api/import` | `POST` | Bulk imports visit rows inside a transaction (requires bearer token) |
| `/metrics` | `GET` | Prometheus text counters for recorded, bot-skipped, deduped, and rate-limited visits |
| `/falcon-reach-runtime/manifest.json` | `GET` | Active runtime bundle manifest (`Cache-Control: no-store`, SHA-256 digests, `unknownDisplay`) |
| `/falcon-reach-runtime/:sha/:file` | `GET` | Immutable cached `falcon-reach-runtime.js` / `falcon-reach-runtime.css` assets |
| `/falcon-reach-runtime/report-failure` | `POST` | Client load failure beacon triggering quarantine and auto-rollback after threshold |
| `/webhooks/falcon-reach` | `POST` | GitHub webhook receiver verified via `X-Hub-Signature-256` HMAC |
| `/api/falcon-reach/status` | `GET` | Runtime updater state, policy, active SHA, and quarantined commits (bearer token) |
| `/api/falcon-reach/policy` | `PUT` / `POST` | Update live runtime auto-update policy JSON (bearer token) |
| `/api/falcon-reach/check` | `POST` | Trigger a manual update check against policy (bearer token) |
| `/api/falcon-reach/apply` | `POST` | Download, verify, and activate an update (`{"ref":"...","force":true}`, bearer token) |
| `/api/falcon-reach/rollback` | `POST` | Roll back active runtime assets to the previous verified SHA (bearer token) |
| `/api/falcon-reach/geoip/status` | `GET` | Local GeoIP MMDB status, Tor exit list count, and resolution diagnostics (bearer token) |
| `/api/falcon-reach/geoip/update` | `POST` | Immediately download, verify (canary `8.8.8.8`), and hot-reload MMDB + Tor exit list (bearer token) |
| `/api/falcon-reach/geoip/lookup` | `POST` | Test live IP resolution (`{"ip":"8.8.8.8"}`) across Tor list, MMDB, and fallback chain (bearer token) |
| `/api/falcon-reach/backfill-unknowns` | `POST` | Backfill historical `??` rows sharing a `uid` and optionally prune remaining unknowns (`{"site":"all","pruneRemaining":false}`, bearer token) |

## Environment Variables

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `FALCON_REACH_LISTEN_ADDR` | `127.0.0.1:8096` | TCP bind address |
| `FALCON_REACH_DB_PATH` | `./data/falcon-reach.sqlite` | SQLite WAL file path |
| `FALCON_REACH_HASH_SALT` | auto-generated `.salt` | HMAC secret for anonymous `uid` derivation |
| `FALCON_REACH_SALT_MODE` | `static` | `static` (persistent uniques) or `daily` (UTC/local day rotation) |
| `FALCON_REACH_TIMEZONE` | `UTC` | IANA timezone for `today_views` and `today_uniques` |
| `FALCON_REACH_TRUST_PROXY_IPS` | `private,cloudflare` | Comma-separated IPs, CIDRs, or presets (`private`, `cloudflare`) trusted for forwarded client IP headers |
| `FALCON_REACH_TRUST_EDGE_HEADERS` | `true` | Read Cloudflare (`CF-IPCountry`, `CF-Region-Code`), CloudFront, Fastly, Vercel, AppEngine, or `X-Falcon-*` headers |
| `FALCON_REACH_GEOIP_FALLBACK` | `mmdb` | `mmdb` (self-managed local MMDB + Tor list only), `auto` (local MMDB + external HTTP fallback), `ip-api`, or `none` |
| `FALCON_REACH_GEOIP_MMDB` | `<runtime>/geoip/falcon-reach-geoip.mmdb` | Override path to an external or custom `.mmdb` file |
| `FALCON_REACH_GEOIP_AUTO_UPDATE` | `true` | Automatically bootstrap and refresh the local GeoIP `.mmdb` database in memory with zero downtime |
| `FALCON_REACH_GEOIP_UPDATE_HOURS` | `168` | Hours between background GeoIP `.mmdb` refresh checks |
| `FALCON_REACH_GEOIP_MMDB_URL` | unset | Custom direct URL (`.mmdb`, `.mmdb.gz`, or `.tar.gz`) overriding the built-in DB-IP / GeoLite2 mirror chain |
| `FALCON_REACH_MAXMIND_LICENSE_KEY` | unset | Optional MaxMind license key for direct `GeoLite2-City` downloads |
| `FALCON_REACH_GEOIP_TOR_LIST` | `true` | Auto-refresh Tor exit IP list every 6 hours so Tor traffic resolves as `T1` without edge headers |
| `FALCON_REACH_IGNORE_PRIVATE_IPS` | `true` | Ignore unrouted loopback/LAN/CGNAT requests that lack edge geo headers instead of logging `??` |
| `FALCON_REACH_RATE_LIMIT_PER_MIN` | `60` | Per-IP token refill rate (`0` disables) |
| `FALCON_REACH_RATE_LIMIT_BURST` | `20` | Per-IP token burst allowance |
| `FALCON_REACH_DEDUP_SECS` | `0` | Optional `(site, uid)` deduplication window in seconds |
| `FALCON_REACH_CACHE_TTL_SECS` | `5` | In-memory aggregate cache TTL for `/api/visitors` |
| `FALCON_REACH_CORS_ORIGINS` | `*` | Comma-separated allowed origins |
| `FALCON_REACH_ADMIN_TOKEN` | unset | Bearer token gating `/api/export`, `/api/import`, and `/api/falcon-reach/*` |
| `FALCON_REACH_STATIC_DIR` | unset | Optional directory mounted at `/assets/` |
| `FALCON_REACH_IGNORE_BOTS` | `true` | Skip common crawlers and prefetch requests |
| `FALCON_REACH_RUNTIME_DIR` | `<db_dir>/runtime` | Directory holding downloaded runtime bundles, `state.json`, and rollback copies |
| `FALCON_REACH_REPO` | `sworrl/falcon-reach` | Source GitHub `owner/repo` for runtime updates |
| `FALCON_REACH_POLICY_FILE` | unset | Optional JSON policy file reloaded at startup when newer |
| `FALCON_REACH_WEBHOOK_SECRET` | unset | GitHub webhook HMAC-SHA256 secret for `/webhooks/falcon-reach` |
| `FALCON_REACH_MANIFEST_URL` | unset | Direct manifest URL bypassing GitHub Releases API rate limits |
| `FALCON_REACH_NOTIFY_WEBHOOK` | unset | Optional Discord/Slack webhook URL for update and rollback events |
| `FALCON_REACH_GITHUB_TOKEN` | unset | Optional GitHub PAT for private repos or higher API rate limits |

## Privacy Design

Raw visitor IP addresses are never written to SQLite, logs, or API responses. On ingestion, the server computes `HMAC-SHA256(salt, ip)` truncated to 16 lowercase hex characters to count distinct visitors while keeping only coarse country, US state/region, and optional city fields.

## Cloudflare & Reverse Proxy Tips

If you run behind Cloudflare and see missing US state data or unlocated (`??`) hits:

1. In the Cloudflare dashboard for your zone, go to **Rules > Transform Rules > Managed Transforms** and enable **Add visitor location headers** so `CF-Region-Code` and `CF-IPCity` are sent alongside `CF-IPCountry`.
2. Ensure your reverse proxy sets `X-Real-IP` / forwards `CF-Connecting-IP` from a peer listed in `FALCON_REACH_TRUST_PROXY_IPS` so `FALCON_REACH_GEOIP_FALLBACK=auto` (or a local `FALCON_REACH_GEOIP_MMDB` database) can resolve direct non-CDN requests and backfill missing US state codes.

## Auto-Update Tooling and Deployer CLI

FalconReach ships the same auto-update stack as `@falcontechnix/weather-fx`:

- **Policy engine and browser loader (`@falcontechnix/falcon-reach/updater`)**: Supports `off`, `notify`, `auto-patch`, `auto-minor`, `auto-major`, `auto-latest`, and `pinned` modes, maintenance windows, SHA-256 verification, and client failure reporting (`loadFalconReachRuntime`, `watchFalconReachRuntime`, `checkManifestUpdate`).
- **Built-in Rust and Go runtime updater**: Both backends automatically poll or receive signed GitHub webhooks on `/webhooks/falcon-reach`, verify SHA-256 checksums, serve `/falcon-reach-runtime/manifest.json`, quarantine failing commits on `/falcon-reach-runtime/report-failure`, and roll back to the previous verified bundle.
- **Standalone CLI (`falcon-reach-update`)**: Pulls runtime assets into a static web directory (`--out <dir> --apply` with ETag 304 caching and `--rollback`) or updates npm installations (`--apply --ssh`).

Generate `policy.json`, `falcon-reach.env`, `falconReachRuntime.ts`, systemd units (or static updater timer), reverse-proxy snippets, and `embed.html`:

```bash
npx @falcontechnix/falcon-reach falcon-reach-deploy
```

Check or apply static runtime updates manually, or pre-seed the local GeoIP database:

```bash
npx @falcontechnix/falcon-reach falcon-reach-update --out /var/www/example.com/falcon-reach-runtime --apply
npx @falcontechnix/falcon-reach falcon-reach-update --geoip --geoip-out /var/lib/falcon-reach/runtime/geoip
```

Dockerfiles for both backends live under [deploy/Dockerfile.rust](deploy/Dockerfile.rust) and [deploy/Dockerfile.go](deploy/Dockerfile.go).

## Local Development

```bash
npm install
npm run lint
npm test
npm run build:runtime
npm run screenshots
npm run pii-check
```

## License

Dual-licensed:

- **Open Source**: GNU Affero General Public License v3.0 (`AGPL-3.0-only`). See [LICENSE](LICENSE). Network deployments must disclose corresponding source code and preserve the `FalconReach by Falcon Technix` footer attribution badge.
- **Commercial**: Proprietary/white-label licenses without AGPL source disclosure or public attribution are available through Falcon Technix (`licensing@falcontechnix.com`, <https://falcontechnix.com/#falcon-reach>). See [COMMERCIAL-LICENSE.md](COMMERCIAL-LICENSE.md).
