package com.weatherdeck.personal;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.graphics.Bitmap;
import android.os.Bundle;
import android.util.Log;
import android.util.TypedValue;
import android.view.View;
import android.widget.RemoteViews;
import java.text.DateFormat;
import java.util.Date;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * The home-screen widget: today's temperature, wind and wave ranges over a scene
 * coloured by how much wind the day holds, with the wind hour by hour along the
 * bottom, or as a chart once the widget is wide enough for one.
 *
 * Deliberately static. A widget that animates has to be redrawn to move, and
 * paying battery for motion nobody is watching is a bad trade — the colour does
 * the work instead. The system's own updatePeriodMillis drives a three-hourly
 * refresh without waking the device, and the app pushes one every time it is
 * closed, so in practice it is fresh whenever it matters.
 *
 * Refresh runs on a background thread held open by goAsync(), so there is no
 * scheduling library and the project keeps its zero runtime dependencies.
 */
public class WidgetProvider extends AppWidgetProvider {
    static final String ACTION_REFRESH = "com.weatherdeck.personal.WIDGET_REFRESH";
    private static final String TAG = "WeatherDeckWidget";
    private static final ExecutorService WORKERS = Executors.newSingleThreadExecutor();
    private static final long STALE_AFTER_MS = 6L * 60L * 60L * 1000L;
    private static final int FALLBACK_DP = 150;
    /** From here up there is room for the day's chart beside the readings. */
    static final int WIDE_DP = 250;

    @Override
    public void onUpdate(Context context, AppWidgetManager manager, int[] widgetIds) {
        renderAll(context, manager, widgetIds);
    }

    @Override
    public void onAppWidgetOptionsChanged(Context context, AppWidgetManager manager, int widgetId, Bundle options) {
        super.onAppWidgetOptionsChanged(context, manager, widgetId, options);
        renderAll(context, manager, new int[]{widgetId});
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        super.onReceive(context, intent);
        String action = intent.getAction();
        boolean wanted = AppWidgetManager.ACTION_APPWIDGET_UPDATE.equals(action) || ACTION_REFRESH.equals(action);
        if (!wanted) return;

        AppWidgetManager manager = AppWidgetManager.getInstance(context);
        final int[] widgetIds = manager.getAppWidgetIds(new ComponentName(context, WidgetProvider.class));
        // A marked day is watched whether or not a widget is on the home screen,
        // so an empty widget list is not on its own a reason to do nothing.
        if (widgetIds.length == 0 && !PlanWatch.isWatching(context)) return;

        final PendingResult pending = goAsync();
        final Context application = context.getApplicationContext();
        WORKERS.execute(() -> {
            try {
                if (widgetIds.length > 0) {
                    WidgetData.refresh(application);
                    renderAll(application, AppWidgetManager.getInstance(application), widgetIds);
                }
                PlanWatch.check(application);
            } catch (Throwable failure) {
                // Nothing here may be allowed to fail silently: a widget that
                // renders empty text looks broken and says nothing about why.
                Log.w(TAG, "Widget refresh failed", failure);
            } finally {
                pending.finish();
            }
        });
    }

    /** Called by the app when the chosen location changes or the app is closed. */
    static void requestRefresh(Context context) {
        context.sendBroadcast(new Intent(context, WidgetProvider.class).setAction(ACTION_REFRESH));
    }

    private static void renderAll(Context context, AppWidgetManager manager, int[] widgetIds) {
        WidgetData data = WidgetData.load(context);
        for (int widgetId : widgetIds) {
            try {
                int[] dp = widgetDp(manager, widgetId);
                float density = context.getResources().getDisplayMetrics().density;
                manager.updateAppWidget(widgetId, build(context, data, dp[0], dp[1], density));
            } catch (Throwable failure) {
                Log.w(TAG, "Widget render failed", failure);
            }
        }
    }

    /**
     * The widget's own width and height in dp, upright: launchers report the
     * portrait size as the smallest width and the largest height. Drawing at the
     * real shape is what keeps the art and the hour marks from being cropped.
     */
    private static int[] widgetDp(AppWidgetManager manager, int widgetId) {
        int width = 0;
        int height = 0;
        try {
            Bundle options = manager.getAppWidgetOptions(widgetId);
            if (options != null) {
                width = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH, 0);
                height = options.getInt(AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT, 0);
            }
        } catch (Throwable ignored) {
            // Some launchers hand back nothing useful; the fallback covers a 2x2.
        }
        return new int[]{width > 0 ? width : FALLBACK_DP, height > 0 ? height : FALLBACK_DP};
    }

    static RemoteViews build(Context context, WidgetData data, int width, int height, float density) {
        RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget);
        try {
            Bitmap scene = WidgetRenderer.scene(data, width, height, density, System.currentTimeMillis());
            views.setImageViewBitmap(R.id.widget_scene, scene);
        } catch (Throwable failure) {
            // The layout's own background keeps the widget legible without art.
            Log.w(TAG, "Scene render failed", failure);
        }

        views.setTextViewText(R.id.widget_place, data.place);
        views.setTextViewText(R.id.widget_temp, range(data.tempLow, data.tempHigh, "°", 0));
        views.setTextViewText(R.id.widget_wind, windLine(data));
        views.setTextViewText(R.id.widget_sea, seaLine(data));
        views.setTextViewText(R.id.widget_updated, updatedLabel(data));

        // Type follows the tighter side, so a wide, short widget does not push
        // its own last line off the bottom.
        float scale = Math.max(0.78f, Math.min(1.45f, Math.min(width / 150f, height / 158f)));
        setSize(views, R.id.widget_place, 14f * scale);
        setSize(views, R.id.widget_temp, (height < 135 ? 31f : 36f) * scale);
        setSize(views, R.id.widget_wind, 16f * scale);
        setSize(views, R.id.widget_sea, 14f * scale);
        setSize(views, R.id.widget_updated, 12f * scale);
        // A long name stops before the sun, and a short widget starts higher.
        int side = Math.round(14 * density);
        int beforeSun = Math.round((width >= WIDE_DP ? width * 0.62f : 46) * density);
        views.setViewPadding(R.id.widget_place, side, Math.round((height < 135 ? 8 : 12) * density), beforeSun, 0);
        // The time gives way first when space is short, unless it is a warning.
        boolean roomForTime = height >= 135 || stale(data);
        views.setViewVisibility(R.id.widget_updated, roomForTime ? View.VISIBLE : View.GONE);

        Intent open = new Intent(context, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        views.setOnClickPendingIntent(R.id.widget_root, PendingIntent.getActivity(
                context, 0, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE));
        return views;
    }

    private static void setSize(RemoteViews views, int viewId, float sp) {
        views.setTextViewTextSize(viewId, TypedValue.COMPLEX_UNIT_SP, sp);
    }

    /**
     * Wind and sea now have a line each.
     *
     * Sharing one never worked: a 2x2 is about 130dp of usable width, and
     * "2-8 kt · 0.5-0.7 m" needs more, so the sea was cut off the end and the
     * widget looked like it had no wave data when it had it all along.
     * Tightening the spacing bought a few characters and still lost. Two lines
     * fit with room, and the space the planned-session note used to take is
     * exactly what pays for the second one.
     */
    private static String windLine(WidgetData data) {
        return range(data.windLow, data.windHigh, " kt", 0);
    }

    private static String seaLine(WidgetData data) {
        String wave = range(data.waveLow, data.waveHigh, " m", 1);
        return "—".equals(wave) ? "No sea data" : "Sea " + wave;
    }

    /** Missing readings stay missing — the widget never invents a number. */
    private static String range(double low, double high, String unit, int decimals) {
        if (!WidgetData.has(low) || !WidgetData.has(high)) return "—";
        String from = number(low, decimals);
        String to = number(high, decimals);
        return from.equals(to) ? from + unit : from + "–" + to + unit;
    }

    /** A true minus sign, so "−3–2°" cannot be read as one long dash. */
    private static String number(double value, int decimals) {
        String text = String.format(Locale.US, "%." + decimals + "f", value);
        if (text.matches("-0(\\.0+)?")) return text.substring(1);
        return text.replace('-', '\u2212');
    }

    static boolean stale(WidgetData data) {
        return data.updatedAt <= 0L || System.currentTimeMillis() - data.updatedAt > STALE_AFTER_MS;
    }

    private static String updatedLabel(WidgetData data) {
        if (data.updatedAt <= 0L) return "Tap to load";
        String time = DateFormat.getTimeInstance(DateFormat.SHORT).format(new Date(data.updatedAt));
        return stale(data) ? "Old, from " + time : "At " + time;
    }
}
