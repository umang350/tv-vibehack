# Photo Globe

Your photos as a map of your life, on the TV. The Earth turns at night; the places you have taken
photos glow gold. Pick a trip and the globe flies there, dives in and plays the photos. Works on
Fire TV and Android TV, as an app and as a screensaver.

![The globe with a trip selected (sample photos)](../docs/photo-globe.jpg)

![A photo playing beside the globe (sample photos)](../docs/photo-globe-photos.jpg)

Photos are copied onto the TV itself. The app has no network permission, so nothing can leave it.

## Will it run on my Fire TV?

Settings → My Fire TV → About shows the version. **Fire OS 6, 7, 8 or 14** works. **Vega OS**
(version starting with 1, such as the Fire TV Stick 4K Select) does not run Android apps, so no.

## Setup

**1. Let your computer talk to the TV.** Settings → My Fire TV → About → press OK on the device
name seven times. Go back, open Developer Options, turn on **ADB debugging**. The TV's IP address is
under About → Network.

**2. Set up Python** (from the repo root; on Windows use WSL):

```bash
python3 -m venv tools/venv
tools/venv/bin/pip install -r tools/requirements.txt -r photo-globe/importer/requirements.txt
```

**3. Install the app.** Building needs JDK 17+ and the Android SDK, see the [main README](../README.md).
With a ready-made APK, put `APK=path/to/photo-globe.apk` in front and it skips the build.

```bash
cd photo-globe
TV_HOST=192.168.1.50 ./build-and-install.sh                 # add --screensaver if you like
```

Accept "Allow USB debugging?" on the TV the first time.

**4. Import your photos.** Use whichever you have, or several at once:

```bash
# Google Photos: takeout.google.com → Deselect all → Google Photos → export. No need to unzip.
../tools/venv/bin/python importer/import_photos.py ~/Downloads/takeout-*.zip

# Apple Photos, on a Mac. Your terminal needs Full Disk Access (System Settings → Privacy).
../tools/venv/bin/python importer/import_photos.py --apple-photos

# Any folder of photos that still have their location
../tools/venv/bin/python importer/import_photos.py ~/Pictures/Export
```

It prints the trips it found. If it guessed your home wrong, add `--home LAT,LON`. Other options:
`--no-home`, `--per-trip 40`, `--max-photos 3000`, `--min-photos 4`.

**5. Send them.** Later runs only send what is new.

```bash
TV_HOST=192.168.1.50 ../tools/venv/bin/python importer/send_to_tv.py
```

## Remote

| Button | Timeline | Steering the globe (▲) | Photos |
|---|---|---|---|
| ◀ ▶ | Previous / next trip | Turn | Previous / next photo |
| ▲ ▼ | ▲ steers the globe | Turn | Full screen / beside the globe |
| Rewind / Forward | Previous / next year | Zoom out / in | Previous / next photo |
| OK | Play this trip | Play the place in the ring | Pause; hold for the menu |
| ☰ | | Next visit to the same place | Menu: full screen, remove photo |
| Play/Pause | Tour every trip | Tour every trip | Pause |
| Back | Leave | Back to the timeline | Back to the globe |

Photos play beside the globe, which turns to where each one was taken. While steering, the place
nearest the ring is selected as you go. Left alone for a minute on the globe, it starts touring.

**Removing photos** deletes them from the TV only. They stay away after later imports, because
`send_to_tv.py` keeps a list in `importer/removed.txt`. To bring them all back, run it with
`--restore-removed`, then import and send again.

## Screensaver

`./build-and-install.sh --screensaver` selects it. Fire TV has no menu for third-party screensavers,
and an update may switch back to Amazon's; run it again if so. To undo, put
back the "Previous screensaver" value the script printed:

```bash
TV_HOST=... ../tools/venv/bin/python -I ../tools/tv.py 'settings put secure screensaver_components PREVIOUS_VALUE'
```

## Why not just sign in to Google or iCloud?

Google's Photos API hands out photos [with the location removed](https://developers.google.com/photos/picker/guides/media-items),
and without locations there is no globe. Apple has no iCloud Photos API outside its own devices.
Exports keep the locations. The catch is that new photos appear only after another import.

## Good to know

- Trips are photos taken more than 80 km from home, split where there is a gap of over 4 days.
- Photos without a location borrow one from a photo taken within 12 hours; the rest are left out.
- Videos are skipped. Archived Google photos and hidden Apple photos are too.
- The app is a debug build on purpose: that is what lets `send_to_tv.py` write to its private storage.
- `importer/library/` holds your photos and home location. Git ignores it.

Earth imagery: NASA Blue Marble and Black Marble (public domain), via
[three-globe](https://github.com/vasturiano/three-globe). Place names: [GeoNames](https://www.geonames.org) (CC BY 4.0).
