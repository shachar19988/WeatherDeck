package com.weatherdeck.personal;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import org.json.JSONObject;

/**
 * The Android half of app/rules.ts and app/shore.ts, line for line.
 *
 * The thresholds still come from the interface as plain numbers. What lives
 * here is only how they are applied, and that has to exist twice because the
 * interface is not running when a planned day is checked. Both halves are run
 * against tests/rules-cases.json and tests/shore-cases.json, so a change to one
 * that is not made to the other fails the build.
 */
final class PlanRules {
    static final int SECTORS = 16;

    /** One hour's readings. Null means nobody published it, never zero. */
    static final class Hour {
        Double wind, gust, wave, period, water, swell, swellPeriod, windWave;
        boolean offshore;
        boolean daylight;
    }

    static final class Failure {
        final String key;
        final Double value;

        Failure(String key, Double value) {
            this.key = key;
            this.value = value;
        }
    }

    private PlanRules() {
    }

    static List<Failure> failures(Hour at, JSONObject limits) {
        List<Failure> found = new ArrayList<>();
        if (limits.optBoolean("daylight") && !at.daylight) found.add(new Failure("dark", null));
        if (limits.optBoolean("noOffshore") && at.offshore) found.add(new Failure("offshore", null));

        if (limits.has("windMin") || limits.has("windMax")) {
            if (at.wind == null) found.add(new Failure("no-wind-data", null));
            else {
                if (at.wind > limits.optDouble("windMax")) found.add(new Failure("wind", at.wind));
                if (at.wind < limits.optDouble("windMin")) found.add(new Failure("calm", at.wind));
            }
        }
        // A limit that is absent reads as NaN, and every comparison with NaN is
        // false, so a missing threshold can never reject anything.
        if (at.gust != null && at.gust >= limits.optDouble("gustMax")) found.add(new Failure("gust", at.gust));

        if (limits.has("waveMin") || limits.has("waveMax")) {
            if (at.wave == null) found.add(new Failure("no-sea-data", null));
            else {
                if (at.wave >= limits.optDouble("waveMax")) found.add(new Failure("sea", at.wave));
                if (at.wave < limits.optDouble("waveMin")) found.add(new Failure("flat", at.wave));
            }
        }
        if (limits.has("swellMin") || limits.has("swellMax")) {
            if (at.swell == null) found.add(new Failure("no-swell-data", null));
            else {
                if (at.swell >= limits.optDouble("swellMax")) found.add(new Failure("swell", at.swell));
                if (at.swell < limits.optDouble("swellMin")) found.add(new Failure("no-swell", at.swell));
            }
        }
        if (limits.has("swellPeriodMin")) {
            if (at.swellPeriod == null) found.add(new Failure("no-period-data", null));
            else if (at.swellPeriod < limits.optDouble("swellPeriodMin")) found.add(new Failure("short-swell", at.swellPeriod));
        }
        if (at.windWave != null && at.windWave >= limits.optDouble("windWaveMax")) found.add(new Failure("chop", at.windWave));
        if (limits.has("periodMin")) {
            if (at.period == null) found.add(new Failure("no-period-data", null));
            else if (at.period < limits.optDouble("periodMin")) found.add(new Failure("short-period", at.period));
        }
        if (limits.has("waterMin")) {
            if (at.water == null) found.add(new Failure("no-water-data", null));
            else if (at.water < limits.optDouble("waterMin")) found.add(new Failure("cold", at.water));
        }
        return found;
    }

    /** Limits that turn on the sea; without one, a failed marine request is no obstacle. */
    static boolean needsSea(JSONObject limits) {
        for (String key : new String[]{"waveMin", "waveMax", "swellMin", "swellMax", "swellPeriodMin",
                "windWaveMax", "periodMin", "waterMin"}) {
            if (limits.has(key)) return true;
        }
        return false;
    }

    /** Every reading that was never published is worded "no … data" by words(). */
    static boolean isMissing(String reason) {
        return reason != null && reason.startsWith("no ") && reason.endsWith(" data");
    }

    /**
     * The rule that costs a day the most, in a few words, or null when an hour
     * fits. Dark hours are ignored while the day has any light; see
     * bindingFailure in rules.ts for why.
     */
    static String reason(List<Hour> hours, JSONObject limits) {
        List<List<Failure>> each = new ArrayList<>();
        boolean light = false;
        for (Hour hour : hours) {
            List<Failure> list = failures(hour, limits);
            if (list.isEmpty()) return null;
            if (!"dark".equals(list.get(0).key)) light = true;
            each.add(list);
        }
        Map<String, Integer> tally = new LinkedHashMap<>();
        for (List<Failure> list : each) {
            if (light && "dark".equals(list.get(0).key)) continue;
            for (Failure failure : list) tally.merge(failure.key, 1, Integer::sum);
        }
        String top = null;
        for (Map.Entry<String, Integer> entry : tally.entrySet()) {
            if (top == null || entry.getValue() > tally.get(top)) top = entry.getKey();
        }
        return top == null ? null : words(top);
    }

    static String words(String key) {
        switch (key) {
            case "dark": return "after dark";
            case "offshore": return "offshore wind";
            case "wind": return "too much wind";
            case "calm": return "too little wind";
            case "gust": return "strong gusts";
            case "sea": return "sea too high";
            case "flat": return "sea too flat";
            case "swell": return "swell too big";
            case "no-swell": return "not enough swell";
            case "short-swell":
            case "short-period": return "waves too close together";
            case "chop": return "too much chop";
            case "cold": return "water too cold";
            default: return key.replace('-', ' ').replace("no water data", "no water temperature data").replace("no period data", "no wave period data").toLowerCase(Locale.US);
        }
    }

    static int sectorOf(double bearing) {
        // Math.round rounds halves up, as JavaScript's does.
        return (int) (Math.round((((bearing % 360) + 360) % 360) / (360.0 / SECTORS)) % SECTORS);
    }

    /** @param water sixteen compass sectors, true where there is open water; null when unknown. */
    static boolean isOffshore(boolean[] water, Double windFrom) {
        if (water == null || water.length != SECTORS || windFrom == null) return false;
        int from = sectorOf(windFrom);
        boolean fromLand = !water[from]
                && (!water[(from + SECTORS - 1) % SECTORS] || !water[(from + 1) % SECTORS]);
        return fromLand && water[sectorOf(windFrom + 180)];
    }
}
