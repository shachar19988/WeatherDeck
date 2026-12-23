package com.weatherdeck.personal;

import java.io.IOException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * The forecast one spot's planned sessions are judged by, put together the way
 * the planner puts it together: the model chosen in the app (or the average of
 * all six), the long-range ensemble where that runs out, the wave models
 * averaged, and the wind's bearing held against the coastline.
 *
 * It used to ask for Open-Meteo's default model for one day at a time, so a
 * notification could disagree with the screen about the same hour. Requests now
 * match the ones in weather-app.tsx, and one set serves every session at a spot.
 */
final class PlanForecast {
    /** Kept in step with WAVE_MODELS in the interface; see the note there. */
    private static final String WAVE_MODELS = "ecmwf_wam025,gwam,ewam,ncep_gfswave016,meteofrance_wave";
    private static final String AIR = "wind_speed_10m,wind_gusts_10m,wind_direction_10m";
    private static final String[] WAVES = {"wave_height", "swell_wave_height", "swell_wave_period", "wind_wave_height"};

    interface Source {
        JSONObject fetch(String url) throws IOException, JSONException;
    }

    private final Map<String, PlanRules.Hour> hours = new HashMap<>();
    /** False when the sea could not be asked for, which is not the same as there being none. */
    final boolean seaKnown;

    private PlanForecast(boolean seaKnown) {
        this.seaKnown = seaKnown;
    }

    /** Throws when the air forecast is unreachable: no answer is not a bad forecast. */
    static PlanForecast load(Source source, double latitude, double longitude, List<String> models, boolean[] water)
            throws IOException, JSONException {
        String spot = "?latitude=" + latitude + "&longitude=" + longitude + "&timezone=auto";
        JSONObject air = source.fetch("https://api.open-meteo.com/v1/forecast" + spot
                + "&hourly=" + AIR + ",is_day&forecast_days=16&wind_speed_unit=kn"
                + "&models=" + String.join(",", models)).getJSONObject("hourly");

        JSONObject far = null;
        try {
            far = source.fetch("https://ensemble-api.open-meteo.com/v1/ensemble" + spot
                    + "&hourly=" + AIR + "&forecast_days=21&wind_speed_unit=kn"
                    + "&models=ncep_gefs05_ensemble_mean").optJSONObject("hourly");
        } catch (IOException unreachable) {
            // The days it would have covered stay without a forecast this time.
        }

        JSONObject sea = null;
        JSONObject waves = null;
        boolean seaKnown = true;
        try {
            String marine = "https://marine-api.open-meteo.com/v1/marine" + spot + "&forecast_days=16&hourly=";
            sea = source.fetch(marine + String.join(",", WAVES) + ",wave_period,sea_surface_temperature")
                    .optJSONObject("hourly");
            waves = source.fetch(marine + String.join(",", WAVES) + "&models=" + WAVE_MODELS)
                    .optJSONObject("hourly");
        } catch (WidgetData.Refused inland) {
            // Answered, and the answer is that there is no sea here.
        } catch (IOException unreachable) {
            seaKnown = false;
        }

        PlanForecast forecast = new PlanForecast(seaKnown);
        forecast.addAir(air, far, water);
        forecast.addSea(sea, waves);
        return forecast;
    }

    /** The hours of one day, or an empty list when no model reaches it. */
    List<PlanRules.Hour> day(String date) {
        List<PlanRules.Hour> found = new ArrayList<>();
        boolean any = false;
        for (int hour = 0; hour < 24; hour++) {
            PlanRules.Hour at = hours.get(date + String.format(java.util.Locale.US, "T%02d:00", hour));
            if (at == null) continue;
            found.add(at);
            any |= at.wind != null;
        }
        return any ? found : Collections.emptyList();
    }

    /** One hour, or null when the forecast does not reach it. */
    PlanRules.Hour at(String date, String time) {
        PlanRules.Hour hour = time.length() < 2 ? null : hours.get(date + "T" + time.substring(0, 2) + ":00");
        return hour == null || hour.wind == null ? null : hour;
    }

    private void addAir(JSONObject near, JSONObject far, boolean[] water) throws JSONException {
        Map<String, Integer> nearAt = positions(near);
        Map<String, Integer> farAt = positions(far);
        List<String> stamps = new ArrayList<>(nearAt.keySet());
        for (String stamp : farAt.keySet()) if (!nearAt.containsKey(stamp)) stamps.add(stamp);
        Collections.sort(stamps);

        // The ensemble publishes no daylight. The last day that has it is
        // reused by hour, exactly as carryDaylight does in the interface.
        Map<String, Boolean> light = new HashMap<>();
        for (String stamp : stamps) {
            Double lit = first(near, "is_day", nearAt.get(stamp));
            if (lit != null) light.put(stamp.substring(11), lit > 0.5);
        }
        for (String stamp : stamps) {
            Integer here = nearAt.get(stamp);
            Integer there = farAt.get(stamp);
            PlanRules.Hour hour = new PlanRules.Hour();
            hour.wind = orElse(mean(near, "wind_speed_10m", here), mean(far, "wind_speed_10m", there));
            hour.gust = orElse(mean(near, "wind_gusts_10m", here), mean(far, "wind_gusts_10m", there));
            Double from = orElse(bearing(near, here), bearing(far, there));
            hour.offshore = PlanRules.isOffshore(water, from);
            Double lit = first(near, "is_day", here);
            hour.daylight = lit != null ? lit > 0.5 : Boolean.TRUE.equals(light.get(stamp.substring(11)));
            hours.put(stamp, hour);
        }
    }

    private void addSea(JSONObject sea, JSONObject waves) throws JSONException {
        Map<String, Integer> wavesAt = positions(waves);
        for (Map.Entry<String, Integer> entry : positions(sea).entrySet()) {
            PlanRules.Hour hour = hours.get(entry.getKey());
            if (hour == null) continue;
            Integer at = entry.getValue();
            Integer other = wavesAt.get(entry.getKey());
            hour.period = mean(sea, "wave_period", at);
            hour.water = mean(sea, "sea_surface_temperature", at);
            hour.wave = wave(sea, at, waves, other, WAVES[0]);
            hour.swell = wave(sea, at, waves, other, WAVES[1]);
            hour.swellPeriod = wave(sea, at, waves, other, WAVES[2]);
            hour.windWave = wave(sea, at, waves, other, WAVES[3]);
        }
    }

    /** The wave models' average; the single-model series only when none of them carry the variable. */
    private static Double wave(JSONObject sea, Integer at, JSONObject waves, Integer other, String key) {
        return members(waves, key).isEmpty() ? mean(sea, key, at) : mean(waves, key, other);
    }

    private static Map<String, Integer> positions(JSONObject hourly) throws JSONException {
        Map<String, Integer> found = new HashMap<>();
        JSONArray stamps = hourly == null ? null : hourly.optJSONArray("time");
        for (int i = 0; stamps != null && i < stamps.length(); i++) found.put(stamps.getString(i), i);
        return found;
    }

    /**
     * Every series for a variable. One model answers as plain "wind_speed_10m";
     * several answer as "wind_speed_10m_gfs_seamless" and so on.
     */
    private static List<JSONArray> members(JSONObject hourly, String key) {
        List<JSONArray> found = new ArrayList<>();
        if (hourly == null) return found;
        JSONArray only = hourly.optJSONArray(key);
        if (only != null) {
            found.add(only);
            return found;
        }
        for (Iterator<String> names = hourly.keys(); names.hasNext(); ) {
            String name = names.next();
            JSONArray series = name.startsWith(key + "_") ? hourly.optJSONArray(name) : null;
            if (series != null) found.add(series);
        }
        return found;
    }

    private static List<Double> values(JSONObject hourly, String key, Integer index) {
        List<Double> found = new ArrayList<>();
        if (index == null) return found;
        for (JSONArray series : members(hourly, key)) {
            if (index >= series.length() || series.isNull(index)) continue;
            double value = series.optDouble(index, Double.NaN);
            if (!Double.isNaN(value)) found.add(value);
        }
        return found;
    }

    private static Double first(JSONObject hourly, String key, Integer index) {
        List<Double> found = values(hourly, key, index);
        return found.isEmpty() ? null : found.get(0);
    }

    private static Double mean(JSONObject hourly, String key, Integer index) {
        List<Double> found = values(hourly, key, index);
        if (found.isEmpty()) return null;
        double total = 0;
        for (double value : found) total += value;
        return total / found.size();
    }

    /** Bearings are averaged as unit vectors: the mean of 350 and 10 is north, not south. */
    private static Double bearing(JSONObject hourly, Integer index) {
        List<Double> found = values(hourly, "wind_direction_10m", index);
        if (found.isEmpty()) return null;
        double x = 0;
        double y = 0;
        for (double value : found) {
            x += Math.cos(Math.toRadians(value));
            y += Math.sin(Math.toRadians(value));
        }
        return x == 0 && y == 0 ? null : (Math.toDegrees(Math.atan2(y, x)) + 360) % 360;
    }

    private static Double orElse(Double value, Double fallback) {
        return value == null ? fallback : value;
    }
}
