// SPDX-License-Identifier: AGPL-3.0-only

export * from '../core/updatePolicy';
export * from '../core/runtimeLoader';

import {
  fetchFalconReachManifest,
  loadFalconReachRuntime,
  normalizeFalconReachManifest,
  watchFalconReachRuntime,
} from '../core/runtimeLoader';
import {
  evaluateUpdateDecision,
  type FalconReachUpdatePolicy,
  type InstalledReleaseInfo,
  type RemoteReleaseInfo,
  type RuntimeManifest,
  type UpdateDecision,
} from '../core/updatePolicy';

export {
  fetchFalconReachManifest as fetchRuntimeManifest,
  loadFalconReachRuntime as loadRuntimeBundle,
  normalizeFalconReachManifest as normalizeRuntimeManifest,
  watchFalconReachRuntime as watchRuntimeManifest,
};

export async function checkManifestUpdate(
  policy: FalconReachUpdatePolicy,
  installed: InstalledReleaseInfo,
  manifestUrl: string,
): Promise<{ manifest: RuntimeManifest; decision: UpdateDecision } | null> {
  const manifest = await fetchFalconReachManifest(manifestUrl);
  if (!manifest) return null;
  const remote: RemoteReleaseInfo = {
    version: manifest.version,
    commitSha: manifest.commitSha,
    branch: manifest.branch,
    prerelease: manifest.prerelease,
    publishedAt: manifest.builtAt,
  };
  const decision = evaluateUpdateDecision(policy, installed, remote, new Date());
  return { manifest, decision };
}
