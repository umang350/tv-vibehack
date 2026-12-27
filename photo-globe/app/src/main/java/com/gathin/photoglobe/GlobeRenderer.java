package com.gathin.photoglobe;

import android.content.Context;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.BitmapRegionDecoder;
import android.graphics.Rect;
import android.opengl.GLES20;
import android.opengl.GLSurfaceView;
import android.opengl.Matrix;
import android.os.SystemClock;
import android.util.Log;

import java.io.IOException;
import java.io.InputStream;
import java.nio.Buffer;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.FloatBuffer;
import java.nio.ShortBuffer;
import java.util.List;
import java.util.Random;

import javax.microedition.khronos.egl.EGLConfig;
import javax.microedition.khronos.opengles.GL10;

/**
 * The Earth at night. City lights are cold and dim, except around places you have been: there they
 * turn gold. Each trip is a glowing point, joined to home by a dotted arc when selected.
 *
 * Camera methods may be called from any thread; everything else runs on the GL thread.
 */
final class GlobeRenderer implements GLSurfaceView.Renderer {
    static final float FAR = 3.95f, NEAR = 1.55f;
    private static final float BESIDE = 3.2f, BESIDE_SHIFT = .667f;  // globe next to a photo
    private static final float CLOSEST = 1.7f, FURTHEST = 5f, TURN_SPEED = 65; // degrees a second
    private static final int SEGMENTS = 96, RINGS = 64, STARS = 900, ARC = 120;
    private static final int MASK_W = 512, MASK_H = 256, REACH = 12;

    private final Context context;

    // Camera flight, guarded by this.
    private final float[] from = {0, .35f, .94f}, to = {0, .35f, .94f};
    private float fromDist = 5.5f, toDist = FAR, fromShift = 0, toShift = .30f;
    private long flightStart = SystemClock.uptimeMillis(), flightMs = 3000;
    private float hump;
    private int selected = -1;
    private long selectedAt;
    private float[] pendingPoints;     // x, y, z, size per trip
    private byte[] pendingMask;
    private float[] pendingArc;
    private float[] pendingMarks;
    private int mark;

    // Steering by remote, also guarded by this. Replaces the flight while on.
    private boolean steering, still;
    private float lat, lon, distance, wantedDistance, heldX, heldY, speedX, speedY;
    private long steeredAt;

    private int earth, point, glow;    // programs
    private int earthTexture, maskTexture;
    private int sphereVertices, sphereIndices, indexCount;
    private FloatBuffer stars, points, arc, marks;
    private int pointCount, markCount;
    private float aspect = 16 / 9f;
    private int height = 1080;
    private final float[] proj = new float[16], view = new float[16], mvp = new float[16];
    private final float[] cam = new float[3], tmp = new float[3];

    GlobeRenderer(Context c) {
        context = c.getApplicationContext();
    }

    // ------------------------------------------------------------ called from the UI thread

    static void unit(float lat, float lon, float[] out, int at) {
        double a = Math.toRadians(lat), o = Math.toRadians(lon);
        out[at] = (float) (Math.cos(a) * Math.sin(o));
        out[at + 1] = (float) Math.sin(a);
        out[at + 2] = (float) (Math.cos(a) * Math.cos(o));
    }

    void setTrips(List<Library.Trip> trips) {
        float[] p = new float[trips.size() * 4];
        for (int i = 0; i < trips.size(); i++) {
            Library.Trip t = trips.get(i);
            unit(t.lat, t.lon, p, i * 4);
            p[i * 4 + 3] = 10 + 3 * (float) Math.log(1 + t.count);
        }
        byte[] mask = visited(trips);
        synchronized (this) {
            pendingPoints = p;
            pendingMask = mask;
            selected = -1;
        }
    }

    /** A small world map, bright fading out about 900 km from any photo. */
    private static byte[] visited(List<Library.Trip> trips) {
        byte[] mask = new byte[MASK_W * MASK_H];
        boolean[] done = new boolean[MASK_W * MASK_H];
        for (Library.Trip t : trips) {
            for (Library.Photo p : t.photos) {
                float px = (p.lon + 180) / 360 * MASK_W, py = (90 - p.lat) / 180 * MASK_H;
                int cx = Math.floorMod((int) px, MASK_W), cy = Math.min(MASK_H - 1, (int) py);
                if (done[cy * MASK_W + cx]) continue;
                done[cy * MASK_W + cx] = true;
                float squash = (float) Math.max(.15, Math.cos(Math.toRadians(p.lat)));
                int rx = (int) Math.ceil(REACH / squash);
                for (int y = Math.max(0, cy - REACH); y <= Math.min(MASK_H - 1, cy + REACH); y++) {
                    for (int x = cx - rx; x <= cx + rx; x++) {
                        float dx = (x + .5f - px) * squash, dy = y + .5f - py;
                        int v = (int) (255 * Math.exp(-(dx * dx + dy * dy) / 26));
                        int at = y * MASK_W + Math.floorMod(x, MASK_W);
                        if (v > (mask[at] & 255)) mask[at] = (byte) v;
                    }
                }
            }
        }
        return mask;
    }

    /** Turn to a trip and draw its arc from home. Returns the flight time. */
    synchronized long select(int index, Library.Trip t) {
        highlight(index, t);
        // Look from a little south so the place sits above the middle of the globe.
        return fly(Math.max(-70, Math.min(70, t.lat * .85f - 4)), t.lon, FAR, .30f, 1100, 1500);
    }

    /** Mark a trip as the selected one without moving the camera. */
    synchronized void highlight(int index, Library.Trip t) {
        selected = index;
        selectedAt = SystemClock.uptimeMillis();
        pendingArc = t.home ? new float[0] : arc(t);
        pendingMarks = new float[0];
    }

    /** Bring a trip to the exact centre of the globe, ready for steering. */
    synchronized long centre(Library.Trip t) {
        long flight = fly(Math.max(-80, Math.min(80, t.lat)), t.lon, FAR, .30f, 700, 1200);
        still = true;                      // so that the place stays inside the ring
        return flight;
    }

    /** Show where a set of photos was taken, instead of the trips. */
    synchronized void setPhotos(List<Library.Photo> photos) {
        float[] p = new float[photos.size() * 4];
        for (int i = 0; i < photos.size(); i++) {
            unit(photos.get(i).lat, photos.get(i).lon, p, i * 4);
            p[i * 4 + 3] = 12;
        }
        pendingMarks = p;
        mark = 0;
    }

    /** Turn to one of those photos, with the globe on the right of the screen. */
    synchronized long lookAt(int index, Library.Photo p) {
        mark = index;
        selectedAt = SystemClock.uptimeMillis();
        return fly(Math.max(-80, Math.min(80, p.lat)), p.lon, BESIDE, BESIDE_SHIFT, 1000, 1500);
    }

    /** Keep turning in this direction until letGo. */
    synchronized void turn(int x, int y) {
        steer();
        // Start with a push, so that even the shortest tap moves the globe.
        float push = 30 * Math.min(1, (distance - 1) / (FAR - 1));
        if (x != 0 && x != heldX) speedX = x * push;
        if (y != 0 && y != heldY) speedY = y * push;
        heldX = x;
        heldY = y;
    }

    /** All arrows released: glide to a stop. Leaves a flight in progress alone. */
    synchronized void letGo() {
        heldX = heldY = 0;
    }

    synchronized void zoom(float factor) {
        steer();
        wantedDistance = 1 + Math.max(CLOSEST - 1, Math.min(FURTHEST - 1, (wantedDistance - 1) * factor));
    }

    private void steer() {
        if (steering) return;
        long now = SystemClock.uptimeMillis();
        distance = wantedDistance = camera(now);
        fromShift = toShift = shift(now);
        lat = (float) Math.toDegrees(Math.asin(cam[1]));
        lon = (float) Math.toDegrees(Math.atan2(cam[0], cam[2]));
        speedX = speedY = heldX = heldY = 0;
        steeredAt = now;
        steering = true;
    }

    /** Puts the point facing the viewer in out (lat, lon). False once the globe has settled. */
    synchronized boolean facing(float[] out) {
        out[0] = lat;
        out[1] = lon;
        return steering && (heldX != 0 || heldY != 0 || Math.abs(speedX) + Math.abs(speedY) > 1);
    }

    /** Fall towards a trip until it fills the screen. */
    synchronized long dive(Library.Trip t) {
        return fly(Math.max(-80, Math.min(80, t.lat)), t.lon, NEAR, 0, 1500, 0);
    }

    private long fly(float lat, float lon, float dist, float shift, long base, long perTurn) {
        long now = SystemClock.uptimeMillis();
        fromDist = camera(now);
        fromShift = shift(now);
        steering = still = false;
        System.arraycopy(cam, 0, from, 0, 3);
        unit(lat, lon, to, 0);
        toDist = dist;
        toShift = shift;
        double turn = angle(from, to) / Math.PI;
        hump = (float) (perTurn > 0 ? turn * 1.1 : 0);
        flightStart = now;
        flightMs = base + (long) (turn * perTurn);
        return flightMs;
    }

    private static double angle(float[] a, float[] b) {
        return Math.acos(Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2])));
    }

    private static float[] arc(Library.Trip t) {
        float[] a = new float[3], b = new float[3], out = new float[ARC * 4];
        unit(t.fromLat, t.fromLon, a, 0);
        unit(t.lat, t.lon, b, 0);
        double turn = angle(a, b);
        float lift = (float) Math.min(.16, turn * .12);
        for (int i = 0; i < ARC; i++) {
            float k = i / (ARC - 1f);
            slerp(a, b, k, out, i * 4);
            float r = 1.002f + lift * 4 * k * (1 - k);
            for (int j = 0; j < 3; j++) out[i * 4 + j] *= r;
            out[i * 4 + 3] = 10;
        }
        return out;
    }

    private static void slerp(float[] a, float[] b, float k, float[] out, int at) {
        double w = angle(a, b), s = Math.sin(w), ka = 1 - k, kb = k;
        if (w > Math.PI - .02) {           // opposite sides of the world: go over the pole
            float[] pole = {0, 1, 0};
            if (k < .5f) slerp(a, pole, k * 2, out, at);
            else slerp(pole, b, k * 2 - 1, out, at);
            return;
        }
        if (s > 1e-4) {
            ka = Math.sin((1 - k) * w) / s;
            kb = Math.sin(k * w) / s;
        }
        double x = a[0] * ka + b[0] * kb, y = a[1] * ka + b[1] * kb, z = a[2] * ka + b[2] * kb;
        double n = Math.sqrt(x * x + y * y + z * z);
        out[at] = (float) (x / n);
        out[at + 1] = (float) (y / n);
        out[at + 2] = (float) (z / n);
    }

    private float progress(long now) {
        float k = Math.max(0, Math.min(1, (now - flightStart) / (float) flightMs));
        return k * k * k * (k * (k * 6 - 15) + 10);
    }

    private float shift(long now) {
        return fromShift + (toShift - fromShift) * progress(now);
    }

    /** Puts the camera direction in cam and returns its distance. */
    private float camera(long now) {
        if (steering) {
            float dt = Math.min(.1f, (now - steeredAt) / 1000f);
            steeredAt = now;
            float ease = 1 - (float) Math.exp(-6 * dt);
            float speed = TURN_SPEED * Math.max(.15f, Math.min(1, (distance - 1) / (FAR - 1)));
            speedX += (heldX * speed - speedX) * ease;
            speedY += (heldY * speed - speedY) * ease;
            distance += (wantedDistance - distance) * ease;
            lat = Math.max(-80, Math.min(80, lat + speedY * dt));
            // Meridians crowd together near the poles, so turn faster there.
            lon += speedX * dt / (float) Math.max(.35, Math.cos(Math.toRadians(lat)));
            lon = (lon + 540) % 360 - 180;
            unit(lat, lon, cam, 0);
            return distance;
        }
        float k = progress(now);
        slerp(from, to, k, cam, 0);
        // A slow sway once we have arrived keeps the picture alive (and the panel from burning in).
        double t = Math.max(0, now - flightStart - flightMs) / 1000.0;
        double sway = still ? 0 : .10 * Math.sin(t * .12) * (toDist - 1) / (FAR - 1);
        float c = (float) Math.cos(sway), s = (float) Math.sin(sway);
        float x = cam[0] * c + cam[2] * s;
        cam[2] = cam[2] * c - cam[0] * s;
        cam[0] = x;
        return fromDist + (toDist - fromDist) * k + hump * 4 * k * (1 - k);
    }

    // ------------------------------------------------------------ GL thread

    @Override
    public void onSurfaceCreated(GL10 unused, EGLConfig config) {
        earth = program(
                "attribute vec3 p; uniform mat4 mvp; varying vec3 n;"
                        + "attribute vec2 uv; varying vec2 t;"
                        + "void main(){ n=p; t=uv; gl_Position=mvp*vec4(p,1.); }",
                "varying vec3 n; varying vec2 t; uniform sampler2D map, mask; uniform vec3 cam;"
                        + "uniform vec3 key;"
                        + "void main(){"
                        + " vec3 N=normalize(n); vec3 V=normalize(cam-n);"
                        + " vec4 m=texture2D(map,t); float been=sqrt(texture2D(mask,t).r);"
                        + " float land=m.r, city=m.a, face=max(dot(N,V),0.);"
                        + " float lit=.30+.85*max(dot(N,key),0.);"
                        + " vec3 c=mix(vec3(.010,.022,.045),vec3(.21,.31,.44),land*land*1.3+land*.15)*lit;"
                        + " c+=vec3(.62,.33,.10)*been*(.10+.95*land);"
                        + " c+=city*mix(vec3(.62,.76,.95),vec3(2.4,1.65,.75),been);"
                        + " c+=vec3(.10,.26,.52)*pow(1.-face,3.5)*1.1;"
                        // A pinch of noise hides banding in the dark gradients.
                        + " c+=(fract(sin(dot(gl_FragCoord.xy,vec2(12.99,78.23)))*437.5)-.5)/200.;"
                        + " gl_FragColor=vec4(c,1.); }");
        point = program(
                "attribute vec4 p; uniform mat4 mvp; uniform vec3 cam; uniform float scale, chosen;"
                        + "uniform float cull; attribute float id; varying float a; varying float hot;"
                        + "void main(){ gl_Position=mvp*vec4(p.xyz,1.);"
                        + " hot=1.-step(.5,abs(id-chosen));"
                        // Points sink below the horizon instead of popping.
                        + " a=mix(1.,smoothstep(.0,.25,dot(normalize(p.xyz),normalize(cam-p.xyz))+(length(p.xyz)-1.)*3.),cull);"
                        + " gl_PointSize=p.w*scale*(1.+hot*1.5); }",
                "varying float a; varying float hot; uniform vec4 color; uniform float pulse;"
                        + "void main(){ float d=length(gl_PointCoord-.5)*2.;"
                        + " float core=smoothstep(.34,.20,d*(1.+hot*.9)), halo=max(0.,1.-d); halo*=halo;"
                        + " float ring=hot*smoothstep(.10,.0,abs(d-pulse))*(1.-pulse);"
                        + " vec3 c=mix(color.rgb,vec3(1.,.96,.88),core*(.5+.5*hot));"
                        + " gl_FragColor=vec4(c*(core+halo*.55+ring*.7)*a*color.a,1.); }");
        glow = program(
                "attribute vec2 p; uniform vec4 box; varying vec2 q;"
                        + "void main(){ q=p; gl_Position=vec4(box.xy+p*box.zw,0.,1.); }",
                "varying vec2 q; uniform float edge;"
                        + "void main(){ float r=length(q)/edge;"
                        + " float x=clamp((1./edge-r)/(1./edge-1.),0.,1.);"
                        + " float g=r<1.?1.:x*x*x*x; float top=.55+.45*dot(normalize(q),vec2(-.5,.86));"
                        + " gl_FragColor=vec4(vec3(.16,.38,.75)*g*.62*top,1.); }");
        buildSphere();
        buildStars();
        try {
            loadEarth();
        } catch (IOException e) {
            Log.e("PhotoGlobe", "earth texture", e);
        }
        int[] id = new int[1];
        GLES20.glGenTextures(1, id, 0);
        maskTexture = id[0];
        uploadMask(lastMask != null ? lastMask : new byte[MASK_W * MASK_H]);
        GLES20.glClearColor(0, 0, 0, 1);
    }

    private byte[] lastMask;

    private void uploadMask(byte[] mask) {
        lastMask = mask;                   // needed again if Android drops the GL context
        GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, maskTexture);
        filter(GLES20.GL_LINEAR);
        GLES20.glTexImage2D(GLES20.GL_TEXTURE_2D, 0, GLES20.GL_LUMINANCE, MASK_W, MASK_H, 0,
                GLES20.GL_LUMINANCE, GLES20.GL_UNSIGNED_BYTE, ByteBuffer.wrap(mask));
    }

    private static void filter(int min) {
        GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_MIN_FILTER, min);
        GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_MAG_FILTER, GLES20.GL_LINEAR);
        GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_WRAP_S, GLES20.GL_REPEAT);
        GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_WRAP_T, GLES20.GL_CLAMP_TO_EDGE);
    }

    /**
     * Two grey maps (land, city lights) packed into one two-channel texture: 16 MB rather than 64.
     * Decoded in strips so the Java heap never holds a full-size bitmap.
     */
    private void loadEarth() throws IOException {
        int[] max = new int[1];
        GLES20.glGetIntegerv(GLES20.GL_MAX_TEXTURE_SIZE, max, 0);
        int sample = max[0] >= 4096 ? 1 : 2;
        int w = 4096 / sample, h = 2048 / sample, rows = 128;
        int[] id = new int[1];
        GLES20.glGenTextures(1, id, 0);
        earthTexture = id[0];
        GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, earthTexture);
        filter(GLES20.GL_LINEAR_MIPMAP_LINEAR);
        GLES20.glTexImage2D(GLES20.GL_TEXTURE_2D, 0, GLES20.GL_LUMINANCE_ALPHA, w, h, 0,
                GLES20.GL_LUMINANCE_ALPHA, GLES20.GL_UNSIGNED_BYTE, null);
        BitmapFactory.Options opt = new BitmapFactory.Options();
        opt.inSampleSize = sample;
        int[] a = new int[w * rows], b = new int[w * rows];
        byte[] packed = new byte[w * rows * 2];
        ByteBuffer out = ByteBuffer.allocateDirect(packed.length);
        try (InputStream landIn = context.getAssets().open("land.jpg");
             InputStream cityIn = context.getAssets().open("lights.jpg")) {
            BitmapRegionDecoder land = BitmapRegionDecoder.newInstance(landIn, false);
            BitmapRegionDecoder city = BitmapRegionDecoder.newInstance(cityIn, false);
            for (int y = 0; y < h; y += rows) {
                Rect r = new Rect(0, y * sample, 4096, (y + rows) * sample);
                pixels(land, r, opt, a, w, rows);
                pixels(city, r, opt, b, w, rows);
                for (int i = 0; i < a.length; i++) {
                    packed[i * 2] = (byte) (a[i] >> 8);
                    packed[i * 2 + 1] = (byte) (b[i] >> 8);
                }
                out.clear();
                out.put(packed).flip();
                GLES20.glTexSubImage2D(GLES20.GL_TEXTURE_2D, 0, 0, y, w, rows,
                        GLES20.GL_LUMINANCE_ALPHA, GLES20.GL_UNSIGNED_BYTE, out);
            }
            land.recycle();
            city.recycle();
        }
        GLES20.glGenerateMipmap(GLES20.GL_TEXTURE_2D);
    }

    private static void pixels(BitmapRegionDecoder d, Rect r, BitmapFactory.Options o, int[] out,
                               int w, int rows) {
        Bitmap b = d.decodeRegion(r, o);
        b.getPixels(out, 0, w, 0, 0, w, rows);
        b.recycle();
    }

    private void buildSphere() {
        FloatBuffer v = floats((SEGMENTS + 1) * (RINGS + 1) * 5);
        float[] p = new float[3];
        for (int r = 0; r <= RINGS; r++) {
            for (int s = 0; s <= SEGMENTS; s++) {
                float u = s / (float) SEGMENTS, t = r / (float) RINGS;
                unit(90 - 180 * t, -180 + 360 * u, p, 0);
                v.put(p).put(u).put(t);
            }
        }
        ShortBuffer ix = ByteBuffer.allocateDirect(SEGMENTS * RINGS * 12)
                .order(ByteOrder.nativeOrder()).asShortBuffer();
        for (int r = 0; r < RINGS; r++) {
            for (int s = 0; s < SEGMENTS; s++) {
                int a = r * (SEGMENTS + 1) + s, b = a + SEGMENTS + 1;
                ix.put((short) a).put((short) b).put((short) (a + 1));
                ix.put((short) (a + 1)).put((short) b).put((short) (b + 1));
            }
        }
        indexCount = ix.position();
        int[] id = new int[2];
        GLES20.glGenBuffers(2, id, 0);
        sphereVertices = id[0];
        sphereIndices = id[1];
        upload(GLES20.GL_ARRAY_BUFFER, sphereVertices, v.position() * 4, v.flip());
        upload(GLES20.GL_ELEMENT_ARRAY_BUFFER, sphereIndices, indexCount * 2, ix.flip());
        GLES20.glBindBuffer(GLES20.GL_ARRAY_BUFFER, 0);
        GLES20.glBindBuffer(GLES20.GL_ELEMENT_ARRAY_BUFFER, 0);
    }

    private static void upload(int target, int id, int bytes, Buffer data) {
        GLES20.glBindBuffer(target, id);
        GLES20.glBufferData(target, bytes, data, GLES20.GL_STATIC_DRAW);
    }

    private void buildStars() {
        Random r = new Random(7);
        stars = floats(STARS * 5);
        for (int i = 0; i < STARS; i++) {
            double x = r.nextGaussian(), y = r.nextGaussian(), z = r.nextGaussian();
            double k = 40 / Math.sqrt(x * x + y * y + z * z);
            float size = 4.5f + 6 * (float) Math.pow(r.nextFloat(), 6);
            stars.put((float) (x * k)).put((float) (y * k)).put((float) (z * k)).put(size).put(-9);
        }
        stars.flip();
    }

    private static FloatBuffer floats(int n) {
        return ByteBuffer.allocateDirect(n * 4).order(ByteOrder.nativeOrder()).asFloatBuffer();
    }

    /** xyz + size, plus an index so the shader can tell the selected point apart. */
    private static FloatBuffer indexed(float[] p) {
        FloatBuffer b = floats(p.length / 4 * 5);
        for (int i = 0; i < p.length / 4; i++) b.put(p, i * 4, 4).put(i);
        b.flip();
        return b;
    }

    @Override
    public void onSurfaceChanged(GL10 unused, int w, int h) {
        GLES20.glViewport(0, 0, w, h);
        aspect = w / (float) h;
        height = h;
    }

    @Override
    public void onDrawFrame(GL10 unused) {
        long now = SystemClock.uptimeMillis();
        float dist, shift;
        int chosen, current;
        long since;
        synchronized (this) {
            dist = camera(now);
            shift = shift(now);
            System.arraycopy(cam, 0, tmp, 0, 3);
            chosen = selected;
            since = now - selectedAt;
            if (pendingPoints != null) {
                points = indexed(pendingPoints);
                pointCount = pendingPoints.length / 4;
                pendingPoints = null;
            }
            if (pendingMask != null) {
                uploadMask(pendingMask);
                pendingMask = null;
            }
            if (pendingMarks != null) {
                marks = pendingMarks.length > 0 ? indexed(pendingMarks) : null;
                markCount = pendingMarks.length / 4;
                pendingMarks = null;
            }
            current = mark;
            if (pendingArc != null) {
                arc = pendingArc.length > 0 ? indexed(pendingArc) : null;
                pendingArc = null;
            }
        }
        float x = tmp[0] * dist, y = tmp[1] * dist, z = tmp[2] * dist;
        Matrix.perspectiveM(proj, 0, 35, aspect, .05f, 60);
        for (int c = 0; c < 4; c++) proj[c * 4] += shift * proj[c * 4 + 3]; // slide right on screen
        Matrix.setLookAtM(view, 0, x, y, z, 0, 0, 0, 0, 1, 0);
        Matrix.multiplyMM(mvp, 0, proj, 0, view, 0);
        GLES20.glClear(GLES20.GL_COLOR_BUFFER_BIT);
        GLES20.glDisable(GLES20.GL_DEPTH_TEST);

        GLES20.glEnable(GLES20.GL_BLEND);
        GLES20.glBlendFunc(GLES20.GL_ONE, GLES20.GL_ONE);
        float scale = height / 1080f;
        drawPoints(stars, 0, STARS, x, y, z, scale, -1, 0, .70f, .80f, 1f, .75f, 0);
        drawGlow(dist, shift);
        GLES20.glDisable(GLES20.GL_BLEND);

        drawEarth(x, y, z);

        GLES20.glEnable(GLES20.GL_BLEND);
        if (marks != null) {
            float zoom = scale * (float) Math.min(2.2, Math.sqrt((FAR - 1) / (dist - 1)));
            drawPoints(marks, 0, markCount, x, y, z, zoom, -1, 1, 1f, .62f, .26f, .55f, 0);
            drawPoints(marks, Math.min(current, markCount - 1), 1, x, y, z, zoom * 1.7f,
                    Math.min(current, markCount - 1), 1, 1f, .62f, .26f, 1, (since % 2200) / 2200f);
            return;
        }
        if (arc != null) {
            int n = (int) (ARC * Math.min(1, Math.max(0, since - 250) / 1300f));
            drawPoints(arc, 0, n, x, y, z, scale, -1, 1, 1f, .72f, .40f, .85f, 0);
            if (n == ARC) {                 // one bright bead keeps travelling
                int bead = (int) ((since / 14) % (ARC * 2));
                if (bead < ARC) drawPoints(arc, bead, 1, x, y, z, scale * 2.2f, -1, 1, 1f, .85f, .6f, 1, 0);
            }
        }
        if (points != null) {
            float zoom = scale * (float) Math.min(2.2, Math.sqrt((FAR - 1) / (dist - 1)));
            drawPoints(points, 0, pointCount, x, y, z, zoom * 1.5f, chosen, 1, 1f, .62f, .26f, 1,
                    (since % 2200) / 2200f);
        }
    }

    private void drawEarth(float x, float y, float z) {
        GLES20.glUseProgram(earth);
        GLES20.glEnable(GLES20.GL_CULL_FACE);
        GLES20.glUniformMatrix4fv(u(earth, "mvp"), 1, false, mvp, 0);
        GLES20.glUniform3f(u(earth, "cam"), x, y, z);
        // Light from the upper left of the viewer: camera right is view row 0, up is row 1.
        float[] k = new float[3];
        for (int i = 0; i < 3; i++) {
            k[i] = -.45f * view[i * 4] + .55f * view[i * 4 + 1] + .70f * view[i * 4 + 2];
        }
        GLES20.glUniform3f(u(earth, "key"), k[0], k[1], k[2]);
        GLES20.glActiveTexture(GLES20.GL_TEXTURE1);
        GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, maskTexture);
        GLES20.glUniform1i(u(earth, "mask"), 1);
        GLES20.glActiveTexture(GLES20.GL_TEXTURE0);
        GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, earthTexture);
        GLES20.glUniform1i(u(earth, "map"), 0);
        int p = GLES20.glGetAttribLocation(earth, "p"), uv = GLES20.glGetAttribLocation(earth, "uv");
        GLES20.glBindBuffer(GLES20.GL_ARRAY_BUFFER, sphereVertices);
        GLES20.glBindBuffer(GLES20.GL_ELEMENT_ARRAY_BUFFER, sphereIndices);
        GLES20.glEnableVertexAttribArray(p);
        GLES20.glEnableVertexAttribArray(uv);
        GLES20.glVertexAttribPointer(p, 3, GLES20.GL_FLOAT, false, 20, 0);
        GLES20.glVertexAttribPointer(uv, 2, GLES20.GL_FLOAT, false, 20, 12);
        GLES20.glDrawElements(GLES20.GL_TRIANGLES, indexCount, GLES20.GL_UNSIGNED_SHORT, 0);
        GLES20.glDisableVertexAttribArray(p);
        GLES20.glDisableVertexAttribArray(uv);
        GLES20.glBindBuffer(GLES20.GL_ARRAY_BUFFER, 0);
        GLES20.glBindBuffer(GLES20.GL_ELEMENT_ARRAY_BUFFER, 0);
        GLES20.glDisable(GLES20.GL_CULL_FACE);
    }

    private static final FloatBuffer QUAD = floats(8);

    static {
        QUAD.put(new float[]{-1, -1, 1, -1, -1, 1, 1, 1}).flip();
    }

    /** The atmosphere: a soft disc behind the globe, sized from its exact outline on screen. */
    private void drawGlow(float dist, float shift) {
        float outline = (float) (1 / Math.sqrt(dist * dist - 1) / Math.tan(Math.toRadians(17.5)));
        float size = 1.22f;
        GLES20.glUseProgram(glow);
        GLES20.glUniform4f(u(glow, "box"), shift, 0, outline * size / aspect, outline * size);
        GLES20.glUniform1f(u(glow, "edge"), 1 / size);
        int p = GLES20.glGetAttribLocation(glow, "p");
        GLES20.glEnableVertexAttribArray(p);
        GLES20.glVertexAttribPointer(p, 2, GLES20.GL_FLOAT, false, 0, QUAD);
        GLES20.glDrawArrays(GLES20.GL_TRIANGLE_STRIP, 0, 4);
        GLES20.glDisableVertexAttribArray(p);
    }

    private void drawPoints(FloatBuffer b, int first, int count, float x, float y, float z,
                            float scale, int chosen, float cull, float r, float g, float bl,
                            float a, float pulse) {
        if (count <= 0) return;
        GLES20.glUseProgram(point);
        GLES20.glUniformMatrix4fv(u(point, "mvp"), 1, false, mvp, 0);
        GLES20.glUniform3f(u(point, "cam"), x, y, z);
        GLES20.glUniform1f(u(point, "scale"), scale);
        GLES20.glUniform1f(u(point, "chosen"), chosen < 0 ? -100 : chosen);
        GLES20.glUniform1f(u(point, "cull"), cull);
        GLES20.glUniform1f(u(point, "pulse"), pulse);
        GLES20.glUniform4f(u(point, "color"), r, g, bl, a);
        int p = GLES20.glGetAttribLocation(point, "p"), id = GLES20.glGetAttribLocation(point, "id");
        GLES20.glEnableVertexAttribArray(p);
        GLES20.glEnableVertexAttribArray(id);
        b.position(0);
        GLES20.glVertexAttribPointer(p, 4, GLES20.GL_FLOAT, false, 20, b);
        b.position(4);
        GLES20.glVertexAttribPointer(id, 1, GLES20.GL_FLOAT, false, 20, b);
        GLES20.glDrawArrays(GLES20.GL_POINTS, first, count);
        GLES20.glDisableVertexAttribArray(p);
        GLES20.glDisableVertexAttribArray(id);
    }

    private static int u(int program, String name) {
        return GLES20.glGetUniformLocation(program, name);
    }

    private static int program(String vertex, String fragment) {
        int p = GLES20.glCreateProgram();
        String precision = "#ifdef GL_FRAGMENT_PRECISION_HIGH\nprecision highp float;\n"
                + "#else\nprecision mediump float;\n#endif\n";
        GLES20.glAttachShader(p, shader(GLES20.GL_VERTEX_SHADER, vertex));
        GLES20.glAttachShader(p, shader(GLES20.GL_FRAGMENT_SHADER, precision + fragment));
        GLES20.glLinkProgram(p);
        int[] ok = new int[1];
        GLES20.glGetProgramiv(p, GLES20.GL_LINK_STATUS, ok, 0);
        if (ok[0] == 0) throw new IllegalStateException(GLES20.glGetProgramInfoLog(p));
        return p;
    }

    private static int shader(int type, String source) {
        int s = GLES20.glCreateShader(type);
        GLES20.glShaderSource(s, source);
        GLES20.glCompileShader(s);
        int[] ok = new int[1];
        GLES20.glGetShaderiv(s, GLES20.GL_COMPILE_STATUS, ok, 0);
        if (ok[0] == 0) throw new IllegalStateException(GLES20.glGetShaderInfoLog(s));
        return s;
    }
}
