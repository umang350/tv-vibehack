package com.gathin.photoglobe;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.RectF;
import android.os.SystemClock;
import android.view.View;

import java.io.File;

/** Full-screen photos with a slow pan and zoom, cross-fading from one to the next. */
final class SlideView extends View {
    static final long FADE = 1100;

    /** A decoded photo and its tiny blurred copy, which fills the sides when it is not wide. */
    static final class Slide {
        Bitmap photo, backdrop;
        long shown;
        int seed;

        static Slide decode(File f, int seed) {
            Slide s = new Slide();
            s.photo = BitmapFactory.decodeFile(f.getPath());
            if (s.photo == null) return null;
            s.seed = seed;
            float aspect = s.photo.getWidth() / (float) s.photo.getHeight();
            if (aspect < 1.3f || aspect > 2.3f) s.backdrop = blur(s.photo);
            return s;
        }

        private static Bitmap blur(Bitmap src) {
            int w = 48, h = Math.max(1, 48 * src.getHeight() / src.getWidth());
            Bitmap half = Bitmap.createScaledBitmap(src, w * 4, h * 4, true);
            Bitmap small = Bitmap.createScaledBitmap(half, w, h, true);
            int[] a = new int[w * h], b = new int[w * h];
            small.getPixels(a, 0, w, 0, 0, w, h);
            for (int pass = 0; pass < 3; pass++) {
                box(a, b, w, h, 1, w);
                box(b, a, h, w, w, 1);
            }
            Bitmap out = Bitmap.createBitmap(a, w, h, Bitmap.Config.ARGB_8888);
            return Bitmap.createScaledBitmap(out, w * 6, h * 6, true);
        }

        private static void box(int[] in, int[] out, int n, int lines, int step, int stride) {
            for (int l = 0; l < lines; l++) {
                for (int i = 0; i < n; i++) {
                    int r = 0, g = 0, b = 0;
                    for (int k = -2; k <= 2; k++) {
                        int p = in[l * stride + Math.max(0, Math.min(n - 1, i + k)) * step];
                        r += (p >> 16) & 255;
                        g += (p >> 8) & 255;
                        b += p & 255;
                    }
                    out[l * stride + i * step] = 0xFF000000 | (r / 5) << 16 | (g / 5) << 8 | b / 5;
                }
            }
        }
    }

    private final Paint paint = new Paint(Paint.FILTER_BITMAP_FLAG);
    private final RectF rect = new RectF();
    private Slide current, previous;
    private long hold = 7000;
    private long frozenAt;

    SlideView(Context c) {
        super(c);
    }

    void show(Slide s, long holdMs) {
        previous = current;
        current = s;
        hold = holdMs;
        frozenAt = 0;
        s.shown = SystemClock.uptimeMillis();
        invalidate();
    }

    void clear() {
        current = previous = null;
        invalidate();
    }

    void setPaused(boolean paused) {
        long now = SystemClock.uptimeMillis();
        if (paused) {
            frozenAt = now;
        } else if (frozenAt > 0) {
            if (current != null) current.shown += now - frozenAt;
            if (previous != null) previous.shown += now - frozenAt;
            frozenAt = 0;
            invalidate();
        }
    }

    @Override
    protected void onDraw(Canvas c) {
        if (current == null) return;
        long now = frozenAt > 0 ? frozenAt : SystemClock.uptimeMillis();
        float fade = Math.min(1, (now - current.shown) / (float) FADE);
        fade = fade * fade * (3 - 2 * fade);
        if (previous != null && fade < 1) draw(c, previous, now, 1);
        else previous = null;
        draw(c, current, now, fade);
        // Finish a fade even when paused in the middle of one.
        if (frozenAt == 0) postInvalidateOnAnimation();
    }

    private void draw(Canvas c, Slide s, long now, float alpha) {
        float t = Math.min(1.3f, (now - s.shown) / (float) (hold + FADE));
        int a = (int) (alpha * 255);
        if (s.backdrop != null) {
            place(s.backdrop, true, 1.1f, 0, 0);
            paint.setAlpha(a);
            c.drawBitmap(s.backdrop, null, rect, paint);
            c.drawColor((int) (alpha * 110) << 24);
            place(s.photo, false, .94f + .03f * t, 0, 0);
        } else {
            float in = (s.seed & 1) == 0 ? t : 1 - t;
            float dx = (s.seed & 2) == 0 ? 1 : -1, dy = (s.seed & 4) == 0 ? 1 : -1;
            place(s.photo, true, 1.04f + .07f * in, dx * (t - .5f), dy * (t - .5f));
        }
        paint.setAlpha(a);
        c.drawBitmap(s.photo, null, rect, paint);
    }

    /** Set rect to cover or fit the screen. px, py in -0.5..0.5 pan by the 4% that always spills. */
    private void place(Bitmap b, boolean cover, float zoom, float px, float py) {
        float sx = getWidth() / (float) b.getWidth(), sy = getHeight() / (float) b.getHeight();
        float k = (cover ? Math.max(sx, sy) : Math.min(sx, sy)) * zoom;
        float w = b.getWidth() * k, h = b.getHeight() * k;
        float x = (getWidth() - w) / 2 + px * getWidth() * .03f;
        float y = (getHeight() - h) / 2 + py * getHeight() * .03f;
        rect.set(x, y, x + w, y + h);
    }
}
