// SPDX-License-Identifier: AGPL-3.0-only

import { useEffect, useRef, useState } from 'react';
import { detectAttributionDarkMode } from '../core/attributionRegistry';
import { type AttributionHandle, registerFalconReachAttribution } from '../core/brandMark';

export interface AttributionFooterProps {
  readonly commercialLicenseKey?: string | undefined;
  readonly theme?: 'dark' | 'light' | 'auto' | undefined;
}

/**
 * Enforced attribution badge required by AGPL-3.0 Section 7(b) notices.
 * Mounted inside a shared closed Shadow DOM pill; automatically mingles with
 * sister Falcon Technix packages (e.g. Weather-FX) when installed together.
 */
export function AttributionFooter({
  commercialLicenseKey,
  theme = 'dark',
}: AttributionFooterProps = {}) {
  const [autoDark, setAutoDark] = useState<boolean>(detectAttributionDarkMode);

  useEffect(() => {
    if (theme !== 'auto' || typeof document === 'undefined') return;
    const sync = () => setAutoDark(detectAttributionDarkMode());
    sync();
    const obs = new MutationObserver(sync);
    obs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'data-theme', 'data-color-scheme', 'style'],
    });
    if (document.body) {
      obs.observe(document.body, {
        attributes: true,
        attributeFilter: ['class', 'data-theme', 'data-color-scheme', 'style'],
      });
    }
    return () => obs.disconnect();
  }, [theme]);

  const isDark = theme === 'auto' ? autoDark : theme !== 'light';
  const isDarkRef = useRef(isDark);
  const handleRef = useRef<AttributionHandle | null>(null);

  useEffect(() => {
    const handle = registerFalconReachAttribution({
      commercialLicenseKey,
      isDark: isDarkRef.current,
    });
    handleRef.current = handle;

    return () => {
      handle.unregister();
      if (handleRef.current === handle) {
        handleRef.current = null;
      }
    };
  }, [commercialLicenseKey]);

  useEffect(() => {
    isDarkRef.current = isDark;
    handleRef.current?.updateTheme(isDark);
  }, [isDark]);

  return null;
}
