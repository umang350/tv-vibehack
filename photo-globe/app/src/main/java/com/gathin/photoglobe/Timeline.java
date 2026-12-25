package com.gathin.photoglobe;

import android.animation.ValueAnimator;
import android.content.Context;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.Typeface;
import android.os.Build;
import android.view.View;
import android.view.animation.DecelerateInterpolator;

import java.util.List;

/** One tick per trip, taller for more photos, scrolling under the selected one. */
final class Timeline extends View {
    private final Paint tick = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint text = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final float dp;
    private List<Library.Trip> trips;
    private float position;
    private ValueAnimator scroll;

    Timeline(Context c, Typeface face) {
        super(c);
        dp = getResources().getDisplayMetrics().widthPixels / 960f;
        tick.setStrokeCap(Paint.Cap.ROUND);
        text.setTypeface(face);
        if (Build.VERSION.SDK_INT >= 26) text.setFontVariationSettings("'wght' 400");
        text.setTextSize(13 * dp);
        text.setLetterSpacing(.06f);
    }

    void setTrips(List<Library.Trip> t) {
        trips = t;
        position = 0;
        invalidate();
    }

    void select(int index) {
        if (scroll != null) scroll.cancel();
        scroll = ValueAnimator.ofFloat(position, index);
        scroll.setDuration(450);
        scroll.setInterpolator(new DecelerateInterpolator(2));
        scroll.addUpdateListener(a -> {
            position = (float) a.getAnimatedValue();
            invalidate();
        });
        scroll.start();
    }

    @Override
    protected void onDraw(Canvas c) {
        if (trips == null || trips.isEmpty()) return;
        float gap = Math.max(12 * dp, Math.min(34 * dp, getWidth() / (float) trips.size()));
        float total = gap * (trips.size() - 1);
        // Scroll only when the ticks do not all fit.
        float x0 = 4 * dp;
        float room = getWidth() - 48 * dp;
        if (total > room) x0 -= Math.max(0, Math.min(total - room, position * gap - room / 2));
        float base = getHeight() - 24 * dp;
        float yearEnd = -1e9f;
        for (int i = 0; i < trips.size(); i++) {
            Library.Trip t = trips.get(i);
            float x = x0 + i * gap;
            float near = Math.max(0, 1 - Math.abs(i - position));
            if (i == 0 || trips.get(i - 1).year != t.year) {
                String label = String.valueOf(t.year);
                if (x > yearEnd) {
                    text.setColor(0x99FFFFFF);
                    c.drawText(label, x - 2 * dp, getHeight() - 4 * dp, text);
                    yearEnd = x + text.measureText(label) + 8 * dp;
                }
            }
            float h = (6 + 3.2f * (float) Math.log(1 + t.count)) * dp;
            tick.setStrokeWidth((2 + 2 * near) * dp);
            int alpha = (int) (90 + 165 * near);
            tick.setColor((alpha << 24) | (near > .5f ? 0xFFB45C : 0xDDE6F2));
            c.drawLine(x, base, x, base - h * (1 + .35f * near), tick);
        }
    }
}
