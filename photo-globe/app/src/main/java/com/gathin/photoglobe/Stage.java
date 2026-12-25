package com.gathin.photoglobe;

import android.annotation.SuppressLint;
import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.graphics.Outline;
import android.graphics.Typeface;
import android.opengl.GLSurfaceView;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewOutlineProvider;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;

import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Everything on screen: the globe with the selected trip beside it, and the slideshow on top.
 * Shared by the app and the screensaver. All methods run on the main thread.
 */
@SuppressLint("ViewConstructor")
final class Stage extends FrameLayout {
    private static final long HOLD = 7000;        // per photo
    private static final long LINGER = 4500;      // on the globe between trips of a tour
    private static final long IDLE = 60_000;      // before the app starts touring by itself
    private static final int TOUR_PHOTOS = 8;     // per trip while touring

    private enum Mode { GLOBE, DIVING, SLIDES }

    private final boolean dream;
    private final float dp;                       // 1/960 of the screen width
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private final GLSurfaceView gl;
    private final GlobeRenderer globe;
    private final SlideView slides;
    private final LinearLayout card;
    private final TextView title, subtitle, detail, hint, caption, captionDate, counter;
    private final ImageView[] stack = new ImageView[3];
    private final FrameLayout captions;
    private final Timeline timeline;

    private List<Library.Trip> trips = new ArrayList<>();
    private long loadedVersion = -1;
    private int trip = -1;
    private Mode mode = Mode.GLOBE;
    private boolean touring, paused, running, released;
    private List<Library.Photo> playing = Collections.emptyList();
    private int photo, misses;
    private volatile int generation;                    // bumped to drop slides decoded for an old trip
    private volatile int cardGeneration;
    private List<Integer> tourOrder = new ArrayList<>();

    private final Runnable next = this::advance;
    private final Runnable idle = () -> startTour(true);
    private final Runnable enterTrip = this::dive;
    private final Runnable startSlides = this::startSlides;
    private final Runnable hideHint;

    Stage(Context c, boolean dream) {
        super(c);
        this.dream = dream;
        dp = getResources().getDisplayMetrics().widthPixels / 960f;
        setBackgroundColor(Color.BLACK);

        globe = new GlobeRenderer(c);
        gl = new GLSurfaceView(c);
        gl.setEGLContextClientVersion(2);
        gl.setEGLConfigChooser(8, 8, 8, 0, 0, 0);
        gl.setPreserveEGLContextOnPause(true);
        gl.setRenderer(globe);
        addView(gl);

        card = new LinearLayout(c);
        card.setOrientation(LinearLayout.VERTICAL);
        subtitle = text(16, 500, 0xFFFFB45C);
        title = text(46, 300, Color.WHITE);
        title.setMaxLines(3);
        title.setLineSpacing(0, .95f);
        detail = text(16, 400, 0xB3FFFFFF);
        card.addView(subtitle);
        card.addView(title);
        card.addView(detail);
        ((LinearLayout.LayoutParams) detail.getLayoutParams()).topMargin = px(6);
        FrameLayout photos = new FrameLayout(c);
        for (int i = 2; i >= 0; i--) {
            ImageView v = stack[i] = new ImageView(c);
            v.setScaleType(ImageView.ScaleType.CENTER_CROP);
            v.setOutlineProvider(new ViewOutlineProvider() {
                @Override
                public void getOutline(View view, Outline o) {
                    o.setRoundRect(0, 0, view.getWidth(), view.getHeight(), px(8));
                }
            });
            v.setClipToOutline(true);
            LayoutParams lp = new LayoutParams(px(104), px(104));
            lp.leftMargin = px(114) * i;
            photos.addView(v, lp);
        }
        LinearLayout.LayoutParams plp = new LinearLayout.LayoutParams(px(340), px(104));
        plp.topMargin = px(20);
        card.addView(photos, plp);
        LayoutParams cardLp = new LayoutParams(px(350), LayoutParams.WRAP_CONTENT,
                Gravity.CENTER_VERTICAL | Gravity.LEFT);
        cardLp.leftMargin = px(48);
        cardLp.bottomMargin = px(24);
        addView(card, cardLp);

        timeline = new Timeline(c, face(c));
        LayoutParams tlp = new LayoutParams(LayoutParams.MATCH_PARENT, px(64), Gravity.BOTTOM);
        tlp.setMargins(px(48), 0, px(48), px(27));
        addView(timeline, tlp);

        hint = text(13, 400, 0x99FFFFFF);
        hint.setText(R.string.hint);
        LayoutParams hlp = new LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT,
                Gravity.TOP | Gravity.LEFT);
        hlp.setMargins(px(48), px(27), 0, 0);
        addView(hint, hlp);
        hint.setVisibility(GONE);
        hideHint = () -> hint.animate().alpha(0).setDuration(800);

        slides = new SlideView(c);
        slides.setAlpha(0);
        slides.setVisibility(GONE);
        addView(slides);

        captions = new FrameLayout(c);
        LinearLayout where = new LinearLayout(c);
        where.setOrientation(LinearLayout.VERTICAL);
        caption = text(24, 400, Color.WHITE);
        captionDate = text(15, 400, 0xCCFFFFFF);
        where.addView(caption);
        where.addView(captionDate);
        captions.addView(where, new LayoutParams(LayoutParams.WRAP_CONTENT,
                LayoutParams.WRAP_CONTENT, Gravity.BOTTOM | Gravity.LEFT));
        counter = text(15, 400, 0xCCFFFFFF);
        captions.addView(counter, new LayoutParams(LayoutParams.WRAP_CONTENT,
                LayoutParams.WRAP_CONTENT, Gravity.BOTTOM | Gravity.RIGHT));
        captions.setPadding(px(48), 0, px(48), px(27));
        captions.setAlpha(0);
        addView(captions);
        for (TextView t : new TextView[]{caption, captionDate, counter}) {
            t.setShadowLayer(px(6), 0, 0, 0xCC000000);
        }
        card.setAlpha(0);
        timeline.setAlpha(0);
    }

    private static Typeface face(Context c) {
        // Outfit is a variable font whose weights need Android 8; Fire OS 6 gets the system font.
        return Build.VERSION.SDK_INT >= 26 ? Typeface.createFromAsset(c.getAssets(), "outfit.ttf")
                : Typeface.create("sans-serif-light", Typeface.NORMAL);
    }

    private TextView text(float size, int weight, int color) {
        TextView t = new TextView(getContext());
        t.setTypeface(face(getContext()));
        if (Build.VERSION.SDK_INT >= 26) t.setFontVariationSettings("'wght' " + weight);
        t.setTextSize(TypedValue.COMPLEX_UNIT_PX, size * dp);
        t.setTextColor(color);
        t.setIncludeFontPadding(false);
        t.setPadding(0, px(3), 0, px(3));
        return t;
    }

    private int px(float v) {
        return Math.round(v * dp);
    }

    // ------------------------------------------------------------ lifecycle

    void resume() {
        running = true;
        gl.onResume();
        long version = Library.index(getContext()).lastModified();
        if (version != loadedVersion) {
            loadedVersion = version;
            worker.execute(() -> {
                Library lib;
                try {
                    lib = Library.load(getContext());
                } catch (Exception e) {     // unreadable library: behave as if there were none
                    Log.e("PhotoGlobe", "library", e);
                    lib = new Library();
                }
                Library loaded = lib;
                main.post(() -> show(loaded));
            });
        } else {
            continueShow();
        }
    }

    void pause() {
        running = false;
        main.removeCallbacksAndMessages(null);
        loadingFor = -1;
        if (mode != Mode.GLOBE) backToGlobe();
        main.removeCallbacksAndMessages(null);
        gl.onPause();
    }

    void release() {
        released = true;
        main.removeCallbacksAndMessages(null);
        worker.shutdownNow();
    }

    /** Pick up where pause() left off. */
    private void continueShow() {
        if (trips.isEmpty()) return;
        if (dream || touring) startTour(dream);
        else armIdle();
    }

    private void show(Library lib) {
        if (released) return;
        if (!running) {                     // paused while loading: start over on resume
            loadedVersion = -1;
            return;
        }
        trips = lib.trips;
        globe.setTrips(trips);
        timeline.setTrips(trips);
        if (trips.isEmpty()) {
            subtitle.setText(R.string.app_name);
            title.setText(R.string.empty_title);
            detail.setText(R.string.empty_body);
            card.animate().alpha(1).setDuration(900);
            return;
        }
        timeline.animate().alpha(1).setDuration(900);
        if (dream) {
            startTour(true);
            return;
        }
        int latest = trips.size() - 1;      // open on the latest real trip
        while (latest > 0 && trips.get(latest).home) latest--;
        select(latest);
        hint.setVisibility(VISIBLE);
        main.postDelayed(hideHint, 20_000);
        armIdle();
    }

    private void armIdle() {
        main.removeCallbacks(idle);
        if (!trips.isEmpty() && !touring) main.postDelayed(idle, IDLE);
    }

    // ------------------------------------------------------------ remote control

    boolean key(int code) {
        if (trips.isEmpty()) return false;
        boolean back = code == KeyEvent.KEYCODE_BACK || code == KeyEvent.KEYCODE_ESCAPE;
        boolean ok = code == KeyEvent.KEYCODE_DPAD_CENTER || code == KeyEvent.KEYCODE_ENTER
                || code == KeyEvent.KEYCODE_NUMPAD_ENTER || code == KeyEvent.KEYCODE_BUTTON_A;
        boolean play = code == KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE
                || code == KeyEvent.KEYCODE_MEDIA_PLAY || code == KeyEvent.KEYCODE_MEDIA_PAUSE;
        boolean left = code == KeyEvent.KEYCODE_DPAD_LEFT || code == KeyEvent.KEYCODE_MEDIA_REWIND;
        boolean right = code == KeyEvent.KEYCODE_DPAD_RIGHT
                || code == KeyEvent.KEYCODE_MEDIA_FAST_FORWARD;
        boolean up = code == KeyEvent.KEYCODE_DPAD_UP, down = code == KeyEvent.KEYCODE_DPAD_DOWN;
        if (!(back || ok || play || left || right || up || down)) return false;

        if (mode == Mode.SLIDES) {
            if (back || up || down) {
                touring = false;
                backToGlobe();
            } else if (left || right) {
                setPaused(false);
                step(right ? 1 : -1);
            } else {
                setPaused(!paused);
            }
            armIdle();
            return true;
        }
        if (mode == Mode.DIVING) {
            if (back) {
                touring = false;
                backToGlobe();
                armIdle();
            }
            return true;
        }
        if (back) {
            if (!touring) return false;     // leave the app
            stopTour();
        } else if (play) {
            if (touring) stopTour();
            else startTour(false);
        } else {
            stopTour();
            if (ok) dive();
            else if (left || right) select(Math.floorMod(trip + (right ? 1 : -1), trips.size()));
            else select(otherYear(up ? -1 : 1));
        }
        armIdle();
        return true;
    }

    private int otherYear(int direction) {
        int i = trip, year = trips.get(trip).year;
        while (i + direction >= 0 && i + direction < trips.size()) {
            i += direction;
            if (trips.get(i).year != year) {
                // Land on the first trip of that year whichever way we came.
                while (i > 0 && trips.get(i - 1).year == trips.get(i).year) i--;
                return i;
            }
        }
        return i;
    }

    // ------------------------------------------------------------ globe

    private long select(int index) {
        trip = index;
        Library.Trip t = trips.get(index);
        timeline.select(index);
        long flight = globe.select(index, t);
        int g = ++cardGeneration;
        card.animate().cancel();
        card.animate().alpha(0).setDuration(160).withEndAction(() -> {
            if (g != cardGeneration) return;
            title.setText(t.title);
            title.setTextSize(TypedValue.COMPLEX_UNIT_PX, (t.title.length() > 22 ? 34 : 46) * dp);
            subtitle.setText(t.subtitle);
            subtitle.setVisibility(t.subtitle.isEmpty() ? GONE : VISIBLE);
            detail.setText(t.dates + "   ·   " + t.count + (t.count == 1 ? " photo" : " photos"));
            for (ImageView v : stack) v.setImageDrawable(null);
            if (mode == Mode.GLOBE) card.animate().alpha(1).setDuration(450);
        });
        // Wait a moment before decoding so that racing through trips stays smooth.
        main.postDelayed(() -> {
            if (g == cardGeneration && !released) loadStack(t, g);
        }, 260);
        return flight;
    }

    private void loadStack(Library.Trip t, int g) {
        for (int i = 0; i < stack.length && i < t.photos.size(); i++) {
            Library.Photo p = t.photos.get((int) ((i + .5f) * t.photos.size()
                    / Math.min(stack.length, t.photos.size())));
            ImageView v = stack[i];
            worker.execute(() -> {
                if (g != cardGeneration) return;
                BitmapFactory.Options o = new BitmapFactory.Options();
                o.inSampleSize = 4;
                Bitmap b = BitmapFactory.decodeFile(p.file.getPath(), o);
                main.post(() -> {
                    if (g != cardGeneration || b == null) return;
                    v.setAlpha(0f);
                    v.setImageBitmap(b);
                    v.animate().alpha(1).setDuration(350);
                });
            });
        }
    }

    // ------------------------------------------------------------ touring

    private void startTour(boolean shuffle) {
        main.removeCallbacks(idle);
        touring = true;
        tourOrder = new ArrayList<>();
        for (int i = 0; i < trips.size(); i++) {
            tourOrder.add(shuffle ? i : Math.floorMod(Math.max(trip, 0) + i, trips.size()));
        }
        if (shuffle) Collections.shuffle(tourOrder);
        nextStop();
    }

    private void stopTour() {
        touring = false;
        main.removeCallbacks(enterTrip);
    }

    private void nextStop() {
        if (tourOrder.isEmpty()) {
            startTour(true);
            return;
        }
        long flight = select(tourOrder.remove(0));
        main.removeCallbacks(enterTrip);
        main.postDelayed(enterTrip, flight + LINGER);
    }

    // ------------------------------------------------------------ slideshow

    private void dive() {
        mode = Mode.DIVING;
        main.removeCallbacks(hideHint);
        hint.animate().alpha(0).setDuration(200);
        Library.Trip t = trips.get(trip);
        playing = t.photos;
        if (touring && playing.size() > TOUR_PHOTOS) {
            List<Library.Photo> some = new ArrayList<>(playing);
            Collections.shuffle(some);
            List<Library.Photo> pick = some.subList(0, TOUR_PHOTOS);
            playing = new ArrayList<>();
            for (Library.Photo p : t.photos) if (pick.contains(p)) playing.add(p);
        }
        generation++;
        misses = 0;
        ready = null;
        long flight = globe.dive(t);
        card.animate().alpha(0).setDuration(300);
        timeline.animate().alpha(0).setDuration(300);
        load(0);
        main.postDelayed(startSlides, flight - 250);
    }

    private void startSlides() {
        mode = Mode.SLIDES;
        slides.setVisibility(VISIBLE);
        slides.animate().alpha(1).setDuration(700).withEndAction(() -> {
            // Nothing of the globe is visible now, so let the GPU rest.
            if (mode == Mode.SLIDES) gl.setRenderMode(GLSurfaceView.RENDERMODE_WHEN_DIRTY);
        });
        captions.animate().alpha(1).setDuration(900);
        photo = 0;
        want = 0;
        present();
    }

    // One slide is decoded ahead of time. `want` is the photo to show as soon as it is ready.
    private SlideView.Slide ready;
    private int readyIndex = -1, loadingFor = -1, want = -1;

    private void load(int index) {
        int g = generation;
        loadingFor = index;
        Library.Photo p = playing.get(index);
        worker.execute(() -> {
            SlideView.Slide s = null;
            if (g == generation) {
                try {
                    s = SlideView.Slide.decode(p.file, index);
                } catch (OutOfMemoryError e) {
                    Log.w("PhotoGlobe", "no memory for " + p.file);
                }
            }
            SlideView.Slide decoded = s;
            main.post(() -> {
                if (g != generation || loadingFor != index) return;
                loadingFor = -1;
                ready = decoded;
                readyIndex = index;
                if (want >= 0 && mode == Mode.SLIDES) present();
            });
        });
    }

    /** Show photo `want` if it is decoded, otherwise make sure it is on its way. */
    private void present() {
        if (readyIndex != want) {
            if (loadingFor != want) load(want);
            return;
        }
        int index = want;
        SlideView.Slide s = ready;
        want = -1;
        ready = null;
        readyIndex = -1;
        if (s == null) {                    // damaged or missing file: move on, but not forever
            photo = index;
            if (++misses >= playing.size()) finishTrip();
            else step(1);
            return;
        }
        misses = 0;
        photo = index;
        Library.Photo p = playing.get(index);
        slides.show(s, HOLD);
        caption.setText(p.place);
        captionDate.setText(p.date);
        counter.setText((index + 1) + " / " + playing.size());
        if (index + 1 < playing.size()) load(index + 1);
        main.removeCallbacks(next);
        main.postDelayed(next, HOLD);
    }

    private void advance() {
        if (mode == Mode.SLIDES) step(1);
    }

    private void step(int by) {
        main.removeCallbacks(next);
        int target = (want >= 0 ? want : photo) + by;
        if (target >= playing.size()) {
            finishTrip();
            return;
        }
        want = Math.max(0, target);
        present();
    }

    private void setPaused(boolean p) {
        if (p == paused) return;
        paused = p;
        slides.setPaused(p);
        main.removeCallbacks(next);
        if (p) counter.setText("❙❙   " + (photo + 1) + " / " + playing.size());
        else {
            counter.setText((photo + 1) + " / " + playing.size());
            main.postDelayed(next, HOLD / 2);
        }
    }

    private void finishTrip() {
        backToGlobe();
        if (touring) nextStop();
        else armIdle();
    }

    private void backToGlobe() {
        generation++;
        ready = null;
        readyIndex = loadingFor = want = -1;
        paused = false;
        mode = Mode.GLOBE;
        main.removeCallbacks(next);
        main.removeCallbacks(startSlides);
        main.removeCallbacks(enterTrip);
        gl.setRenderMode(GLSurfaceView.RENDERMODE_CONTINUOUSLY);
        globe.select(trip, trips.get(trip));
        captions.animate().alpha(0).setDuration(300);
        slides.animate().alpha(0).setDuration(700).withEndAction(() -> {
            if (mode == Mode.SLIDES) return;
            slides.clear();
            slides.setVisibility(GONE);
        });
        card.animate().alpha(1).setDuration(700);
        timeline.animate().alpha(1).setDuration(700);
    }
}
