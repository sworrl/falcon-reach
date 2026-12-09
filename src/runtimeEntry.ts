// SPDX-License-Identifier: AGPL-3.0-only

export * from './index';

declare const __FRX_VERSION__: string;
declare const __FRX_COMMIT_SHA__: string;

export const FALCON_REACH_VERSION: string =
  typeof __FRX_VERSION__ !== 'undefined' ? __FRX_VERSION__ : '0.0.0';

export const FALCON_REACH_COMMIT_SHA: string =
  typeof __FRX_COMMIT_SHA__ !== 'undefined' ? __FRX_COMMIT_SHA__ : 'dev';
