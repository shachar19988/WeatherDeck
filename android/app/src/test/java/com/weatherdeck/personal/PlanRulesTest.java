package com.weatherdeck.personal;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

/** The cases are the interface's own: tests/rules.test.ts and tests/shore.test.ts read the same files. */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 34)
public class PlanRulesTest {
    private static JSONArray cases(String name) throws Exception {
        return new JSONArray(new String(Files.readAllBytes(Paths.get("../../tests/" + name)), StandardCharsets.UTF_8));
    }

    private static Double number(JSONObject from, String key) {
        return from.isNull(key) ? null : from.optDouble(key);
    }

    private static PlanRules.Hour hour(JSONObject at) {
        PlanRules.Hour hour = new PlanRules.Hour();
        hour.wind = number(at, "wind");
        hour.gust = number(at, "gust");
        hour.wave = number(at, "wave");
        hour.period = number(at, "period");
        hour.water = number(at, "water");
        hour.swell = number(at, "swell");
        hour.swellPeriod = number(at, "swellPeriod");
        hour.windWave = number(at, "windWave");
        hour.offshore = at.optBoolean("offshore");
        hour.daylight = at.optBoolean("daylight");
        return hour;
    }

    @Test
    public void agreesWithTheInterfaceOnEveryRule() throws Exception {
        JSONArray cases = cases("rules-cases.json");
        for (int i = 0; i < cases.length(); i++) {
            JSONObject given = cases.getJSONObject(i);
            List<String> found = new ArrayList<>();
            for (PlanRules.Failure failure : PlanRules.failures(hour(given.getJSONObject("at")), given.getJSONObject("limits"))) {
                found.add(failure.key);
            }
            List<String> expected = new ArrayList<>();
            for (int k = 0; k < given.getJSONArray("fails").length(); k++) expected.add(given.getJSONArray("fails").getString(k));
            assertEquals(given.getString("name"), expected, found);
        }
    }

    @Test
    public void agreesWithTheInterfaceOnOffshoreWind() throws Exception {
        JSONArray cases = cases("shore-cases.json");
        for (int i = 0; i < cases.length(); i++) {
            JSONObject given = cases.getJSONObject(i);
            boolean[] water = null;
            if (!given.isNull("water")) {
                water = new boolean[16];
                for (int k = 0; k < 16; k++) water[k] = given.getJSONArray("water").getBoolean(k);
            }
            assertEquals(given.getString("name"), given.getBoolean("offshore"), PlanRules.isOffshore(water, number(given, "windFrom")));
        }
    }

    @Test
    public void aWinterNightDoesNotHideTheWind() throws Exception {
        JSONObject given = cases("rules-cases.json").getJSONObject(0);
        PlanRules.Hour night = hour(given.getJSONObject("at"));
        night.daylight = false;
        PlanRules.Hour windy = hour(given.getJSONObject("at"));
        windy.wind = 20.0;
        List<PlanRules.Hour> day = new ArrayList<>(Collections.nCopies(14, night));
        day.add(windy);
        assertEquals("too much wind", PlanRules.reason(day, given.getJSONObject("limits")));
        assertNull(PlanRules.reason(Arrays.asList(night, hour(given.getJSONObject("at"))), given.getJSONObject("limits")));
    }

    @Test
    public void aGapInTheForecastIsNotBadWeather() throws Exception {
        JSONObject given = cases("rules-cases.json").getJSONObject(0);
        for (String key : new String[]{"no-wind-data", "no-sea-data", "no-swell-data", "no-period-data", "no-water-data"}) {
            assertEquals(key, true, PlanRules.isMissing(PlanRules.words(key)));
        }
        PlanRules.Hour windy = hour(given.getJSONObject("at"));
        windy.wind = 20.0;
        assertEquals(false, PlanRules.isMissing(PlanRules.reason(Collections.singletonList(windy), given.getJSONObject("limits"))));
    }
}
