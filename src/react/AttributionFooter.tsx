// SPDX-License-Identifier: AGPL-3.0-only

import { useEffect } from 'react';
import {
  FRX_BRAND_ADDENDUM,
  FRX_BRAND_NAME,
  FRX_BRAND_URL,
  FRX_REPO_URL,
  getBrandIconSvg,
  verifyCommercialLicenseKey,
} from '../core/brandMark';

export interface AttributionFooterProps {
  readonly commercialLicenseKey?: string | undefined;
  readonly theme?: 'dark' | 'light' | undefined;
}

const HOST_ATTR = 'data-frx-attribution-host';
const SHADOW_MAP = new WeakMap<HTMLElement, ShadowRoot>();
let activeOwners = 0;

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

function buildShadowMarkup(isDark: boolean): string {
  const bg = isDark ? 'rgba(9, 14, 22, 0.88)' : 'rgba(248, 250, 252, 0.94)';
  const border = isDark ? 'rgba(216, 150, 67, 0.28)' : 'rgba(2, 132, 199, 0.22)';
  const fg = isDark ? '#e2e8f0' : '#0f172a';
  const muted = isDark ? '#94a3b8' : '#475569';
  const accent = isDark ? '#ffb454' : '#0369a1';
  const badgeBg = isDark ? 'rgba(251, 191, 36, 0.14)' : 'rgba(217, 119, 6, 0.12)';
  const badgeBorder = isDark ? 'rgba(251, 191, 36, 0.34)' : 'rgba(217, 119, 6, 0.32)';
  const badgeFg = isDark ? '#fde68a' : '#92400e';
  const iconSvg = getBrandIconSvg('sm', { theme: isDark ? 'dark' : 'light' });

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
        gap: 8px;
        padding: 5px 12px;
        border-radius: 9999px;
        border: 1px solid ${border};
        background: ${bg};
        color: ${fg};
        font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        font-size: 11px;
        line-height: 1.3;
        backdrop-filter: blur(8px);
        -webkit-backdrop-filter: blur(8px);
        box-shadow: 0 4px 16px rgba(0, 0, 0, 0.18);
      }
      .brand {
        display: inline-flex;
        align-items: center;
        gap: 7px;
        color: ${fg};
        text-decoration: none;
        font-weight: 700;
      }
      .brand:hover .name {
        color: ${accent};
      }
      .name {
        color: ${fg};
        letter-spacing: -0.01em;
      }
      .addendum {
        color: ${muted};
        font-weight: 500;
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
    <div class="bar" role="contentinfo" aria-label="FalconReach attribution">
      <a class="brand" href="${FRX_BRAND_URL}" target="_blank" rel="noopener noreferrer">
        ${iconSvg}
        <span>
          <span class="name">${FRX_BRAND_NAME}</span>
          <span class="addendum"> ${FRX_BRAND_ADDENDUM}</span>
        </span>
      </a>
      <span class="sep" aria-hidden="true">/</span>
      <a class="lic" href="${FRX_REPO_URL}" target="_blank" rel="noopener noreferrer" title="Licensed under GNU AGPL-3.0">
        AGPL-3.0
      </a>
    </div>
  `;
}

/**
 * Enforced attribution badge required by AGPL-3.0 Section 7(b) notices.
 * Mounted inside a closed Shadow DOM with integrity restoration; cannot be toggled off
 * via component props without a verified Falcon Technix commercial license key.
 */
export function AttributionFooter({
  commercialLicenseKey,
  theme = 'dark',
}: AttributionFooterProps = {}) {
  const isDark = theme !== 'light';

  useEffect(() => {
    if (typeof document === 'undefined' || typeof window === 'undefined') return;
    if (verifyCommercialLicenseKey(commercialLicenseKey, window.location.hostname)) {
      return;
    }

    activeOwners += 1;
    let host = document.querySelector(`[${HOST_ATTR}="1"]`) as HTMLElement | null;
    let container = host;

    if (!host) {
      host = document.createElement('div');
      container = host;
      applyMandatoryHostStyles(host);
      const shadow = host.attachShadow({ mode: 'closed' });
      SHADOW_MAP.set(host, shadow);
      shadow.innerHTML = buildShadowMarkup(isDark);
      pickFooterTarget().appendChild(host);
    } else {
      const existingShadow = SHADOW_MAP.get(host);
      if (existingShadow) {
        existingShadow.innerHTML = buildShadowMarkup(isDark);
      }
    }

    const ensureIntegrity = () => {
      if (!container || !document.contains(container)) {
        const replacement = document.createElement('div');
        container = replacement;
        applyMandatoryHostStyles(replacement);
        const nextShadow = replacement.attachShadow({ mode: 'closed' });
        SHADOW_MAP.set(replacement, nextShadow);
        nextShadow.innerHTML = buildShadowMarkup(isDark);
        pickFooterTarget().appendChild(replacement);
        return;
      }
      const target = pickFooterTarget();
      if (container.parentElement !== target && target.tagName === 'FOOTER') {
        target.appendChild(container);
      }
      const cs = window.getComputedStyle(container);
      if (
        cs.display === 'none' ||
        cs.visibility === 'hidden' ||
        Number.parseFloat(cs.opacity || '1') < 0.85 ||
        container.offsetHeight < 16
      ) {
        applyMandatoryHostStyles(container);
      }
    };

    const observer = new MutationObserver(() => ensureIntegrity());
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['style', 'class', 'hidden'],
    });
    const timer = window.setInterval(ensureIntegrity, 2500);

    return () => {
      observer.disconnect();
      window.clearInterval(timer);
      activeOwners = Math.max(0, activeOwners - 1);
      if (activeOwners === 0 && container && container.parentNode) {
        container.parentNode.removeChild(container);
      }
    };
  }, [commercialLicenseKey, isDark]);

  return null;
}
