package com.weatherdeck.personal;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.assertThrows;

import java.io.IOException;
import java.util.Arrays;
import java.util.Collections;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 34)
public class PlanForecastTest {
    private static final String TIMES = "'time':['2026-12-24T10:00','2026-12-24T11:00']";
    private static final String AIR = "{'hourly':{" + TIMES
            + ",'wind_speed_10m_a':[8,null],'wind_speed_10m_b':[12,null]"
            + ",'wind_direction_10m_a':[350,null],'wind_direction_10m_b':[10,null]"
            + ",'wind_gusts_10m_a':[15,null],'is_day_a':[1,1],'is_day_b':[1,1]}}";
    private static final String FAR = "{'hourly':{'time':['2026-12-24T10:00','2026-12-24T11:00','2026-12-25T10:00']"
            + ",'wind_speed_10m':[30,9,7],'wind_gusts_10m':[40,14,11],'wind_direction_10m':[90,90,90]}}";
    private static final String SEA = "{'hourly':{" + TIMES
            + ",'wave_height':[9,9],'swell_wave_height':[0.4,0.4],'wave_period':[5,5],'sea_surface_temperature':[20.5,20.4]}}";
    private static final String WAVES = "{'hourly':{" + TIMES + ",'wave_height_gwam':[0.4,0.5],'wave_height_ewam':[0.6,null]}}";

    private static PlanForecast load(String sea) throws Exception {
        return PlanForecast.load(url -> {
            if (url.contains("ensemble-api")) return new JSONObject(FAR);
            if (!url.contains("marine-api")) return new JSONObject(AIR);
            if ("refused".equals(sea)) throw new WidgetData.Refused(400);
            if (sea == null) throw new IOException("offline");
            return new JSONObject(url.contains("&models=") ? WAVES : sea);
        }, 32.8, 35, Arrays.asList("a", "b"), null);
    }

    @Test
    public void averagesTheModelsTheAppAverages() throws Exception {
        PlanRules.Hour ten = load(SEA).at("2026-12-24", "10:00");
        assertEquals(10, ten.wind, 1e-9);
        assertEquals(15, ten.gust, 1e-9);
        assertEquals(0.5, ten.wave, 1e-9);
        // No wave model carries swell here, so the single series stands in.
        assertEquals(0.4, ten.swell, 1e-9);
        assertEquals(20.5, ten.water, 1e-9);
        assertTrue(ten.daylight);
    }

    @Test
    public void theEnsembleTakesOverHourByHour() throws Exception {
        PlanForecast forecast = load(SEA);
        assertEquals(9, forecast.at("2026-12-24", "11:00").wind, 1e-9);
        PlanRules.Hour next = forecast.at("2026-12-25", "10:00");
        assertEquals(7, next.wind, 1e-9);
        assertTrue("daylight carried by hour", next.daylight);
        assertNull("no sea forecast is not a calm sea", next.wave);
        assertTrue(forecast.day("2027-02-05").isEmpty());
    }

    @Test
    public void unreachableIsNotTheSameAsInland() throws Exception {
        assertFalse(load(null).seaKnown);
        assertTrue(load("refused").seaKnown);
        assertThrows(IOException.class, () -> PlanForecast.load(url -> {
            throw new IOException("offline");
        }, 0, 0, Collections.singletonList("a"), null));
    }
}
