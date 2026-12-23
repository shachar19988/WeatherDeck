/** Which of sixteen compass sectors around a spot are open water. */
export const SHORE_SECTORS = 16;
export type ShoreMask = { sectors: boolean[]; water: boolean };

export function sectorOf(bearing: number) {
  return Math.round((((bearing % 360) + 360) % 360) / (360 / SHORE_SECTORS)) % SHORE_SECTORS;
}

/**
 * wind_direction_10m is the direction the wind blows *from*. Offshore means it
 * arrives over land and leaves over water — the case that carries a paddler out
 * to sea faster than they can come back.
 *
 * PlanRules.java holds the same few lines, checked against the same
 * tests/shore-cases.json.
 */
export function isOffshore(mask: ShoreMask | null, windFrom: number | null) {
  if (!mask?.water || windFrom === null) return false;
  const from = sectorOf(windFrom);
  const before = (from + SHORE_SECTORS - 1) % SHORE_SECTORS;
  const after = (from + 1) % SHORE_SECTORS;
  // Requiring a neighbouring sector to agree keeps a wind sitting on a sector
  // boundary from flipping the warning on and off between runs, and keeps a lone
  // land cell in open water from raising one at all. A warning that cries wolf
  // is worse than no warning.
  const fromLand = !mask.sectors[from] && (!mask.sectors[before] || !mask.sectors[after]);
  return fromLand && mask.sectors[sectorOf(windFrom + 180)];
}
