package com.weatherdeck.personal;

import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.LinearGradient;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.RadialGradient;
import android.graphics.RectF;
import android.graphics.Shader;
import android.graphics.Typeface;

/**
 * Draws everything in the widget that is not text the launcher should own: a
 * sky coloured by how much wind the day holds, a sea at its real height, and
 * the day's wind hour by hour.
 *
 * The colour carries the information. Two days with the same sky but 6 kt and
 * 32 kt of wind are not the same day, so the palette follows the wind bands of
 * the forecast table, and the widget answers "can I go out today" before any
 * number is read. The hourly marks then answer "when": on most days here the
 * morning and the afternoon are two different answers.
 *
 * Drawn at the widget's real shape in ARGB_8888. RGB_565 would halve the memory
 * but bands a smooth gradient visibly.
 */
final class WidgetRenderer {
    /** The long side stops here, which keeps a 4x3 well inside what RemoteViews will carry. */
    private static final int MAX_SIDE = 900;
    private static final float CORNER_DP = 24f;

    /** Sky top, sky bottom, glow, far sea, near sea: one row per wind band, then one for no reading. */
    private static final int[][] PALETTE = {
            {0xFF0F4F7D, 0xFF4F9FAE, 0xFFFFF0C2, 0xFF25808C, 0xFF0B3B4A},
            {0xFF0E5A58, 0xFF7FB56A, 0xFFF7FFD6, 0xFF2C8268, 0xFF0C3D3C},
            {0xFF6B3A2A, 0xFFE59A45, 0xFFFFE9BC, 0xFF9A5A35, 0xFF432418},
            {0xFF5A1430, 0xFFD8523C, 0xFFFFD9C2, 0xFF93283A, 0xFF3C0F22},
            {0xFF26363F, 0xFF566B76, 0xFFC9D6DB, 0xFF3C515B, 0xFF1A282F},
    };
    private static final int NO_READING = 4;

    /** WIND_SCALE in the interface: same limits, same fills. */
    private static final double[] LIMITS = {10, 13, 16, 19, 22, 25};
    private static final int[] FILLS = {0xFF27A37F, 0xFF55B863, 0xFFB5D23F, 0xFFF2C53D, 0xFFF2953A, 0xFFE8623A, 0xFFDB3853};

    private WidgetRenderer() {
    }

    static Bitmap scene(WidgetData data, int widthDp, int heightDp, float density, long now) {
        float scale = Math.min(density, MAX_SIDE / (float) Math.max(widthDp, heightDp));
        int width = Math.max(1, Math.round(widthDp * scale));
        int height = Math.max(1, Math.round(heightDp * scale));
        Bitmap bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(bitmap);
        // Launchers before Android 12 do not round widgets themselves.
        Path card = new Path();
        card.addRoundRect(new RectF(0, 0, width, height), CORNER_DP * scale, CORNER_DP * scale, Path.Direction.CW);
        canvas.clipPath(card);

        Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
        paint.setDither(true);
        int[] palette = PALETTE[bandOf(data)];
        float light = data.isDay ? 1f : 0.55f;
        boolean wide = widthDp >= WidgetProvider.WIDE_DP;

        paint.setShader(new LinearGradient(0, 0, width * 0.3f, height,
                dim(palette[0], light), dim(palette[1], light), Shader.TileMode.CLAMP));
        canvas.drawRect(0, 0, width, height, paint);
        paint.setShader(null);

        drawSun(canvas, paint, data, wide ? width * 0.45f : width - 27 * scale, 24 * scale, Math.min(width, height), palette[2]);
        if (raining(data.weatherCode)) drawRain(canvas, paint, width, height, scale, data.weatherCode >= 95);
        drawSea(canvas, paint, data, width, height, scale, dim(palette[3], light), dim(palette[4], light));
        drawScrim(canvas, paint, width, height);

        int hour = hourNow(data, now);
        if (wide) drawChart(canvas, paint, data, width, height, scale, hour);
        else drawRibbon(canvas, paint, data, width, height, scale, hour);
        return bitmap;
    }

    /** The hour at the spot, or -1 once the readings belong to a day that is over. */
    static int hourNow(WidgetData data, long now) {
        long local = now + data.offsetSeconds * 1000L;
        java.text.SimpleDateFormat day = new java.text.SimpleDateFormat("yyyy-MM-dd", java.util.Locale.US);
        day.setTimeZone(java.util.TimeZone.getTimeZone("UTC"));
        if (!day.format(new java.util.Date(local)).equals(data.day)) return -1;
        return (int) (Math.floorMod(local, 86400000L) / 3600000L);
    }

    /** Four bands is the right resolution for a sky; the hour marks carry all seven. */
    private static int bandOf(WidgetData data) {
        if (!WidgetData.has(data.windHigh)) return NO_READING;
        if (data.windHigh < 13) return 0;
        if (data.windHigh < 19) return 1;
        if (data.windHigh < 25) return 2;
        return 3;
    }

    private static int fillOf(double wind) {
        for (int i = 0; i < LIMITS.length; i++) if (wind < LIMITS[i]) return FILLS[i];
        return FILLS[LIMITS.length];
    }

    private static boolean raining(int code) {
        return code >= 51 && code != 71 && code != 73 && code != 75 && code != 77 && code != 85 && code != 86;
    }

    private static int dim(int color, float factor) {
        return Color.rgb(Math.round(Color.red(color) * factor), Math.round(Color.green(color) * factor),
                Math.round(Color.blue(color) * factor));
    }

    private static void drawSun(Canvas canvas, Paint paint, WidgetData data, float x, float y, float side, int color) {
        int glow = Color.argb(120, Color.red(color), Color.green(color), Color.blue(color));
        paint.setShader(new RadialGradient(x, y, side * 0.34f, glow, glow & 0x00FFFFFF, Shader.TileMode.CLAMP));
        canvas.drawCircle(x, y, side * 0.34f, paint);
        paint.setShader(null);
        // Overcast dims the disc; clear and unknown leave it alone.
        boolean covered = data.weatherCode >= 3;
        paint.setColor(data.isDay ? color : 0xFFDFE9F2);
        paint.setAlpha(covered ? 110 : 235);
        canvas.drawCircle(x, y, side * (data.isDay ? 0.08f : 0.068f), paint);
        paint.setAlpha(255);
    }

    private static void drawRain(Canvas canvas, Paint paint, int width, int height, float scale, boolean heavy) {
        paint.setColor(0xFFE3F2F8);
        paint.setAlpha(heavy ? 150 : 105);
        paint.setStrokeWidth(1.3f * scale);
        paint.setStrokeCap(Paint.Cap.ROUND);
        int drops = heavy ? 26 : 15;
        for (int i = 0; i < drops; i++) {
            float x = ((i * 37) % 100) / 100f * width;
            float y = ((i * 53) % 100) / 100f * height * 0.6f;
            canvas.drawLine(x, y, x - 3 * scale, y + 9 * scale, paint);
        }
        paint.setAlpha(255);
    }

    /**
     * The day's biggest wave sets the height of the swell. With no marine
     * reading the line is flat, because a wave there would be a claim.
     */
    private static void drawSea(Canvas canvas, Paint paint, WidgetData data, int width, int height, float scale, int far, int near) {
        float metres = WidgetData.has(data.waveHigh) ? (float) Math.min(2.5, data.waveHigh) : 0f;
        float swell = metres * 5f * scale;
        for (int layer = 0; layer < 2; layer++) {
            float base = height * (0.56f + layer * 0.13f);
            float length = (layer == 0 ? 70f : 96f) * scale;
            Path path = new Path();
            path.moveTo(0, height);
            for (float x = 0; x <= width + 2; x += 2) {
                path.lineTo(x, base + (float) Math.sin(x / length * 2 * Math.PI + layer * 1.9) * swell);
            }
            path.lineTo(width + 2, height);
            path.close();
            paint.setColor(layer == 0 ? far : near);
            paint.setAlpha(layer == 0 ? 205 : 240);
            canvas.drawPath(path, paint);
        }
        paint.setAlpha(255);
    }

    /** Settles the ground under the readings so white stays readable on the amber and red days. */
    private static void drawScrim(Canvas canvas, Paint paint, int width, int height) {
        paint.setShader(new LinearGradient(0, height * 0.2f, 0, height * 0.7f, 0x00061820, 0x78061820, Shader.TileMode.CLAMP));
        canvas.drawRect(0, 0, width, height, paint);
        paint.setShader(new LinearGradient(0, 0, 0, height * 0.3f, 0x50061820, 0x00061820, Shader.TileMode.CLAMP));
        canvas.drawRect(0, 0, width, height, paint);
        paint.setShader(null);
    }

    /** Midnight to midnight along the bottom edge, one mark an hour, with a notch at now. */
    private static void drawRibbon(Canvas canvas, Paint paint, WidgetData data, int width, int height, float scale, int hour) {
        float left = 14 * scale;
        float step = (width - 2 * left) / 24f;
        float bottom = height - 13 * scale;
        for (int i = 0; i < 24; i++) {
            if (!WidgetData.has(data.windHours[i])) continue;
            boolean now = i == hour;
            float tall = (now ? 11 : 6) * scale;
            paint.setColor(now ? Color.WHITE : fillOf(data.windHours[i]));
            paint.setAlpha(hour > i ? 110 : 255);
            RectF mark = new RectF(left + i * step + 0.6f * scale, bottom - tall, left + (i + 1) * step - 0.6f * scale, bottom);
            canvas.drawRoundRect(mark, 1.6f * scale, 1.6f * scale, paint);
        }
        paint.setAlpha(255);
    }

    private static void drawChart(Canvas canvas, Paint paint, WidgetData data, int width, int height, float scale, int hour) {
        float left = width * 0.5f;
        float right = width - 16 * scale;
        float step = (right - left) / 24f;
        float text = Math.min(12, height / scale * 0.085f) * scale;
        float base = height - 14 * scale - text * 1.35f;
        float room = base - 40 * scale;
        // At least 20 kt tall, so a calm day draws low rather than filling the
        // box and looking like a gale.
        double top = 20;
        int peak = -1;
        for (int i = 0; i < 24; i++) {
            if (!WidgetData.has(data.windHours[i])) continue;
            top = Math.max(top, data.windHours[i]);
            if (peak < 0 || data.windHours[i] > data.windHours[peak]) peak = i;
        }
        if (peak < 0) return;

        for (int i = 0; i < 24; i++) {
            if (!WidgetData.has(data.windHours[i])) continue;
            float tall = Math.max(3 * scale, (float) (data.windHours[i] / top) * room);
            paint.setColor(fillOf(data.windHours[i]));
            paint.setAlpha(hour > i ? 110 : 255);
            canvas.drawRoundRect(new RectF(left + i * step + 0.8f * scale, base - tall, left + (i + 1) * step - 0.8f * scale, base),
                    2 * scale, 2 * scale, paint);
        }
        paint.setAlpha(255);
        paint.setColor(Color.WHITE);
        paint.setTextSize(text);
        paint.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        paint.setTextAlign(Paint.Align.CENTER);
        for (int i = 6; i <= 18; i += 6) {
            canvas.drawText(String.format(java.util.Locale.US, "%02d", i), left + (i + 0.5f) * step, height - 14 * scale, paint);
        }
        if (hour >= 0) canvas.drawCircle(left + (hour + 0.5f) * step, base + 4.5f * scale, 2 * scale, paint);
        float x = Math.max(left + 16 * scale, Math.min(right - 16 * scale, left + (peak + 0.5f) * step));
        canvas.drawText(Math.round(data.windHours[peak]) + " kt", x,
                base - (float) (data.windHours[peak] / top) * room - 5 * scale, paint);
    }
}
