// SPDX-License-Identifier: AGPL-3.0-only

import { useId, useMemo, useState } from 'react';
import {
  getStateName,
  normalizeAssetBase,
  usDenseStarsOpacity,
  usStarsOpacity,
  usTrafficRatio,
  usVeilOpacity,
} from '../core/geo';
import type { StateStat } from '../core/types';
import { BORDER_PATHS, SEPARATOR_PATH, STATE_PATHS, US_MAP_VIEWBOX } from '../core/usMapData';

export interface UsFlagMapProps {
  readonly states: readonly StateStat[];
  readonly assetBase?: string | undefined;
  readonly highlightedState?: string | null | undefined;
  readonly onHoverState?: ((abbr: string | null) => void) | undefined;
}

export function UsFlagMap({
  states,
  assetBase = '',
  highlightedState = null,
  onHoverState,
}: UsFlagMapProps) {
  const uid = useId().replace(/:/g, '');
  const [hoveredAbbr, setHoveredAbbr] = useState<string | null>(null);
  const cleanAsset = normalizeAssetBase(assetBase);

  const byState = useMemo(() => {
    const map = new Map<string, StateStat>();
    for (const st of states) {
      map.set(st.s.toUpperCase(), st);
    }
    return map;
  }, [states]);

  const maxViews = useMemo(() => {
    let max = 1;
    for (const st of states) {
      if (st.views > max) max = st.views;
    }
    return max;
  }, [states]);

  const activeAbbr = hoveredAbbr ?? highlightedState?.toUpperCase() ?? null;
  const activeStat = activeAbbr ? byState.get(activeAbbr) : undefined;
  const readoutText = activeAbbr
    ? activeStat
      ? `${getStateName(activeAbbr)} · ${activeStat.views.toLocaleString()} view${activeStat.views === 1 ? '' : 's'} · ${activeStat.uniques.toLocaleString()} unique`
      : `${getStateName(activeAbbr)} · no visitors yet`
    : ' ';

  const patStarsId = `frx-stars-${uid}`;
  const patDenseId = `frx-stars-dense-${uid}`;
  const clipId = `frx-us-clip-${uid}`;

  return (
    <div className="frx-mapwrap">
      <svg viewBox={US_MAP_VIEWBOX} role="img" aria-label="US visitors by state">
        <defs>
          <pattern
            id={patStarsId}
            patternUnits="userSpaceOnUse"
            width="16"
            height="16"
            patternTransform="rotate(15)"
          >
            <path
              d="M8 1 L9.5 5.5 L14 6 L10.5 9 L11.5 13.5 L8 11.5 L4.5 13.5 L5.5 9 L2 6 L6.5 5.5 Z"
              fill="#ffffff"
            />
          </pattern>
          <pattern
            id={patDenseId}
            patternUnits="userSpaceOnUse"
            width="9"
            height="9"
            patternTransform="rotate(-11)"
          >
            <path
              d="M4.5 .8 L5.4 3.2 L7.9 3.5 L6 5.1 L6.6 7.6 L4.5 6.4 L2.4 7.6 L3 5.1 L1.1 3.5 L3.6 3.2 Z"
              fill="#ffffff"
            />
          </pattern>
          <clipPath id={clipId}>
            {STATE_PATHS.map((p) => (
              <path key={p.abbr} d={p.d} />
            ))}
          </clipPath>
        </defs>
        <image
          href={`${cleanAsset}/maps/flag-fabric.jpg`}
          x="-30"
          y="-20"
          width="1020"
          height="633"
          preserveAspectRatio="xMidYMid slice"
          clipPath={`url(#${clipId})`}
        />
        {STATE_PATHS.map((p) => {
          const stat = byState.get(p.abbr);
          const views = stat?.views ?? 0;
          const uniques = stat?.uniques ?? 0;
          const r = usTrafficRatio(views, maxViews);
          const veil = usVeilOpacity(r);
          const stars = usStarsOpacity(r);
          const dense = usDenseStarsOpacity(r);
          const isHighlighted = highlightedState?.toUpperCase() === p.abbr;
          const label = stat
            ? `${getStateName(p.abbr)} · ${views.toLocaleString()} view${views === 1 ? '' : 's'} · ${uniques.toLocaleString()} unique`
            : `${getStateName(p.abbr)} · no visitors yet`;

          return (
            <g
              key={p.abbr}
              className={`frx-st-g${isHighlighted ? ' is-highlighted' : ''}`}
              role="img"
              aria-label={label}
              onMouseEnter={() => {
                setHoveredAbbr(p.abbr);
                onHoverState?.(p.abbr);
              }}
              onMouseLeave={() => {
                setHoveredAbbr(null);
                onHoverState?.(null);
              }}
            >
              <path
                className={`frx-st${stat ? ' is-lit' : ''}`}
                d={p.d}
                fill="var(--frx-bg)"
                fillOpacity={veil}
              >
                <title>{label}</title>
              </path>
              {views > 0 && (
                <path
                  d={p.d}
                  fill={`url(#${patStarsId})`}
                  opacity={stars}
                  pointerEvents="none"
                />
              )}
              {dense > 0 && (
                <path
                  d={p.d}
                  fill={`url(#${patDenseId})`}
                  opacity={dense}
                  pointerEvents="none"
                />
              )}
            </g>
          );
        })}
        <g className="frx-bord">
          {BORDER_PATHS.map((d, idx) => (
            <path key={idx} d={d} />
          ))}
        </g>
        <path className="frx-sep" d={SEPARATOR_PATH} />
      </svg>
      <div className="frx-ro frx-mono frx-tnum">{readoutText}</div>
    </div>
  );
}
