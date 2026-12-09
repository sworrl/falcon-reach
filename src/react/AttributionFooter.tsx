// SPDX-License-Identifier: AGPL-3.0-only

import { useEffect, useState } from 'react';
import { detectAttributionDarkMode } from '../core/attributionRegistry';
import { registerFalconReachAttribution } from '../core/brandMark';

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

  useEffect(() => {
    const handle = registerFalconReachAttribution({
      commercialLicenseKey,
      isDark,
    });

    return () => {
      handle.unregister();
    };
  }, [commercialLicenseKey, isDark]);

  return null;
}
