package com.gathin.photoglobe;

import android.content.Context;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.List;

/** The trips written by importer/import_photos.py. */
final class Library {
    static final class Photo {
        File file;
        String place, date;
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

    /** An empty library if nothing has been sent to the TV yet. */
    static Library load(Context c) throws IOException, JSONException {
        Library lib = new Library();
        File index = index(c);
        if (!index.exists()) return lib;
        File dir = new File(index.getParentFile(), "photos");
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
