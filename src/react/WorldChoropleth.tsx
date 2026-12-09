// SPDX-License-Identifier: AGPL-3.0-only

import { useEffect, useId, useMemo, useState } from 'react';
import { getCountryName, normalizeAssetBase, resolveWorldSvgId } from '../core/geo';
import type { CountryStat } from '../core/types';

export interface WorldChoroplethProps {
  readonly countries: readonly CountryStat[];
  readonly assetBase?: string | undefined;
  readonly worldSvgRaw?: string | undefined;
  readonly highlightedCountry?: string | null | undefined;
  readonly onSvgReady?: (() => void) | undefined;
}

export function WorldChoropleth({
  countries,
  assetBase = '',
  worldSvgRaw: propSvgRaw,
  highlightedCountry = null,
  onSvgReady,
}: WorldChoroplethProps) {
  const uid = useId().replace(/:/g, '');
  const cleanAsset = normalizeAssetBase(assetBase);
  const [fetchedSvg, setFetchedSvg] = useState<string>('');

  useEffect(() => {
    if (propSvgRaw) return;
    let active = true;
    fetch(`${cleanAsset}/maps/world.svg`, { cache: 'force-cache' })
      .then((res) => (res.ok ? res.text() : ''))
      .then((raw) => {
        if (active && raw) {
          setFetchedSvg(raw);
          onSvgReady?.();
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [cleanAsset, propSvgRaw, onSvgReady]);

  const rawSvg = propSvgRaw ?? fetchedSvg;

  useEffect(() => {
    if (rawSvg) onSvgReady?.();
  }, [rawSvg, onSvgReady]);

  const coloredSvg = useMemo(() => {
    if (!rawSvg) return '';
    const patId = `frx-pat-us-${uid}`;
    const availableIds = new Set<string>();
    for (const match of rawSvg.matchAll(/id="([a-z_ ]+)"/gi)) {
      const id = match[1];
      if (id) availableIds.add(id.toLowerCase());
    }

    let maxViews = 1;
    for (const c of countries) {
      if (c.views > maxViews) maxViews = c.views;
    }

    const rules: string[] = [];
    for (const c of countries) {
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

    if (highlightedCountry) {
      const hiId = resolveWorldSvgId(highlightedCountry, availableIds);
      if (hiId) {
        rules.push(
          `svg path[id="${hiId}"] { stroke: var(--frx-ink) !important; stroke-width: 1.1px !important; }`,
        );
      }
    }

    const injection =
      `<defs><pattern id="${patId}" patternUnits="objectBoundingBox" width="1" height="1" viewBox="0 0 1200 686" preserveAspectRatio="xMidYMid slice">` +
      `<image href="${cleanAsset}/maps/flag-fabric.jpg" width="1200" height="686"/>` +
      `</pattern></defs><style>${rules.join('\n')}</style></svg>`;

    return rawSvg.replace(/<\/svg>/i, injection);
  }, [rawSvg, countries, cleanAsset, uid, highlightedCountry]);

  const activeLabel = highlightedCountry ? getCountryName(highlightedCountry) : ' ';

  return (
    <div className="frx-world-wrap">
      {coloredSvg ? (
        <div
          style={{ width: '100%' }}
          dangerouslySetInnerHTML={{ __html: coloredSvg }}
        />
      ) : null}
      <div className="frx-ro frx-mono frx-tnum">{activeLabel}</div>
    </div>
  );
}
