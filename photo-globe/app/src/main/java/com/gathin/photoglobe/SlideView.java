package com.gathin.photoglobe;

import android.animation.ValueAnimator;
import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.BitmapShader;
import android.graphics.Canvas;
import android.graphics.Matrix;
import android.graphics.Paint;
import android.graphics.RectF;
import android.graphics.Shader;
import android.os.SystemClock;
import android.view.View;

import java.io.File;

/** Full-screen photos with a slow pan and zoom, cross-fading from one to the next. */
final class SlideView extends View {
    static final long FADE = 1100;

    /** A decoded photo and its tiny blurred copy, which fills the sides when it is not wide. */
    static final class Slide {
        Bitmap photo, backdrop;
        BitmapShader shader;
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

    private final Paint paint = new Paint(Paint.FILTER_BITMAP_FLAG | Paint.ANTI_ALIAS_FLAG);
    private final RectF rect = new RectF(), full = new RectF(), box = new RectF();
    private final Matrix matrix = new Matrix();
    private final float dp;
    private Slide current, previous;
    private long hold = 7000;
    private long frozenAt;
    private float framed = 1;                  // 0 fills the screen, 1 sits beside the globe
    private ValueAnimator reframe;

    SlideView(Context c) {
        super(c);
        dp = getResources().getDisplayMetrics().widthPixels / 960f;
    }

    void setFramed(boolean on, boolean animate) {
        if (reframe != null) reframe.cancel();
        float to = on ? 1 : 0;
        if (!animate) {
            framed = to;
            invalidate();
            return;
        }
        reframe = ValueAnimator.ofFloat(framed, to);
        reframe.setDuration(600);
        reframe.addUpdateListener(v -> {
            framed = (float) v.getAnimatedValue();
            invalidate();
        });
        reframe.start();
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
        // Full screen, the new photo covers the old one. Framed, shapes differ, so fade the old out.
        if (previous != null && fade < 1) draw(c, previous, now, 1 - fade * framed);
        else previous = null;
        draw(c, current, now, fade);
        // Finish a fade even when paused in the middle of one.
        if (frozenAt == 0) postInvalidateOnAnimation();
    }

    private void draw(Canvas c, Slide s, long now, float alpha) {
        float t = Math.min(1.3f, (now - s.shown) / (float) (hold + FADE));
        if (s.shader == null) {
            s.shader = new BitmapShader(s.photo, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP);
        }
        full.set(0, 0, getWidth(), getHeight());
        if (s.backdrop != null) {
            float a = alpha * (1 - framed);
            if (a > 0) {
                paint.setAlpha((int) (a * 255));
                c.drawBitmap(s.backdrop, null, full, paint);
                c.drawColor((int) (a * 110) << 24);
            }
            full.inset(0, getHeight() * .03f);
            fit(s.photo, full);
        }
        box.set(48 * dp, 58 * dp, 632 * dp, 442 * dp);
        fit(s.photo, box);
        rect.set(mix(full.left, box.left), mix(full.top, box.top),
                mix(full.right, box.right), mix(full.bottom, box.bottom));

        // The photo covers rect and drifts a little inside it.
        float in = (s.seed & 1) == 0 ? t : 1 - t;
        float zoom = 1.04f + .07f * in;
        float dx = (s.seed & 2) == 0 ? 1 : -1, dy = (s.seed & 4) == 0 ? 1 : -1;
        float w = s.photo.getWidth(), h = s.photo.getHeight();
        float k = Math.max(rect.width() / w, rect.height() / h) * zoom;
        matrix.setScale(k, k);
        matrix.postTranslate(rect.centerX() - w * k / 2 + dx * (t - .5f) * rect.width() * .03f,
                rect.centerY() - h * k / 2 + dy * (t - .5f) * rect.height() * .03f);
        s.shader.setLocalMatrix(matrix);
        paint.setShader(s.shader);
        paint.setAlpha((int) (alpha * 255));
        float round = 10 * dp * framed;
        c.drawRoundRect(rect, round, round, paint);
        paint.setShader(null);
    }

    private float mix(float a, float b) {
        return a + (b - a) * framed;
    }

    /** Shrink r, around its centre, to the shape of b. */
    private static void fit(Bitmap b, RectF r) {
        float k = Math.min(r.width() / b.getWidth(), r.height() / b.getHeight());
        r.inset((r.width() - b.getWidth() * k) / 2, (r.height() - b.getHeight() * k) / 2);
    }
}
