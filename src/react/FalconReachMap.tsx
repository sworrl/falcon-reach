// SPDX-License-Identifier: AGPL-3.0-only

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  formatUtcDate,
  getCountryName,
  getFlagUrl,
  getSpecialRegionMeta,
  getStateName,
  getUsStateFlagUrl,
  normalizeAssetBase,
  partitionCountryStats,
} from '../core/geo';
import { computeLoupeGeometry, type LoupeGeometry } from '../core/loupeGeometry';
import type {
  FalconReachAccent,
  FalconReachTheme,
  UnknownDisplayMode,
  VisitorLedgerData,
} from '../core/types';
import { AttributionFooter } from './AttributionFooter';
import { SpecialRegionIcon } from './SpecialRegionIcon';
import { UsFlagMap } from './UsFlagMap';
import { useFalconReach } from './useFalconReach';
import { VisitorSparkline } from './VisitorSparkline';
import { WorldChoropleth } from './WorldChoropleth';

export interface FalconReachMapProps {
  readonly data?: VisitorLedgerData | null | undefined;
  readonly apiBase?: string | undefined;
  readonly site?: string | undefined;
  readonly assetBase?: string | undefined;
  readonly recordOnMount?: boolean | undefined;
  readonly pollIntervalMs?: number | undefined;
  readonly title?: string | undefined;
  readonly showWorld?: boolean | undefined;
  readonly showUsMap?: boolean | undefined;
  readonly showLoupe?: boolean | undefined;
  readonly showSparkline?: boolean | undefined;
  readonly showCountryPills?: boolean | undefined;
  readonly showStatePills?: boolean | undefined;
  readonly unknownDisplay?: UnknownDisplayMode | undefined;
  readonly defaultSparklinePinned?: boolean | undefined;
  readonly commercialLicenseKey?: string | undefined;
  readonly theme?: FalconReachTheme | undefined;
  readonly accent?: FalconReachAccent | undefined;
  readonly worldSvgRaw?: string | undefined;
  readonly className?: string | undefined;
}

export function FalconReachMap({
  data: propData,
  apiBase,
  site,
  assetBase = '',
  recordOnMount = true,
  pollIntervalMs = 300_000,
  title = 'Visitors',
  showWorld = true,
  showUsMap = true,
  showLoupe = true,
  showSparkline = true,
  showCountryPills = true,
  showStatePills = true,
  unknownDisplay = 'trailing',
  defaultSparklinePinned = false,
  commercialLicenseKey,
  theme = 'obsidian',
  accent = 'amber',
  worldSvgRaw,
  className = '',
}: FalconReachMapProps) {
  const { data: liveData } = useFalconReach({
    apiBase,
    site,
    recordOnMount,
    pollIntervalMs,
    initialData: propData ?? null,
  });

  const data = propData ?? liveData;
  const cleanAsset = normalizeAssetBase(assetBase);

  const [hoveredCountry, setHoveredCountry] = useState<string | null>(null);
  const [hoveredState, setHoveredState] = useState<string | null>(null);
  const [lens, setLens] = useState<LoupeGeometry | null>(null);

  const mapsRef = useRef<HTMLDivElement | null>(null);
  const usRef = useRef<HTMLDivElement | null>(null);
  const worldRef = useRef<HTMLDivElement | null>(null);

  const recomputeLens = useCallback(() => {
    const mapsEl = mapsRef.current;
    const usEl = usRef.current;
    if (!mapsEl || !usEl || !showLoupe) {
      setLens(null);
      return;
    }
    const mr = mapsEl.getBoundingClientRect();
    const ur = usEl.getBoundingClientRect();
    const worldSvg = worldRef.current?.querySelector('svg') ?? null;
    const wr = worldSvg ? worldSvg.getBoundingClientRect() : null;
    setLens(computeLoupeGeometry(mr, ur, wr));
  }, [showLoupe]);

  useEffect(() => {
    const mapsEl = mapsRef.current;
    if (!mapsEl || !showLoupe || typeof ResizeObserver === 'undefined') {
      return;
    }
    const ro = new ResizeObserver(() => recomputeLens());
    ro.observe(mapsEl);
    if (usRef.current) ro.observe(usRef.current);
    if (worldRef.current) ro.observe(worldRef.current);
    const raf = window.requestAnimationFrame(() => recomputeLens());
    return () => {
      window.cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, [recomputeLens, data, showUsMap, showWorld, showLoupe]);

  const partitioned = useMemo(
    () => partitionCountryStats(data?.countries ?? [], unknownDisplay),
    [data?.countries, unknownDisplay],
  );

  const attribTheme = theme === 'light' ? 'light' : 'dark';
  if (!data || data.views <= 0) {
    return (
      <AttributionFooter
        commercialLicenseKey={commercialLicenseKey}
        theme={attribTheme}
      />
    );
  }

  const sinceStr = formatUtcDate(data.since);
  const hasUs = showUsMap && data.us_states.length > 0;
  const unlocatedViews = partitioned.unknown?.views ?? data.unknown_views ?? 0;

  return (
    <section
      className={`frx-root${className ? ` ${className}` : ''}`}
      data-frx-theme={theme}
      data-frx-accent={accent}
    >
      <div className="frx-viz">
        <div className="frx-head">
          <h2 className="frx-title">{title}</h2>
          <span className="frx-tot frx-tnum">
            <b>{data.views.toLocaleString()}</b> views ·{' '}
            <b>{data.uniques.toLocaleString()}</b> visitors · today{' '}
            <b>{data.today_views.toLocaleString()}</b>/
            <b>{data.today_uniques.toLocaleString()}</b>
            {unknownDisplay === 'footnote' && unlocatedViews > 0 && (
              <span className="frx-unlocated-note">
                {' '}
                · {unlocatedViews.toLocaleString()} unlocated
              </span>
            )}
            {sinceStr && <span className="frx-since"> · counting since {sinceStr}</span>}
          </span>
          {showSparkline && (
            <VisitorSparkline
              buckets={data.buckets}
              d24Views={data.d24_views}
              d24Uniques={data.d24_uniques}
              d24Countries={data.d24_countries}
              d24States={data.d24_states}
              assetBase={cleanAsset}
              defaultPinned={defaultSparklinePinned}
              themeKey={`${theme}-${accent}`}
            />
          )}
        </div>

        {showCountryPills && partitioned.chips.length > 0 && (
          <div className="frx-row">
            {partitioned.chips.map((c) => {
              const fl = getFlagUrl(c.c, cleanAsset);
              const special = getSpecialRegionMeta(c.c);
              const isActive = hoveredCountry?.toUpperCase() === c.c.toUpperCase();
              const chipClass = [
                'frx-chip',
                'frx-tnum',
                special ? `frx-chip-${special.kind}` : '',
                isActive ? 'is-active' : '',
              ]
                .filter(Boolean)
                .join(' ');
              const label = special ? special.label : c.c;
              return (
                <span
                  key={c.c}
                  className={chipClass}
                  title={`${getCountryName(c.c)} · ${c.views.toLocaleString()} views · ${c.uniques.toLocaleString()} unique`}
                  onMouseEnter={() => setHoveredCountry(c.c)}
                  onMouseLeave={() => setHoveredCountry(null)}
                >
                  {fl ? (
                    <img
                      className="frx-fl"
                      src={fl}
                      alt=""
                      loading="lazy"
                      onError={(ev) => {
                        ev.currentTarget.style.display = 'none';
                      }}
                    />
                  ) : (
                    <SpecialRegionIcon kind={special?.kind ?? 'other'} />
                  )}
                  {label} <b>{c.views.toLocaleString()}</b>
                  <i>{c.uniques.toLocaleString()}</i>
                </span>
              );
            })}
          </div>
        )}

        <div className="frx-maps-layout" ref={mapsRef}>
          {hasUs && (
            <>
              <div className="frx-map-col frx-us-col" ref={usRef}>
                <UsFlagMap
                  states={data.us_states}
                  assetBase={cleanAsset}
                  highlightedState={hoveredState}
                  onHoverState={setHoveredState}
                />
              </div>
              <div className="frx-spacer" />
            </>
          )}

          {showWorld && (
            <div className="frx-map-col frx-world-col" ref={worldRef}>
              <WorldChoropleth
                countries={data.countries}
                assetBase={cleanAsset}
                worldSvgRaw={worldSvgRaw}
                highlightedCountry={hoveredCountry}
                onSvgReady={recomputeLens}
              />
            </div>
          )}

          {showLoupe && lens && lens.width > 0 && lens.height > 0 && (
            <svg
              className="frx-lensov"
              viewBox={`0 0 ${lens.width} ${lens.height}`}
              width={lens.width}
              height={lens.height}
              aria-hidden="true"
            >
              {lens.beamPolygon && <polygon points={lens.beamPolygon} className="frx-beamfill" />}
              {lens.lines.map((l, idx) => (
                <line key={idx} x1={l[0]} y1={l[1]} x2={l[2]} y2={l[3]} className="frx-beamline" />
              ))}
              <ellipse
                cx={lens.ellipse.cx}
                cy={lens.ellipse.cy}
                rx={lens.ellipse.a}
                ry={lens.ellipse.b}
                className="frx-ring"
              />
              {lens.circle && (
                <circle
                  cx={lens.circle.cx}
                  cy={lens.circle.cy}
                  r={lens.circle.r}
                  className="frx-ring is-strong"
                />
              )}
            </svg>
          )}
        </div>

        {showStatePills && data.us_states.length > 0 && (
          <div className="frx-row frx-row-us">
            <span className="frx-lab frx-mono">
              <img className="frx-fl" src={`${cleanAsset}/flags/us.png`} alt="US" loading="lazy" />{' '}
              by state
            </span>
            {data.us_states.map((s) => {
              const sfl = getUsStateFlagUrl(s.s, cleanAsset);
              const isActive = hoveredState?.toUpperCase() === s.s.toUpperCase();
              return (
                <span
                  key={s.s}
                  className={`frx-chip frx-tnum${isActive ? ' is-active' : ''}`}
                  title={`${getStateName(s.s)} · ${s.views.toLocaleString()} views · ${s.uniques.toLocaleString()} unique`}
                  onMouseEnter={() => setHoveredState(s.s)}
                  onMouseLeave={() => setHoveredState(null)}
                >
                  {sfl && (
                    <img
                      className="frx-fl"
                      src={sfl}
                      alt=""
                      loading="lazy"
                      onError={(ev) => {
                        ev.currentTarget.style.display = 'none';
                      }}
                    />
                  )}
                  {s.s} <b>{s.views.toLocaleString()}</b>
                  <i>{s.uniques.toLocaleString()}</i>
                </span>
              );
            })}
          </div>
        )}
      </div>

      <AttributionFooter
        commercialLicenseKey={commercialLicenseKey}
        theme={attribTheme}
      />
    </section>
  );
}
