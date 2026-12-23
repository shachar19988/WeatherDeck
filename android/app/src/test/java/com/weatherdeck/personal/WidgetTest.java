package com.weatherdeck.personal;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import android.content.Context;
import android.content.SharedPreferences;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.TextView;
import java.io.File;
import java.io.FileOutputStream;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.TimeZone;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;
import org.robolectric.annotation.GraphicsMode;

/**
 * Inflates the real RemoteViews at real sizes and checks nothing is cut off.
 * The pictures land in build/widget, which is the quickest way to look at a
 * change to the widget without putting it on a phone.
 */
@RunWith(RobolectricTestRunner.class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = 34, qualifiers = "w411dp-h891dp-xxhdpi")
public class WidgetTest {
    private static final float DENSITY = 3f;

    private static WidgetData sample(double wind, double wave, int code, boolean day, long age) {
        Context context = RuntimeEnvironment.getApplication();
        long now = System.currentTimeMillis();
        SimpleDateFormat date = new SimpleDateFormat("yyyy-MM-dd", Locale.US);
        date.setTimeZone(TimeZone.getTimeZone("UTC"));
        SharedPreferences.Editor editor = WidgetData.prefs(context).edit().clear();
        editor.putString("place", "Kiryat Bialik").putString("day", date.format(new Date(now)))
                .putInt("weatherCode", code).putBoolean("isDay", day);
        if (age >= 0) {
            StringBuilder hours = new StringBuilder();
            for (int i = 0; i < 24; i++) {
                double shape = 0.35 + 0.65 * Math.max(0, Math.sin((i - 8) / 11.0 * Math.PI));
                hours.append(i == 0 ? "" : ",").append(wind * shape);
            }
            editor.putString("windHours", hours.toString()).putLong("updatedAt", now - age)
                    .putString("tempLow", "9.2").putString("tempHigh", "19.1")
                    .putString("windLow", String.valueOf(wind * 0.35)).putString("windHigh", String.valueOf(wind));
            if (wave > 0) editor.putString("waveLow", String.valueOf(wave * 0.7)).putString("waveHigh", String.valueOf(wave));
        }
        editor.commit();
        return WidgetData.load(context);
    }

    private static void check(String name, WidgetData data, int width, int height) throws Exception {
        Context context = RuntimeEnvironment.getApplication();
        View view = WidgetProvider.build(context, data, width, height, DENSITY).apply(context, new FrameLayout(context));
        int w = Math.round(width * DENSITY);
        int h = Math.round(height * DENSITY);
        view.measure(View.MeasureSpec.makeMeasureSpec(w, View.MeasureSpec.EXACTLY), View.MeasureSpec.makeMeasureSpec(h, View.MeasureSpec.EXACTLY));
        view.layout(0, 0, w, h);

        Bitmap bitmap = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888);
        view.draw(new Canvas(bitmap));
        File folder = new File("build/widget");
        folder.mkdirs();
        try (FileOutputStream out = new FileOutputStream(new File(folder, name + ".png"))) {
            bitmap.compress(Bitmap.CompressFormat.PNG, 100, out);
        }

        TextView place = view.findViewById(R.id.widget_place);
        TextView temp = view.findViewById(R.id.widget_temp);
        int gap = ((View) temp.getParent()).getTop() - place.getBottom();
        assertTrue(name + ": the readings run into the name by " + -gap + " px", gap >= 0);
        for (int id : new int[]{R.id.widget_place, R.id.widget_temp, R.id.widget_wind, R.id.widget_sea, R.id.widget_updated}) {
            TextView text = view.findViewById(id);
            if (text.getVisibility() != View.VISIBLE) continue;
            assertEquals(name + " cuts off: " + text.getText(), 0, text.getLayout().getEllipsisCount(0));
        }
    }

    @Test
    public void everyReadingFitsAtEverySize() throws Exception {
        long fresh = 20 * 60 * 1000L;
        check("calm-2x2", sample(8, 0.5, 1, true, fresh), 160, 180);
        check("breezy-2x2", sample(17, 0.9, 2, true, fresh), 160, 180);
        check("strong-2x2", sample(23, 1.4, 61, true, fresh), 160, 180);
        check("gale-2x2", sample(34, 2.6, 95, true, fresh), 160, 180);
        check("night-2x2", sample(8, 0.5, 0, false, fresh), 160, 180);
        check("small", sample(8, 0.5, 1, true, fresh), 130, 115);
        check("wide", sample(17, 0.9, 1, true, fresh), 340, 180);
        check("wide-gale", sample(34, 2.6, 95, true, fresh), 340, 180);
        check("inland", sample(12, 0, 3, true, fresh), 160, 180);
        check("stale", sample(8, 0.5, 1, true, 9 * 3600 * 1000L), 160, 180);
        check("empty", sample(0, 0, -1, true, -1), 160, 180);
    }
}
