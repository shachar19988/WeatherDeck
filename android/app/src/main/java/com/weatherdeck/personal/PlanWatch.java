package com.weatherdeck.personal;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.os.Build;
import android.util.Log;
import java.io.IOException;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Watches a day the user has marked for an activity and says something when the
 * forecast for it turns.
 *
 * What counts as suitable is decided by the interface, which writes its
 * thresholds out as plain numbers with each session. PlanRules applies them the
 * way the planner does and PlanForecast reads the same models, so what a
 * notification says and what the app shows on opening it are the same answer.
 *
 * It runs on the widget's existing three-hourly refresh. No scheduler, no extra
 * wakeups, and nothing at all unless a day is actually marked.
 */
final class PlanWatch {
    private static final String TAG = "WeatherDeckPlan";
    private static final String CHANNEL = "weatherdeck.plan";
    private static final int NOTIFICATION_ID = 4201;
    /**
     * Below this the count is just forecast jitter and not worth a buzz. Losing
     * the last suitable hour is exempt: one hour to none is the whole point.
     */
    private static final int MEANINGFUL_CHANGE = 2;

    /** Twice a day. Inexact, so Android is free to batch it with other wake-ups. */
    private static final long INTERVAL_MS = android.app.AlarmManager.INTERVAL_HALF_DAY;

    static final String KEY_PLAN = "events";
    /** Per session, so one trip going quiet cannot mask another one turning. */
    private static final String LAST_HOURS_PREFIX = "lastHours:";
    /**
     * What a baseline was measured with: the place, the models and the limits.
     * Changing any of them moves the count without the weather having moved, and
     * that must not be announced as news.
     */
    private static final String BASIS_PREFIX = "basis:";
    static final String KEY_WATCH = "watch";
    static final String KEY_SHORES = "shores";
    static final String KEY_NOTIFY_STATE = "notifyState";
    /** The day the last summary went out, so it goes out once and not per wake-up. */
    private static final String KEY_DIGEST_DAY = "digestDay";
    private static final int DIGEST_ID = 4200;
    private static final int DIGEST_FROM_HOUR = 7;
    private static final int DIGEST_UNTIL_HOUR = 22;

    private PlanWatch() {
    }

    /** Blocking. Called only from the widget's background thread. */
    static void check(Context context) {
        SharedPreferences prefs = WidgetData.prefs(context);
        String raw = prefs.getString(KEY_PLAN, null);
        if (raw == null || raw.isEmpty()) return;

        try {
            JSONArray sessions = new JSONArray(raw);
            java.util.List<String> models = models(prefs);
            JSONObject shores = new JSONObject(prefs.getString(KEY_SHORES, "{}"));
            java.util.Map<String, PlanForecast> forecasts = new java.util.HashMap<>();
            String today = today();
            java.util.List<String> summary = new java.util.ArrayList<>();
            boolean complete = true;
            for (int i = 0; i < sessions.length(); i++) {
                JSONObject session = sessions.optJSONObject(i);
                if (session == null || session.optString("date", "").compareTo(today) < 0) continue;

                // Sessions saved before they carried a place belong to the one in use.
                JSONObject place = session.optJSONObject("place");
                double latitude = place == null ? readDouble(prefs, WidgetData.KEY_LAT, 32.794) : place.optDouble("latitude");
                double longitude = place == null ? readDouble(prefs, WidgetData.KEY_LON, 34.9896) : place.optDouble("longitude");
                String spot = String.format(java.util.Locale.US, "%.2f,%.2f", latitude, longitude);
                boolean[] water = water(shores.optJSONObject(spot));
                try {
                    PlanForecast forecast = forecasts.get(spot);
                    if (forecast == null) {
                        forecast = PlanForecast.load(WidgetData::fetch, latitude, longitude, models, water);
                        forecasts.put(spot, forecast);
                    }
                    String basis = spot + "|" + models + "|" + (water != null);
                    String line = checkOne(context, prefs, session, forecast, basis);
                    if (line != null) summary.add(line);
                    else complete = false;
                } catch (JSONException | IOException failure) {
                    // Unreachable is not the same as unsuitable. Saying nothing
                    // now and asking again next time beats a false alarm.
                    Log.w(TAG, "Session check failed", failure);
                    complete = false;
                }
            }
            // A summary with a trip missing would read as that trip being off.
            if (complete) postDigest(context, prefs, summary, today);
        } catch (JSONException malformed) {
            Log.w(TAG, "Session list unreadable", malformed);
        }
    }

    /** The models picked in the app, or its default when it has not said yet. */
    private static java.util.List<String> models(SharedPreferences prefs) {
        java.util.List<String> found = new java.util.ArrayList<>();
        try {
            JSONArray named = new JSONObject(prefs.getString(KEY_WATCH, "{}")).optJSONArray("models");
            for (int i = 0; named != null && i < named.length(); i++) found.add(named.getString(i));
        } catch (JSONException malformed) {
            found.clear();
        }
        if (found.isEmpty()) found.add("ecmwf_ifs");
        return found;
    }

    /** The coastline as the interface probed it, or null when it has not been, or there is no water. */
    private static boolean[] water(JSONObject mask) {
        JSONArray sectors = mask == null || !mask.optBoolean("water") ? null : mask.optJSONArray("sectors");
        if (sectors == null || sectors.length() != PlanRules.SECTORS) return null;
        boolean[] found = new boolean[PlanRules.SECTORS];
        for (int i = 0; i < found.length; i++) found[i] = sectors.optBoolean(i);
        return found;
    }

    /**
     * One summary a day covering everything in the diary, whether it moved or
     * not. The per-session alerts above only fire on a change, which is the
     * right behaviour for interruptions but leaves you with no way to ask "so
     * what does next week look like" without opening the app.
     *
     * Guarded by the date rather than by a timer: the check runs on the widget's
     * refresh and on a twice-daily alarm, and neither is a schedule.
     */
    private static void postDigest(Context context, SharedPreferences prefs,
            java.util.List<String> lines, String today) {
        if (lines.isEmpty() || today.equals(prefs.getString(KEY_DIGEST_DAY, ""))) return;
        // The check runs whenever the widget or the alarm wakes it, which can be
        // three in the morning. A summary is not urgent enough to be worth being
        // woken for, so it waits for a civil hour and goes out on the next pass.
        int hour = java.util.Calendar.getInstance().get(java.util.Calendar.HOUR_OF_DAY);
        if (hour < DIGEST_FROM_HOUR || hour >= DIGEST_UNTIL_HOUR) return;
        prefs.edit().putString(KEY_DIGEST_DAY, today).apply();

        String title = lines.size() == 1 ? "1 session ahead" : lines.size() + " sessions ahead";
        notify(context, DIGEST_ID, title, String.join("\n", lines));
    }

    /** Returns this session's line for the daily summary, or null when it could not be judged. */
    private static String checkOne(Context context, SharedPreferences prefs, JSONObject session,
            PlanForecast forecast, String basis) {
        String date = session.optString("date", "");
        String id = session.optString("id", date);
        JSONObject limits = session.optJSONObject("limits");
        if (date.isEmpty() || id.isEmpty() || limits == null) return null;
        if (!forecast.seaKnown && PlanRules.needsSea(limits)) return null;

        String label = session.optString("label", "Session");
        String when = readableDate(date);
        String key = LAST_HOURS_PREFIX + id;
        String time = session.isNull("time") ? null : session.optString("time", null);

        java.util.List<PlanRules.Hour> hoursThen = new java.util.ArrayList<>();
        if (time == null) {
            hoursThen.addAll(forecast.day(date));
        } else {
            PlanRules.Hour named = forecast.at(date, time);
            if (named != null) hoursThen.add(named);
        }
        if (hoursThen.isEmpty()) {
            // No model reaches this day yet. Distinct from "nothing suits", and
            // never recorded as a baseline, which is what lets the first
            // forecast be announced when the day comes into range.
            return label + " " + when + " · no forecast yet";
        }
        int hours = 0;
        for (PlanRules.Hour hour : hoursThen) if (PlanRules.failures(hour, limits).isEmpty()) hours++;
        String reason = PlanRules.reason(hoursThen, limits);
        if (hours == 0 && PlanRules.isMissing(reason)) {
            // A gap in the forecast is not bad weather. The last real count
            // stays as the baseline, so nothing is announced as a turn.
            return label + " " + when + " · can’t be checked: " + reason;
        }

        String measured = basis + "|" + date + "|" + time + "|" + limits;
        boolean known = prefs.contains(key);
        if (!known || !measured.equals(prefs.getString(BASIS_PREFIX + id, null))) {
            prefs.edit().putInt(key, hours).putString(BASIS_PREFIX + id, measured).apply();
            /*
             * The first forecast for a day booked beyond the models' reach is
             * news in its own right — it is the moment the plan becomes
             * checkable. A session booked inside the range is not: the app
             * showed the count as it was saved, so repeating it would be noise,
             * and hadForecast is how the two are told apart.
             */
            if (!known && !session.optBoolean("hadForecast", true)) {
                notify(context, notificationId(id),
                        "First forecast for " + label + " " + when,
                        describe(hours, time, reason) + ". Open WeatherDeck for the detail.");
            }
            return summaryLine(label, when, hours, time, reason);
        }

        int lastTold = prefs.getInt(key, hours);
        // Losing the last hour and gaining the first both change the answer, so
        // neither has to clear the bar that filters out jitter.
        boolean flipped = (hours == 0) != (lastTold == 0);
        if (flipped || Math.abs(hours - lastTold) >= MEANINGFUL_CHANGE) {
            prefs.edit().putInt(key, hours).apply();
            notifyChange(context, label, date, time, id, hours, lastTold, reason);
        }
        return summaryLine(label, when, hours, time, reason);
    }

    private static String summaryLine(String label, String when, int hours, String time, String reason) {
        return label + " " + when + " · " + describe(hours, time, reason);
    }

    /** With an hour named the count is 1 or 0, so it reads as a verdict, not a tally. */
    private static String describe(int hours, String time, String reason) {
        if (hours > 0) return time != null ? time + " suits" : hours + " h suitable";
        String verdict = time != null ? time + " does not suit" : "nothing suits";
        return reason == null ? verdict : verdict + ": " + reason;
    }

    static boolean isWatching(Context context) {
        String raw = WidgetData.prefs(context).getString(KEY_PLAN, null);
        return raw != null && !raw.isEmpty();
    }

    /**
     * The widget's own updates only arrive while a widget is actually placed, so
     * a marked day gets its own repeating wake-up. Inexact on purpose: a forecast
     * that moved is worth hearing about today, not at a precise minute, and an
     * inexact alarm costs no special permission and little battery.
     *
     * Alarms do not survive a reboot; this is called again whenever the app is
     * opened or closed, which in practice re-arms it.
     */
    static void schedule(Context context) {
        android.app.AlarmManager alarms = context.getSystemService(android.app.AlarmManager.class);
        if (alarms == null) return;
        alarms.setInexactRepeating(android.app.AlarmManager.RTC,
                System.currentTimeMillis() + INTERVAL_MS, INTERVAL_MS, pendingRefresh(context));
    }

    static void cancel(Context context) {
        android.app.AlarmManager alarms = context.getSystemService(android.app.AlarmManager.class);
        if (alarms != null) alarms.cancel(pendingRefresh(context));
    }

    private static PendingIntent pendingRefresh(Context context) {
        Intent refresh = new Intent(context, WidgetProvider.class).setAction(WidgetProvider.ACTION_REFRESH);
        return PendingIntent.getBroadcast(context, 2, refresh,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
    }

    /**
     * Drops the running comparisons for sessions no longer in the list, and for
     * any whose plan was edited. Left alone, a deleted trip's baseline would sit
     * in preferences for good and be inherited by whatever reused its id.
     */
    static void reset(Context context, java.util.Set<String> keepIds) {
        SharedPreferences prefs = WidgetData.prefs(context);
        SharedPreferences.Editor editor = prefs.edit();
        for (String name : prefs.getAll().keySet()) {
            for (String prefix : new String[]{LAST_HOURS_PREFIX, BASIS_PREFIX}) {
                if (name.startsWith(prefix) && !keepIds.contains(name.substring(prefix.length()))) editor.remove(name);
            }
        }
        editor.apply();
    }

    /** "Fri Sep 4", to match the day the app itself shows. */
    private static String readableDate(String date) {
        try {
            java.text.SimpleDateFormat iso = new java.text.SimpleDateFormat("yyyy-MM-dd", java.util.Locale.US);
            return new java.text.SimpleDateFormat("EEE MMM d", java.util.Locale.US).format(iso.parse(date));
        } catch (java.text.ParseException unreadable) {
            return date;
        }
    }

    private static String today() {
        return new java.text.SimpleDateFormat("yyyy-MM-dd", java.util.Locale.US)
                .format(new java.util.Date());
    }

    private static double readDouble(SharedPreferences prefs, String key, double fallback) {
        String raw = prefs.getString(key, null);
        if (raw == null) return fallback;
        try {
            return Double.parseDouble(raw);
        } catch (NumberFormatException invalid) {
            return fallback;
        }
    }

    private static int notificationId(String id) {
        // One per session, so a second trip turning cannot silently replace the
        // first one's alert. Offset past the digest's own id.
        return NOTIFICATION_ID + Math.abs(id.hashCode() % 1000);
    }

    /** Every notification this class posts goes through here. */
    private static void notify(Context context, int id, String title, String body) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (manager == null) return;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU
                && context.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) {
            return;
        }
        manager.createNotificationChannel(new NotificationChannel(
                CHANNEL, "Planned days", NotificationManager.IMPORTANCE_DEFAULT));

        Intent open = new Intent(context, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        manager.notify(id, new Notification.Builder(context, CHANNEL)
                .setSmallIcon(R.drawable.ic_notification)
                .setColor(0xFF0F6F55)
                .setContentTitle(title)
                .setContentText(body)
                // Several sessions will not fit on one line, and the summary is
                // worthless if it is the first one plus an ellipsis.
                .setStyle(new Notification.BigTextStyle().bigText(body))
                .setAutoCancel(true)
                .setContentIntent(PendingIntent.getActivity(context, id, open,
                        PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE))
                .build());
    }

    private static void notifyChange(Context context, String label, String date, String time,
            String id, int hours, int baseline, String reason) {

        // Which way it moved, said outright. A lock screen is read in a glance
        // and "5 h, was 7" makes you do the subtraction yourself.
        String when = label + " on " + readableDate(date) + (time == null ? "" : " at " + time);
        String headline;
        if (hours == 0) {
            headline = when + (time == null ? " no longer suits" : " no longer suits that hour");
        } else if (time != null) {
            // With an hour named the count is 1 or 0, so a rise means it is back on.
            headline = when + " suits again";
        } else {
            headline = (hours < baseline ? when + " is getting worse" : when + " is improving")
                    + " — " + hours + " h, was " + baseline;
        }
        String why = hours == 0 && reason != null ? "Because of " + reason + ". " : "";
        notify(context, notificationId(id), headline, why + "Open WeatherDeck for the full picture.");
    }
}
