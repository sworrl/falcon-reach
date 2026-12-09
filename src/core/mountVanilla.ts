// SPDX-License-Identifier: AGPL-3.0-only

import { registerFalconReachAttribution } from './brandMark';
import { FalconReachClient } from './client';
import {
  formatUtcDate,
  getCountryName,
  getFlagUrl,
  getSpecialRegionIconSvg,
  getSpecialRegionMeta,
  getStateName,
  getUsStateFlagUrl,
  normalizeAssetBase,
  partitionCountryStats,
  resolveWorldSvgId,
  usDenseStarsOpacity,
  usStarsOpacity,
  usTrafficRatio,
  usVeilOpacity,
} from './geo';
import { computeLoupeGeometry } from './loupeGeometry';
import { createDemoVisitorData } from './sampleData';
import { drawTrafficSparkline, findPeakBucketIndex } from './sparklineCanvas';
import type { FalconReachOptions, VisitorLedgerData } from './types';
import { BORDER_PATHS, SEPARATOR_PATH, STATE_PATHS, US_MAP_VIEWBOX } from './usMapData';

export interface FalconReachHandle {
  update(data: VisitorLedgerData): void;
  refresh(): Promise<void>;
  destroy(): void;
}

let instanceCounter = 0;

function esc(raw: string): string {
  return String(raw).replace(/[&<>"]/g, (ch) => {
    switch (ch) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return ch;
    }
  });
}

function buildWorldSvg(
  rawWorldSvg: string,
  uid: string,
  assetBase: string,
  data: VisitorLedgerData,
): string {
  const cleanAsset = normalizeAssetBase(assetBase);
  const patId = `frx-pat-us-${uid}`;
  const availableIds = new Set<string>();
  for (const m of rawWorldSvg.matchAll(/id="([a-z_ ]+)"/gi)) {
    const id = m[1];
    if (id) availableIds.add(id.toLowerCase());
  }

  let maxViews = 1;
  for (const c of data.countries) {
    if (c.views > maxViews) maxViews = c.views;
  }

  const rules: string[] = [];
  for (const c of data.countries) {
    if (c.views <= 0) continue;
    const svgId = resolveWorldSvgId(c.c, availableIds);
    if (!svgId) continue;
    const sel = `svg path[id="${svgId}"]`;
    if (c.c.toLowerCase() === 'us') {
      rules.push(`${sel} { fill: url(#${patId}) !important; }`);
    } else {
      const pct = Math.round(35 + 55 * (c.views / maxViews));
      rules.push(
        `${sel} { fill: color-mix(in srgb, var(--frx-beacon) ${pct}%, rgba(238,244,247,.08)) !important; }`,
      );
    }
  }

  const injection =
    `<defs><pattern id="${patId}" patternUnits="objectBoundingBox" width="1" height="1" viewBox="0 0 1200 686" preserveAspectRatio="xMidYMid slice">` +
    `<image href="${esc(cleanAsset)}/maps/flag-fabric.jpg" width="1200" height="686"/>` +
    `</pattern></defs><style>${rules.join('\n')}</style></svg>`;

  return rawWorldSvg.replace(/<\/svg>/i, injection);
}

function buildUsSvg(uid: string, assetBase: string, data: VisitorLedgerData): string {
  const cleanAsset = normalizeAssetBase(assetBase);
  const patStars = `frx-stars-${uid}`;
  const patDense = `frx-stars-dense-${uid}`;
  const clipId = `frx-us-clip-${uid}`;

  const byState = new Map(data.us_states.map((s) => [s.s.toUpperCase(), s]));
  let maxViews = 1;
  for (const s of data.us_states) {
    if (s.views > maxViews) maxViews = s.views;
  }

  const statePaths = STATE_PATHS.map((p) => {
    const stat = byState.get(p.abbr);
    const views = stat?.views ?? 0;
    const uniques = stat?.uniques ?? 0;
    const r = usTrafficRatio(views, maxViews);
    const veil = usVeilOpacity(r);
    const stars = usStarsOpacity(r);
    const dense = usDenseStarsOpacity(r);
    const label = stat
      ? `${getStateName(p.abbr)} · ${views.toLocaleString()} view${views === 1 ? '' : 's'} · ${uniques.toLocaleString()} unique`
      : `${getStateName(p.abbr)} · no visitors yet`;
    return (
      `<g class="frx-st-g" data-abbr="${esc(p.abbr)}" data-ro="${esc(label)}">` +
      `<path class="frx-st${stat ? ' is-lit' : ''}" d="${p.d}" fill="var(--frx-bg)" fill-opacity="${veil}">` +
      `<title>${esc(label)}</title></path>` +
      (views > 0
        ? `<path d="${p.d}" fill="url(#${patStars})" opacity="${stars}" pointer-events="none"/>`
        : '') +
      (dense > 0
        ? `<path d="${p.d}" fill="url(#${patDense})" opacity="${dense}" pointer-events="none"/>`
        : '') +
      `</g>`
    );
  }).join('');

  return (
    `<svg viewBox="${US_MAP_VIEWBOX}" role="img" aria-label="US visitors by state">` +
    `<defs>` +
    `<pattern id="${patStars}" patternUnits="userSpaceOnUse" width="16" height="16" patternTransform="rotate(15)">` +
    `<path d="M8 1 L9.5 5.5 L14 6 L10.5 9 L11.5 13.5 L8 11.5 L4.5 13.5 L5.5 9 L2 6 L6.5 5.5 Z" fill="#ffffff"/>` +
    `</pattern>` +
    `<pattern id="${patDense}" patternUnits="userSpaceOnUse" width="9" height="9" patternTransform="rotate(-11)">` +
    `<path d="M4.5 .8 L5.4 3.2 L7.9 3.5 L6 5.1 L6.6 7.6 L4.5 6.4 L2.4 7.6 L3 5.1 L1.1 3.5 L3.6 3.2 Z" fill="#ffffff"/>` +
    `</pattern>` +
    `<clipPath id="${clipId}">${STATE_PATHS.map((p) => `<path d="${p.d}"/>`).join('')}</clipPath>` +
    `</defs>` +
    `<image href="${esc(cleanAsset)}/maps/flag-fabric.jpg" x="-30" y="-20" width="1020" height="633" preserveAspectRatio="xMidYMid slice" clip-path="url(#${clipId})"/>` +
    statePaths +
    `<g class="frx-bord">${BORDER_PATHS.map((d) => `<path d="${d}"/>`).join('')}</g>` +
    `<path class="frx-sep" d="${SEPARATOR_PATH}"/>` +
    `</svg>`
  );
}

/**
 * Mounts FalconReach into a plain DOM container without React.
 */
export function mountFalconReach(
  container: HTMLElement,
  options: FalconReachOptions = {},
): FalconReachHandle {
  const uid = `v${++instanceCounter}`;
  const assetBase = normalizeAssetBase(options.assetBase ?? '');
  const client = options.apiBase !== undefined ? new FalconReachClient({ apiBase: options.apiBase, site: options.site }) : null;

  let data: VisitorLedgerData = options.initialData ?? createDemoVisitorData();
  let worldSvgRaw = '';
  let destroyed = false;
  let pinPopover = Boolean(options.defaultSparklinePinned);
  let hoverPopover = false;
  let hoverBucketIdx: number | null = null;
  let resizeObs: ResizeObserver | null = null;
  let pollTimer: number | null = null;
  let attribHandle: { updateTheme: (nextDark: boolean) => void; unregister: () => void } | null = null;

  const root = document.createElement('section');
  root.className = 'frx-root';
  root.setAttribute('data-frx-theme', options.theme ?? 'obsidian');
  root.setAttribute('data-frx-accent', options.accent ?? 'amber');
  container.replaceChildren(root);

  const timeFmt = new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' });
  const hourFmt = new Intl.DateTimeFormat('en-US', { hour: 'numeric' });

  function updateLoupe(): void {
    const mapsEl = root.querySelector('.frx-maps-layout') as HTMLElement | null;
    const usEl = root.querySelector('.frx-us-col') as HTMLElement | null;
    const worldSvg = root.querySelector('.frx-world-col svg') as SVGElement | null;
    const lensSvg = root.querySelector('.frx-lensov') as SVGSVGElement | null;
    if (!mapsEl || !usEl || !lensSvg || options.showLoupe === false) return;

    const mr = mapsEl.getBoundingClientRect();
    const ur = usEl.getBoundingClientRect();
    const wr = worldSvg ? worldSvg.getBoundingClientRect() : null;
    const geom = computeLoupeGeometry(mr, ur, wr);

    lensSvg.setAttribute('viewBox', `0 0 ${geom.width} ${geom.height}`);
    lensSvg.setAttribute('width', String(geom.width));
    lensSvg.setAttribute('height', String(geom.height));
    lensSvg.innerHTML =
      (geom.beamPolygon ? `<polygon points="${geom.beamPolygon}" class="frx-beamfill"/>` : '') +
      geom.lines
        .map(([x1, y1, x2, y2]) => `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" class="frx-beamline"/>`)
        .join('') +
      `<ellipse cx="${geom.ellipse.cx}" cy="${geom.ellipse.cy}" rx="${geom.ellipse.a}" ry="${geom.ellipse.b}" class="frx-ring"/>` +
      (geom.circle
        ? `<circle cx="${geom.circle.cx}" cy="${geom.circle.cy}" r="${geom.circle.r}" class="frx-ring is-strong"/>`
        : '');
  }

  function renderDetailCanvas(): void {
    const detail = root.querySelector('.frx-detail') as HTMLCanvasElement | null;
    if (detail) {
      drawTrafficSparkline(detail, data.buckets, {
        detailed: true,
        hoverIndex: hoverBucketIdx,
        themeRoot: root,
      });
    }
  }

  function renderPopoverReadout(): void {
    const card = root.querySelector('.frx-card') as HTMLElement | null;
    if (!card) return;
    card.style.display = hoverPopover || pinPopover ? 'block' : 'none';
    const trig = root.querySelector('.frx-trig');
    if (trig) trig.classList.toggle('is-on', pinPopover);

    const headerEl = root.querySelector('.frx-card-head');
    if (!headerEl) return;

    if (hoverBucketIdx !== null && data.buckets[hoverBucketIdx]) {
      const b = data.buckets[hoverBucketIdx];
      if (!b) return;
      headerEl.innerHTML =
        `<div class="frx-top frx-tnum">` +
        `<b>${b.v}</b> ${b.v === 1 ? 'view' : 'views'} · ` +
        `<b>${b.u}</b> ${b.u === 1 ? 'person' : 'people'} ` +
        `<span class="frx-muted">· ${esc(timeFmt.format(new Date(b.t * 1000)))}</span>` +
        (pinPopover ? `<button type="button" class="frx-x" aria-label="close">×</button>` : '') +
        `</div>`;
    } else {
      const peakIdx = findPeakBucketIndex(data.buckets);
      const peak = peakIdx >= 0 ? data.buckets[peakIdx] : undefined;
      const nowB = data.buckets.length > 0 ? data.buckets[data.buckets.length - 1] : undefined;
      const peakTime = peak
        ? hourFmt.format(new Date(peak.t * 1000)).toLowerCase().replace(/\s+/g, '')
        : '';
      headerEl.innerHTML =
        `<div class="frx-tiles frx-tnum">` +
        `<span class="frx-tile"><b>${data.d24_views.toLocaleString()}</b><i>views · 24h</i></span>` +
        `<span class="frx-tile"><b class="frx-drift">${data.d24_uniques.toLocaleString()}</b><i>people</i></span>` +
        (peak ? `<span class="frx-tile"><b>${peak.v}</b><i>peak · ${esc(peakTime)}</i></span>` : '') +
        `<span class="frx-tile"><b class="${nowB?.v ? 'frx-live' : ''}">${nowB?.v ?? 0}</b><i>now</i></span>` +
        (pinPopover ? `<button type="button" class="frx-x" aria-label="close">×</button>` : '') +
        `</div>`;
    }

    const closeBtn = headerEl.querySelector('.frx-x');
    if (closeBtn) {
      closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        pinPopover = false;
        hoverPopover = false;
        renderPopoverReadout();
      });
    }
  }

  function render(): void {
    if (destroyed) return;
    const sinceStr = formatUtcDate(data.since);
    const title = options.title ?? 'Visitors';
    const showUs = options.showUsMap !== false && data.us_states.length > 0;
    const showWorld = options.showWorld !== false;
    const showSpark = options.showSparkline !== false && data.buckets.length > 0;
    const showCountries = options.showCountryPills !== false && data.countries.length > 0;
    const showStates = options.showStatePills !== false && data.us_states.length > 0;
    const unknownDisplay = options.unknownDisplay ?? 'trailing';
    const partitioned = partitionCountryStats(data.countries, unknownDisplay);
    const unlocatedViews = partitioned.unknown?.views ?? data.unknown_views ?? 0;

    const countryChips = partitioned.chips
      .map((c) => {
        const fl = getFlagUrl(c.c, assetBase);
        const special = getSpecialRegionMeta(c.c);
        const flagHtml = fl
          ? `<img class="frx-fl" src="${esc(fl)}" alt="" loading="lazy">`
          : getSpecialRegionIconSvg(special?.kind ?? 'other');
        const chipCls = special ? `frx-chip frx-tnum frx-chip-${special.kind}` : 'frx-chip frx-tnum';
        const label = special ? special.label : c.c;
        return (
          `<span class="${chipCls}" title="${esc(getCountryName(c.c))} · ${c.views.toLocaleString()} views · ${c.uniques.toLocaleString()} unique">` +
          `${flagHtml} ${esc(label)} <b>${c.views.toLocaleString()}</b><i>${c.uniques.toLocaleString()}</i></span>`
        );
      })
      .join('');

    const stateChips = data.us_states
      .map((s) => {
        const fl = getUsStateFlagUrl(s.s, assetBase);
        const flagHtml = fl ? `<img class="frx-fl" src="${esc(fl)}" alt="" loading="lazy">` : '';
        return (
          `<span class="frx-chip frx-tnum" title="${esc(getStateName(s.s))} · ${s.views.toLocaleString()} views · ${s.uniques.toLocaleString()} unique">` +
          `${flagHtml} ${esc(s.s)} <b>${s.views.toLocaleString()}</b><i>${s.uniques.toLocaleString()}</i></span>`
        );
      })
      .join('');

    const activeSlices = data.buckets.filter((b) => b.v > 0).length;
    const firstBucket = data.buckets[0];
    const axisStart = firstBucket ? timeFmt.format(new Date(firstBucket.t * 1000)) : '';
    const d24Places = data.d24_countries
      .map((c) => {
        const fl = getFlagUrl(c.c, assetBase);
        const special = getSpecialRegionMeta(c.c);
        const ico = fl
          ? `<img class="frx-fl" src="${esc(fl)}" alt="">`
          : special
            ? getSpecialRegionIconSvg(special.kind)
            : '';
        const label = special ? special.label : c.c;
        const statesInline =
          c.c === 'US'
            ? data.d24_states
                .slice(0, 3)
                .map((s) => {
                  const sfl = getUsStateFlagUrl(s.s, assetBase);
                  return `<span class="frx-one">${sfl ? `<img class="frx-fl frx-fl-sm" src="${esc(sfl)}" alt="">` : ''}${esc(s.s)} ${s.views}</span>`;
                })
                .join('')
            : '';
        return (
          `<span class="frx-pl">` +
          ico +
          `<b>${esc(label)}</b> ${c.views}` +
          (statesInline ? `<span class="frx-st-inline">${statesInline}</span>` : '') +
          `</span>`
        );
      })
      .join('');

    const isDarkTheme = options.theme !== 'light';
    if (!attribHandle) {
      attribHandle = registerFalconReachAttribution({
        commercialLicenseKey: options.commercialLicenseKey,
        isDark: isDarkTheme,
      });
    } else {
      attribHandle.updateTheme(isDarkTheme);
    }

    root.innerHTML =
      `<div class="frx-viz">` +
      `<div class="frx-head">` +
      `<h2 class="frx-title">${esc(title)}</h2>` +
      `<span class="frx-tot frx-tnum">` +
      `<b>${data.views.toLocaleString()}</b> views · ` +
      `<b>${data.uniques.toLocaleString()}</b> visitors · ` +
      `today <b>${data.today_views.toLocaleString()}</b>/<b>${data.today_uniques.toLocaleString()}</b>` +
      (unknownDisplay === 'footnote' && unlocatedViews > 0
        ? ` <span class="frx-unlocated-note">· ${unlocatedViews.toLocaleString()} unlocated</span>`
        : '') +
      (sinceStr ? ` <span class="frx-since">· counting since ${esc(sinceStr)}</span>` : '') +
      `</span>` +
      (showSpark
        ? `<span class="frx-vg" role="group">` +
          `<button type="button" class="frx-trig${pinPopover ? ' is-on' : ''}" title="visitors over the last 24 hours">` +
          `<canvas class="frx-mini"></canvas><span class="frx-lbl">24h</span>` +
          `</button>` +
          `<div class="frx-card" role="img" aria-label="visitors over the last 24 hours" style="display:${hoverPopover || pinPopover ? 'block' : 'none'}">` +
          `<div class="frx-card-head"></div>` +
          `<canvas class="frx-detail"></canvas>` +
          `<div class="frx-axis frx-mono">` +
          `<span>${esc(axisStart)}</span>` +
          `<span class="frx-mid">${activeSlices} of ${data.buckets.length} slices active · <b class="frx-drift">━</b> people</span>` +
          `<span>now</span>` +
          `</div>` +
          (d24Places ? `<div class="frx-places frx-mono">${d24Places}</div>` : '') +
          `</div>` +
          `</span>`
        : '') +
      `</div>` +
      (showCountries ? `<div class="frx-row">${countryChips}</div>` : '') +
      `<div class="frx-maps-layout">` +
      (showUs
        ? `<div class="frx-map-col frx-us-col"><div class="frx-mapwrap">${buildUsSvg(uid, assetBase, data)}<div class="frx-ro frx-mono frx-tnum"> </div></div></div><div class="frx-spacer"></div>`
        : '') +
      (showWorld
        ? `<div class="frx-map-col frx-world-col"><div class="frx-world-wrap">${worldSvgRaw ? buildWorldSvg(worldSvgRaw, uid, assetBase, data) : ''}</div></div>`
        : '') +
      (options.showLoupe !== false ? `<svg class="frx-lensov" aria-hidden="true"></svg>` : '') +
      `</div>` +
      (showStates
        ? `<div class="frx-row frx-row-us"><span class="frx-lab frx-mono"><img class="frx-fl" src="${esc(assetBase)}/flags/us.png" alt="US"> by state</span>${stateChips}</div>`
        : '') +
      `</div>`;

    const mini = root.querySelector('.frx-mini') as HTMLCanvasElement | null;
    if (mini) drawTrafficSparkline(mini, data.buckets, { detailed: false, themeRoot: root });
    renderPopoverReadout();
    renderDetailCanvas();

    const roEl = root.querySelector('.frx-ro');
    root.querySelectorAll('.frx-st-g').forEach((g) => {
      g.addEventListener('mouseenter', () => {
        if (roEl) roEl.textContent = g.getAttribute('data-ro') ?? '';
      });
      g.addEventListener('mouseleave', () => {
        if (roEl) roEl.textContent = ' ';
      });
    });

    const vg = root.querySelector('.frx-vg');
    const trig = root.querySelector('.frx-trig');
    const detail = root.querySelector('.frx-detail') as HTMLCanvasElement | null;
    if (vg && trig) {
      vg.addEventListener('mouseenter', () => {
        hoverPopover = true;
        renderPopoverReadout();
        renderDetailCanvas();
      });
      vg.addEventListener('mouseleave', () => {
        hoverPopover = false;
        hoverBucketIdx = null;
        renderPopoverReadout();
      });
      trig.addEventListener('click', () => {
        pinPopover = !pinPopover;
        renderPopoverReadout();
        renderDetailCanvas();
      });
    }
    if (detail) {
      detail.addEventListener('mousemove', (ev) => {
        const r = detail.getBoundingClientRect();
        if (r.width <= 0 || data.buckets.length === 0) return;
        hoverBucketIdx = Math.max(
          0,
          Math.min(data.buckets.length - 1, Math.floor(((ev.clientX - r.left) / r.width) * data.buckets.length)),
        );
        renderPopoverReadout();
        renderDetailCanvas();
      });
      detail.addEventListener('mouseleave', () => {
        hoverBucketIdx = null;
        renderPopoverReadout();
        renderDetailCanvas();
      });
    }

    resizeObs?.disconnect();
    const mapsEl = root.querySelector('.frx-maps-layout');
    if (mapsEl && typeof ResizeObserver !== 'undefined') {
      resizeObs = new ResizeObserver(() => updateLoupe());
      resizeObs.observe(mapsEl);
      const usEl = root.querySelector('.frx-us-col');
      const worldEl = root.querySelector('.frx-world-col');
      if (usEl) resizeObs.observe(usEl);
      if (worldEl) resizeObs.observe(worldEl);
    }
    requestAnimationFrame(() => updateLoupe());
  }

  async function refresh(): Promise<void> {
    if (!client || destroyed) return;
    try {
      data = await client.fetchVisitors();
      render();
    } catch {
      /* keep current view on transient fetch errors */
    }
  }

  if (options.showWorld !== false && typeof fetch === 'function') {
    fetch(`${assetBase}/maps/world.svg`, { cache: 'force-cache' })
      .then((r) => (r.ok ? r.text() : ''))
      .then((svg) => {
        if (!destroyed && svg) {
          worldSvgRaw = svg;
          render();
        }
      })
      .catch(() => {});
  }

  if (client && options.recordOnMount !== false) {
    void client.recordVisit().then(() => refresh()).catch(() => {});
  } else if (client) {
    void refresh();
  }

  if (client && (options.pollIntervalMs ?? 300_000) > 0 && typeof window !== 'undefined') {
    pollTimer = window.setInterval(() => void refresh(), options.pollIntervalMs ?? 300_000);
  }

  render();

  return {
    update(nextData: VisitorLedgerData) {
      data = nextData;
      render();
    },
    refresh,
    destroy() {
      destroyed = true;
      attribHandle?.unregister();
      attribHandle = null;
      resizeObs?.disconnect();
      if (pollTimer !== null && typeof window !== 'undefined') {
        window.clearInterval(pollTimer);
      }
      root.remove();
    },
  };
}
