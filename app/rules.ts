/**
 * What makes an hour suitable, and — just as important — what stops it.
 *
 * There is one definition, `failures()`, and everything else is read off it:
 * the yes/no the table marks, the reason printed beside a day, and what ends a
 * window. PlanRules.java is the same list in the same order, because Android
 * judges planned sessions while the page is shut; `tests/rules-cases.json` is
 * run against both, so the two cannot drift apart without a test going red.
 */
export type Conditions = {
  wind: number | null;
  gust: number | null;
  wave: number | null;
  period: number | null;
  offshore: boolean;
  daylight: boolean;
  water: number | null;
  swell: number | null;
  swellPeriod: number | null;
  windWave: number | null;
};

/**
 * Thresholds as plain numbers rather than as code, so the same set can be
 * handed to the Android side for the planned-day check.
 */
export type Limits = {
  waveMin?: number;
  waveMax?: number;
  /*
   * Total wave height answers "how much water is moving", which is the right
   * question for a flat-water paddle or a boat full of guests. It is the wrong
   * question for surfing one: 1.2 m of clean groundswell at 8 s is a session
   * and 1.2 m of local wind chop at 4 s is a washing machine.
   */
  swellMin?: number;
  swellMax?: number;
  swellPeriodMin?: number;
  windWaveMax?: number;
  windMin?: number;
  windMax?: number;
  gustMax?: number;
  periodMin?: number;
  waterMin?: number;
  daylight?: boolean;
  noOffshore?: boolean;
};

export type FailureKey =
  | 'dark' | 'offshore' | 'wind' | 'calm' | 'gust' | 'sea' | 'flat' | 'swell' | 'no-swell'
  | 'short-swell' | 'chop' | 'short-period' | 'cold'
  | 'no-wind-data' | 'no-sea-data' | 'no-swell-data' | 'no-period-data' | 'no-water-data';
export type Failure = { key: FailureKey; value: number | null };

/**
 * Every rule an hour breaks, in the order they are worth hearing about.
 *
 * A reading that is missing is its own kind of failure. It still rules the hour
 * out — nothing is assumed — but "no water temperature" and "the water is cold"
 * are different facts, and the app used to report the first as the second.
 *
 * Gusts and chop are the exception: several models publish neither, so a gap
 * there does not reject the hour. `unchecked()` says so instead.
 */
export function failures(at: Conditions, limits: Limits): Failure[] {
  const found: Failure[] = [];
  const fail = (key: FailureKey, value: number | null = null) => { found.push({ key, value }); };

  if (limits.daylight && !at.daylight) fail('dark');
  if (limits.noOffshore && at.offshore) fail('offshore');

  if (limits.windMin !== undefined || limits.windMax !== undefined) {
    if (at.wind === null) fail('no-wind-data');
    else {
      if (limits.windMax !== undefined && at.wind > limits.windMax) fail('wind', at.wind);
      if (limits.windMin !== undefined && at.wind < limits.windMin) fail('calm', at.wind);
    }
  }
  if (limits.gustMax !== undefined && at.gust !== null && at.gust >= limits.gustMax) fail('gust', at.gust);

  if (limits.waveMin !== undefined || limits.waveMax !== undefined) {
    if (at.wave === null) fail('no-sea-data');
    else {
      if (limits.waveMax !== undefined && at.wave >= limits.waveMax) fail('sea', at.wave);
      if (limits.waveMin !== undefined && at.wave < limits.waveMin) fail('flat', at.wave);
    }
  }
  if (limits.swellMin !== undefined || limits.swellMax !== undefined) {
    if (at.swell === null) fail('no-swell-data');
    else {
      if (limits.swellMax !== undefined && at.swell >= limits.swellMax) fail('swell', at.swell);
      if (limits.swellMin !== undefined && at.swell < limits.swellMin) fail('no-swell', at.swell);
    }
  }
  if (limits.swellPeriodMin !== undefined) {
    if (at.swellPeriod === null) fail('no-period-data');
    else if (at.swellPeriod < limits.swellPeriodMin) fail('short-swell', at.swellPeriod);
  }
  if (limits.windWaveMax !== undefined && at.windWave !== null && at.windWave >= limits.windWaveMax) fail('chop', at.windWave);
  if (limits.periodMin !== undefined) {
    if (at.period === null) fail('no-period-data');
    else if (at.period < limits.periodMin) fail('short-period', at.period);
  }
  if (limits.waterMin !== undefined) {
    if (at.water === null) fail('no-water-data');
    else if (at.water < limits.waterMin) fail('cold', at.water);
  }
  return found;
}

/** Not a verdict on the weather: the reading the rule needs was never published. */
export function isMissing(failure: Failure | null) {
  return failure !== null && failure.key.endsWith('-data');
}

export function suitsLimits(at: Conditions, limits: Limits) {
  return failures(at, limits).length === 0;
}

/** Limits that could not be applied because the reading was never published. */
export function unchecked(at: Conditions, limits: Limits): string[] {
  const gaps: string[] = [];
  if (limits.gustMax !== undefined && at.gust === null) gaps.push('gusts');
  if (limits.windWaveMax !== undefined && at.windWave === null) gaps.push('chop');
  return gaps;
}

/** One failure with both numbers in it: what it is, and what it had to be. */
export function explain(failure: Failure, limits: Limits): string {
  const value = failure.value ?? 0;
  const knots = (limit: number | undefined) => `${roomy(value, limit)} kt`;
  switch (failure.key) {
    case 'dark': return 'after dark';
    case 'offshore': return 'offshore wind';
    case 'wind': return `wind ${knots(limits.windMax)}, limit ${limits.windMax}`;
    case 'calm': return `wind only ${knots(limits.windMin)}, needs ${limits.windMin}`;
    case 'gust': return `gusts ${knots(limits.gustMax)}, limit ${limits.gustMax}`;
    case 'sea': return `sea ${roomy(value, limits.waveMax, 1)} m, limit ${limits.waveMax}`;
    case 'flat': return `sea only ${roomy(value, limits.waveMin, 1)} m, needs ${limits.waveMin}`;
    case 'swell': return `swell ${roomy(value, limits.swellMax, 1)} m, limit ${Number(limits.swellMax?.toFixed(1))}`;
    case 'no-swell': return `swell only ${roomy(value, limits.swellMin, 1)} m, needs ${limits.swellMin}`;
    case 'short-swell': return `swell period ${roomy(value, limits.swellPeriodMin)} s, needs ${limits.swellPeriodMin}`;
    case 'chop': return `chop ${roomy(value, limits.windWaveMax, 1)} m, limit ${limits.windWaveMax}`;
    case 'short-period': return `wave period ${roomy(value, limits.periodMin)} s, needs ${limits.periodMin}`;
    case 'cold': return `water ${roomy(value, limits.waterMin)}°C, needs ${limits.waterMin}`;
    case 'no-wind-data': return 'no wind data';
    case 'no-sea-data': return 'no sea data';
    case 'no-swell-data': return 'no swell data';
    case 'no-period-data': return 'no wave period data';
    case 'no-water-data': return 'no water temperature data';
  }
}

/**
 * One more decimal when rounding would print the limit itself. "Wind 10 kt,
 * limit 10" reads as a mistake when the hour was rejected at 10.3.
 */
function roomy(value: number, limit: number | undefined, digits = 0) {
  const text = value.toFixed(digits);
  return limit !== undefined && Number(text) === Number(limit.toFixed(digits)) ? value.toFixed(digits + 1) : text;
}

/**
 * The rule that costs a run of hours the most, with its worst reading.
 *
 * Null when any hour fits. Hours of darkness are left out of the count whenever
 * the day also has light: in December there are fourteen of them, so counting
 * them made "dark" the answer for every single day and hid the wind or the sea
 * that was really to blame.
 */
export function bindingFailure(hours: Conditions[], limits: Limits): Failure | null {
  const each = hours.map(at => failures(at, limits));
  if (!each.length || each.some(list => list.length === 0)) return null;
  const lit = each.filter(list => list[0].key !== 'dark');
  const counted = lit.length ? lit : each;

  const tally = new Map<FailureKey, { count: number; value: number | null }>();
  for (const list of counted) {
    for (const { key, value } of list) {
      const seen = tally.get(key);
      // The worst of a "too little" rule is its lowest reading, not its highest.
      const low = key === 'calm' || key === 'flat' || key === 'no-swell' || key === 'short-swell' || key === 'short-period' || key === 'cold';
      const worst = seen?.value === undefined || seen.value === null || value === null
        ? value
        : low ? Math.min(seen.value, value) : Math.max(seen.value, value);
      tally.set(key, { count: (seen?.count ?? 0) + 1, value: worst });
    }
  }
  let top: { key: FailureKey; count: number; value: number | null } | null = null;
  for (const [key, seen] of tally) {
    if (!top || seen.count > top.count) top = { key, ...seen };
  }
  return top ? { key: top.key, value: top.value } : null;
}
