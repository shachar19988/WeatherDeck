import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import { Icon } from './icons';
import type { IconName } from './icons';
import { bindingFailure, explain, failures, isMissing, suitsLimits, unchecked } from './rules';
import type { Conditions, Limits } from './rules';
import { Scene, WindDial } from './scene';
import { isOffshore, SHORE_SECTORS } from './shore';
import type { ShoreMask } from './shore';

type Location = { name: string; country: string; latitude: number; longitude: number };
type Series = (number | null)[];
type Hourly = { time: string[] } & Record<string, Series | string[]>;
type Forecast = { hourly: Hourly; hourly_units?: Record<string, string>; utc_offset_seconds?: number };
type ModelKey = 'ECMWF' | 'GFS' | 'ICON' | 'AIFS' | 'UKMO' | 'GEM';
type ActiveModel = ModelKey | 'MEAN';
type ViewKey = 'Forecast' | 'Plans' | 'Map' | 'Saved';
type DataSource = 'live' | 'cache' | 'none';
type CachePayload = { forecasts: Partial<Record<ModelKey, Forecast>>; marine: Forecast | null; extended: Forecast | null; savedAt: number };

/**
 * Six models, chosen by measurement rather than by reputation.
 *
 * KNMI, DMI and MET Norway were tried and dropped: for this coast their series
 * come back byte-identical to ECMWF, because their high-resolution domains stop
 * well short of the eastern Mediterranean and they serve IFS instead. Adding
 * them would have weighted ECMWF three times over inside a mean that claimed
 * seven independent members.
 *
 * UKMO and GEM do differ here — 1.9 and 1.4 knots of mean absolute difference
 * from ECMWF respectively — so they add real spread. Both run shorter than the
 * others, which the table already handles by deciding coverage on the values.
 */
const MODEL_IDS: Record<ModelKey, string> = {
  ECMWF: 'ecmwf_ifs', GFS: 'gfs_seamless', ICON: 'icon_global',
  AIFS: 'ecmwf_aifs025_single', UKMO: 'ukmo_seamless', GEM: 'gem_seamless',
};
const MODEL_KEYS = Object.keys(MODEL_IDS) as ModelKey[];
const MODEL_META: Record<ModelKey, { provider: string; resolution: string }> = {
  ECMWF: { provider: 'European Centre', resolution: '9 km' },
  GFS: { provider: 'NOAA', resolution: '11–25 km' },
  ICON: { provider: 'DWD', resolution: '11 km' },
  AIFS: { provider: 'ECMWF AI', resolution: '25 km' },
  UKMO: { provider: 'UK Met Office', resolution: '10 km' },
  GEM: { provider: 'Env. Canada', resolution: '15 km' },
};
const DEFAULT_LOCATION: Location = { name: 'Haifa', country: 'Israel', latitude: 32.794, longitude: 34.9896 };
const WEATHER_VARS = 'temperature_2m,relative_humidity_2m,precipitation_probability,precipitation,cloud_cover,pressure_msl,wind_speed_10m,wind_direction_10m,wind_gusts_10m,cape,is_day';
const LONG_RANGE_VARS = 'temperature_2m,temperature_2m_spread,relative_humidity_2m,precipitation,cloud_cover,pressure_msl,wind_speed_10m,wind_speed_10m_spread,wind_direction_10m,wind_gusts_10m';
const MARINE_VARS = 'wave_height,wave_direction,wave_period,sea_surface_temperature,swell_wave_height,swell_wave_direction,swell_wave_period,wind_wave_height,wind_wave_period,ocean_current_velocity,ocean_current_direction,sea_level_height_msl';

const SPREAD_SUFFIX = '__spread';
const COUNT_SUFFIX = '__models';
const CONSENSUS_KEYS = ['temperature_2m', 'relative_humidity_2m', 'precipitation_probability', 'precipitation', 'cloud_cover', 'pressure_msl', 'wind_speed_10m', 'wind_direction_10m', 'wind_gusts_10m', 'cape'];
// Bearings cannot be averaged arithmetically: the mean of 350 and 10 is 180,
// which points the opposite way. They are averaged as unit vectors instead.
const CIRCULAR_KEYS = new Set(['wind_direction_10m']);

/*
 * A disagreement warning that fires every day is wallpaper, so these are set
 * from what the models actually do here rather than from a round number.
 * Measured over ten days at Haifa: wave spread ran a median of 0.12 m and a
 * 90th percentile of 0.22, wind spread a median of 3.7 kt and a 90th of 5.6.
 * These sit just above that, so a split reads as unusual — which is the only
 * thing that makes it worth reading.
 */
const SPLIT_WAVE_M = 0.25;
const SPLIT_WIND_KT = 6;
const WIND_AGREEMENT_KEYS = ['wind_speed_10m' + SPREAD_SUFFIX, 'wind_speed_10m' + COUNT_SUFFIX];

const OFFSHORE_KEY = 'offshore';
const SHORE_PREFIX = 'weatherdeck:shore:';
const SHORE_RINGS_KM = [5, 12];
/**
 * Waves do not come from the six weather models in the picker — they come from
 * wave models, and until now from exactly one of them, so the sea was the one
 * quantity in this app that could never be doubted. Asking several the same
 * question is what makes "how sure is this" answerable for the water too.
 *
 * best_match is deliberately absent. Measured at Haifa, Biarritz and Bali it is
 * byte-identical to meteofrance_wave, so keeping both would weight MeteoFrance
 * twice and quietly narrow the spread. ncep_gfswave025 is out for a different
 * reason: at Biarritz it sits 1.2 m from every other model while its own finer
 * sibling agrees with them, which is a grid point in the wrong place rather
 * than a real disagreement.
 *
 * Regional models simply do not answer outside their domain — ewam is missing
 * at Bali, and both it and ncep at Cape Town — and the API drops them without
 * complaint. Each hour therefore carries how many models it is made of.
 */
const WAVE_MODELS = 'ecmwf_wam025,gwam,ewam,ncep_gfswave016,meteofrance_wave';
const WAVE_ENSEMBLE_KEYS = ['wave_height', 'swell_wave_height', 'swell_wave_period', 'wind_wave_height'];

const MARINE_KEYS = [
  ...MARINE_VARS.split(','),
  ...WAVE_ENSEMBLE_KEYS.flatMap(key => [key + COUNT_SUFFIX, key + SPREAD_SUFFIX]),
];
const MODEL_ROW_PREFIX = 'model:';

/**
 * One severity language, green through yellow to red, shared by every reading
 * that can make a day unusable. Each reading brings its own thresholds; the
 * colours never change.
 *
 * A severity scale rather than a plain magnitude one: on a board or at a helm,
 * 8 kt and 28 kt are not two amounts of the same thing, they are two different
 * days, and green-to-red is the convention that already means that. The row
 * label says which reading it is; the colour says how much it matters, and it
 * means the same thing wherever it appears.
 *
 * Every band's ink was checked against its own fill rather than picked by eye —
 * worst case 5.45:1, which matters on a phone in direct sun as much as anywhere.
 * Each cell prints its number too, so colour is never the only channel.
 */
const SEVERITY = [
  { fill: '#0f6f55', ink: '#ffffff' },
  { fill: '#3d9a4c', ink: '#06140c' },
  { fill: '#a3bf36', ink: '#12140a' },
  { fill: '#f2c53d', ink: '#171204' },
  { fill: '#f2953a', ink: '#1a0e03' },
  { fill: '#e8623a', ink: '#1a0703' },
  { fill: '#bf2540', ink: '#ffffff' },
];
function banded(limits: number[]) {
  return limits.map((limit, index) => ({ limit, ...SEVERITY[index] }));
}
// Green to 10 kt, deepest red from 25 up.
/**
 * How far out the day is, which is a different thing from how rough it is. This
 * used to be a card of its own above the graph; it now tints the day chips and
 * the table's eyebrow instead, because a reliability hint that costs a block of
 * screen is being charged more than it is worth.
 */
function confidenceAt(dayIndex: number) {
  return dayIndex < 5
    ? { label: 'High confidence', className: 'high', detail: 'Best operational guidance' }
    : dayIndex < 10
      ? { label: 'Medium confidence', className: 'medium', detail: 'Model differences are increasing' }
      : dayIndex < 16
        ? { label: 'Low confidence', className: 'low', detail: 'Use as planning guidance only' }
        : { label: 'Very low confidence', className: 'very-low', detail: 'Experimental long-range trend' };
}

const WIND_SCALE = banded([10, 13, 16, 19, 22, 25, Infinity]);
// Green to half a metre, deepest red from two up.
const WAVE_SCALE = banded([0.5, 0.8, 1.1, 1.4, 1.7, 2, Infinity]);
function windTone(value: number) {
  return WIND_SCALE.find(band => value < band.limit) ?? WIND_SCALE[WIND_SCALE.length - 1];
}

/**
 * Temperature reads cool to warm, as a tint rather than a fill. It used to be
 * painted as loudly as the wind, so on a mild day the brightest thing in the
 * table was a yellow band saying the water was 21°. Full colour is now kept for
 * the readings that can end a session.
 */
const TEMP_SCALE = [
  { limit: 8, tint: '#4f9be0' },
  { limit: 14, tint: '#4fb3d6' },
  { limit: 19, tint: '#58c2ab' },
  { limit: 24, tint: '#c9bd5a' },
  { limit: 29, tint: '#eda646' },
  { limit: 34, tint: '#f07f45' },
  { limit: Infinity, tint: '#ea5a52' },
];
function tempTone(value: number) {
  return TEMP_SCALE.find(band => value < band.limit) ?? TEMP_SCALE[TEMP_SCALE.length - 1];
}

/**
 * A skipper thinks in force, not knots. Upper bounds of each force in knots,
 * from the Beaufort scale as defined for wind at 10 m — which is exactly the
 * height Open-Meteo reports.
 */
const BEAUFORT_LIMITS = [1, 4, 7, 11, 17, 22, 28, 34, 41, 48, 56, 64];
const BEAUFORT_NAMES = ['calm', 'light air', 'light breeze', 'gentle breeze', 'moderate breeze',
  'fresh breeze', 'strong breeze', 'near gale', 'gale', 'strong gale', 'storm', 'violent storm', 'hurricane'];
function beaufort(knots: number | null) {
  if (knots === null) return null;
  const force = BEAUFORT_LIMITS.findIndex(limit => knots < limit);
  const index = force < 0 ? BEAUFORT_LIMITS.length : force;
  return { force: index, name: BEAUFORT_NAMES[index] };
}

function waveTone(value: number) {
  return WAVE_SCALE.find(band => value < band.limit) ?? WAVE_SCALE[WAVE_SCALE.length - 1];
}

/**
 * Averaged in plain sRGB. Adjacent ramp steps are close enough that a
 * perceptual blend would not look different, and this runs per cell.
 */
function mixHex(a: string, b: string) {
  const channel = (hex: string, at: number) => parseInt(hex.slice(at, at + 2), 16);
  const pair = (at: number) => Math.round((channel(a, at) + channel(b, at)) / 2).toString(16).padStart(2, '0');
  return `#${pair(1)}${pair(3)}${pair(5)}`;
}

const CACHE_PREFIX = 'weatherdeck:cache:';
const FAVORITES_KEY = 'weatherdeck:favorites';
const WIND_ALERT_KEY = 'weatherdeck:wind-alert';
// Read by the Android wrapper so the home-screen widget follows the same place.
const LOCATION_KEY = 'weatherdeck:location';
const MODEL_KEY = 'weatherdeck:model';
// Which models the planned sessions are judged by, spelled the way the API
// spells them. Read by Android so a notification and the planner agree.
const WATCH_KEY = 'weatherdeck:watch';
const REFRESH_MS = 30 * 60 * 1000;
// Open-Meteo's free tier is rate limited and every load costs six requests, so
// incidental refreshes (window focus) are throttled to this interval.
const MIN_REFRESH_MS = 5 * 60 * 1000;
const STALE_AFTER_MS = 6 * 60 * 60 * 1000;
const NO_RESULTS: Location[] = [];

/* ---------- reading forecast values ---------- */

// Open-Meteo pads every series to the requested length and fills the hours a
// model does not actually cover with null, so a present key proves nothing.
function reading(data: Forecast | null | undefined, key: string, index: number): number | null {
  const raw = (data?.hourly?.[key] as Series | undefined)?.[index];
  return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
}
function hasSeries(data: Forecast | null | undefined, key: string) {
  const series = data?.hourly?.[key] as Series | undefined;
  return Array.isArray(series) && series.some(value => typeof value === 'number' && Number.isFinite(value));
}
function indexesForDate(data: Forecast | null, date?: string) {
  if (!date) return [];
  return (data?.hourly?.time || []).map((time, index) => (time.startsWith(date) ? index : -1)).filter(index => index >= 0);
}
function coversDate(data: Forecast | null, date: string | undefined, key = 'temperature_2m') {
  if (!date || !data) return false;
  return indexesForDate(data, date).some(index => reading(data, key, index) !== null);
}
function maximumReading(data: Forecast | null, key: string, indexes: number[]) {
  let bestValue = Number.NEGATIVE_INFINITY;
  let bestIndex = -1;
  for (const index of indexes) {
    const value = reading(data, key, index);
    if (value !== null && value > bestValue) { bestValue = value; bestIndex = index; }
  }
  return bestIndex >= 0 ? { value: bestValue, index: bestIndex } : null;
}
function hasVisibleData(data: Forecast | null, key: string, indexes: number[]) {
  return indexes.some(index => reading(data, key, index) !== null);
}
// Sources run on their own, sometimes shorter, time axes. Rather than extra
// screens, their series are remapped onto the displayed axis by timestamp so one
// table can carry the whole forecast for a day.
function withSeries(base: Forecast | null, source: Forecast | null | undefined, keys: string[], prefix = ''): Forecast | null {
  if (!base) return null;
  if (!source?.hourly?.time?.length) return base;
  const positions = new Map<string, number>();
  source.hourly.time.forEach((time, index) => positions.set(time, index));
  const hourly: Record<string, Series | string[]> = { ...base.hourly };
  for (const key of keys) {
    hourly[prefix + key] = base.hourly.time.map(time => {
      const index = positions.get(time);
      return index === undefined ? null : reading(source, key, index);
    });
  }
  return { ...base, hourly: hourly as Hourly };
}
/**
 * Joins the operational model to the ensemble into one series covering the whole
 * range: the operational value wherever it exists, the ensemble beyond it.
 *
 * The table used to be built one day at a time, which let each day pick its own
 * source. A table that scrolls straight through three weeks cannot do that, so
 * the choice moves here, hour by hour, and stays the rule the app already
 * follows — operational while it publishes, ensemble after.
 */
function stitch(primary: Forecast | null, fallback: Forecast | null): Forecast | null {
  if (!fallback?.hourly?.time?.length) return primary;
  if (!primary?.hourly?.time?.length) return fallback;
  const axis = primary.hourly.time.length >= fallback.hourly.time.length ? primary : fallback;
  const other = axis === primary ? fallback : primary;
  const positions = new Map<string, number>();
  other.hourly.time.forEach((time, index) => positions.set(time, index));

  const keys = new Set([...Object.keys(primary.hourly), ...Object.keys(fallback.hourly)]);
  keys.delete('time');
  const hourly: Record<string, Series | string[]> = { time: axis.hourly.time };
  for (const key of keys) {
    hourly[key] = axis.hourly.time.map((time, index) => {
      const at = (source: Forecast) => reading(source, key, source === axis ? index : (positions.get(time) ?? -1));
      return at(primary) ?? at(fallback);
    });
  }
  return { hourly: hourly as Hourly, utc_offset_seconds: axis.utc_offset_seconds };
}

/**
 * The ensemble publishes no is_day, so past the operational range every hour read
 * as unknown — and an unknown that counted as daylight quietly turned every night
 * out there into a paddling window.
 *
 * Daylight is astronomy, not forecast, so the pattern from the last day that does
 * publish it is reused by hour of day. Over the five or six days this fills, the
 * sunrise moves by a few minutes, well below the resolution anything here is
 * decided at.
 */
function carryDaylight(base: Forecast | null): Forecast | null {
  if (!base || !hasSeries(base, 'is_day')) return base;
  const pattern = new Map<string, number>();
  base.hourly.time.forEach((time, index) => {
    const value = reading(base, 'is_day', index);
    if (value !== null) pattern.set(time.slice(11, 13), value);
  });
  const hourly: Record<string, Series | string[]> = { ...base.hourly };
  hourly.is_day = base.hourly.time.map((time, index) =>
    reading(base, 'is_day', index) ?? pattern.get(time.slice(11, 13)) ?? null);
  return { ...base, hourly: hourly as Hourly };
}

const MATCH_KEY = 'profile_match';
const PROFILE_KEY = 'weatherdeck:profile';
const SESSIONS_KEY = 'weatherdeck:events';
/**
 * Written by the Android side after it asks for the notification permission.
 * The page cannot read an Android permission itself — no JavaScript interface
 * is installed, deliberately — so this is the one direction that is safe:
 * Java tells the page, the page never calls Java.
 */
const NOTIFY_STATE_KEY = 'weatherdeck:notify';
// The single planned day this replaced. Read once, then left alone.
const LEGACY_PLAN_KEY = 'weatherdeck:plan';
const MIN_WINDOW_HOURS = 2;

/** A value at the precision it is printed at, so badges agree with the numbers. */
function shown(value: number | null, digits: number) {
  return value === null ? null : Number(value.toFixed(digits));
}

/**
 * Lets a sheet be pushed back down with a thumb, which is how every other
 * bottom sheet on the phone behaves — until now the only way out was the small
 * × in the corner, and a drag did nothing at all.
 *
 * The drag is taken from the handle and title only. Starting it anywhere in the
 * body would fight the sheet's own scrolling, and a settings panel that
 * sometimes scrolls and sometimes closes under the same gesture is worse than
 * one that never closes.
 */
function useSheetDrag(onClose: () => void) {
  const from = useRef<number | null>(null);

  // The sheet is found from the event rather than held in a ref: a ref passed
  // in cannot be written through, and one returned would be read during render.
  // The grip always sits inside the sheet, so the event already knows it.
  const sheetOf = (event: React.TouchEvent) =>
    (event.currentTarget as HTMLElement).closest('.sheet') as HTMLElement | null;

  const move = (event: React.TouchEvent) => {
    const node = sheetOf(event);
    if (from.current === null || !node) return;
    const travelled = Math.max(0, event.touches[0].clientY - from.current);
    node.style.transition = 'none';
    node.style.transform = `translateY(${travelled}px)`;
  };

  const end = (event: React.TouchEvent) => {
    const node = sheetOf(event);
    if (from.current === null || !node) return;
    const travelled = Number(/translateY\((\d+(?:\.\d+)?)px\)/.exec(node.style.transform)?.[1] ?? 0);
    from.current = null;
    node.style.transition = '';
    node.style.transform = '';
    // A quarter of the sheet's own height, so a tall panel is not dismissed by
    // the same flick that would barely move a short one.
    if (travelled > node.getBoundingClientRect().height / 4) onClose();
  };

  return {
    onTouchStart: (event: React.TouchEvent) => { from.current = event.touches[0].clientY; },
    onTouchMove: move,
    onTouchEnd: end,
    onTouchCancel: end,
  };
}

/** Drops the clauses whose reading is missing rather than printing "sea — m". */
function clauses(...parts: (string | null)[]) {
  return parts.filter((part): part is string => part !== null).join(' · ');
}

type Spell = { start: number; end: number; hours: number; wind: number | null; wave: number | null;
  period: number | null; water: number | null; swell: number | null; swellPeriod: number | null;
  /** The rule that stops it carrying on, or null when it runs off the end of the forecast. */
  ends: string | null };
type Profile = {
  key: string;
  label: string;
  hint: string;
  limits: Limits;
  /** What makes this window worth taking, in the terms the sport is judged in. */
  why: (spell: Spell) => string;
  /**
   * The reading that decides which window is the pick. Rounded to the precision
   * it is displayed at, so the badge can never claim one sea is flatter than
   * another while both print 0.4 m.
   */
  pick: { of: (spell: Spell) => number | null; best: 'low' | 'high'; label: string };
};

/**
 * The same forecast answers a different question for each thing you might do
 * with it: 12 kt is a good afternoon on a yacht and the end of a paddle. Each
 * profile shows its own thresholds on its chip, because they are guesses about
 * someone else's sport and they should be easy to disagree with.
 *
 * The flat-water ceiling is 0.6 m rather than the 0.4 m first tried: measured
 * against ten days of this coast, the sea never once dropped below 0.38 m and
 * 0.4 m qualified nine daylight hours out of a hundred and thirty. A profile
 * that can never light up is no more use than one that never goes out.
 *
 * Offshore wind rules out both board profiles regardless of everything else —
 * it is the condition that takes a paddler out faster than they can come back —
 * and both want daylight. A yacht is not bound by either.
 */
const LIMITS_KEY = 'weatherdeck:limits';
type LimitOverrides = Record<string, Partial<Limits>>;

/**
 * Which numbers may be tuned, and what to call them.
 *
 * Only the ones already present in an activity's defaults are offered: a
 * profile that never considered water temperature should not gain the idea
 * because a field existed to type into.
 */
// The tunable half. daylight and noOffshore are structural rather than numeric
// — whether a session needs light is not a dial — so they stay out.
type NumericLimit = Exclude<keyof Limits, 'daylight' | 'noOffshore'>;
const LIMIT_FIELDS: { key: NumericLimit; label: string; unit: string; step: number }[] = [
  { key: 'windMin', label: 'Least wind', unit: 'kt', step: 1 },
  { key: 'windMax', label: 'Most wind', unit: 'kt', step: 1 },
  { key: 'gustMax', label: 'Most gust', unit: 'kt', step: 1 },
  { key: 'waveMin', label: 'Least sea', unit: 'm', step: 0.1 },
  { key: 'waveMax', label: 'Most sea', unit: 'm', step: 0.1 },
  { key: 'swellMin', label: 'Least swell', unit: 'm', step: 0.1 },
  { key: 'swellMax', label: 'Most swell', unit: 'm', step: 0.1 },
  { key: 'swellPeriodMin', label: 'Least swell period', unit: 's', step: 1 },
  { key: 'windWaveMax', label: 'Most chop', unit: 'm', step: 0.1 },
  { key: 'periodMin', label: 'Least period', unit: 's', step: 1 },
  { key: 'waterMin', label: 'Least water', unit: '°C', step: 1 },
];

function readLimitOverrides(): LimitOverrides {
  const raw = readStorage(LIMITS_KEY);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as LimitOverrides;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch { return {}; }
}

/**
 * The activities as they are actually judged: defaults with the user's own
 * numbers laid over them.
 *
 * Tuning these used to mean editing the source, which made every adjustment a
 * chance for the two halves of the app to disagree about the rules. There is
 * still exactly one definition — it is just one the user can reach.
 */
function profilesWith(overrides: LimitOverrides): Profile[] {
  return PROFILE_DEFAULTS.map(profile => {
    const mine = overrides[profile.key];
    if (!mine) return profile;
    const limits = { ...profile.limits, ...mine };
    return { ...profile, limits, hint: hintFor(limits) || profile.hint };
  });
}

/** Rebuilt from the numbers, so an edited profile never describes itself wrongly. */
function hintFor(limits: Limits) {
  return clauses(
    limits.windMin !== undefined && limits.windMax !== undefined ? `${limits.windMin}-${limits.windMax} kt`
      : limits.windMax !== undefined ? `under ${limits.windMax} kt` : null,
    limits.swellMin !== undefined && limits.swellMax !== undefined ? `swell ${limits.swellMin}-${limits.swellMax} m` : null,
    limits.waveMax !== undefined ? `under ${limits.waveMax} m` : null,
    limits.swellPeriodMin !== undefined ? `${limits.swellPeriodMin} s+` : null,
    limits.waterMin !== undefined ? `${limits.waterMin}°C+` : null,
  );
}

const PROFILE_DEFAULTS: Profile[] = [
  {
    key: 'sup',
    label: 'SUP',
    hint: 'under 10 kt · under 0.6 m',
    limits: { daylight: true, noOffshore: true, windMax: 10, waveMax: 0.6 },
    why: spell => clauses(spell.wind === null ? null : `${spell.wind.toFixed(0)} kt`,
      spell.wave === null ? null : `sea ${spell.wave.toFixed(1)} m`),
    pick: { of: spell => shown(spell.wind, 0), best: 'low', label: 'lightest wind' },
  },
  {
    key: 'sup-surf',
    label: 'SUP surf',
    hint: 'swell 0.6-1.5 m · 6 s+ · little chop',
    /*
     * Judged on the swell alone, with the local wind sea held down separately.
     * The old rule used total height and total period, which cannot distinguish
     * a rideable swell from the same amount of chop.
     *
     * Six seconds, not seven, because this is the Mediterranean: measured over
     * ten days at Haifa the swell period ran a median of 5.1 s and never once
     * passed 7.7. A 7 s gate fired on 11 hours out of 240 — the top few per
     * cent of a short-fetch sea — where 6 s finds 26. Somewhere with real
     * groundswell this would want raising.
     */
    limits: { daylight: true, noOffshore: true, swellMin: 0.6, swellMax: 1.51, swellPeriodMin: 6, windWaveMax: 0.4, windMax: 12 },
    why: spell => clauses(spell.swell === null ? null : `swell ${spell.swell.toFixed(1)} m`,
      spell.swellPeriod === null ? null : `${spell.swellPeriod.toFixed(0)} s`,
      spell.wind === null ? null : `${spell.wind.toFixed(0)} kt`),
    pick: { of: spell => shown(spell.swellPeriod, 0), best: 'high', label: 'cleanest swell' },
  },
  {
    key: 'sail',
    label: 'Sailing',
    hint: 'under 0.7 m · 6-14 kt',
    /*
     * The sea comes first here and the wind second: this is a day out with
     * friends, some of whom have never sailed, and above about 0.7 m the boat
     * stops being fun for them long before it stops being safe. So the window is
     * picked on the flattest sea, not the best breeze.
     *
     * The ideal breeze is 8-12, but the band is 6-14 because on this coast the
     * two wishes fight each other: measured over ten days, the hours with a sea
     * under 0.7 m had a median wind of 4.4 kt and never once reached 10. Holding
     * out for 8-12 on flat water found three hours in ten days and no run longer
     * than one, so the profile would simply never have fired.
     */
    limits: { waveMax: 0.7, windMin: 6, windMax: 14, gustMax: 24 },
    why: spell => clauses(spell.wave === null ? null : `sea ${spell.wave.toFixed(1)} m`,
      spell.wind === null ? null : `${spell.wind.toFixed(0)} kt`),
    pick: { of: spell => shown(spell.wave, 1), best: 'low', label: 'flattest sea' },
  },
  {
    key: 'dive',
    label: 'Diving',
    hint: 'under 0.5 m · under 12 kt',
    limits: { daylight: true, waveMax: 0.5, windMax: 12 },
    why: spell => clauses(spell.wave === null ? null : `sea ${spell.wave.toFixed(1)} m`,
      spell.wind === null ? null : `${spell.wind.toFixed(0)} kt`),
    pick: { of: spell => shown(spell.wave, 1), best: 'low', label: 'calmest surface' },
  },
  {
    key: 'swim',
    label: 'Swimming',
    hint: 'under 0.5 m · under 15 kt · 22°C+',
    limits: { daylight: true, noOffshore: true, waveMax: 0.5, windMax: 15, waterMin: 22 },
    why: spell => clauses(spell.water === null ? null : `${spell.water.toFixed(0)}°C water`,
      spell.wave === null ? null : `sea ${spell.wave.toFixed(1)} m`),
    pick: { of: spell => shown(spell.water, 0), best: 'high', label: 'warmest water' },
  },
];

function conditionsAt(data: Forecast | null, index: number): Conditions {
  return {
    wind: reading(data, 'wind_speed_10m', index),
    gust: reading(data, 'wind_gusts_10m', index),
    wave: reading(data, 'wave_height', index),
    period: reading(data, 'wave_period', index),
    offshore: reading(data, OFFSHORE_KEY, index) === 1,
    daylight: reading(data, 'is_day', index) === 1,
    water: reading(data, 'sea_surface_temperature', index),
    swell: reading(data, 'swell_wave_height', index),
    swellPeriod: reading(data, 'swell_wave_period', index),
    windWave: reading(data, 'wind_wave_height', index),
  };
}
function withProfile(base: Forecast | null, profile: Profile | null): Forecast | null {
  if (!base || !profile) return base;
  const hourly: Record<string, Series | string[]> = { ...base.hourly };
  hourly[MATCH_KEY] = base.hourly.time.map((_, index) =>
    (suitsLimits(conditionsAt(base, index), profile.limits) ? 1 : null));
  return { ...base, hourly: hourly as Hourly };
}

/**
 * A day marked in advance — a trip already in the diary — and what the forecast
 * has done to it since. The point is not "what is Friday like" but "is Friday
 * still on", which is a different question and only answerable against what it
 * looked like when the plan was made.
 */
type Session = {
  id: string;
  date: string;
  /** "HH:MM" when an hour was named, null for "some time that day". */
  time: string | null;
  profile: string;
  /** Carried so the Android watcher needs no table of its own. */
  label: string;
  limits: Limits;
  setAt: number;
  /** The forecast as it stood when this was written down. */
  hours: number;
  wind: number | null;
  wave: number | null;
  /**
   * Whether any forecast reached this date when it was saved.
   *
   * A day booked months out has nothing to say yet. The watcher uses this to
   * tell "we have never had a forecast for this" from "we have one and it is
   * poor", so it can announce the first forecast when the day finally comes
   * into range instead of quietly starting to track it.
   */
  hadForecast: boolean;
  /**
   * Where it is. Without this a trip planned in Haifa was judged by whatever
   * spot happened to be on screen, and alerted on it too.
   */
  place: Location;
};

/** Open-Meteo timestamps are "2026-09-04T09:00" in the location's own clock. */
function indexAtHour(data: Forecast | null, date: string, time: string | null) {
  if (!time) return null;
  const at = (data?.hourly?.time || []).indexOf(`${date}T${time.slice(0, 2)}:00`);
  return at < 0 ? null : at;
}

/**
 * Re-stamps a saved session with the activity's current thresholds.
 *
 * The interface always judges with the live `PROFILES` entry, while Android
 * judges with the numbers frozen into the session when it was saved. Left
 * alone those drift apart the moment a threshold is tuned — and they have been
 * tuned — so a trip would show one verdict on screen and be alerted on by
 * rules that no longer exist anywhere in the app. `PROFILES` stays the single
 * definition; this is what carries a change out to sessions already written.
 */
function stamped(session: Session, profiles: Profile[]): Session {
  const profile = profiles.find(entry => entry.key === session.profile);
  const known = session.hadForecast ?? true;
  // Sessions saved before they carried a place belonged to the spot in use.
  const place = isLocation(session.place) ? session.place : loadLocation();
  if (!profile) return { ...session, place, hadForecast: known };
  return { ...session, place, label: profile.label, limits: profile.limits, hadForecast: known };
}

/**
 * The calendar date of a timestamp on this device's clock. toISOString() would
 * answer in UTC, which east of Greenwich turns anything saved after midnight
 * into the day before.
 */
function localDateOf(ms: number) {
  const at = new Date(ms);
  return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')}`;
}

function readSessions(profiles: Profile[]): Session[] {
  const raw = readStorage(SESSIONS_KEY);
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Session[];
      if (Array.isArray(parsed)) {
        const live = parsed.filter(entry => entry && typeof entry.date === 'string')
          .map(entry => stamped(entry, profiles));
        // Written back, not just held in memory. Android reads storage, so
        // re-stamping only the copy on screen would leave the notifications —
        // the half that matters when the app is shut — running on the old
        // rules, which is the bug this exists to close.
        const rewritten = JSON.stringify(live);
        if (rewritten !== raw) writeStorage(SESSIONS_KEY, rewritten);
        return live;
      }
    } catch { /* unreadable; fall through to the legacy single plan */ }
  }
  // One planned day used to live under its own key. Carry it across rather
  // than silently dropping a trip somebody had already written down.
  const legacy = readStorage(LEGACY_PLAN_KEY);
  if (!legacy) return [];
  try {
    const old = JSON.parse(legacy) as Partial<Session>;
    if (!old || typeof old.date !== 'string') return [];
    const profile = profiles.find(entry => entry.key === old.profile);
    if (!profile) return [];
    const carried: Session[] = [{
      id: `legacy-${old.date}`,
      date: old.date,
      time: null,
      profile: profile.key,
      label: profile.label,
      limits: profile.limits,
      setAt: old.setAt ?? Date.now(),
      hours: old.hours ?? 0,
      wind: old.wind ?? null,
      wave: old.wave ?? null,
      hadForecast: true,
      place: loadLocation(),
    }];
    // Written out straight away rather than left in memory: the Android watcher
    // reads storage, so a migration that never lands there is a trip that
    // silently stops being watched.
    writeStorage(SESSIONS_KEY, JSON.stringify(carried));
    return carried;
  } catch { return []; }
}

/**
 * How far to trust a stretch of hours, in one of four states.
 *
 * "The models disagree" and "there was nothing to compare" both used to come
 * out as silence, or worse as the same shrug. They call for opposite things:
 * the first says wait and look again, the second says nobody knows yet. So a
 * split needs at least two models that answered, and a lone model is reported
 * as exactly that rather than as agreement.
 */
type Agreement = { state: 'agree' | 'split' | 'single' | 'none'; text: string };
function agreementOver(data: Forecast | null, indexes: number[]): Agreement {
  const most = (key: string) => {
    const values = indexes.map(index => reading(data, key, index)).filter((v): v is number => v !== null);
    return values.length ? Math.max(...values) : null;
  };
  const wind = most('wind_speed_10m' + SPREAD_SUFFIX);
  const wave = most('wave_height' + SPREAD_SUFFIX);
  const windModels = most('wind_speed_10m' + COUNT_SUFFIX) ?? 0;
  const waveModels = most('wave_height' + COUNT_SUFFIX) ?? 0;
  const split = clauses(
    wind !== null && wind >= SPLIT_WIND_KT ? `wind by ${wind.toFixed(0)} kt` : null,
    wave !== null && wave >= SPLIT_WAVE_M ? `sea by ${wave.toFixed(1)} m` : null,
  );
  if (split) return { state: 'split', text: `Models disagree on ${split}` };
  if (windModels >= 2) {
    // The sea is only mentioned when it is the odd one out, and only where
    // there is a sea at all.
    const lone = waveModels === 1 ? ', one for the sea' : '';
    return { state: 'agree', text: `${windModels} models agree${lone}` };
  }
  if (windModels === 1) return { state: 'single', text: 'Only one model reaches this far, nothing to compare it with' };
  return most('wind_speed_10m') === null
    ? { state: 'none', text: 'No model reaches this far yet' }
    : { state: 'single', text: 'Long-range average only, too early to compare models' };
}
const AGREEMENT_ICON: Record<Agreement['state'], IconName> = { agree: 'check', split: 'split', single: 'gap', none: 'gap' };
function AgreementNote({ agreement }: { agreement: Agreement }) {
  return <span className={`agree-note ${agreement.state}`}><Icon name={AGREEMENT_ICON[agreement.state]} size={14} />{agreement.text}</span>;
}

/**
 * Why a window works, as the worst it gets against the number it had to beat.
 *
 * Averages flatter a window: seven easy hours hide the one at the limit. These
 * are the extremes, so "wind up to 9 kt of 10" says how much room is left.
 */
function evidence(data: Forecast | null, spell: Spell, limits: Limits): string[] {
  const hours: Conditions[] = [];
  for (let index = spell.start; index <= spell.end; index += 1) hours.push(conditionsAt(data, index));
  const span = (pick: (at: Conditions) => number | null) => {
    const values = hours.map(pick).filter((v): v is number => v !== null);
    return values.length ? { low: Math.min(...values), high: Math.max(...values) } : null;
  };
  const range = (seen: { low: number; high: number } | null, digits: number, unit: string, min?: number, max?: number, name = '') => {
    if (!seen || (min === undefined && max === undefined)) return null;
    const low = seen.low.toFixed(digits);
    const high = seen.high.toFixed(digits);
    const rule = min !== undefined && max !== undefined ? `${min}\u2013${Number(max.toFixed(1))}` : max !== undefined ? `max ${max}` : `min ${min}`;
    return `${name} ${low === high ? high : `${low}\u2013${high}`} ${unit} (${rule})`;
  };
  const skipped = [...new Set(hours.flatMap(at => unchecked(at, limits)))];
  return [
    range(span(at => at.wind), 0, 'kt', limits.windMin, limits.windMax, 'Wind'),
    range(span(at => at.gust), 0, 'kt', undefined, limits.gustMax, 'Gusts'),
    range(span(at => at.wave), 1, 'm', limits.waveMin, limits.waveMax, 'Sea'),
    range(span(at => at.swell), 1, 'm', limits.swellMin, limits.swellMax, 'Swell'),
    range(span(at => at.swellPeriod), 0, 's', limits.swellPeriodMin, undefined, 'Period'),
    range(span(at => at.windWave), 1, 'm', undefined, limits.windWaveMax, 'Chop'),
    range(span(at => at.water), 0, '°C', limits.waterMin, undefined, 'Water'),
    // Said out loud when the coastline could not be read: silence would pass for safe.
    limits.noOffshore ? (data?.hourly[OFFSHORE_KEY] ? 'No offshore wind' : 'Offshore wind not checked') : null,
    skipped.length ? `${skipped.join(' and ')} not published` : null,
  ].filter((part): part is string => part !== null);
}

/**
 * What a booked session looks like right now.
 *
 * When an hour was named the verdict is about that hour, because "seven good
 * hours on Friday" is no comfort if none of them is the one you are on the
 * water. The day's count stays alongside it as context — it is what tells you
 * whether moving the trip a few hours would rescue it.
 */
function sessionReading(data: Forecast | null, session: { date: string; time: string | null }, profile: Profile) {
  const indexes = indexesForDate(data, session.date);
  const fits = indexes.filter(index => suitsLimits(conditionsAt(data, index), profile.limits));
  const window = fits.length ? fits : indexes;
  const mean = (key: string) => {
    const values = window.map(index => reading(data, key, index)).filter((v): v is number => v !== null);
    return values.length ? values.reduce((sum, v) => sum + v, 0) / values.length : null;
  };
  const at = indexAtHour(data, session.date, session.time);
  return {
    hours: fits.length,
    wind: mean('wind_speed_10m'),
    wave: mean('wave_height'),
    // Null when no hour was named, or when the forecast does not reach it yet.
    suitsHour: at === null ? null : suitsLimits(conditionsAt(data, at), profile.limits),
    windAtHour: at === null ? null : reading(data, 'wind_speed_10m', at),
    waveAtHour: at === null ? null : reading(data, 'wave_height', at),
  };
}

/**
 * The soonest session that has turned for the worse.
 *
 * Only one earns space on the forecast page; the rest live in their own tab. A
 * card per trip on the front page would be exactly the clutter the tab exists
 * to avoid.
 */
function firstTurned(sessions: Session[], data: Forecast | null, profiles: Profile[]) {
  for (const entry of sessions) {
    const chosen = profiles.find(item => item.key === entry.profile);
    if (!chosen) continue;
    const now = sessionReading(data, entry, chosen);
    const state = sessionState(entry, now);
    if (state === 'off' || state === 'worse') return { entry, now, state };
  }
  return null;
}

/**
 * Which limit is actually doing the rejecting, and how far off it is.
 *
 * A day with no window is otherwise just blank, which tells you nothing and
 * quietly makes the thresholds unfalsifiable — you cannot judge whether a rule
 * is right for you if you never see it bite. Naming the binding constraint
 * turns an empty day into a reason, and "wind to 18 kt" is also what tells you
 * the rule is working rather than broken.
 *
 * The constraint reported is the one that fails most often across the day, not
 * the first: an hour can fail several at once, and the one you keep hitting is
 * the one worth knowing.
 */
function bindingReason(data: Forecast | null, date: string, profile: Profile) {
  const failure = dayFailure(data, date, profile);
  return failure ? explain(failure, profile.limits) : null;
}

function dayFailure(data: Forecast | null, date: string, profile: Profile) {
  return bindingFailure(indexesForDate(data, date).map(index => conditionsAt(data, index)), profile.limits);
}

/**
 * The afternoon wind, named and timed.
 *
 * On this coast a westerly fills in most summer afternoons: measured over ten
 * days at Haifa, nine of them rose 4 kt or more between morning and afternoon,
 * arriving anywhere between 10:00 and 12:00. That the wind builds is not the
 * news — the hour is. It is the difference between a flat-water paddle and
 * carrying the board back up the beach.
 *
 * It is only called a sea breeze when the wind is actually coming off the
 * water, which the coastline probe already knows. A land wind that strengthens
 * in the afternoon is a different animal and gets a plainer name.
 */
const BREEZE_RISE_KT = 4;
function breezeOn(data: Forecast | null, date: string, shore: ShoreMask | null) {
  const indexes = indexesForDate(data, date);
  if (!indexes.length) return null;
  const hourAt = (index: number) => Number((data?.hourly?.time?.[index] || '').slice(11, 13));
  const windIn = (from: number, to: number) => {
    const values = indexes
      .filter(index => hourAt(index) >= from && hourAt(index) <= to)
      .map(index => reading(data, 'wind_speed_10m', index))
      .filter((value): value is number => value !== null);
    return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
  };

  const morning = windIn(6, 10);
  const afternoon = windIn(13, 18);
  if (morning === null || afternoon === null) return null;
  const rise = afternoon - morning;
  if (rise < BREEZE_RISE_KT) return null;

  // Halfway up the rise: the point it has clearly arrived rather than the
  // first flicker, which moves around with every model tweak.
  const gate = morning + rise / 2;
  const onset = indexes.find(index => {
    const hour = hourAt(index);
    const wind = reading(data, 'wind_speed_10m', index);
    return hour >= 10 && hour <= 18 && wind !== null && wind >= gate;
  });
  if (onset === undefined) return null;

  const afternoonHours = indexes.filter(index => hourAt(index) >= 13 && hourAt(index) <= 18);
  /*
   * Asked of the coastline mask directly rather than read off OFFSHORE_KEY.
   * That series encodes offshore as 1 and everything else as null, so an
   * onshore hour and an hour with no answer look identical — which is exactly
   * the case here, since a sea breeze has no offshore hours at all.
   */
  const bearings = afternoonHours
    .map(index => reading(data, 'wind_direction_10m', index))
    .filter((value): value is number => value !== null);
  const offshoreHours = shore ? bearings.filter(bearing => isOffshore(shore, bearing)).length : 0;
  const known = Boolean(shore?.water) && bearings.length > 0;
  const peak = Math.max(...afternoonHours
    .map(index => reading(data, 'wind_speed_10m', index))
    .filter((value): value is number => value !== null), 0);

  return {
    at: formatHour(data?.hourly?.time?.[onset]),
    peak,
    seaBreeze: known && offshoreHours * 2 < bearings.length,
  };
}

/**
 * Why one particular hour fails, in the same words a whole day uses.
 *
 * A session pinned to an hour that says only "no longer suits" invites the
 * reading that the app has it wrong — especially when the day chip above shows
 * a wind the hour does not have. Naming the constraint settles it either way.
 */
function hourFailure(data: Forecast | null, date: string, time: string, limits: Limits) {
  const at = indexAtHour(data, date, time);
  if (at === null) return null;
  return failures(conditionsAt(data, at), limits)[0] ?? null;
}

/** off | worse | better | holding, from the day count and the named hour. */
function sessionState(session: Session, now: ReturnType<typeof sessionReading>) {
  if (now.suitsHour === false || now.hours === 0) return 'off';
  const drop = session.hours - now.hours;
  return drop >= 2 ? 'worse' : drop <= -2 ? 'better' : 'holding';
}

const STATE_WORDS: Record<string, string> = {
  off: 'No longer suits', worse: 'Getting worse', better: 'Improving', holding: 'Still on',
};

/**
 * The verdict in words.
 *
 * A named hour that fails while the day around it is fine used to read "No
 * longer suits · 7 h that day", which is a flat contradiction unless you
 * already know the hour is the subject. It is also the most useful case there
 * is — the trip is not off, it wants moving — so it says which of the two it
 * means, and the hours become somewhere to move to rather than a rebuttal.
 */
function stateHeadline(session: Session, now: ReturnType<typeof sessionReading>, state: string) {
  if (state === 'off' && now.suitsHour === false && now.hours > 0 && session.time) {
    return { lead: `Not at ${session.time}`, aside: `${now.hours} h elsewhere that day` };
  }
  return {
    lead: STATE_WORDS[state],
    aside: now.hours > 0 ? `${now.hours} h that day` : null,
  };
}

/** One session, in the handful of phrases both the card and the diary print. */
function describeSession(data: Forecast | null, session: Session, now: ReturnType<typeof sessionReading>, state: string, profiles: Profile[]) {
  const profile = profiles.find(entry => entry.key === session.profile);
  const day = dayLabel(session.date);
  const failure = state !== 'off' || !profile ? null
    : session.time
      ? hourFailure(data, session.date, session.time, profile.limits)
      : dayFailure(data, session.date, profile);
  // A gap in the forecast is not bad weather, so it does not get to say the trip is off.
  const unsure = isMissing(failure);
  const { lead, aside } = unsure ? { lead: 'Can’t be checked', aside: null } : stateHeadline(session, now, state);
  const wave = session.time ? now.waveAtHour : now.wave;
  const wind = session.time ? now.windAtHour : now.wind;
  return {
    head: `${session.label} · ${day.dow} ${day.date}${session.time ? ` · ${session.time}` : ''}`,
    lead,
    aside,
    readings: clauses(
      wind === null ? null : `wind ${wind.toFixed(0)} kt`,
      wave === null ? null : `sea ${wave.toFixed(1)} m`,
    ),
    // The named hour's own reason first: when the day around it is fine, the
    // day-level answer would be blank and the card would look simply wrong.
    why: failure && profile ? explain(failure, profile.limits) : null,
    tone: unsure ? 'unsure' : state,
  };
}

function meanOver(data: Forecast | null, key: string, from: number, to: number) {
  const values: number[] = [];
  for (let index = from; index <= to; index += 1) {
    const value = reading(data, key, index);
    if (value !== null) values.push(value);
  }
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function endsBecause(data: Forecast | null, index: number, limits: Limits) {
  if (index >= (data?.hourly?.time?.length ?? 0)) return null;
  const [first] = failures(conditionsAt(data, index), limits);
  return first ? explain(first, limits) : null;
}

/**
 * Unbroken runs of suitable hours from now on, longest first — the question
 * actually being asked is not "is 14:00 any good" but "when can I go", and the
 * answer is more useful with an alternative attached. Ties go to the earlier
 * run, because a window today beats the same window on Thursday.
 */
function bestWindows(data: Forecast | null, from: number, count: number, limits: Limits): Spell[] {
  const times = data?.hourly?.time || [];
  const runs: Spell[] = [];
  let runStart = -1;
  for (let index = from; index <= times.length; index += 1) {
    const suitable = index < times.length && reading(data, MATCH_KEY, index) === 1;
    if (suitable && runStart < 0) runStart = index;
    if (!suitable && runStart >= 0) {
      const end = index - 1;
      const hours = index - runStart;
      if (hours >= MIN_WINDOW_HOURS) {
        runs.push({
          start: runStart,
          end,
          hours,
          wind: meanOver(data, 'wind_speed_10m', runStart, end),
          wave: meanOver(data, 'wave_height', runStart, end),
          period: meanOver(data, 'wave_period', runStart, end),
          water: meanOver(data, 'sea_surface_temperature', runStart, end),
          swell: meanOver(data, 'swell_wave_height', runStart, end),
          swellPeriod: meanOver(data, 'swell_wave_period', runStart, end),
          ends: endsBecause(data, index, limits),
        });
      }
      runStart = -1;
    }
  }
  return runs.sort((a, b) => (b.hours - a.hours) || (a.start - b.start)).slice(0, count);
}

// One wind row per model, in place of a separate comparison screen.
function withModelWinds(base: Forecast | null, forecasts: Partial<Record<ModelKey, Forecast>>) {
  return MODEL_KEYS.reduce<Forecast | null>(
    (carrier, key) => withSeries(carrier, forecasts[key], ['wind_speed_10m'], `${MODEL_ROW_PREFIX}${key}:`),
    base,
  );
}
/* ---------- time ---------- */

// timezone=auto returns naive local timestamps for the *forecast location*, so
// they must be compared against that location's clock, not the device's.
function toUtcMs(time: string) { return Date.parse(`${time}Z`); }
function nowIndexFor(data: Forecast | null) {
  const times = data?.hourly?.time || [];
  if (!times.length) return 0;
  const target = Date.now() + (data?.utc_offset_seconds ?? 0) * 1000;
  const index = times.findIndex(time => toUtcMs(time) >= target);
  return index < 0 ? times.length - 1 : index;
}
/**
 * Where the sun is between rising and setting, read from the published daylight
 * flags. After dark the same track carries the moon.
 */
function sunTrack(data: Forecast | null, index: number): { phase: 'day' | 'dusk' | 'night'; at: number | null } {
  const lit = reading(data, 'is_day', index);
  if (lit === null) return { phase: 'day', at: null };
  const count = data?.hourly?.time?.length ?? 0;
  let from = index;
  let to = index;
  while (from > 0 && reading(data, 'is_day', from - 1) === lit) from -= 1;
  while (to < count - 1 && reading(data, 'is_day', to + 1) === lit) to += 1;
  const at = to > from ? (index - from) / (to - from) : 0.5;
  // The series starts at midnight, so tonight's small hours have no true start.
  if (lit === 0) return { phase: 'night', at: from === 0 ? 0.5 + at / 2 : at };
  return { phase: at < 0.08 || at > 0.92 ? 'dusk' : 'day', at };
}
function localDateAt(data: Forecast | null) {
  return new Date(Date.now() + (data?.utc_offset_seconds ?? 0) * 1000).toISOString().slice(0, 10);
}
/** A reading at 16:00 covers the hour that follows it, so a window ending there closes at 17:00. */
function closingHour(iso?: string) {
  if (!iso) return '--:--';
  return `${String(Number(iso.slice(11, 13)) + 1).padStart(2, '0')}:00`;
}
function formatHour(iso?: string) { return iso?.slice(11, 16) || '--:--'; }
function clockLabel(ms: number) { return new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }); }
// Date-only ISO strings parse as UTC midnight, which renders as the previous day
// for anyone west of Greenwich — build the date in local time instead.
function dayLabel(iso: string) {
  const [year, month, day] = iso.split('-').map(Number);
  const date = new Date(year, (month || 1) - 1, day || 1);
  return {
    dow: date.toLocaleDateString('en-US', { weekday: 'short' }),
    date: date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
  };
}

/* ---------- formatting ---------- */

function fixed(value: number | null, digits: number) { return value === null ? '—' : value.toFixed(digits); }
function rounded(value: number | null) { return value === null ? '—' : String(Math.round(value)); }
function cardinal(deg: number | null) {
  if (deg === null) return '—';
  const labels = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  return labels[Math.round((((deg % 360) + 360) % 360) / 45) % 8];
}
/** The day in one picture, from its mean cloud and total rain. */
function skyIcon(cloud: number | null, rain: number | null): { icon: IconName; label: string } {
  if (rain !== null && rain >= 0.5) return { icon: 'rainy', label: 'rain' };
  if (cloud === null) return { icon: 'gap', label: 'sky not published' };
  if (cloud > 70) return { icon: 'cloudy', label: 'overcast' };
  if (cloud > 30) return { icon: 'partly', label: 'partly cloudy' };
  return { icon: 'sunny', label: 'clear' };
}
function weatherLabel(cloud: number | null, rain: number | null) {
  if (cloud === null && rain === null) return 'No current reading';
  if (rain !== null && rain > 2) return 'Rain';
  if (rain !== null && rain > 0) return 'Light rain';
  if (cloud === null) return 'Conditions unavailable';
  if (cloud > 75) return 'Overcast';
  if (cloud > 35) return 'Partly cloudy';
  return 'Clear';
}

/* ---------- storage (never allowed to break a render) ---------- */

function readStorage(key: string) { try { return localStorage.getItem(key); } catch { return null; } }
function writeStorage(key: string, value: string) { try { localStorage.setItem(key, value); return true; } catch { return false; } }
function storageKeys() {
  const keys: string[] = [];
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      if (key) keys.push(key);
    }
  } catch { /* storage unavailable */ }
  return keys;
}
function locationId(location: Location) { return `${location.latitude.toFixed(4)}|${location.longitude.toFixed(4)}`; }
function cacheKey(location: Location) { return `${CACHE_PREFIX}${location.latitude.toFixed(2)},${location.longitude.toFixed(2)}`; }

// A payload is hundreds of kilobytes, so quota errors are expected. Caching is
// best effort and must stay silent: the fresh data is already on screen.
function writeCache(location: Location, payload: CachePayload) {
  const key = cacheKey(location);
  const json = JSON.stringify(payload);
  if (writeStorage(key, json)) return;
  storageKeys()
    .filter(other => other.startsWith(CACHE_PREFIX) && other !== key)
    .forEach(other => { try { localStorage.removeItem(other); } catch { /* storage unavailable */ } });
  writeStorage(key, json);
}
function readCache(location: Location): CachePayload | null {
  const raw = readStorage(cacheKey(location));
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as CachePayload | null;
    return parsed && typeof parsed === 'object' && parsed.forecasts ? parsed : null;
  } catch { return null; }
}
function isLocation(value: unknown): value is Location {
  const location = value as Location | null;
  return !!location && typeof location.name === 'string' && typeof location.country === 'string'
    && Number.isFinite(location.latitude) && Number.isFinite(location.longitude);
}
function loadFavorites(): Location[] {
  const raw = readStorage(FAVORITES_KEY);
  if (!raw) return [DEFAULT_LOCATION];
  try {
    const parsed: unknown = JSON.parse(raw);
    const clean = Array.isArray(parsed) ? parsed.filter(isLocation) : [];
    return clean.length ? clean : [DEFAULT_LOCATION];
  } catch { return [DEFAULT_LOCATION]; }
}
/** The spot last looked at. The app used to open on Haifa every time, and moved the widget there too. */
function loadLocation(): Location {
  try {
    const parsed: unknown = JSON.parse(readStorage(LOCATION_KEY) || 'null');
    return isLocation(parsed) ? parsed : DEFAULT_LOCATION;
  } catch { return DEFAULT_LOCATION; }
}
function loadModel(): ActiveModel {
  const saved = readStorage(MODEL_KEY);
  return saved === 'MEAN' || MODEL_KEYS.includes(saved as ModelKey) ? saved as ActiveModel : 'ECMWF';
}
function samePlace(a: Location, b: Location) { return cacheKey(a) === cacheKey(b); }
function loadWindAlert() {
  const value = Number(readStorage(WIND_ALERT_KEY));
  return Number.isFinite(value) && value >= 5 && value <= 40 ? value : 15;
}

// Three-hourly slots covering one day, starting at the current hour when that
// day is today at the forecast location.
function daySlots(data: Forecast | null, date: string | undefined, nowIndex: number) {
  if (!date) return [];
  const all = indexesForDate(data, date);
  const fromNow = date === localDateAt(data) ? all.filter(index => index >= nowIndex) : all;
  const usable = fromNow.length ? fromNow : all;
  return usable.filter((_, i) => i % 3 === 0).slice(0, 8);
}

/**
 * Averages the operational models onto a single time axis, hour by hour.
 *
 * Only the models that actually publish a value at a given hour contribute, so
 * the mean silently narrows as the shorter-range models drop out. That would be
 * misleading on its own, so every variable also carries how many models went
 * into it and how far apart they were: a "mean" of one model is not a
 * consensus, and the table says so.
 */
function buildConsensus(forecasts: Partial<Record<ModelKey, Forecast>>) {
  const members = MODEL_KEYS
    .map(key => forecasts[key])
    .filter((forecast): forecast is Forecast => Boolean(forecast?.hourly?.time?.length));
  if (members.length < 2) return null;

  const axis = members.reduce((longest, forecast) => (forecast.hourly.time.length > longest.hourly.time.length ? forecast : longest), members[0]);
  const times = axis.hourly.time;
  // Aligned by timestamp rather than by position: the models agree on their
  // axis today, but nothing in the API guarantees they always will.
  const lookups = members.map(member => {
    const positions = new Map<string, number>();
    member.hourly.time.forEach((time, index) => positions.set(time, index));
    return { member, positions };
  });

  const hourly: Record<string, Series | string[]> = { time: times };
  for (const key of CONSENSUS_KEYS) {
    const mean: Series = [];
    const count: Series = [];
    const spread: Series = [];
    const circular = CIRCULAR_KEYS.has(key);
    for (const time of times) {
      const values: number[] = [];
      for (const entry of lookups) {
        const index = entry.positions.get(time);
        if (index === undefined) continue;
        const value = reading(entry.member, key, index);
        if (value !== null) values.push(value);
      }
      if (!values.length) { mean.push(null); count.push(null); spread.push(null); continue; }
      count.push(values.length);
      if (circular) {
        const x = values.reduce((sum, value) => sum + Math.cos((value * Math.PI) / 180), 0);
        const y = values.reduce((sum, value) => sum + Math.sin((value * Math.PI) / 180), 0);
        mean.push(x === 0 && y === 0 ? null : (((Math.atan2(y, x) * 180) / Math.PI) + 360) % 360);
        spread.push(null);
      } else {
        mean.push(values.reduce((sum, value) => sum + value, 0) / values.length);
        spread.push(values.length > 1 ? Math.max(...values) - Math.min(...values) : null);
      }
    }
    hourly[key] = mean;
    hourly[key + COUNT_SUFFIX] = count;
    hourly[key + SPREAD_SUFFIX] = spread;
  }
  // Daylight is a fact about the location, not a quantity to average.
  hourly.is_day = axis.hourly.is_day as Series;
  return { hourly: hourly as Hourly, utc_offset_seconds: axis.utc_offset_seconds, members: members.length };
}

/**
 * Replaces the single-source wave series with the mean of the wave models, and
 * records how far apart they were.
 *
 * The direction, water temperature and current stay as they were: those come
 * from one model whatever we do, and pretending otherwise by leaving a stale
 * spread beside them would be worse than having none.
 */
function withWaveConsensus(marine: Forecast | null, ensemble: Forecast | null): Forecast | null {
  const times = marine?.hourly?.time;
  if (!marine || !times?.length || !ensemble?.hourly?.time?.length) return marine;

  const positions = new Map<string, number>();
  ensemble.hourly.time.forEach((time, index) => positions.set(time, index));

  const hourly: Record<string, Series | string[]> = { ...marine.hourly };
  for (const key of WAVE_ENSEMBLE_KEYS) {
    const members = Object.keys(ensemble.hourly).filter(name => name.startsWith(key + '_'));
    if (!members.length) continue;
    const mean: Series = [];
    const count: Series = [];
    const spread: Series = [];
    for (const time of times) {
      const at = positions.get(time);
      const values: number[] = [];
      if (at !== undefined) {
        for (const name of members) {
          const value = reading(ensemble, name, at);
          if (value !== null) values.push(value);
        }
      }
      if (!values.length) { mean.push(null); count.push(null); spread.push(null); continue; }
      mean.push(values.reduce((sum, value) => sum + value, 0) / values.length);
      count.push(values.length);
      spread.push(values.length > 1 ? Math.max(...values) - Math.min(...values) : null);
    }
    hourly[key] = mean;
    hourly[key + COUNT_SUFFIX] = count;
    hourly[key + SPREAD_SUFFIX] = spread;
  }
  return { ...marine, hourly: hourly as Hourly };
}

// Kept out of the component so the memo around it stays a single call the
// React Compiler can preserve.
function findWindAlert(data: Forecast | null, from: number, threshold: number, key: string) {
  const times = data?.hourly?.time || [];
  for (let index = from; index < Math.min(times.length, from + 24); index += 1) {
    const value = reading(data, key, index);
    if (value !== null && value >= threshold) return { index, value, time: times[index] };
  }
  return null;
}

/** Great-circle offset, used to lay a ring of probe points around a spot. */
function destination(latitude: number, longitude: number, bearing: number, km: number) {
  const radius = 6371;
  const angle = (bearing * Math.PI) / 180;
  const lat = (latitude * Math.PI) / 180;
  const lon = (longitude * Math.PI) / 180;
  const distance = km / radius;
  const nextLat = Math.asin(Math.sin(lat) * Math.cos(distance) + Math.cos(lat) * Math.sin(distance) * Math.cos(angle));
  const nextLon = lon + Math.atan2(
    Math.sin(angle) * Math.sin(distance) * Math.cos(lat),
    Math.cos(distance) - Math.sin(lat) * Math.sin(nextLat),
  );
  return [(nextLat * 180) / Math.PI, (nextLon * 180) / Math.PI] as const;
}
function shoreKey(location: Location) {
  return `${SHORE_PREFIX}${location.latitude.toFixed(2)},${location.longitude.toFixed(2)}`;
}

/**
 * Works out which way the open water lies, anywhere in the world, by asking
 * Open-Meteo's elevation endpoint about a ring of points around the spot: sea
 * reads as zero. The marine endpoint is no good for this — it snaps to a coarse
 * grid and answers for inland points near the coast.
 *
 * The result is kept as a 16-sector water mask rather than reduced to a single
 * bearing, because on a bay the water wraps around and one average angle
 * flattens exactly the detail that matters.
 */
async function fetchShore(location: Location, signal: AbortSignal): Promise<ShoreMask | null> {
  const latitudes: number[] = [];
  const longitudes: number[] = [];
  for (const km of SHORE_RINGS_KM) {
    for (let sector = 0; sector < SHORE_SECTORS; sector += 1) {
      const [lat, lon] = destination(location.latitude, location.longitude, (sector * 360) / SHORE_SECTORS, km);
      latitudes.push(lat);
      longitudes.push(lon);
    }
  }
  const json = await fetchJson<{ elevation?: (number | null)[] }>(
    `https://api.open-meteo.com/v1/elevation?latitude=${latitudes.map(v => v.toFixed(5)).join(',')}&longitude=${longitudes.map(v => v.toFixed(5)).join(',')}`,
    signal,
  );
  if (!json?.elevation?.length) return null;
  const sectors = new Array<boolean>(SHORE_SECTORS).fill(false);
  json.elevation.forEach((value, index) => {
    if (typeof value === 'number' && Number.isFinite(value) && value <= 1) sectors[index % SHORE_SECTORS] = true;
  });
  return { sectors, water: sectors.some(Boolean) };
}

function withOffshore(base: Forecast | null, mask: ShoreMask | null): Forecast | null {
  if (!base) return null;
  if (!mask?.water) return base;
  const hourly: Record<string, Series | string[]> = { ...base.hourly };
  hourly[OFFSHORE_KEY] = base.hourly.time.map((_, index) =>
    (isOffshore(mask, reading(base, 'wind_direction_10m', index)) ? 1 : null));
  return { ...base, hourly: hourly as Hourly };
}

async function fetchJson<T>(url: string, signal: AbortSignal): Promise<T | null> {
  try {
    const response = await fetch(url, { signal });
    return response.ok ? (await response.json()) as T : null;
  } catch { return null; }
}

/* ---------- app ---------- */

export default function WeatherApp() {
  const [location, setLocation] = useState<Location>(loadLocation);
  const [activeModel, setActiveModel] = useState<ActiveModel>(loadModel);
  const [activeView, setActiveView] = useState<ViewKey>('Forecast');
  const [forecasts, setForecasts] = useState<Partial<Record<ModelKey, Forecast>>>({});
  const [extended, setExtended] = useState<Forecast | null>(null);
  const [marine, setMarine] = useState<Forecast | null>(null);
  const [busy, setBusy] = useState(true);
  const [source, setSource] = useState<DataSource>('none');
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [online, setOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine));
  const [searchOpen, setSearchOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [results, setResults] = useState<Location[]>(NO_RESULTS);
  const [favorites, setFavorites] = useState<Location[]>(loadFavorites);
  const [windAlert, setWindAlert] = useState(loadWindAlert);
  const [notifyState, setNotifyState] = useState<string>(() => (typeof Notification === 'undefined' ? 'unsupported' : Notification.permission));
  const [gpsError, setGpsError] = useState('');
  const [selectedDay, setSelectedDay] = useState(0);
  // Bumped on every tap, so tapping the lit day still brings the table back to it.
  const [jump, setJump] = useState<{ date: string } | null>(null);
  const [compareModels, setCompareModels] = useState(false);
  const [now, setNow] = useState(0);
  const [shore, setShore] = useState<ShoreMask | null>(null);
  const [profileKey, setProfileKey] = useState<string>(() => readStorage(PROFILE_KEY) || '');
  const [limitOverrides, setLimitOverrides] = useState<LimitOverrides>(readLimitOverrides);
  const profiles = useMemo(() => profilesWith(limitOverrides), [limitOverrides]);
  const [sessions, setSessions] = useState<Session[]>(() => readSessions(profilesWith(readLimitOverrides())));
  const [planOpen, setPlanOpen] = useState(false);
  const [tuning, setTuning] = useState('');
  const searchGrip = useSheetDrag(() => setSearchOpen(false));
  const planGrip = useSheetDrag(() => setPlanOpen(false));
  const settingsGrip = useSheetDrag(() => setSettingsOpen(false));
  const [draft, setDraft] = useState({ id: '', date: '', time: '', profile: '' });

  const searchInput = useRef<HTMLInputElement | null>(null);
  const request = useRef<AbortController | null>(null);
  const lastLoadAt = useRef(0);
  const shownFor = useRef('');
  const notified = useRef('');
  const dayStrip = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const tick = () => setNow(Date.now());
    const first = window.setTimeout(tick, 0);
    const timer = window.setInterval(tick, 30 * 1000);
    return () => { window.clearTimeout(first); window.clearInterval(timer); };
  }, []);

  useEffect(() => {
    if (searchOpen) searchInput.current?.focus();
  }, [searchOpen]);

  useEffect(() => {
    const goOnline = () => setOnline(true);
    const goOffline = () => setOnline(false);
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    return () => { window.removeEventListener('online', goOnline); window.removeEventListener('offline', goOffline); };
  }, []);

  useEffect(() => {
    if (import.meta.env.PROD) navigator.serviceWorker?.register('/sw.js').catch(() => undefined);
  }, []);

  useEffect(() => {
    writeStorage(LOCATION_KEY, JSON.stringify(location));
  }, [location]);

  useEffect(() => {
    writeStorage(MODEL_KEY, activeModel);
    const models = activeModel === 'MEAN' ? MODEL_KEYS : [activeModel];
    writeStorage(WATCH_KEY, JSON.stringify({ models: models.map(key => MODEL_IDS[key]) }));
  }, [activeModel]);

  // The coastline does not move, so this runs once per spot and is then cached.
  useEffect(() => {
    const controller = new AbortController();
    void Promise.resolve().then(async () => {
      // The previous spot's coastline must not judge this one while it loads.
      setShore(null);
      const cached = readStorage(shoreKey(location));
      if (cached) {
        try {
          const parsed = JSON.parse(cached) as ShoreMask;
          if (Array.isArray(parsed?.sectors) && parsed.sectors.length === SHORE_SECTORS) {
            setShore(parsed);
            return;
          }
        } catch { /* fall through and probe again */ }
      }
      const mask = await fetchShore(location, controller.signal);
      if (controller.signal.aborted) return;
      setShore(mask);
      if (mask) writeStorage(shoreKey(location), JSON.stringify(mask));
    });
    return () => controller.abort();
  }, [location]);

  const load = useCallback(async (signal: AbortSignal) => {
    setBusy(true);
    // The last copy goes up at once and the fresh one replaces it. Opening the
    // app used to mean a screen of dashes for as long as ten requests took, and
    // changing spot left the old place's weather under the new place's name.
    if (shownFor.current !== cacheKey(location)) {
      shownFor.current = cacheKey(location);
      const saved = readCache(location);
      setForecasts(saved?.forecasts ?? {}); setMarine(saved?.marine ?? null); setExtended(saved?.extended ?? null);
      setUpdatedAt(saved?.savedAt ?? null); setSource(saved ? 'cache' : 'none');
    }
    const base = `latitude=${location.latitude}&longitude=${location.longitude}&hourly=${WEATHER_VARS}&forecast_days=16&timezone=auto&wind_speed_unit=kn`;
    const [models, baseMarine, waveModels, nextExtended] = await Promise.all([
      Promise.all(MODEL_KEYS.map(key => fetchJson<Forecast>(`https://api.open-meteo.com/v1/forecast?${base}&models=${MODEL_IDS[key]}`, signal))),
      fetchJson<Forecast>(`https://marine-api.open-meteo.com/v1/marine?latitude=${location.latitude}&longitude=${location.longitude}&hourly=${MARINE_VARS}&forecast_days=16&timezone=auto`, signal),
      fetchJson<Forecast>(`https://marine-api.open-meteo.com/v1/marine?latitude=${location.latitude}&longitude=${location.longitude}&hourly=${WAVE_ENSEMBLE_KEYS.join(',')}&forecast_days=16&timezone=auto&models=${WAVE_MODELS}`, signal),
      fetchJson<Forecast>(`https://ensemble-api.open-meteo.com/v1/ensemble?latitude=${location.latitude}&longitude=${location.longitude}&hourly=${LONG_RANGE_VARS}&forecast_days=21&timezone=auto&wind_speed_unit=kn&models=ncep_gefs05_ensemble_mean`, signal),
    ]);
    if (signal.aborted) return;

    // Merged before it is cached, so the cache holds what the table reads.
    const nextMarine = withWaveConsensus(baseMarine, waveModels);

    const next: Partial<Record<ModelKey, Forecast>> = {};
    MODEL_KEYS.forEach((key, i) => {
      const forecast = models[i];
      if (forecast?.hourly?.time?.length) next[key] = forecast;
    });

    if (Object.keys(next).length) {
      const savedAt = Date.now();
      setForecasts(next); setMarine(nextMarine); setExtended(nextExtended);
      setUpdatedAt(savedAt); setSource('live'); setBusy(false);
      writeCache(location, { forecasts: next, marine: nextMarine, extended: nextExtended, savedAt });
      return;
    }

    const cached = readCache(location);
    if (cached && Object.keys(cached.forecasts).length) {
      setForecasts(cached.forecasts); setMarine(cached.marine ?? null); setExtended(cached.extended ?? null);
      setUpdatedAt(cached.savedAt ?? null); setSource('cache');
    } else {
      setForecasts({}); setMarine(null); setExtended(null); setUpdatedAt(null); setSource('none');
    }
    setBusy(false);
  }, [location]);

  const refresh = useCallback((force: boolean) => {
    if (!force && Date.now() - lastLoadAt.current < MIN_REFRESH_MS) return;
    lastLoadAt.current = Date.now();
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    void load(controller.signal);
  }, [load]);

  useEffect(() => {
    // Deferred by a microtask so the effect body itself performs no state update.
    void Promise.resolve().then(() => refresh(true));
    const interval = window.setInterval(() => refresh(true), REFRESH_MS);
    const onFocus = () => refresh(false);
    const onOnline = () => refresh(true);
    window.addEventListener('focus', onFocus);
    window.addEventListener('online', onOnline);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('online', onOnline);
      request.current?.abort();
    };
  }, [refresh]);

  const query = search.trim();
  useEffect(() => {
    if (query.length < 2) return undefined;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      const json = await fetchJson<{ results?: Record<string, unknown>[] }>(
        `https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(query)}&count=6&language=en&format=json`,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setResults((json?.results || []).map(item => ({
        name: String(item.name),
        country: String(item.country || ''),
        latitude: Number(item.latitude),
        longitude: Number(item.longitude),
      })).filter(isLocation));
    }, 350);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [query]);

  useEffect(() => {
    if (!searchOpen && !settingsOpen && !planOpen) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { setSearchOpen(false); setSettingsOpen(false); setPlanOpen(false); }
    };
    window.addEventListener('keydown', onKey);
    const previous = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { window.removeEventListener('keydown', onKey); document.body.style.overflow = previous; };
  }, [searchOpen, settingsOpen, planOpen]);

  // Android's back gesture: close what is open, then come back to the forecast.
  // Cancelling the event is how the wrapper learns there was something to do.
  useEffect(() => {
    const onBack = (event: Event) => {
      if (searchOpen || settingsOpen || planOpen) {
        setSearchOpen(false); setSettingsOpen(false); setPlanOpen(false);
      } else if (activeView !== 'Forecast') setActiveView('Forecast');
      else return;
      event.preventDefault();
    };
    window.addEventListener('weatherdeck:back', onBack);
    return () => window.removeEventListener('weatherdeck:back', onBack);
  }, [searchOpen, settingsOpen, planOpen, activeView]);

  const consensus = useMemo(() => buildConsensus(forecasts), [forecasts]);
  const current = activeModel === 'MEAN' ? consensus : (forecasts[activeModel] || null);
  const anyModelLoaded = Object.keys(forecasts).length > 0;
  const nowIndex = useMemo(() => nowIndexFor(current), [current]);
  const currentTemp = reading(current, 'temperature_2m', nowIndex);
  const currentWind = reading(current, 'wind_speed_10m', nowIndex);
  const currentDir = reading(current, 'wind_direction_10m', nowIndex);
  const currentCloud = reading(current, 'cloud_cover', nowIndex);
  const currentRain = reading(current, 'precipitation', nowIndex);
  const currentForce = beaufort(currentWind);

  const days = useMemo(() => {
    const times = extended?.hourly?.time?.length ? extended.hourly.time : (current?.hourly?.time || []);
    return Array.from(new Set(times.map(time => time.slice(0, 10)))).slice(0, 21);
  }, [current, extended]);
  // Clamped rather than corrected in an effect, so a shrinking day strip can
  // never leave the UI pointing at a day that no longer exists.
  const dayIndex = days.length ? Math.min(selectedDay, days.length - 1) : 0;
  const selectedDate = days[dayIndex];

  // The operational time axis always spans the full 16 days; only the values
  // stop. Availability therefore has to be decided on the values themselves.
  const usingExtended = Boolean(selectedDate && !coversDate(current, selectedDate) && coversDate(extended, selectedDate));
  const forecastData = usingExtended ? extended : current;

  const modelSubject = activeModel === 'MEAN' ? 'The model mean' : activeModel;

  const profile = profiles.find(entry => entry.key === profileKey) ?? null;
  const continuous = useMemo(() => stitch(current, extended), [current, extended]);
  const tableData = useMemo(() => {
    const withSea = withSeries(withSeries(continuous, marine, MARINE_KEYS), consensus ?? undefined, WIND_AGREEMENT_KEYS);
    // The ensemble carries no daylight flag; borrow it from any operational model.
    const lit = hasSeries(withSea, 'is_day') ? withSea : withSeries(withSea, current ?? undefined, ['is_day']);
    const flagged = withProfile(withOffshore(carryDaylight(lit), shore), profile);
    return compareModels ? withModelWinds(flagged, forecasts) : flagged;
  }, [continuous, marine, consensus, current, forecasts, compareModels, shore, profile]);

  // Days already gone stop being watched, but are not deleted from under you.
  const todayHere = localDateAt(tableData) || days[0] || '';
  const upcoming = useMemo(
    () => sessions.filter(entry => !todayHere || entry.date >= todayHere),
    [sessions, todayHere],
  );
  const needsAttention = useMemo(
    () => firstTurned(upcoming.filter(entry => samePlace(entry.place, location)), tableData, profiles),
    [upcoming, tableData, profiles, location],
  );
  const breeze = useMemo(
    () => (selectedDate ? breezeOn(tableData, selectedDate, shore) : null),
    [tableData, selectedDate, shore],
  );

  // Every three-hourly slot of every day, in order — the table is one scroll
  // through the whole range rather than a view onto a chosen day.
  const tableColumns = useMemo(() => {
    const startAt = nowIndexFor(tableData);
    const columns: { index: number; date: string }[] = [];
    for (const day of days) {
      for (const index of daySlots(tableData, day, startAt)) columns.push({ index, date: day });
    }
    return columns;
  }, [tableData, days]);
  const ensembleDays = useMemo(
    () => new Set(days.filter(day => !coversDate(current, day))),
    [days, current],
  );
  // No profile means no match series, so both of these fall out at zero without
  // needing a branch — which also keeps the memos ones the compiler can hold on to.
  const spells = useMemo(() => bestWindows(tableData, nowIndexFor(tableData), 2, profile?.limits ?? {}), [tableData, profile]);
  const matchesPerDay = useMemo(
    () => days.map(day => indexesForDate(tableData, day).filter(index => reading(tableData, MATCH_KEY, index) === 1).length),
    [days, tableData],
  );
  const tableRows = useMemo(() => [
    ...WEATHER_ROWS,
    ...(activeModel === 'MEAN' && !usingExtended ? AGREEMENT_ROWS : []),
    ...(compareModels ? MODEL_WIND_ROWS : []),
    ...MARINE_ROWS,
  ], [activeModel, usingExtended, compareModels]);

  // Windy-style day chips: the numbers that decide whether a day is worth
  // opening at all, read straight off the hourly series so they work for the
  // mean and the ensemble too.
  const dayStats = useMemo(() => days.map(day => {
    const source = coversDate(current, day) ? current : extended;
    const indexes = indexesForDate(source, day);
    const temperatures = indexes.map(index => reading(source, 'temperature_2m', index)).filter((v): v is number => v !== null);
    const winds = indexes.map(index => reading(source, 'wind_speed_10m', index)).filter((v): v is number => v !== null);
    const clouds = indexes.map(index => reading(source, 'cloud_cover', index)).filter((v): v is number => v !== null);
    const rains = indexes.map(index => reading(source, 'precipitation', index)).filter((v): v is number => v !== null);
    return {
      sky: skyIcon(
        clouds.length ? clouds.reduce((sum, v) => sum + v, 0) / clouds.length : null,
        rains.length ? rains.reduce((sum, v) => sum + v, 0) : null,
      ),
      low: temperatures.length ? Math.min(...temperatures) : null,
      high: temperatures.length ? Math.max(...temperatures) : null,
      // A range, like the temperature above it. It used to show the day's peak
      // alone, which reads as "the wind on Friday" — so a morning of 4 kt looked
      // like 9, and an activity that wants 6 kt looked wrongly judged.
      windLow: winds.length ? Math.min(...winds) : null,
      wind: winds.length ? Math.max(...winds) : null,
    };
  }), [days, current, extended]);

  const weatherDayIndexes = useMemo(() => indexesForDate(forecastData, selectedDate), [forecastData, selectedDate]);
  const marineDayIndexes = useMemo(() => indexesForDate(marine, selectedDate), [marine, selectedDate]);
  const peakWave = useMemo(() => maximumReading(marine, 'wave_height', marineDayIndexes), [marine, marineDayIndexes]);
  const rainChance = useMemo(() => maximumReading(forecastData, 'precipitation_probability', weatherDayIndexes), [forecastData, weatherDayIndexes]);
  const peakCape = useMemo(() => maximumReading(forecastData, 'cape', weatherDayIndexes), [forecastData, weatherDayIndexes]);
  const dailyRain = useMemo(() => {
    const values = weatherDayIndexes
      .map(index => reading(forecastData, 'precipitation', index))
      .filter((value): value is number => value !== null);
    return values.length ? values.reduce((sum, value) => sum + value, 0) : null;
  }, [forecastData, weatherDayIndexes]);
  const hasRainChance = hasSeries(forecastData, 'precipitation_probability');
  const hasCape = hasSeries(forecastData, 'cape');

  const confidence = confidenceAt(dayIndex);

  const alertKey = hasSeries(current, 'wind_gusts_10m') ? 'wind_gusts_10m' : 'wind_speed_10m';
  const windAlertHit = useMemo(
    () => findWindAlert(current, nowIndex, windAlert, alertKey),
    [current, nowIndex, windAlert, alertKey],
  );

  // The lit day is kept in sight while the table is scrolled past the edge of
  // the strip. scrollLeft rather than scrollIntoView, which would move the page.
  useEffect(() => {
    const strip = dayStrip.current;
    const chip = strip?.children[dayIndex] as HTMLElement | undefined;
    if (!strip || !chip) return;
    const left = chip.offsetLeft - strip.offsetLeft;
    if (left < strip.scrollLeft || left + chip.offsetWidth > strip.scrollLeft + strip.clientWidth) {
      strip.scrollLeft = Math.max(0, left - chip.offsetWidth);
    }
  }, [dayIndex, days]);

  // A remembered choice can sit past the edge of its row; bring it into view.
  useEffect(() => {
    document.querySelectorAll<HTMLElement>('.chip-row > .on').forEach(chip => {
      const row = chip.parentElement!;
      const left = chip.offsetLeft - row.offsetLeft;
      if (left + chip.offsetWidth > row.scrollLeft + row.clientWidth) row.scrollLeft = left - 60;
    });
  }, [anyModelLoaded, activeView]);

  useEffect(() => {
    if (!windAlertHit) return;
    const key = `${locationId(location)}|${windAlert}|${windAlertHit.time}`;
    if (notified.current === key) return;
    notified.current = key;
    // Android WebView exposes no Notification API at all, so the in-app banner
    // is the channel that always works and this is a best-effort extra.
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
    try {
      new Notification('WeatherDeck wind alert', {
        body: `${windAlertHit.value.toFixed(0)} kt around ${formatHour(windAlertHit.time)} — ${location.name}`,
      });
    } catch { /* unsupported in this container */ }
  }, [windAlertHit, location, windAlert]);

  const stale = (source === 'cache' && !busy) || (updatedAt !== null && now > 0 && now - updatedAt > STALE_AFTER_MS);
  const loading = busy && !anyModelLoaded;
  const statusLine = loading
    ? 'Loading forecast…'
    : source === 'none'
      ? 'No forecast'
      : clauses(
        busy ? 'Updating…' : null,
        updatedAt ? `${source === 'cache' ? 'Saved copy from' : 'Updated'} ${clockLabel(updatedAt)}` : null,
      );
  const daylight = useMemo(() => sunTrack(current, nowIndex), [current, nowIndex]);
  // Read off the marine axis, which is its own and can start on another hour.
  const marineNow = useMemo(() => nowIndexFor(marine), [marine]);
  const currentWave = reading(marine, 'wave_height', marineNow);
  const currentWater = reading(marine, 'sea_surface_temperature', marineNow);
  const dayAgreement = useMemo(
    () => agreementOver(tableData, indexesForDate(tableData, selectedDate)),
    [tableData, selectedDate],
  );

  const isSaved = favorites.some(favorite => locationId(favorite) === locationId(location));

  function persistFavorites(next: Location[]) {
    setFavorites(next);
    writeStorage(FAVORITES_KEY, JSON.stringify(next));
  }
  function toggleFavorite() {
    persistFavorites(isSaved ? favorites.filter(f => locationId(f) !== locationId(location)) : [...favorites, location]);
  }
  function removeFavorite(target: Location) {
    persistFavorites(favorites.filter(f => locationId(f) !== locationId(target)));
  }
  function selectLocation(next: Location) {
    setLocation(next); setSelectedDay(0); setJump(null); setSearchOpen(false); setSearch(''); setResults(NO_RESULTS); setGpsError('');
    writeStorage(LOCATION_KEY, JSON.stringify(next));
  }
  /**
   * Keeps the day strip pointing at whatever the table is showing. Guarded so a
   * scroll that stays within the same day does not re-render the page.
   */
  function followTableDate(date: string) {
    const at = days.indexOf(date);
    if (at >= 0 && at !== dayIndex) setSelectedDay(at);
  }

  function openNewSession() {
    setDraft({ id: '', date: selectedDate || days[0] || '', time: '', profile: profileKey || profiles[0].key });
    setPlanOpen(true);
  }

  function editSession(session: Session) {
    setDraft({ id: session.id, date: session.date, time: session.time || '', profile: session.profile });
    setPlanOpen(true);
  }

  function keepSessions(next: Session[]) {
    const ordered = next.map(entry => stamped(entry, profiles)).sort((a, b) => a.date.localeCompare(b.date) || (a.time || '').localeCompare(b.time || ''));
    setSessions(ordered);
    writeStorage(SESSIONS_KEY, JSON.stringify(ordered));
  }

  /**
   * Saving records the forecast as it stands, which is what every later "still
   * on?" is measured against. Editing an existing one re-records it on purpose:
   * the plan changed, so the old comparison no longer describes anything.
   */
  function saveDraft() {
    const chosen = profiles.find(entry => entry.key === draft.profile);
    if (!chosen || !draft.date) return;
    const time = draft.time || null;
    const now = sessionReading(tableData, { date: draft.date, time }, chosen);
    const entry: Session = {
      id: draft.id || `${draft.date}-${chosen.key}-${Date.now().toString(36)}`,
      date: draft.date,
      time,
      profile: chosen.key,
      label: chosen.label,
      limits: chosen.limits,
      setAt: Date.now(),
      hours: now.hours,
      wind: now.wind,
      wave: now.wave,
      hadForecast: coversDate(tableData, draft.date),
      place: location,
    };
    keepSessions([...sessions.filter(item => item.id !== entry.id), entry]);
    setPlanOpen(false);
  }

  /**
   * Writes one threshold. Sessions are re-stamped in the same breath, so an
   * edited rule reaches the trips already in the diary — and the storage they
   * are watched from — rather than only the next one added.
   */
  function setLimit(profileKey: string, field: NumericLimit, value: number | null) {
    const next: LimitOverrides = { ...limitOverrides };
    const mine = { ...(next[profileKey] ?? {}) };
    if (value === null || Number.isNaN(value)) delete mine[field];
    else mine[field] = value;
    if (Object.keys(mine).length) next[profileKey] = mine;
    else delete next[profileKey];
    setLimitOverrides(next);
    writeStorage(LIMITS_KEY, JSON.stringify(next));
    const restamped = sessions.map(entry => stamped(entry, profilesWith(next)));
    setSessions(restamped);
    writeStorage(SESSIONS_KEY, JSON.stringify(restamped));
  }

  function resetLimits(profileKey: string) {
    const next: LimitOverrides = { ...limitOverrides };
    delete next[profileKey];
    setLimitOverrides(next);
    writeStorage(LIMITS_KEY, JSON.stringify(next));
    const restamped = sessions.map(entry => stamped(entry, profilesWith(next)));
    setSessions(restamped);
    writeStorage(SESSIONS_KEY, JSON.stringify(restamped));
  }

  function removeSession(id: string) {
    keepSessions(sessions.filter(item => item.id !== id));
  }

  function chooseProfile(key: string) {
    const next = profileKey === key ? '' : key;
    setProfileKey(next);
    writeStorage(PROFILE_KEY, next);
  }
  function jumpToWindow(spell: Spell) {
    const date = tableData?.hourly?.time?.[spell.start]?.slice(0, 10);
    const target = date ? days.indexOf(date) : -1;
    if (target >= 0) showDay(target);
  }
  function showDay(index: number) {
    setSelectedDay(index);
    if (days[index]) setJump({ date: days[index] });
  }
  function changeWindAlert(value: number) {
    setWindAlert(value);
    writeStorage(WIND_ALERT_KEY, String(value));
  }
  function requestGps() {
    if (!navigator.geolocation) { setGpsError('This device does not expose a location service.'); return; }
    setGpsError('');
    navigator.geolocation.getCurrentPosition(
      position => selectLocation({
        name: 'Current location',
        country: '',
        latitude: Number(position.coords.latitude.toFixed(4)),
        longitude: Number(position.coords.longitude.toFixed(4)),
      }),
      error => setGpsError(error.code === error.PERMISSION_DENIED
        ? 'Location permission was denied. Enable it in system settings to use GPS.'
        : 'Could not get a GPS fix. Try again outdoors, or search for the place instead.'),
      { enableHighAccuracy: false, timeout: 10000, maximumAge: 300000 },
    );
  }
  async function enableAlerts() {
    if (typeof Notification === 'undefined') return;
    try { setNotifyState(await Notification.requestPermission()); } catch { setNotifyState('denied'); }
  }

  const visibleResults = query.length < 2 ? NO_RESULTS : results;

  const dayTitle = selectedDate ? dayLabel(selectedDate) : null;
  const dayWhy = profile && selectedDate ? bindingReason(tableData, selectedDate, profile) : null;
  const attention = needsAttention && describeSession(tableData, needsAttention.entry, needsAttention.now, needsAttention.state, profiles);

  return (
    <main className="app-shell">
      <h1 className="visually-hidden">WeatherDeck</h1>
      <header className="topbar">
        <button type="button" className="place-button" onClick={() => setSearchOpen(true)} aria-label={`${location.name}. Change location`}>
          <span className="place-name"><b>{location.name}</b><Icon name="down" size={20} /></span>
          <small role="status">{online ? null : <i className="offline-tag">Offline</i>}{statusLine}</small>
        </button>
        <div className="top-actions">
          <button type="button" className={`icon-button${isSaved ? ' on' : ''}`} onClick={toggleFavorite} aria-pressed={isSaved} aria-label={isSaved ? 'Remove saved location' : 'Save location'}><Icon name="star" filled={isSaved} /></button>
          <button type="button" className={`icon-button${busy ? ' spinning' : ''}`} onClick={() => refresh(true)} disabled={busy} aria-label="Refresh forecast"><Icon name="refresh" /></button>
          <button type="button" className="icon-button" onClick={() => setSettingsOpen(true)} aria-label="Preferences"><Icon name="settings" /></button>
        </div>
      </header>

      {stale && <p className="notice warn" role="status"><Icon name="warn" size={18} /><span>Showing the last saved forecast{updatedAt ? ` from ${new Date(updatedAt).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}` : ''}. It may be out of date.</span></p>}

      {activeView === 'Forecast' && loading && <LoadingForecast />}
      {activeView === 'Forecast' && !loading && !anyModelLoaded && (
        <section className="empty-state">
          <Icon name="cloudy" size={44} />
          <h2>{online ? 'The forecast did not load' : 'You are offline'}</h2>
          <p>{online
            ? 'The forecast service did not answer. It may be busy, so it is worth trying again in a minute.'
            : `There is no saved forecast for ${location.name} yet. It will load as soon as you are connected.`}</p>
          <button type="button" className="primary-action" onClick={() => refresh(true)}>Try again</button>
        </section>
      )}
      {activeView === 'Forecast' && anyModelLoaded && <>
        <section className="hero" aria-label="Right now">
          <Scene phase={daylight.phase} sun={daylight.at} cloud={currentCloud} rain={currentRain} wave={currentWave} />
          <div className="hero-now">
            <strong>{currentTemp === null ? '—' : `${Math.round(currentTemp)}°`}</strong>
            <p>{weatherLabel(currentCloud, currentRain)}</p>
            <small>{rounded(reading(current, 'relative_humidity_2m', nowIndex))}% humidity · {rounded(reading(current, 'pressure_msl', nowIndex))} hPa</small>
          </div>
          <dl className="hero-facts">
            <div className="fact-wind">
              <WindDial from={currentDir} />
              <span>
                <dt>Wind from {cardinal(currentDir)}</dt>
                <dd>{fixed(currentWind, 0)}{currentWind !== null && <i> kt</i>}</dd>
                <small>{currentForce ? `F${currentForce.force} · ` : ''}gusts {fixed(reading(current, 'wind_gusts_10m', nowIndex), 0)}</small>
              </span>
            </div>
            <div>
              <dt>Waves</dt>
              <dd>{fixed(currentWave, 1)}{currentWave !== null && <i> m</i>}</dd>
              <small>{currentWave === null ? 'no sea data' : `every ${fixed(reading(marine, 'wave_period', marineNow), 0)} s`}</small>
            </div>
            <div>
              <dt>Water</dt>
              <dd>{currentWater === null ? '—' : `${Math.round(currentWater)}°`}</dd>
              <small>{currentWater === null ? 'no reading' : 'surface'}</small>
            </div>
          </dl>
        </section>

        {windAlertHit && <p className="notice warn" role="status"><Icon name="warn" size={18} /><span><b>{alertKey === 'wind_gusts_10m' ? 'Gusts' : 'Wind'} of {windAlertHit.value.toFixed(0)} kt around {formatHour(windAlertHit.time)}</b>, above your {windAlert} kt alert</span></p>}
        {needsAttention && attention && (
          <button type="button" className={`plan-card ${attention.tone}`} onClick={() => setActiveView('Plans')}>
            <span className="plan-card-body">
              <span className="plan-head">{attention.head}</span>
              <strong>{attention.lead}</strong>
              <small className="sentence">{clauses(attention.why, attention.aside)}</small>
            </span>
            <Icon name="right" size={20} />
          </button>
        )}

        <section className="block" aria-label="Activity">
          <h2 className="block-title">When can I go?</h2>
          <div className="chip-row">
            {profiles.map(entry => (
              <button
                type="button"
                key={entry.key}
                className={`chip${profileKey === entry.key ? ' on' : ''}`}
                aria-pressed={profileKey === entry.key}
                onClick={() => chooseProfile(entry.key)}
              >
                {entry.label}
              </button>
            ))}
          </div>
          {!profile && <p className="hint">Pick an activity to see its best windows and mark the hours that suit it.</p>}
          {profile && <p className="hint">Looking for {profile.hint}{profile.limits.daylight ? ' · daylight' : ''}{profile.limits.noOffshore ? ' · no offshore wind' : ''}</p>}
          {profile && spells.length > 0 && (
            <div className="window-list">
              {spells.map((spell, position) => {
                const times = tableData?.hourly?.time;
                const date = times?.[spell.start]?.slice(0, 10);
                const rival = spells[1 - position];
                const mine = profile.pick.of(spell);
                const theirs = rival ? profile.pick.of(rival) : null;
                const isPick = mine !== null && theirs !== null
                  && (profile.pick.best === 'low' ? mine < theirs : mine > theirs);
                // A window through the night says which day it ends on.
                const lastDay = times?.[spell.end]?.slice(0, 10);
                const span = Array.from({ length: spell.end - spell.start + 1 }, (_, step) => spell.start + step);
                return (
                  <button type="button" className="window-card" key={spell.start} onClick={() => jumpToWindow(spell)}>
                    <span className="window-top">
                      <strong>{date ? `${dayLabel(date).dow} ${dayLabel(date).date} · ` : ''}{formatHour(times?.[spell.start])}{lastDay && lastDay !== date ? ` – ${dayLabel(lastDay).dow} ` : '–'}{closingHour(times?.[spell.end])}</strong>
                      <b>{spell.hours} h</b>
                      {isPick && <i>{profile.pick.label}</i>}
                    </span>
                    <span className="window-why">{evidence(tableData, spell, profile.limits).map(part => <span key={part}>{part}</span>)}</span>
                    <span className="window-foot">
                      {spell.ends && <span>{spell.ends === 'after dark' ? 'Ends at dark' : `Then ${spell.ends}`}</span>}
                      <AgreementNote agreement={agreementOver(tableData, span)} />
                    </span>
                  </button>
                );
              })}
            </div>
          )}
          {profile && spells.length === 0 && (() => {
            const blocked = days
              .map(day => ({ day, why: bindingReason(tableData, day, profile) }))
              .filter((entry): entry is { day: string; why: string } => entry.why !== null)
              .slice(0, 4);
            return (
              <div className="no-window">
                <p>No {profile.label} window of {MIN_WINDOW_HOURS} hours or more in the next {days.length} days.</p>
                {blocked.length > 0 && (
                  <ul>{blocked.map(entry => <li key={entry.day}><b>{dayLabel(entry.day).dow}</b>{entry.why}</li>)}</ul>
                )}
              </div>
            );
          })()}
        </section>

        <section className="block forecast-block">
          <div className="block-head">
            <h2 className="block-title">Next {days.length} days</h2>
            <button type="button" className={`chip small${compareModels ? ' on' : ''}`} aria-pressed={compareModels} onClick={() => setCompareModels(!compareModels)}>
              Compare models
            </button>
          </div>
          <nav className="chip-row models" aria-label="Forecast model">
            {consensus && (
              <button type="button" className={`chip small${activeModel === 'MEAN' ? ' on' : ''}`} aria-pressed={activeModel === 'MEAN'} onClick={() => setActiveModel('MEAN')}>
                Average of {consensus.members}
              </button>
            )}
            {MODEL_KEYS.map(model => (
              <button type="button" className={`chip small${activeModel === model ? ' on' : ''}${forecasts[model] ? '' : ' absent'}`} aria-pressed={activeModel === model} title={`${MODEL_META[model].provider} · ${MODEL_META[model].resolution}`} onClick={() => setActiveModel(model)} key={model}>
                {model}
              </button>
            ))}
          </nav>
          {!current && (
            <p className="notice">{activeModel === 'MEAN'
              ? 'An average needs at least two models, and only one returned data for this location.'
              : `${activeModel} returned nothing for this location. Pick another model above.`}</p>
          )}

          <div className="days-strip" ref={dayStrip}>
            {days.map((day, index) => {
              const label = dayLabel(day);
              const stats = dayStats[index];
              const lead = confidenceAt(index);
              return (
                <button
                  type="button"
                  className={`lead-${lead.className}${dayIndex === index ? ' active' : ''}`}
                  aria-pressed={dayIndex === index}
                  title={`${lead.label}: ${lead.detail}`}
                  key={day}
                  onClick={() => showDay(index)}
                >
                  <b>{index === 0 ? 'Today' : label.dow}</b>
                  <span className="day-date">{label.date}</span>
                  <span className="day-sky" title={stats.sky.label}><Icon name={stats.sky.icon} size={24} /></span>
                  <span className="day-temp">{stats.low === null || stats.high === null ? '—' : <>{Math.round(stats.high)}° <i>{Math.round(stats.low)}°</i></>}</span>
                  <span className="day-wind">{stats.wind === null
                    ? '— kt'
                    : stats.windLow === null || Math.round(stats.windLow) === Math.round(stats.wind)
                      ? `${Math.round(stats.wind)} kt`
                      : `${Math.round(stats.windLow)}–${Math.round(stats.wind)} kt`}</span>
                  <span className="day-bar" style={stats.wind === null ? undefined : { background: `linear-gradient(90deg, ${windTone(stats.windLow ?? stats.wind).fill}, ${windTone(stats.wind).fill})` }} />
                  {profile && <span className={`day-fit${matchesPerDay[index] ? '' : ' none'}`}>{matchesPerDay[index] ? `${matchesPerDay[index]} h` : '·'}</span>}
                </button>
              );
            })}
          </div>

          {dayTitle && (
            <div className="day-line">
              <p><b>{dayTitle.dow} {dayTitle.date}</b><span className={`lead-text ${confidence.className}`}>{confidence.label}</span></p>
              {profile && (dayWhy
                ? <p className="day-verdict no">Not for {profile.label}: {dayWhy}</p>
                : matchesPerDay[dayIndex] > 0 && <p className="day-verdict yes">{matchesPerDay[dayIndex]} h suit {profile.label}</p>)}
              {breeze && <p>{breeze.seaBreeze ? 'Sea breeze' : 'Wind'} builds from about {breeze.at}, up to {breeze.peak.toFixed(0)} kt</p>}
              <p><AgreementNote agreement={dayAgreement} /></p>
            </div>
          )}

          <ReadingTable
            data={tableData}
            columns={tableColumns}
            ensembleDays={ensembleDays}
            shapeDate={selectedDate}
            jump={jump}
            nowIndex={nowIndexFor(tableData)}
            rows={tableRows}
            onVisibleDate={followTableDate}
            subject={modelSubject}
            footnote={{ group: 'Sea', text: 'Sea rows come from wave models and stay the same whichever weather model is chosen.' }}
          />
        </section>

        <section className="block">
          <h2 className="block-title">{dayIndex === 0 ? 'Today' : dayTitle ? `${dayTitle.dow} ${dayTitle.date}` : 'The day'} at its strongest</h2>
          <div className="peak-grid">
            <article>
              <span>Wind</span>
              <strong>{dayStats[dayIndex]?.wind == null ? '—' : `${dayStats[dayIndex].wind!.toFixed(0)} kt`}</strong>
              <small>{beaufort(dayStats[dayIndex]?.wind ?? null)?.name ?? 'No wind data'}</small>
            </article>
            <article>
              <span>Waves</span>
              <strong>{peakWave ? `${peakWave.value.toFixed(1)} m` : '—'}</strong>
              <small>{peakWave ? `${fixed(reading(marine, 'wave_period', peakWave.index), 0)} s from ${cardinal(reading(marine, 'wave_direction', peakWave.index))}` : 'No sea data'}</small>
            </article>
            <article>
              <span>Rain</span>
              <strong>{dailyRain === null ? '—' : `${dailyRain.toFixed(1)} mm`}</strong>
              <small>{rainChance ? `${rainChance.value.toFixed(0)}% chance` : hasRainChance ? 'No chance given for this day' : 'Model gives no chance'}</small>
            </article>
            <article>
              <span>Thunder energy</span>
              <strong>{peakCape ? peakCape.value.toFixed(0) : '—'}</strong>
              <small>{peakCape ? 'CAPE, J/kg' : hasCape ? 'No CAPE for this day' : 'Not published by this model'}</small>
            </article>
          </div>
        </section>
      </>}

      {activeView === 'Plans' && (
        <PlansView
          sessions={upcoming}
          past={sessions.filter(entry => !upcoming.includes(entry))}
          data={tableData}
          profiles={profiles}
          onAdd={openNewSession}
          onEdit={editSession}
          onRemove={removeSession}
          location={location}
          onVisit={selectLocation}
        />
      )}
      {activeView === 'Map' && <MapView location={location} />}
      {activeView === 'Saved' && <SavedView favorites={favorites} onSelect={place => { selectLocation(place); setActiveView('Forecast'); }} onGps={requestGps} onRemove={removeFavorite} gpsError={gpsError} />}

      <nav className="bottom-nav" aria-label="Main navigation">
        {(['Forecast', 'Plans', 'Map', 'Saved'] as ViewKey[]).map(view => (
          <button type="button" key={view} className={activeView === view ? 'selected' : ''} aria-current={activeView === view ? 'page' : undefined} onClick={() => { setActiveView(view); window.scrollTo(0, 0); }}>
            <span className="nav-icon">
              <Icon name={view.toLowerCase() as IconName} size={24} />
              {view === 'Plans' && upcoming.length > 0 && <i className="tab-count">{upcoming.length}</i>}
            </span>
            {view}
          </button>
        ))}
      </nav>

      {searchOpen && (
        <div className="sheet-backdrop">
          <button type="button" className="sheet-dismiss" aria-label="Close location picker" onClick={() => setSearchOpen(false)} />
          <section className="sheet search-sheet" role="dialog" aria-modal="true" aria-label="Choose location">
            <div className="sheet-handle" {...searchGrip} />
            <div className="sheet-title" {...searchGrip}><h2>Choose location</h2><button type="button" onClick={() => setSearchOpen(false)} aria-label="Close"><Icon name="close" size={20} /></button></div>
            <div className="search-box">
              <Icon name="search" size={20} />
              <input ref={searchInput} value={search} onChange={event => setSearch(event.target.value)} placeholder="Search city or spot" aria-label="Search city or spot" />
            </div>
            <button type="button" className="gps-row" onClick={requestGps}>
              <Icon name="gps" />
              <div><b>Use current location</b><small>Get forecast from your GPS position</small></div>
            </button>
            {gpsError && <p className="notice" role="alert">{gpsError}</p>}
            {query.length >= 2 && visibleResults.length === 0 && <p className="hint">{online ? `Looking for “${query}”. If nothing appears, try the nearest town.` : 'Searching needs a connection. Your saved spots still open offline.'}</p>}
            {visibleResults.map(result => (
              <button type="button" className="result-row" key={locationId(result)} onClick={() => selectLocation(result)}>
                <Icon name="pin" />
                <div><b>{result.name}</b><small>{result.country}</small></div>
              </button>
            ))}
          </section>
        </div>
      )}

      {planOpen && (
        <div className="sheet-backdrop">
          <button type="button" className="sheet-dismiss" aria-label="Close planner" onClick={() => setPlanOpen(false)} />
          <section className="sheet plan-sheet" role="dialog" aria-modal="true" aria-label="Plan a session">
            <div className="sheet-handle" {...planGrip} />
            <div className="sheet-title" {...planGrip}>
              <h2>{draft.id ? 'Edit session' : 'Plan a session'}</h2>
              <button type="button" onClick={() => setPlanOpen(false)} aria-label="Close"><Icon name="close" size={20} /></button>
            </div>

            <label className="field" htmlFor="plan-date">
              <span>Date</span>
              <input
                id="plan-date"
                type="date"
                value={draft.date}
                min={todayHere || undefined}
                onChange={event => setDraft({ ...draft, date: event.target.value })}
              />
            </label>

            <label className="field" htmlFor="plan-time">
              <span>Time <em>optional</em></span>
              <input
                id="plan-time"
                type="time"
                step={3600}
                value={draft.time}
                onChange={event => setDraft({ ...draft, time: event.target.value })}
              />
            </label>
            <p className="field-note">
              Name an hour and the verdict is about that hour. Leave it empty and it is about the day.
            </p>

            <div className="field">
              <span>Activity</span>
              <div className="plan-profiles">
                {profiles.map(entry => (
                  <button
                    type="button"
                    key={entry.key}
                    className={draft.profile === entry.key ? 'on' : ''}
                    aria-pressed={draft.profile === entry.key}
                    onClick={() => setDraft({ ...draft, profile: entry.key })}
                  >
                    <b>{entry.label}</b><small>{entry.hint}</small>
                  </button>
                ))}
              </div>
            </div>

            {draft.date && draft.profile && (() => {
              const chosen = profiles.find(entry => entry.key === draft.profile);
              if (!chosen) return null;
              const preview = sessionReading(tableData, { date: draft.date, time: draft.time || null }, chosen);
              return (
                <p className="notice quiet">
                  {coversDate(tableData, draft.date)
                    ? clauses(
                      draft.time
                        ? `${draft.time} ${preview.suitsHour ? 'suits' : 'does not suit'}`
                        : null,
                      `${preview.hours} h suitable that day`,
                      preview.wave === null ? null : `sea ${preview.wave.toFixed(1)} m`,
                      preview.wind === null ? null : `${preview.wind.toFixed(0)} kt`,
                    )
                    : 'No forecast reaches this day yet. Save it anyway — you will be told when the first one arrives.'}
                </p>
              );
            })()}

            <button type="button" className="primary-action" onClick={saveDraft} disabled={!draft.date || !draft.profile}>
              {draft.id ? 'Save changes' : 'Add session'}
            </button>
          </section>
        </div>
      )}

      {settingsOpen && (
        <div className="sheet-backdrop">
          <button type="button" className="sheet-dismiss" aria-label="Close preferences" onClick={() => setSettingsOpen(false)} />
          <section className="sheet settings-sheet" role="dialog" aria-modal="true" aria-label="Preferences">
            <div className="sheet-handle" {...settingsGrip} />
            <div className="sheet-title" {...settingsGrip}><h2>Preferences</h2><button type="button" onClick={() => setSettingsOpen(false)} aria-label="Close"><Icon name="close" size={20} /></button></div>
            <label className="setting-row" htmlFor="wind-alert">
              <span><b>Wind alert</b><small>Banner when the next 24 h exceed this speed</small></span>
              <strong>{windAlert} kt</strong>
            </label>
            <input id="wind-alert" className="range" type="range" min="5" max="40" value={windAlert} onChange={event => changeWindAlert(Number(event.target.value))} />
            {notifyState === 'unsupported'
              ? <p className="notice">The wind alert shows at the top of the forecast while WeatherDeck is open.</p>
              : notifyState === 'granted'
                ? <p className="notice">System notifications are enabled. Alerts also appear in-app.</p>
                : <button type="button" className="primary-action" onClick={enableAlerts} disabled={notifyState === 'denied'}>{notifyState === 'denied' ? 'Notifications blocked in browser settings' : 'Enable browser notifications'}</button>}
            <div className="limits-box">
              <p className="setting-head">Activity thresholds</p>
              <p className="field-note">
                What counts as suitable, in your numbers. Changing one updates the sessions already planned.
              </p>
              <div className="chip-row wrap">
                {profiles.map(entry => (
                  <button
                    type="button"
                    key={entry.key}
                    className={`chip${tuning === entry.key ? ' on' : ''}`}
                    aria-expanded={tuning === entry.key}
                    onClick={() => setTuning(tuning === entry.key ? '' : entry.key)}
                  >
                    {entry.label}
                    {limitOverrides[entry.key] && <i>edited</i>}
                  </button>
                ))}
              </div>
              {tuning && (() => {
                const live = profiles.find(entry => entry.key === tuning);
                const base = PROFILE_DEFAULTS.find(entry => entry.key === tuning);
                if (!live || !base) return null;
                // Only the constraints this activity already has: a field to type
                // into is an invitation to invent a rule that was never intended.
                const fields = LIMIT_FIELDS.filter(field => base.limits[field.key] !== undefined);
                return (
                  <div className="limit-fields">
                    {fields.map(field => {
                      const value = live.limits[field.key] as number | undefined;
                      const fallback = base.limits[field.key] as number;
                      return (
                        <label className="limit-row" key={String(field.key)} htmlFor={`limit-${field.key}`}>
                          <span>{field.label}<em>{field.unit}</em></span>
                          <span className="limit-stepper">
                            <button
                              type="button"
                              aria-label={`Lower ${field.label}`}
                              onClick={() => setLimit(tuning, field.key,
                                Number((((value ?? fallback) - field.step)).toFixed(2)))}
                            ><Icon name="minus" size={18} /></button>
                            <input
                              id={`limit-${field.key}`}
                              type="number"
                              inputMode="decimal"
                              step={field.step}
                              value={value ?? ''}
                              placeholder={String(fallback)}
                              /* Selects on focus: typing a new number should not
                                 first require clearing the old one by hand. */
                              onFocus={event => event.target.select()}
                              onChange={event => setLimit(tuning, field.key,
                                event.target.value === '' ? null : Number(event.target.value))}
                            />
                            <button
                              type="button"
                              aria-label={`Raise ${field.label}`}
                              onClick={() => setLimit(tuning, field.key,
                                Number((((value ?? fallback) + field.step)).toFixed(2)))}
                            ><Icon name="plus" size={18} /></button>
                          </span>
                          {value !== undefined && value !== fallback && <b>was {fallback}</b>}
                        </label>
                      );
                    })}
                    {limitOverrides[tuning] && (
                      <button type="button" className="reset-limits" onClick={() => resetLimits(tuning)}>
                        Reset {live.label} to defaults
                      </button>
                    )}
                  </div>
                );
              })()}
            </div>

            <div className="about-box">
              <b>Build</b>
              <p className="build-stamp">{__BUILD__}</p>
            </div>

            <div className="about-box">
              <b>Data sources</b>
              <p>ECMWF, NOAA GFS, DWD ICON, ECMWF AIFS, UK Met Office and Environment Canada, via Open-Meteo. Marine forecasts combine public wave and ocean models. Not every model publishes every variable — missing readings are shown as “—” and never estimated.</p>
            </div>
          </section>
        </div>
      )}
    </main>
  );
}

/* ---------- views ---------- */

/**
 * `tier` is what makes the table scannable. Everything used to carry the same
 * visual weight, so there was nowhere for the eye to land. Now the readings a
 * session turns on are set loud, the supporting ones normal, and the reference
 * ones recede — the numbers are all still there, they just stop competing.
 */
type Tier = 'lead' | 'normal' | 'reference';
/** The columns either side, so a spectrum row can blend across cell edges. */
type Neighbours = { before: number | null; after: number | null };
type Row = { key: string; group: string; label: string; unit: string; tier: Tier; render: (data: Forecast | null, index: number, near: Neighbours) => ReactNode };

// Hatched rather than blank, so "nobody published this" never reads as calm.
const EMPTY_CELL = <span className="table-empty" role="img" aria-label="no data">—</span>;
function numberCell(data: Forecast | null, key: string, index: number, format: (value: number) => ReactNode) {
  const value = reading(data, key, index);
  return value === null ? EMPTY_CELL : format(value);
}
/** Temperature: the same edge-to-edge blend, kept to a wash so wind stays loudest. */
function tintCell(data: Forecast | null, key: string, index: number, near: Neighbours) {
  return numberCell(data, key, index, value => {
    const here = tempTone(value).tint;
    const edge = (at: number | null) => {
      const neighbour = at === null ? null : reading(data, key, at);
      return neighbour === null ? here : mixHex(here, tempTone(neighbour).tint);
    };
    return (
      <span
        className="tint-fill"
        style={{ background: `linear-gradient(90deg, ${edge(near.before)}3a, ${here}3a 45%, ${here}3a 55%, ${edge(near.after)}3a)` }}
      >
        {Math.round(value)}°
      </span>
    );
  });
}
/**
 * A spectrum cell: the fill runs edge to edge, and each half fades towards the
 * neighbouring column's colour, so a row reads as one continuous gradient across
 * the day rather than a line of separate swatches. This is the single change
 * that makes a wall of numbers scannable.
 */
function spectrumCell(
  data: Forecast | null,
  key: string,
  index: number,
  near: Neighbours,
  tone: (value: number) => { fill: string; ink: string },
  format: (value: number) => string,
) {
  return numberCell(data, key, index, value => {
    const here = tone(value);
    const edge = (at: number | null) => {
      const neighbour = at === null ? null : reading(data, key, at);
      return neighbour === null ? here.fill : mixHex(here.fill, tone(neighbour).fill);
    };
    return (
      <span
        className="scale-fill"
        style={{
          background: `linear-gradient(90deg, ${edge(near.before)} 0%, ${here.fill} 45%, ${here.fill} 55%, ${edge(near.after)} 100%)`,
          color: here.ink,
        }}
      >
        {format(value)}
      </span>
    );
  });
}
/**
 * Metres of sea, as a height inside the cell.
 *
 * 1.5 m rather than the 2 m the colour ramp tops out at, because the drawing
 * has to spend the cell where the sea actually lives: measured over ten days at
 * Haifa the total wave ran 0.38 to 1.36 m with a median of 0.52, so a 2 m scale
 * left two thirds of every cell empty and every hour looking alike. Anything
 * above 1.5 m draws full and is deep red by then anyway — past that point the
 * colour carries the extreme and the shape carries the ordinary range, which is
 * the half you actually read.
 */
const WAVE_DRAWN_MAX = 1.5;
function waterLine(value: number) {
  const share = Math.max(0, Math.min(1, value / WAVE_DRAWN_MAX));
  return 88 - share * 76;
}

/**
 * The wave row draws the sea it is describing.
 *
 * This replaces the panel that used to sit above the table. A graph of one
 * chosen day answered "what does today look like" and the table answers "which
 * hour, across two weeks" — so the graph was a second, smaller, worse copy of
 * the row directly below it, and it cost a screenful.
 *
 * The surface is carried through the cell edges rather than drawn per cell: the
 * left edge meets the previous column's height and the right edge meets the
 * next one's, so the row is one continuous sea across the whole scroll instead
 * of a line of separate tiles. Colour still carries severity, exactly as the
 * wind row above; the shape carries size. Reading them together is what tells a
 * building sea from a fading one at a glance.
 */
function waveCell(data: Forecast | null, key: string, index: number, near: Neighbours) {
  return numberCell(data, key, index, value => {
    const tone = waveTone(value);
    const here = waterLine(value);
    const edge = (at: number | null) => {
      const neighbour = at === null ? null : reading(data, key, at);
      return neighbour === null ? here : (here + waterLine(neighbour)) / 2;
    };
    const left = edge(near.before);
    const right = edge(near.after);
    // Two cubics through the three heights: the control points sit level with
    // the points they leave, which is what keeps the joins smooth rather than
    // kinked at every cell edge.
    const path = `M0,${left.toFixed(1)} C25,${left.toFixed(1)} 25,${here.toFixed(1)} 50,${here.toFixed(1)}`
      + ` C75,${here.toFixed(1)} 75,${right.toFixed(1)} 100,${right.toFixed(1)}`;
    return (
      <span className="wave-cell">
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          <path d={`${path} L100,100 L0,100 Z`} fill={tone.fill} opacity="0.5" />
          <path d={path} fill="none" stroke={tone.fill} strokeWidth="2.5" vectorEffect="non-scaling-stroke" />
        </svg>
        <b>{value.toFixed(1)}</b>
      </span>
    );
  });
}

function windCell(data: Forecast | null, key: string, index: number, near: Neighbours) {
  return spectrumCell(data, key, index, near, windTone, value => value.toFixed(1));
}
/**
 * Where it is heading as the arrow, where it comes from as the letters.
 *
 * The arrow used to point at the source, which is the opposite of every wind
 * map, with nothing on screen saying so. Printing the source beside it means
 * neither convention can be misread — and offshore is exactly the thing not to
 * read backwards.
 */
function arrowCell(data: Forecast | null, key: string, index: number, offshore = false) {
  return numberCell(data, key, index, value => (
    <span className={`dir-cell${offshore ? ' offshore' : ''}`}>
      <svg viewBox="0 0 16 16" width="17" height="17" style={{ transform: `rotate(${value + 180}deg)` }} aria-hidden="true"><path d="M8 1.5 12.8 14 8 11.2 3.2 14Z" fill="currentColor" /></svg>
      <small>{cardinal(value)}</small>
    </span>
  ));
}
/**
 * The day's shape for one row, beside its label. Reading eight numbers to work
 * out whether something is rising or falling is the slow part of a table; this
 * answers it before the numbers are read at all.
 *
 * Scaled to the row's own range, so it shows shape, not magnitude — the numbers
 * carry magnitude.
 */
function Sparkline({ data, seriesKey, indexes, tier }: { data: Forecast | null; seriesKey: string; indexes: number[]; tier: Tier }) {
  const values = indexes.map(index => reading(data, seriesKey, index));
  const known = values.filter((value): value is number => value !== null);
  if (known.length < 3) return null;
  const low = Math.min(...known);
  const span = Math.max(...known) - low || 1;
  const points = values
    .map((value, position) => (value === null
      ? null
      : `${(1 + (position / Math.max(1, values.length - 1)) * 38).toFixed(1)},${(12.5 - ((value - low) / span) * 11).toFixed(1)}`))
    .filter((value): value is string => value !== null);
  if (points.length < 3) return null;
  return (
    <svg className={`sparkline ${tier}`} viewBox="0 0 40 14" aria-hidden="true" focusable="false">
      <polyline points={points.join(' ')} fill="none" strokeWidth="1.4" strokeLinejoin="round" strokeLinecap="round" />
    </svg>
  );
}

function anyOffshore(data: Forecast | null, indexes: number[]) {
  return indexes.some(index => reading(data, OFFSHORE_KEY, index) === 1);
}

const WEATHER_ROWS: Row[] = [
  {
    key: 'wind_direction_10m',
    group: 'Air',
    label: 'Direction',
    unit: '',
    tier: 'lead',
    render: (data, index) => arrowCell(data, 'wind_direction_10m', index, reading(data, OFFSHORE_KEY, index) === 1),
  },
  { key: 'wind_speed_10m', group: 'Air', label: 'Wind', unit: 'kt', tier: 'lead', render: (data, index, near) => windCell(data, 'wind_speed_10m', index, near) },
  { key: 'wind_gusts_10m', group: 'Air', label: 'Gusts', unit: 'kt', tier: 'lead', render: (data, index, near) => windCell(data, 'wind_gusts_10m', index, near) },
  {
    key: 'temperature_2m',
    group: 'Air',
    label: 'Temp',
    unit: '°C',
    tier: 'normal',
    render: (data, index, near) => tintCell(data, 'temperature_2m', index, near),
  },
  { key: 'pressure_msl', group: 'Air', label: 'Pressure', unit: 'hPa', tier: 'reference', render: (data, index) => numberCell(data, 'pressure_msl', index, value => Math.round(value)) },
  {
    key: 'precipitation',
    group: 'Air',
    label: 'Rain',
    unit: 'mm',
    tier: 'normal',
    /*
     * Eight cells reading "0.0" is not information, it is filler that the eye
     * skips — which is why this row may as well not have been here on a dry day.
     * A dry hour is now an empty drop and nothing else; a wet one fills in and
     * states the amount, with the tint scaled to how much.
     */
    render: (data, index) => numberCell(data, 'precipitation', index, value => (value < 0.05
      ? <span className="rain-cell dry" aria-label="no rain">·</span>
      : (
        <span className="rain-cell wet" style={{ '--wet': `${Math.min(100, value * 45).toFixed(0)}%` } as CSSProperties}>
          <b>{value.toFixed(1)}</b>
        </span>
      ))),
  },
  {
    key: 'cloud_cover',
    group: 'Air',
    label: 'Clouds',
    unit: '%',
    tier: 'reference',
    // A filled disc rather than a percentage: nobody reads "38" as a sky.
    render: (data, index) => numberCell(data, 'cloud_cover', index, value => (
      <span className="cloud-dial" style={{ '--cover': `${Math.round(value)}%` } as CSSProperties} aria-label={`${Math.round(value)} percent cloud`} />
    )),
  },
];

// Shown only for the mean: a mean is worth no more than the agreement behind
// it, so the spread and the number of contributing models sit in the table.
const AGREEMENT_ROWS: Row[] = [
  {
    key: 'wind_speed_10m' + SPREAD_SUFFIX,
    group: 'Agreement',
    label: 'Wind spread',
    unit: 'kt',
    tier: 'normal',
    render: (data, index) => numberCell(data, 'wind_speed_10m' + SPREAD_SUFFIX, index,
      value => <span className={`agreement ${value < 3 ? 'good' : value < 6 ? 'fair' : 'poor'}`}>{value.toFixed(1)}</span>),
  },
  {
    key: 'wind_speed_10m' + COUNT_SUFFIX,
    group: 'Agreement',
    label: 'Models used',
    unit: `of ${MODEL_KEYS.length}`,
    tier: 'reference',
    render: (data, index) => numberCell(data, 'wind_speed_10m' + COUNT_SUFFIX, index, value => String(value)),
  },
];


const MARINE_ROWS: Row[] = [
  { key: 'wave_direction', group: 'Sea', label: 'Direction', unit: '', tier: 'normal', render: (data, index) => arrowCell(data, 'wave_direction', index) },
  {
    key: 'wave_height',
    group: 'Sea',
    label: 'Waves',
    unit: 'm',
    tier: 'lead',
    render: (data, index, near) => waveCell(data, 'wave_height', index, near),
  },
  { key: 'wave_period', group: 'Sea', label: 'Period', unit: 's', tier: 'lead', render: (data, index) => numberCell(data, 'wave_period', index, value => value.toFixed(0)) },
  { key: 'sea_surface_temperature', group: 'Sea', label: 'Water', unit: '°C', tier: 'normal', render: (data, index, near) => tintCell(data, 'sea_surface_temperature', index, near) },
  { key: 'swell_wave_height', group: 'Sea', label: 'Swell', unit: 'm', tier: 'normal', render: (data, index, near) => spectrumCell(data, 'swell_wave_height', index, near, waveTone, value => value.toFixed(1)) },
  { key: 'swell_wave_period', group: 'Sea', label: 'Swell period', unit: 's', tier: 'normal', render: (data, index) => numberCell(data, 'swell_wave_period', index, value => value.toFixed(0)) },
  {
    key: 'wind_wave_height',
    group: 'Sea',
    label: 'Wind wave',
    unit: 'm',
    tier: 'normal',
    // The same ramp as the swell row above it on purpose: the two are only
    // worth reading against each other, and they cannot be compared by eye if
    // one is painted and the other is a bare number. A green swell over a red
    // wind wave is chop; the other way round is a session.
    render: (data, index, near) => spectrumCell(data, 'wind_wave_height', index, near, waveTone, value => value.toFixed(1)),
  },
  {
    key: 'wave_height' + SPREAD_SUFFIX,
    group: 'Sea',
    label: 'Model split',
    unit: 'm',
    tier: 'reference',
    /*
     * How far apart the wave models were at that hour. Until this release the
     * sea came from one model and this row could not have existed; the number
     * shown above is now their mean, and this says how much of an agreement
     * that mean represents.
     */
    render: (data, index) => numberCell(data, 'wave_height' + SPREAD_SUFFIX, index, value => value.toFixed(2)),
  },
  { key: 'ocean_current_velocity', group: 'Sea', label: 'Current', unit: 'km/h', tier: 'reference', render: (data, index) => numberCell(data, 'ocean_current_velocity', index, value => value.toFixed(2)) },
  { key: 'sea_level_height_msl', group: 'Sea', label: 'Sea level', unit: 'm', tier: 'reference', render: (data, index) => numberCell(data, 'sea_level_height_msl', index, value => value.toFixed(2)) },
];

const MODEL_WIND_ROWS: Row[] = MODEL_KEYS.map(model => ({
  key: `${MODEL_ROW_PREFIX}${model}:wind_speed_10m`,
  group: 'Wind by model',
  label: model,
  unit: MODEL_META[model].provider,
  tier: 'normal',
  render: (data, index, near) => windCell(data, `${MODEL_ROW_PREFIX}${model}:wind_speed_10m`, index, near),
}));

const COLUMN_WIDTH = 58;

/** Rows whose shape means something, and whose name leaves room for it. */
const SHAPED = new Set(['wind_speed_10m', 'wind_gusts_10m', 'temperature_2m', 'pressure_msl', 'wave_height', 'swell_wave_height', 'ocean_current_velocity']);

type Column = { index: number; date: string; night: boolean; current: boolean; dayStart: boolean; suits: boolean };

/**
 * One row of readings. Memoised because the table is some three thousand cells
 * and following a scroll from day to day re-renders everything around it.
 */
const RowCells = memo(function RowCells({ data, row, columns }: { data: Forecast | null; row: Row; columns: Column[] }) {
  return columns.map((column, position) => (
    <div
      className={`table-cell ${row.tier}${column.night ? ' night' : ''}${column.current ? ' current' : ''}${column.dayStart ? ' day-start' : ''}`}
      key={column.index}
    >
      {row.render(data, column.index, {
        before: position > 0 ? columns[position - 1].index : null,
        after: position < columns.length - 1 ? columns[position + 1].index : null,
      })}
    </div>
  ));
});

function ReadingTable({ data, columns, ensembleDays, shapeDate, jump, nowIndex, rows: candidates, subject, footnote, onVisibleDate }: {
  data: Forecast | null;
  columns: { index: number; date: string }[];
  ensembleDays: Set<string>;
  /** The day whose shape the little lines beside the labels trace. */
  shapeDate?: string;
  /** A request to go to a day: a new object each time, so asking twice works twice. */
  jump: { date: string } | null;
  nowIndex: number;
  rows: Row[];
  subject: string;
  footnote?: { group: string; text: string };
  onVisibleDate?: (date: string) => void;
}) {
  const header = useRef<HTMLDivElement | null>(null);
  const headerGrid = useRef<HTMLDivElement | null>(null);
  const scroller = useRef<HTMLDivElement | null>(null);
  const indexes = useMemo(() => columns.map(column => column.index), [columns]);
  const shapeIndexes = useMemo(() => indexesForDate(data, shapeDate), [data, shapeDate]);

  /**
   * Only the body scrolls; the header strip is shifted to match.
   *
   * The dates and hours live in their own strip so they can pin to the top of
   * the page while the page itself does the vertical scrolling. Two scrollers
   * syncing each other's scrollLeft needs a guard flag and drifts on a dropped
   * frame; one scroller and a transform cannot, and it never re-renders.
   */
  const followHeader = (left: number) => {
    const grid = headerGrid.current;
    if (grid) grid.style.transform = `translateX(${-left}px)`;
  };
  /**
   * The day chips follow the scroll, not just the other way round. The label
   * column is pinned over the left edge, so the leading column not hidden
   * behind it is the one the reader is on.
   */
  const onBodyScroll = (event: React.UIEvent<HTMLDivElement>) => {
    const left = event.currentTarget.scrollLeft;
    followHeader(left);
    if (!onVisibleDate) return;
    // Half a column of slack: a jump can land a fraction short of the edge.
    const column = columns[Math.min(columns.length - 1, Math.floor(left / COLUMN_WIDTH + 0.5))];
    if (column) onVisibleDate(column.date);
  };

  /**
   * Runs for a tap only, never for a scroll. It used to follow the lit day, and
   * since scrolling lights the day too, dragging back across midnight threw the
   * table a whole day to the left.
   *
   * The jump is instant. `behavior: 'smooth'` was silently doing nothing here,
   * which is also what it does for anyone who has asked for reduced motion.
   */
  useEffect(() => {
    const box = scroller.current;
    if (!box || !jump) return;
    const at = columns.findIndex(column => column.date === jump.date);
    if (at < 0) return;
    box.scrollLeft = at * COLUMN_WIDTH;
    followHeader(box.scrollLeft);
    // Deliberately not on `columns`: a refresh must not drag the reader back.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jump]);

  const rows = useMemo(() => candidates.filter(row => hasVisibleData(data, row.key, indexes)), [candidates, data, indexes]);
  const missing = candidates.filter(row => !rows.includes(row));
  const missingCopy = [...new Set(missing.map(row => row.group))].map(group => {
    const absent = missing.filter(row => row.group === group);
    return absent.length === candidates.filter(row => row.group === group).length
      ? `no ${group.toLowerCase()} data`
      : `no ${absent.map(row => row.label.toLowerCase()).join(', ')}`;
  });

  // Runs of columns belonging to the same day, for the spanning date header.
  const spans: { date: string; from: number; count: number }[] = [];
  columns.forEach((column, position) => {
    const last = spans[spans.length - 1];
    if (last && last.date === column.date) last.count += 1;
    else spans.push({ date: column.date, from: position, count: 1 });
  });

  const marked = useMemo<Column[]>(() => {
    const now = indexes.includes(nowIndex)
      ? nowIndex
      : indexes.reduce<number | null>((best, index) => (
        index <= nowIndex && (best === null || index > best) ? index : best), null);
    return columns.map((column, position) => ({
      ...column,
      night: reading(data, 'is_day', column.index) === 0,
      current: column.index === now,
      dayStart: position > 0 && columns[position - 1].date !== column.date,
      suits: reading(data, MATCH_KEY, column.index) === 1,
    }));
  }, [columns, data, indexes, nowIndex]);

  if (!rows.length || !columns.length) {
    return <p className="notice">{subject} publishes no data for this range.</p>;
  }
  const grid = { '--cols': columns.length, '--col': `${COLUMN_WIDTH}px` } as CSSProperties;
  return (
    <div className="reading-table">
      <div className="table-head-strip" ref={header}>
        <div className="table-grid" ref={headerGrid} style={grid}>
          <div className="table-day table-label corner" />
          {spans.map(span => {
            const label = dayLabel(span.date);
            return (
              <div
                className={`table-day${span.from === 0 ? '' : ' day-start'}`}
                style={{ gridColumn: `span ${span.count}` }}
                key={span.date}
              >
                {/* Pinned inside its own span, so the date stays put while you
                    scroll through that day's hours rather than sliding away. */}
                <span className="day-name">
                  <b>{label.dow}</b> {label.date}
                  {ensembleDays.has(span.date) && <i title="NOAA GEFS ensemble mean">long range</i>}
                </span>
              </div>
            );
          })}

          <div className="table-head table-label corner">Local time</div>
          {marked.map(column => (
            <div
              className={`table-head${column.night ? ' night' : ''}${column.current ? ' current' : ''}${column.suits ? ' suits' : ''}${column.dayStart ? ' day-start' : ''}`}
              key={column.index}
            >
              {formatHour(data?.hourly?.time?.[column.index])}
            </div>
          ))}
        </div>
      </div>
      <div className="table-body" ref={scroller} onScroll={onBodyScroll}>
        <div className="table-grid" style={grid}>
          {rows.map((row, rowPosition) => (
            <Fragment key={row.key}>
              {row.group !== rows[rowPosition - 1]?.group && <>
                <div className="table-group table-label">{row.group}</div>
                <div className="table-group-fill" />
              </>}
              <div className={`table-label ${row.tier}`}>
                <span className="label-text"><b>{row.label}</b><small>{row.unit}</small></span>
                {SHAPED.has(row.key) && <Sparkline data={data} seriesKey={row.key} indexes={shapeIndexes} tier={row.tier} />}
              </div>
              <RowCells data={data} row={row} columns={marked} />
            </Fragment>
          ))}
        </div>
      </div>
      <div className="table-notes">
        <p>Arrows show where wind and waves are heading, letters where they come from.
          {anyOffshore(data, indexes) && <> <span className="offshore-key">Orange</span> is offshore: blowing from the shore out to sea.</>}</p>
        {missingCopy.length > 0 && <p>Not published for this range: {missingCopy.join('; ')}.</p>}
        {footnote && rows.some(row => row.group === footnote.group) && <p>{footnote.text}</p>}
      </div>
    </div>
  );
}

/** The page's own outline while the first forecast loads, so nothing jumps when it lands. */
function LoadingForecast() {
  return (
    <div className="skeleton" role="status" aria-label="Loading forecast">
      <div className="bone tall" />
      <div className="bone line" />
      <div className="bone-row">{[0, 1, 2, 3].map(at => <div className="bone chip-bone" key={at} />)}</div>
      <div className="bone-row">{[0, 1, 2, 3, 4].map(at => <div className="bone day-bone" key={at} />)}</div>
      <div className="bone table-bone" />
    </div>
  );
}

function MapView({ location }: { location: Location }) {
  const span = 0.35;
  const bbox = `${location.longitude - span},${location.latitude - span},${location.longitude + span},${location.latitude + span}`;
  return (
    <section className="view-page map-page">
      <div className="view-heading"><h2>Where this forecast is for</h2><p>The pin is the exact point being calculated. Change the location at the top to move it.</p></div>
      <div className="map-frame">
        <iframe
          title={`Map of ${location.name}`}
          loading="lazy"
          referrerPolicy="no-referrer"
          src={`https://www.openstreetmap.org/export/embed.html?bbox=${encodeURIComponent(bbox)}&layer=mapnik&marker=${location.latitude},${location.longitude}`}
        />
        <div className="map-pin"><Icon name="pin" size={40} filled /><b>{location.name}</b></div>
      </div>
      <p className="hint">Map data © OpenStreetMap contributors.</p>
    </section>
  );
}

/**
 * The trips already in the diary, and what the forecast has done to them.
 *
 * Alerts are posted by the Android side, which is the only part of this that
 * runs when the app is closed. It writes its permission state back into
 * storage so this page can say what is actually true rather than assuring you
 * of notifications that were refused months ago and never arrive.
 */
function PlansView({ sessions, past, data, profiles, location, onAdd, onEdit, onRemove, onVisit }: {
  sessions: Session[];
  past: Session[];
  data: Forecast | null;
  profiles: Profile[];
  location: Location;
  onAdd: () => void;
  onEdit: (session: Session) => void;
  onRemove: (id: string) => void;
  onVisit: (place: Location) => void;
}) {
  const notify = readStorage(NOTIFY_STATE_KEY);
  const removeButton = (session: Session) => (
    <button type="button" className="remove-button" onClick={() => onRemove(session.id)} aria-label={`Remove ${session.label} on ${session.date}`}><Icon name="close" size={18} /></button>
  );
  const headOf = (session: Session) => {
    const day = dayLabel(session.date);
    return `${session.label} · ${day.dow} ${day.date}${session.time ? ` · ${session.time}` : ''}`;
  };
  return (
    <section className="view-page">
      <div className="view-heading">
        <h2>Planned sessions</h2>
        <p>Each one is checked against the forecast, and you hear about it when it turns, for better or worse.</p>
      </div>

      {notify === 'denied' && (
        <p className="notice warn" role="alert">
          <Icon name="warn" size={18} />
          <span>Notifications are blocked, so sessions are only checked while the app is open.
            Turn them on for WeatherDeck in Android settings.</span>
        </p>
      )}

      <button type="button" className="primary-action" onClick={onAdd}><Icon name="plus" size={20} />Plan a session</button>

      {sessions.length === 0 && past.length === 0 && (
        <div className="empty-state small">
          <Icon name="plans" size={40} />
          <p>Nothing planned yet. Add a date and an activity, and the hour if you know when you will be on the water.</p>
        </div>
      )}

      {sessions.map(session => {
        const profile = profiles.find(entry => entry.key === session.profile);
        if (!profile) return null;
        if (!samePlace(session.place, location)) {
          return (
            <article className="session-row far" key={session.id}>
              <button type="button" className="session-body" onClick={() => onVisit(session.place)}>
                <span className="plan-head">{headOf(session)}</span>
                <strong>In {session.place.name}</strong>
                <small>Still checked in the background. Tap to open {session.place.name} and see how it looks.</small>
              </button>
              {removeButton(session)}
            </article>
          );
        }
        const now = sessionReading(data, session, profile);
        const state = sessionState(session, now);
        const reach = coversDate(data, session.date);
        const about = describeSession(data, session, now, state, profiles);
        const at = indexAtHour(data, session.date, session.time);
        const agreement = agreementOver(data, at === null ? indexesForDate(data, session.date) : [at]);
        const moved = (was: number | null, is: number | null, digits: number, name: string) =>
          (was === null || is === null || Math.abs(was - is) < (digits ? 0.05 : 0.5)
            ? null
            : `${name} ${was.toFixed(digits)} to ${is.toFixed(digits)}`);
        const change = clauses(moved(session.wind, now.wind, 0, 'wind'), moved(session.wave, now.wave, 1, 'sea'));
        return (
          <article className={`session-row ${reach ? about.tone : 'far'}`} key={session.id}>
            <button type="button" className="session-body" onClick={() => onEdit(session)}>
              <span className="plan-head">{headOf(session)}</span>
              {reach ? (
                <>
                  <strong>{about.lead}{about.aside && <span>{about.aside}</span>}</strong>
                  {about.why && <small className="plan-why">{about.why}</small>}
                  <small className="sentence">{about.readings || 'No readings yet'}</small>
                  {change && <small>Since {dayLabel(localDateOf(session.setAt)).dow}: {change}</small>}
                  <AgreementNote agreement={agreement} />
                </>
              ) : (
                <>
                  <strong>Waiting for a forecast</strong>
                  <small>Forecasts reach about two weeks ahead. You will be told when the first one covers this day.</small>
                </>
              )}
            </button>
            {removeButton(session)}
          </article>
        );
      })}

      {past.length > 0 && (
        <>
          <h3 className="past-heading">Been and gone</h3>
          {past.map(session => (
            <article className="session-row past" key={session.id}>
              <div className="session-body"><span className="plan-head">{headOf(session)}</span></div>
              {removeButton(session)}
            </article>
          ))}
        </>
      )}
      {notify === 'granted' && sessions.length > 0 && (
        <p className="hint">Alerts are on. Sessions are checked a few times a day.</p>
      )}
    </section>
  );
}

function SavedView({ favorites, onSelect, onGps, onRemove, gpsError }: { favorites: Location[]; onSelect: (location: Location) => void; onGps: () => void; onRemove: (location: Location) => void; gpsError: string }) {
  return (
    <section className="view-page">
      <div className="view-heading"><h2>Saved spots</h2><p>Kept on this phone. Tap one to see its forecast.</p></div>
      <div className="saved-row">
        <button type="button" className="saved-location" onClick={onGps}>
          <Icon name="gps" />
          <span><b>Current location</b><small>Uses GPS</small></span>
        </button>
      </div>
      {gpsError && <p className="notice warn" role="alert"><Icon name="warn" size={18} /><span>{gpsError}</span></p>}
      {favorites.length === 0 && <p className="hint">No saved spots yet. Tap the star beside a location's name to keep it here.</p>}
      {favorites.map(favorite => (
        <div className="saved-row" key={locationId(favorite)}>
          <button type="button" className="saved-location" onClick={() => onSelect(favorite)}>
            <Icon name="pin" />
            <span><b>{favorite.name}</b><small>{favorite.country || `${favorite.latitude.toFixed(2)}, ${favorite.longitude.toFixed(2)}`}</small></span>
          </button>
          <button type="button" className="remove-button" onClick={() => onRemove(favorite)} aria-label={`Remove ${favorite.name}`}><Icon name="close" size={18} /></button>
        </div>
      ))}
    </section>
  );
}
