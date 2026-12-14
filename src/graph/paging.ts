// Shared paging contract for every graph read surface (CLI, MCP, dashboard,
// library). Keeping the defaults and clamp rules here stops each surface from
// re-declaring "20" / "200" and drifting apart.

import type { Page } from '../types.js';

export const DEFAULT_LIMIT = 20;
export const MAX_LIMIT = 200;

/**
 * Clamp an integer option into `[min, max]`. Missing, non-finite and below-min
 * values return `fallback`; valid values are floored and capped.
 */
export function clampInt(
  value: number | undefined,
  fallback: number,
  max: number,
  min = 0
): number {
  if (value === undefined || !Number.isFinite(value) || value < min) {
    return fallback;
  }
  return Math.min(Math.floor(value), max);
}

/** Float variant of {@link clampInt}, used for similarity thresholds. */
export function clampFloat(
  value: number | undefined,
  fallback: number,
  max: number,
  min = 0
): number {
  if (value === undefined || !Number.isFinite(value) || value < min) {
    return fallback;
  }
  return Math.min(value, max);
}

/** Page-size rule for the graph reads: `0` is honoured, negative values fall back. */
export function normalizeLimit(limit: number | undefined): number {
  return clampInt(limit, DEFAULT_LIMIT, MAX_LIMIT);
}

/** Rows to skip: missing, non-finite or negative values become 0. */
export function normalizeOffset(offset: number | undefined): number {
  if (offset === undefined || !Number.isFinite(offset) || offset < 0) return 0;
  return Math.floor(offset);
}

/**
 * History's page-size rule: `LIMIT 0` is invalid there, so zero and negative
 * values fall back and sub-1 fractions are promoted to 1.
 */
export function normalizePositiveLimit(
  limit: number | undefined,
  fallback: number,
  max: number
): number {
  if (limit === undefined || !Number.isFinite(limit) || limit <= 0) return fallback;
  return Math.min(Math.max(1, Math.floor(limit)), max);
}

export function emptyPage<T>(): Page<T> {
  return { total: 0, items: [], omitted: 0 };
}

/** Build a page whose `omitted` is every matching row not on this page. */
export function pageOf<T>(total: number, items: T[]): Page<T> {
  return { total, items, omitted: total - items.length };
}
