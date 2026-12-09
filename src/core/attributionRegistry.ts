// SPDX-License-Identifier: AGPL-3.0-only

export interface FtAttributionEntry {
  readonly id: string;
  readonly order: number;
  readonly name: string;
  readonly brandUrl: string;
  readonly repoUrl: string;
  readonly licenseLabel: string;
  readonly accentDark: string;
  readonly accentLight: string;
  readonly borderDark: string;
  readonly borderLight: string;
  readonly legacyHostAttr?: string | undefined;
  readonly getIconSvg: (theme: 'dark' | 'light') => string;
}

interface RegistryRecord {
  entry: FtAttributionEntry;
  refs: number;
  isDark: boolean;
}

interface FtAttributionRegistry {
  version: number;
  entries: Map<string, RegistryRecord>;
  host: HTMLElement | null;
  shadow: ShadowRoot | null;
  observer: MutationObserver | null;
  timer: number | null;
  render: () => void;
  ensureIntegrity: () => void;
  register: (entry: FtAttributionEntry, isDark: boolean) => {
    updateTheme: (nextDark: boolean) => void;
    unregister: () => void;
  };
}

const REGISTRY_KEY = '__FT_ATTRIBUTION_REGISTRY__';
const HOST_ATTR = 'data-ft-attribution-host';
const SHADOW_MAP = new WeakMap<HTMLElement, ShadowRoot>();

function escHtml(raw: string): string {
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

export function detectAttributionDarkMode(): boolean {
  if (typeof document === 'undefined') return true;
  const root = document.documentElement;
  const body = document.body;

  const rootTheme = root.getAttribute('data-theme') ?? root.getAttribute('data-color-scheme');
  const bodyTheme = body?.getAttribute('data-theme') ?? body?.getAttribute('data-color-scheme');

  if (root.classList.contains('dark') || body?.classList.contains('dark') || rootTheme === 'dark' || bodyTheme === 'dark') {
    return true;
  }
  if (root.classList.contains('light') || body?.classList.contains('light') || rootTheme === 'light' || bodyTheme === 'light') {
    return false;
  }

  if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
    for (const el of [root, body]) {
      if (!el) continue;
      const bg = window.getComputedStyle(el).backgroundColor;
      const m = bg.match(/rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+))?/i);
      if (!m) continue;
      const alpha = m[4] !== undefined ? Number(m[4]) : 1;
      if (!Number.isFinite(alpha) || alpha <= 0.1) continue;
      const lum = (0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3])) / 255;
      return lum < 0.45;
    }
    if (typeof window.matchMedia === 'function') {
      return window.matchMedia('(prefers-color-scheme: dark)').matches;
    }
  }

  return true;
}

function pickFooterTarget(): HTMLElement {
  const footers = document.querySelectorAll('footer');
  if (footers.length > 0) {
    const lastFooter = footers[footers.length - 1];
    if (lastFooter instanceof HTMLElement) return lastFooter;
  }
  return document.body;
}

function applyMandatoryHostStyles(el: HTMLElement): void {
  el.setAttribute(HOST_ATTR, '1');
  el.style.setProperty('display', 'flex', 'important');
  el.style.setProperty('visibility', 'visible', 'important');
  el.style.setProperty('opacity', '1', 'important');
  el.style.setProperty('position', 'relative', 'important');
  el.style.setProperty('z-index', '38', 'important');
  el.style.setProperty('width', '100%', 'important');
  el.style.setProperty('min-height', '34px', 'important');
  el.style.setProperty('margin', '8px 0 0 0', 'important');
  el.style.setProperty('padding', '6px 12px 10px 12px', 'important');
  el.style.setProperty('box-sizing', 'border-box', 'important');
  el.style.setProperty('justify-content', 'center', 'important');
  el.style.setProperty('align-items', 'center', 'important');
  el.style.setProperty('pointer-events', 'auto', 'important');
  el.style.setProperty('transform', 'none', 'important');
  el.style.setProperty('clip-path', 'none', 'important');
  el.style.setProperty('overflow', 'visible', 'important');
}

export function buildUnifiedAttributionMarkup(
  entries: readonly FtAttributionEntry[],
  isDark: boolean,
): string {
  const sorted = [...entries].sort((a, b) => a.order - b.order || a.name.localeCompare(b.name));
  if (sorted.length === 0) return '';

  const theme = isDark ? 'dark' : 'light';
  const bg = isDark ? 'rgba(9, 14, 22, 0.90)' : 'rgba(248, 250, 252, 0.95)';
  const fg = isDark ? '#e2e8f0' : '#0f172a';
  const muted = isDark ? '#94a3b8' : '#475569';
  const badgeBg = isDark ? 'rgba(251, 191, 36, 0.14)' : 'rgba(217, 119, 6, 0.12)';
  const badgeBorder = isDark ? 'rgba(251, 191, 36, 0.34)' : 'rgba(217, 119, 6, 0.32)';
  const badgeFg = isDark ? '#fde68a' : '#92400e';

  const first = sorted[0]!;
  const last = sorted[sorted.length - 1]!;
  const single = sorted.length === 1;
  const firstBorder = isDark ? first.borderDark : first.borderLight;
  const lastBorder = isDark ? last.borderDark : last.borderLight;

  const uniqueLicenses: string[] = [];
  for (const e of sorted) {
    if (!uniqueLicenses.includes(e.licenseLabel)) uniqueLicenses.push(e.licenseLabel);
  }
  const licenseText = uniqueLicenses.join(' + ');
  const licHref = single ? first.repoUrl : 'https://github.com/sworrl';
  const licTitle = single
    ? `Licensed under GNU ${licenseText}`
    : `${sorted.map((e) => e.name).join(' + ')} (GNU ${licenseText})`;
  const ariaLabel = sorted.map((e) => e.name).join(' and ') + ' attribution';

  const brandItems = sorted
    .map((entry, idx) => {
      const accent = isDark ? entry.accentDark : entry.accentLight;
      const sep = idx > 0 ? `<span class="mingle" aria-hidden="true">+</span>` : '';
      return (
        sep +
        `<a class="brand" href="${escHtml(entry.brandUrl)}" target="_blank" rel="noopener noreferrer" ` +
        `style="--ft-accent:${accent}" title="${escHtml(entry.name)} (${escHtml(entry.licenseLabel)})">` +
        `${entry.getIconSvg(theme)}` +
        `<span class="name">${escHtml(entry.name)}</span>` +
        `</a>`
      );
    })
    .join('');

  return `
    <style>
      :host {
        all: initial;
        display: flex !important;
        width: 100% !important;
        justify-content: center !important;
        align-items: center !important;
      }
      .bar {
        display: inline-flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: center;
        gap: 7px;
        padding: 5px 12px;
        border-radius: 9999px;
        border: 1px solid ${firstBorder};
        background: ${bg};
        color: ${fg};
        font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        font-size: 11px;
        line-height: 1.3;
        backdrop-filter: blur(8px);
        -webkit-backdrop-filter: blur(8px);
        box-shadow: 0 4px 16px rgba(0, 0, 0, 0.18);
      }
      .bar--mingled {
        border: 1px solid transparent;
        background:
          linear-gradient(${bg}, ${bg}) padding-box,
          linear-gradient(90deg, ${firstBorder}, ${lastBorder}) border-box;
        gap: 8px;
        padding: 5px 13px;
      }
      .brands {
        display: inline-flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 6px;
      }
      .brand {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        color: ${fg};
        text-decoration: none;
        font-weight: 700;
      }
      .brand:hover .name {
        color: var(--ft-accent, ${fg});
      }
      .name {
        color: ${fg};
        letter-spacing: -0.01em;
        transition: color 0.15s ease;
      }
      .mingle {
        color: ${muted};
        opacity: 0.72;
        font-size: 11px;
        font-weight: 700;
        padding: 0 1px;
      }
      .addendum {
        color: ${muted};
        font-weight: 500;
        text-decoration: none;
      }
      .addendum:hover {
        color: ${fg};
      }
      .sep {
        color: ${muted};
        opacity: 0.55;
      }
      .lic {
        display: inline-flex;
        align-items: center;
        padding: 1px 7px;
        border-radius: 9999px;
        border: 1px solid ${badgeBorder};
        background: ${badgeBg};
        color: ${badgeFg};
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        font-size: 9.5px;
        font-weight: 700;
        letter-spacing: 0.06em;
        text-decoration: none;
      }
      .lic:hover {
        filter: brightness(1.1);
      }
    </style>
    <div class="bar${single ? '' : ' bar--mingled'}" role="contentinfo" aria-label="${escHtml(ariaLabel)}">
      <span class="brands">${brandItems}</span>
      <a class="addendum" href="https://falcontechnix.com" target="_blank" rel="noopener noreferrer">by Falcon Technix</a>
      <span class="sep" aria-hidden="true">/</span>
      <a class="lic" href="${escHtml(licHref)}" target="_blank" rel="noopener noreferrer" title="${escHtml(licTitle)}">
        ${escHtml(licenseText)}
      </a>
    </div>
  `;
}

function getOrCreateRegistry(): FtAttributionRegistry {
  const g = globalThis as unknown as Record<string, unknown>;
  const existing = g[REGISTRY_KEY] as FtAttributionRegistry | undefined;
  if (existing && typeof existing.register === 'function') {
    return existing;
  }

  const entries = new Map<string, RegistryRecord>();

  const syncLegacyAttrs = (host: HTMLElement) => {
    for (const rec of entries.values()) {
      if (rec.entry.legacyHostAttr) {
        host.setAttribute(rec.entry.legacyHostAttr, '1');
      }
    }
  };

  const cleanupDuplicateOrLegacyHosts = (activeHost: HTMLElement | null) => {
    const legacyNodes = document.querySelectorAll(
      `[data-wfx-attribution-host="1"]:not([${HOST_ATTR}="1"]), [data-frx-attribution-host="1"]:not([${HOST_ATTR}="1"])`,
    );
    legacyNodes.forEach((node) => {
      if (node !== activeHost && node.parentNode) {
        node.parentNode.removeChild(node);
      }
    });

    const hostNodes = document.querySelectorAll(`[${HOST_ATTR}="1"]`);
    hostNodes.forEach((node) => {
      if (node !== activeHost && node.parentNode) {
        node.parentNode.removeChild(node);
      }
    });
  };

  const render = () => {
    if (typeof document === 'undefined') return;
    if (entries.size === 0) {
      if (reg.observer) {
        reg.observer.disconnect();
        reg.observer = null;
      }
      if (reg.timer !== null) {
        window.clearInterval(reg.timer);
        reg.timer = null;
      }
      cleanupDuplicateOrLegacyHosts(null);
      if (reg.host?.parentNode) {
        reg.host.parentNode.removeChild(reg.host);
      }
      reg.host = null;
      reg.shadow = null;
      return;
    }

    if (!reg.host) {
      const existingHost = document.querySelector(`[${HOST_ATTR}="1"]`) as HTMLElement | null;
      if (existingHost) {
        reg.host = existingHost;
        reg.shadow = SHADOW_MAP.get(existingHost) ?? null;
      }
    }

    if (!reg.host || !reg.shadow) {
      const host = document.createElement('div');
      applyMandatoryHostStyles(host);
      syncLegacyAttrs(host);
      const shadow = host.attachShadow({ mode: 'closed' });
      SHADOW_MAP.set(host, shadow);
      reg.host = host;
      reg.shadow = shadow;
      pickFooterTarget().appendChild(host);
    } else {
      syncLegacyAttrs(reg.host);
      const target = pickFooterTarget();
      if (reg.host.parentElement !== target && (target.tagName === 'FOOTER' || !document.contains(reg.host))) {
        target.appendChild(reg.host);
      }
    }

    cleanupDuplicateOrLegacyHosts(reg.host);

    const activeEntries: FtAttributionEntry[] = [];
    let resolvedDark = false;
    for (const rec of entries.values()) {
      activeEntries.push(rec.entry);
      if (rec.isDark) resolvedDark = true;
    }
    reg.shadow.innerHTML = buildUnifiedAttributionMarkup(activeEntries, resolvedDark);
  };

  const ensureIntegrity = () => {
    if (typeof document === 'undefined' || entries.size === 0) return;
    cleanupDuplicateOrLegacyHosts(reg.host);
    if (!reg.host || !document.contains(reg.host)) {
      reg.host = null;
      reg.shadow = null;
      render();
      return;
    }
    const target = pickFooterTarget();
    if (reg.host.parentElement !== target && target.tagName === 'FOOTER') {
      target.appendChild(reg.host);
    }
    const cs = window.getComputedStyle(reg.host);
    if (
      cs.display === 'none' ||
      cs.visibility === 'hidden' ||
      Number.parseFloat(cs.opacity || '1') < 0.85 ||
      reg.host.offsetHeight < 16
    ) {
      applyMandatoryHostStyles(reg.host);
    }
  };

  const startWatchers = () => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    if (!reg.observer && document.body) {
      reg.observer = new MutationObserver(() => ensureIntegrity());
      reg.observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['style', 'class', 'hidden'],
      });
    }
    if (reg.timer === null) {
      reg.timer = window.setInterval(ensureIntegrity, 2500);
    }
  };

  const reg: FtAttributionRegistry = {
    version: 2,
    entries,
    host: null,
    shadow: null,
    observer: null,
    timer: null,
    render,
    ensureIntegrity,
    register(entry, isDark) {
      const prev = entries.get(entry.id);
      if (prev) {
        prev.entry = entry;
        prev.refs += 1;
        prev.isDark = isDark;
      } else {
        entries.set(entry.id, { entry, refs: 1, isDark });
      }
      render();
      startWatchers();

      let cleaned = false;
      return {
        updateTheme(nextDark: boolean) {
          if (cleaned) return;
          const rec = entries.get(entry.id);
          if (rec && rec.isDark !== nextDark) {
            rec.isDark = nextDark;
            render();
          }
        },
        unregister() {
          if (cleaned) return;
          cleaned = true;
          const rec = entries.get(entry.id);
          if (!rec) return;
          rec.refs -= 1;
          if (rec.refs <= 0) {
            entries.delete(entry.id);
            if (entry.legacyHostAttr && reg.host) {
              reg.host.removeAttribute(entry.legacyHostAttr);
            }
          }
          render();
        },
      };
    },
  };

  g[REGISTRY_KEY] = reg;
  return reg;
}

export function registerFtAttribution(
  entry: FtAttributionEntry,
  isDark = detectAttributionDarkMode(),
): { updateTheme: (nextDark: boolean) => void; unregister: () => void } {
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    return { updateTheme: () => {}, unregister: () => {} };
  }
  return getOrCreateRegistry().register(entry, isDark);
}
