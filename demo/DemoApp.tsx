// SPDX-License-Identifier: AGPL-3.0-only

import { useMemo, useState } from 'react';
import {
  createDemoVisitorData,
  FalconReachBrandMark,
  FalconReachMap,
  type FalconReachAccent,
  type FalconReachTheme,
  type VisitorLedgerData,
} from '@falcontechnix/falcon-reach';

const THEMES: readonly FalconReachTheme[] = ['obsidian', 'midnight', 'slate', 'light'];
const ACCENTS: readonly FalconReachAccent[] = ['amber', 'cyan', 'emerald', 'crimson'];

function parseParams(): {
  theme: FalconReachTheme;
  accent: FalconReachAccent;
  pin: boolean;
} {
  if (typeof window === 'undefined') {
    return { theme: 'obsidian', accent: 'amber', pin: false };
  }
  const qs = new URLSearchParams(window.location.search);
  const t = qs.get('theme') as FalconReachTheme | null;
  const a = qs.get('accent') as FalconReachAccent | null;
  const pin = qs.get('pin') === '1' || qs.get('pin') === 'true';
  return {
    theme: t && THEMES.includes(t) ? t : 'obsidian',
    accent: a && ACCENTS.includes(a) ? a : 'amber',
    pin,
  };
}

export function DemoApp() {
  const initial = useMemo(() => parseParams(), []);
  const [theme, setTheme] = useState<FalconReachTheme>(initial.theme);
  const [accent, setAccent] = useState<FalconReachAccent>(initial.accent);
  const [pinSpark, setPinSpark] = useState<boolean>(initial.pin);
  const [data, setData] = useState<VisitorLedgerData>(() => createDemoVisitorData());

  const simulateVisit = () => {
    setData((prev) => {
      const states = prev.us_states.map((s, idx) =>
        idx === 0 ? { ...s, views: s.views + 1 } : s,
      );
      const countries = prev.countries.map((c) =>
        c.c === 'US' ? { ...c, views: c.views + 1 } : c,
      );
      const buckets = prev.buckets.map((b, idx) =>
        idx === prev.buckets.length - 1 ? { ...b, v: b.v + 1 } : b,
      );
      return {
        ...prev,
        views: prev.views + 1,
        today_views: prev.today_views + 1,
        d24_views: prev.d24_views + 1,
        countries,
        us_states: states,
        buckets,
      };
    });
  };

  const iconTheme = theme === 'light' ? 'light' : 'dark';

  return (
    <div className="demo-shell" data-demo-theme={theme}>
      <header className="demo-bar">
        <FalconReachBrandMark size="md" showWordmark theme={iconTheme} />
        <div className="demo-controls">
          <label>
            <select
              aria-label="Theme"
              className="demo-select"
              value={theme}
              onChange={(e) => setTheme(e.target.value as FalconReachTheme)}
            >
              {THEMES.map((t) => (
                <option key={t} value={t}>
                  theme: {t}
                </option>
              ))}
            </select>
          </label>
          <label>
            <select
              aria-label="Accent"
              className="demo-select"
              value={accent}
              onChange={(e) => setAccent(e.target.value as FalconReachAccent)}
            >
              {ACCENTS.map((a) => (
                <option key={a} value={a}>
                  accent: {a}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className={`demo-btn${pinSpark ? ' is-active' : ''}`}
            onClick={() => setPinSpark((p) => !p)}
          >
            {pinSpark ? 'Unpin 24h' : 'Pin 24h'}
          </button>
          <button type="button" className="demo-btn" onClick={simulateVisit}>
            +1 Visit
          </button>
          <button
            type="button"
            className="demo-btn"
            onClick={() => setData(createDemoVisitorData())}
          >
            Reset
          </button>
        </div>
      </header>

      <main className="demo-main">
        <div className="demo-stage">
          <FalconReachMap
            data={data}
            assetBase="."
            theme={theme}
            accent={accent}
            defaultSparklinePinned={pinSpark}
          />
        </div>

        <section className="demo-brands" aria-label="Brand Icon Tiers">
          <div className="demo-brand-tiers">
            <span className="demo-tier">
              <FalconReachBrandMark size="sm" theme={iconTheme} />
              <span>sm (20px)</span>
            </span>
            <span className="demo-tier">
              <FalconReachBrandMark size="md" theme={iconTheme} />
              <span>md (40px)</span>
            </span>
            <span className="demo-tier">
              <FalconReachBrandMark size="lg" theme={iconTheme} />
              <span>lg (88px)</span>
            </span>
          </div>
          <span className="demo-tier">
            Rust primary (:8096) / Go backup (:8096) / SQLite WAL / Zero raw IP storage
          </span>
        </section>

        <footer className="demo-footer" />
      </main>
    </div>
  );
}
