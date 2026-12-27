package com.gathin.photoglobe;

import android.content.Context;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardOpenOption;
import java.util.ArrayList;
import java.util.Collections;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/** The trips written by importer/import_photos.py. */
final class Library {
    static final class Photo {
        File file;
        String place, date;
        String key;       // survives a re-import, unlike the file name
        float lat, lon;
    }

    static final class Trip {
        String title, subtitle, dates;
        int year, count;
        boolean home;
        float lat, lon, fromLat, fromLon;
        final List<Photo> photos = new ArrayList<>();
    }

    final List<Trip> trips = new ArrayList<>();

    static File index(Context c) {
        return new File(c.getFilesDir(), "library/library.json");
    }

    private static File removed(Context c) {
        return new File(c.getFilesDir(), "library/removed.txt");
    }

    /**
     * Delete a photo from the TV. It is also written down, so that the app skips it and
     * send_to_tv.py does not bring it back.
     */
    static void remove(Context c, Photo p) throws IOException {
        Files.write(removed(c).toPath(), (p.file.getName() + "\n" + p.key + "\n")
                .getBytes(StandardCharsets.UTF_8), StandardOpenOption.CREATE, StandardOpenOption.APPEND);
        Files.deleteIfExists(p.file.toPath());
    }

    /** An empty library if nothing has been sent to the TV yet. */
    static Library load(Context c) throws IOException, JSONException {
        Library lib = new Library();
        File index = index(c);
        if (!index.exists()) return lib;
        File dir = new File(index.getParentFile(), "photos");
        Set<String> gone = removed(c).exists()
                ? new HashSet<>(Files.readAllLines(removed(c).toPath())) : Collections.emptySet();
        JSONArray trips = new JSONObject(
                new String(Files.readAllBytes(index.toPath()), StandardCharsets.UTF_8))
                .getJSONArray("trips");
        for (int i = 0; i < trips.length(); i++) {
            JSONObject j = trips.getJSONObject(i);
            Trip t = new Trip();
            t.title = j.getString("title");
            t.subtitle = j.getString("subtitle");
            t.dates = j.getString("dates");
            t.year = j.getInt("year");
            t.count = j.getInt("count");
            t.home = j.getBoolean("home");
            t.lat = (float) j.getDouble("lat");
            t.lon = (float) j.getDouble("lon");
            t.fromLat = (float) j.getJSONArray("from").getDouble(0);
            t.fromLon = (float) j.getJSONArray("from").getDouble(1);
            JSONArray photos = j.getJSONArray("photos");
            for (int k = 0; k < photos.length(); k++) {
                JSONObject p = photos.getJSONObject(k);
                Photo ph = new Photo();
                ph.file = new File(dir, p.getString("f"));
                ph.key = p.optString("k", ph.file.getName());
                if (gone.contains(ph.key) || gone.contains(ph.file.getName())) {
                    t.count--;
                    continue;
                }
                ph.place = p.getString("place");
                ph.date = p.getString("date");
                ph.lat = (float) p.getDouble("lat");
                ph.lon = (float) p.getDouble("lon");
                t.photos.add(ph);
            }
            if (!t.photos.isEmpty()) lib.trips.add(t);
        }
        return lib;
    }
}
