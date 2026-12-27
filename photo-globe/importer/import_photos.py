#!/usr/bin/env python3
"""Turn a Google Takeout export, a photo folder or a Mac Photos library into a Photo Globe library.

    import_photos.py ~/Downloads/takeout-*.zip         Google Photos, straight from the Takeout zips
    import_photos.py ~/Pictures/Export                 any folder of photos (searched recursively)
    import_photos.py --apple-photos                    this Mac's Photos library (needs osxphotos)

Reads where and when each photo was taken, works out where you live, groups everything else into
trips, picks the best photos of each and writes TV-sized copies to ./library. Originals are only
read. Everything runs on this computer; the one download is a public list of city names.
"""
import argparse
import bisect
import collections
import concurrent.futures
import datetime as dt
import hashlib
import io
import json
import math
import os
import re
import sys
import urllib.request
import zipfile

from PIL import Image, ImageOps

try:
    import pillow_heif
    pillow_heif.register_heif_opener()
except ImportError:
    pillow_heif = None

HERE = os.path.dirname(os.path.abspath(__file__))
PHOTO_EXT = {".jpg", ".jpeg", ".heic", ".heif", ".png", ".webp", ".tif", ".tiff"}
GEONAMES = "https://download.geonames.org/export/dump/"
AWAY_KM = 80          # further than this from home counts as travelling
TRIP_GAP_DAYS = 4     # a longer silence than this ends a trip
INHERIT_HOURS = 12    # camera photos without GPS borrow a location taken this close in time
MAX_SIZE = (1920, 1080)
SHARP = 1000          # pixels on the long side; below this a photo looks blurry on a TV
ENOUGH = 8            # use blurry previews only in trips with fewer sharp photos than this


class Photo:
    __slots__ = ("name", "time", "lat", "lon", "fav", "camera", "open", "size", "place", "id", "key", "sharp")

    def __init__(self, name, time, lat, lon, fav, camera, opener, size):
        self.name, self.time, self.lat, self.lon = name, time, lat, lon
        self.fav, self.camera, self.open, self.size = fav, camera, opener, size
        self.place = None
        self.sharp = True
        self.id = hashlib.sha1(f"{name}|{time.isoformat()}|{size}".encode()).hexdigest()[:20]
        self.key = hashlib.sha1(f"{name}|{time.isoformat()}".encode()).hexdigest()[:16]


def read_removed():
    """Photos deleted with the remote; send_to_tv.py brings the list back from the TV."""
    path = os.path.join(HERE, "removed.txt")
    if not os.path.exists(path):
        return set()
    with open(path, encoding="utf-8") as f:
        return set(f.read().split())


def km(a_lat, a_lon, b_lat, b_lon):
    p1, p2 = math.radians(a_lat), math.radians(b_lat)
    h = (math.sin((p2 - p1) / 2) ** 2
         + math.cos(p1) * math.cos(p2) * math.sin(math.radians(b_lon - a_lon) / 2) ** 2)
    return 12742 * math.asin(min(1, math.sqrt(h)))


# ---------------------------------------------------------------- reading photos

def valid_gps(lat, lon):
    """Google writes 0,0 for "no location"."""
    return (lat is not None and lon is not None and math.isfinite(lat) and math.isfinite(lon)
            and abs(lat) <= 90 and abs(lon) <= 180 and (abs(lat) > 1e-4 or abs(lon) > 1e-4))


def read_exif(fileobj):
    """(local time or None, lat, lon, has a camera make)"""
    with Image.open(fileobj) as im:
        exif = im.getexif()
    time = None
    raw = exif.get_ifd(0x8769).get(0x9003) or exif.get(0x0132)
    if raw:
        try:
            time = dt.datetime.strptime(str(raw).strip("\0 ")[:19], "%Y:%m:%d %H:%M:%S")
        except ValueError:
            pass
    lat = lon = None
    gps = exif.get_ifd(0x8825)
    try:
        def deg(v, ref, negative):
            d = float(v[0]) + float(v[1]) / 60 + float(v[2]) / 3600
            return -d if str(ref).strip("\0 ").upper() == negative else d
        lat, lon = deg(gps[2], gps.get(1, "N"), "S"), deg(gps[4], gps.get(3, "E"), "W")
    except (KeyError, IndexError, TypeError, ValueError, ZeroDivisionError):
        pass
    if not valid_gps(lat, lon):
        lat = lon = None
    return time, lat, lon, bool(exif.get(0x010F))


def list_files(paths):
    """Yield (directory, file name, size, opener) for folders, single files and zips."""
    for path in paths:
        path = os.path.expanduser(path)
        if os.path.isdir(path):
            for root, dirs, files in os.walk(path):
                dirs[:] = sorted(d for d in dirs if not d.startswith("."))
                for f in sorted(files):
                    full = os.path.join(root, f)
                    if f.lower().endswith(".zip"):
                        yield from list_files([full])
                    elif not f.startswith("."):
                        yield root, f, os.path.getsize(full), lambda full=full: open(full, "rb")
        elif zipfile.is_zipfile(path):
            zf = zipfile.ZipFile(path)
            for info in zf.infolist():
                d, f = os.path.split(info.filename)
                if f and not f.startswith("."):
                    yield d, f, info.file_size, lambda zf=zf, info=info: zf.open(info)
        elif os.path.isfile(path):
            d, f = os.path.split(path)
            yield d, f, os.path.getsize(path), lambda path=path: open(path, "rb")
        else:
            sys.exit(f"Not found: {path}")


def split_number(stem):
    m = re.match(r"^(.*)\((\d+)\)$", stem)
    return (m[1], m[2]) if m else (stem, "")


def sidecar_key(json_name):
    """'IMG_1.jpg.supplemental-metadata(2).json' -> ('IMG_1.jpg.supplemental-metadata', '2')"""
    return split_number(json_name[:-5])


def find_sidecar(sidecars, name):
    """Match a Takeout photo to its JSON. Google cuts long names and moves the (1) around."""
    stem, ext = os.path.splitext(name)
    stem, num = split_number(re.sub(r"-edited(?=\(|$)", "", stem))
    full = stem + ext
    best = None
    for base, n, data in sidecars.get(full[:20], ()):
        if n != num:
            continue
        if base == full or base == stem:
            return data
        if base.startswith(full + ".") or (len(base) >= 40 and full.startswith(base)):
            best = data
    return best


def load_files(paths):
    media, sidecars = [], collections.defaultdict(lambda: collections.defaultdict(list))
    videos = 0
    for d, f, size, opener in list_files(paths):
        ext = os.path.splitext(f)[1].lower()
        if ext == ".json":
            try:
                with opener() as fh:
                    data = json.load(fh)
            except (ValueError, OSError):
                continue
            if isinstance(data, dict) and "photoTakenTime" in data:
                base, num = sidecar_key(f)
                sidecars[d][base[:20]].append((base, num, data))
        elif ext in PHOTO_EXT:
            media.append((d, f, size, opener))
        elif ext in {".mp4", ".mov", ".m4v", ".avi", ".3gp"}:
            videos += 1
    if videos:
        print(f"  skipping {videos} videos")

    photos, unreadable, undated = {}, 0, 0
    for i, (d, f, size, opener) in enumerate(media):
        if i % 500 == 0:
            print(f"\r  reading {i}/{len(media)}", end="", flush=True)
        side = find_sidecar(sidecars[d], f) if d in sidecars else None
        if side and (side.get("trashed") or side.get("archived")):
            continue
        try:
            with opener() as fh:
                time, lat, lon, camera = read_exif(fh)
        except Exception:  # damaged files are common in big exports: skip and count them
            unreadable += 1
            continue
        fav = False
        if side:
            fav = bool(side.get("favorited"))
            for key in ("geoData", "geoDataExif"):  # geoData includes fixes made in Google Photos
                g = side.get(key) or {}
                if valid_gps(g.get("latitude"), g.get("longitude")):
                    lat, lon = g["latitude"], g["longitude"]
                    break
            if time is None:
                stamp = int(side["photoTakenTime"].get("timestamp", 0))
                time = dt.datetime.fromtimestamp(stamp, dt.timezone.utc).replace(tzinfo=None)
        if time is None:
            undated += 1
            continue
        # The same photo sits in its year folder and in every album; edits sit next to originals.
        edited = "-edited" in f
        key = (f.replace("-edited", ""), time)
        if key not in photos or (edited and "-edited" not in photos[key].name):
            photos[key] = Photo(f, time, lat, lon, fav, camera, opener, size)
    print(f"\r  read {len(media)} files, {len(photos)} different photos")
    if unreadable:
        hint = "" if pillow_heif else " (iPhone HEIC photos need: pip install pillow-heif)"
        print(f"  {unreadable} could not be opened{hint}")
    if undated:
        print(f"  {undated} have no date")
    return list(photos.values())


def load_apple_photos(library):
    try:
        import osxphotos
    except ImportError:
        sys.exit("Reading the Photos library needs a Mac and osxphotos: pip install osxphotos")
    db = osxphotos.PhotosDB(dbfile=os.path.expanduser(library)) if library else osxphotos.PhotosDB()
    photos, cloud_only = [], 0
    for p in db.photos(movies=False):
        if p.hidden or p.intrash or p.screenshot:
            continue
        # With "Optimise Mac Storage" the original may only be in iCloud; previews are still here.
        candidates = [p.path_edited, p.path] + list(p.path_derivatives or [])
        path = next((c for c in candidates if c and os.path.exists(c)
                     and os.path.splitext(c)[1].lower() in PHOTO_EXT), None)
        if not path:
            cloud_only += 1
            continue
        lat, lon = p.location
        if not valid_gps(lat, lon):
            lat = lon = None
        photos.append(Photo(p.uuid, p.date.replace(tzinfo=None), lat, lon, p.favorite, True,
                            lambda path=path: open(path, "rb"), os.path.getsize(path)))
        try:
            with Image.open(path) as im:
                photos[-1].sharp = max(im.size) >= SHARP
        except Exception:  # unreadable here means unusable later
            photos.pop()
    print(f"  {len(photos)} photos")
    small = sum(not p.sharp for p in photos)
    if small:
        print(f"  {small} have only a small preview on this Mac (full size is in iCloud); sharper ones go first")
    if cloud_only:
        print(f"  {cloud_only} are only in iCloud and were skipped")
    return photos


# ---------------------------------------------------------------- place names

class Places:
    def __init__(self):
        cache = os.path.join(HERE, "cache")
        os.makedirs(cache, exist_ok=True)
        for name in ("cities15000.zip", "countryInfo.txt"):
            path = os.path.join(cache, name)
            if not os.path.exists(path):
                print(f"  downloading {name} from geonames.org (once)")
                with urllib.request.urlopen(GEONAMES + name, timeout=60) as r:
                    data = r.read()
                with open(path + ".part", "wb") as f:
                    f.write(data)
                os.replace(path + ".part", path)
        with open(os.path.join(cache, "countryInfo.txt"), encoding="utf-8") as f:
            rows = [line.split("\t") for line in f if not line.startswith("#")]
        self.countries = {r[0]: r[4] for r in rows if len(r) > 4}
        self.grid = collections.defaultdict(list)
        with zipfile.ZipFile(os.path.join(cache, "cities15000.zip")) as z:
            for line in io.TextIOWrapper(z.open("cities15000.txt"), "utf-8"):
                c = line.split("\t")
                if c[7] == "PPLX":  # a district of a city; name the city instead
                    continue
                lat, lon = float(c[4]), float(c[5])
                self.grid[math.floor(lat), math.floor(lon)].append(
                    (lat, lon, int(c[14] or 0), c[1], c[8]))
        self.memo = {}

    def lookup(self, lat, lon):
        """(city, country), preferring a big city nearby over the closest small town."""
        key = (round(lat, 2), round(lon, 2))
        if key not in self.memo:
            self.memo[key] = self._lookup(lat, lon)
        return self.memo[key]

    def _lookup(self, lat, lon):
        gy, gx = math.floor(lat), math.floor(lon)
        for reach in (1, 4, 12):
            best = None
            for y in range(gy - reach, gy + reach + 1):
                for x in range(gx - reach, gx + reach + 1):
                    for c in self.grid.get((y, (x + 180) % 360 - 180), ()):
                        d = km(lat, lon, c[0], c[1])
                        score = math.sqrt(max(c[2], 1)) / (d + 6) ** 2
                        if best is None or score > best[0]:
                            best = (score, c)
            if best:
                return best[1][3], self.countries.get(best[1][4], "")
        return "Middle of nowhere", ""


# ---------------------------------------------------------------- trips

def fill_missing_locations(photos):
    """A real camera next to a phone: borrow the phone's location."""
    known = [p for p in photos if p.lat is not None]
    times = [p.time for p in known]
    kept = []
    for p in photos:
        if p.lat is None and p.camera and known:
            i = bisect.bisect(times, p.time)
            near = min(known[max(0, i - 1):i + 1], key=lambda k: abs(k.time - p.time))
            if abs(near.time - p.time) <= dt.timedelta(hours=INHERIT_HOURS):
                p.lat, p.lon = near.lat, near.lon
        if p.lat is not None:
            kept.append(p)
    return kept


def find_home(photos):
    """The spot photographed on the most different days."""
    days = collections.defaultdict(set)
    points = collections.defaultdict(list)
    for p in photos:
        cell = (round(p.lat * 4), round(p.lon * 4))
        days[cell].add(p.time.date())
        points[cell].append(p)
    best, best_days = None, -1
    for cell in days:
        near = set()
        for dy in (-1, 0, 1):
            for dx in (-1, 0, 1):
                near |= days.get((cell[0] + dy, cell[1] + dx), set())
        score = len(near) + len(days[cell]) / 1e4
        if score > best_days:
            best, best_days = cell, score
    lats = sorted(p.lat for p in points[best])
    lons = sorted(p.lon for p in points[best])
    return lats[len(lats) // 2], lons[len(lons) // 2]


def homes_by_month(photos, fixed):
    """{(year, month): home}. People move, so look at about four months around each month."""
    months = sorted({(p.time.year, p.time.month) for p in photos})
    if fixed:
        return dict.fromkeys(months, fixed)
    overall = find_home(photos)
    times = [p.time for p in photos]
    homes, known = {}, [overall]
    for year, month in months:
        middle = dt.datetime(year, month, 15)
        near = photos[bisect.bisect(times, middle - dt.timedelta(days=60)):
                      bisect.bisect(times, middle + dt.timedelta(days=60))]
        home = homes.get(max(homes), overall) if homes else overall
        if len({p.time.date() for p in near}) >= 20:
            home = find_home(near)
        # The same home must not wander by a few streets from month to month.
        home = next((h for h in known if km(*h, *home) <= AWAY_KM / 2), home)
        if home not in known:
            known.append(home)
        homes[year, month] = home
    return homes


def group(photos, homes):
    """[(is_home, photos)]: one group per trip and one per year in each home."""
    trips, at_home, current = [], collections.defaultdict(list), []
    been_home = False
    for p in photos:
        home = homes[p.time.year, p.time.month]
        if km(p.lat, p.lon, *home) <= AWAY_KM:
            at_home[p.time.year, home].append(p)
            been_home = True
            continue
        if current:
            gap = p.time - current[-1].time
            # A photo "at home" in the middle of a trip is usually someone else's, shared with you.
            limit = dt.timedelta(hours=18) if been_home else dt.timedelta(days=TRIP_GAP_DAYS)
            if gap > limit:
                trips.append(current)
                current = []
        current.append(p)
        been_home = False
    if current:
        trips.append(current)
    return [(False, t) for t in trips] + [(True, h) for h in at_home.values()]


def choose(photos, limit):
    """Favourites first, then spread evenly over the trip, skipping burst shots."""
    sharp = [p for p in photos if p.sharp]
    if len(sharp) >= ENOUGH:
        photos = sharp
    elif len(sharp) < len(photos):
        limit = min(limit, ENOUGH)
    calm = []
    for p in photos:
        if calm and p.time - calm[-1].time < dt.timedelta(seconds=20):
            if p.fav and not calm[-1].fav:
                calm[-1] = p
            continue
        calm.append(p)

    def spread(items, n):
        if len(items) <= n:
            return items
        return [items[int((i + .5) * len(items) / n)] for i in range(n)]

    picked = spread([p for p in calm if p.fav], limit)
    picked = picked + spread([p for p in calm if not p.fav], limit - len(picked))
    return sorted(picked, key=lambda p: p.time)


def date_range(a, b):
    def d(x, fmt):
        return f"{x.day} {x.strftime(fmt)}"
    if a.date() == b.date():
        return d(a, "%B %Y")
    if (a.year, a.month) == (b.year, b.month):
        return f"{a.day}–{d(b, '%B %Y')}"
    if a.year == b.year:
        return f"{d(a, '%b')} – {d(b, '%b %Y')}"
    return f"{d(a, '%b %Y')} – {d(b, '%b %Y')}"


def describe(photos):
    """(title, subtitle) such as ('Lisbon & Porto', 'Portugal')"""
    cities = collections.Counter(p.place[0] for p in photos)
    countries = collections.Counter(p.place[1] for p in photos if p.place[1])
    big = [c for c, n in cities.most_common() if n >= max(1, len(photos) * .12)]
    names = [c for c, _ in countries.most_common(3)]
    if len(names) > 1 and len(big) > 2:
        return " & ".join(names[:2]) if len(countries) == 2 else ", ".join(names), ""
    if len(big) > 2 and names:
        return names[0], ", ".join(big[:3])
    title = " & ".join(big[:2]) or cities.most_common(1)[0][0]
    return title, " & ".join(n for n in names[:2] if n != title)


def convert(photo, out_dir):
    path = os.path.join(out_dir, photo.id + ".jpg")
    if not os.path.exists(path):
        with photo.open() as fh:
            data = fh.read()
        with Image.open(io.BytesIO(data)) as im:
            im.draft("RGB", (MAX_SIZE[0] * 2, MAX_SIZE[1] * 2))
            im = ImageOps.exif_transpose(im).convert("RGB")
            im.thumbnail(MAX_SIZE, Image.LANCZOS)
            im.save(path + ".part", "JPEG", quality=82)  # no EXIF: copies carry no metadata
        os.replace(path + ".part", path)
    return os.path.getsize(path)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("paths", nargs="*", help="Takeout zips, extracted Takeout folders or photo folders")
    ap.add_argument("--apple-photos", nargs="?", const="", metavar="LIBRARY",
                    help="read the Mac Photos library (the last opened one unless a path is given)")
    ap.add_argument("--home", metavar="LAT,LON", help="where you live, if the guess is wrong")
    ap.add_argument("--no-home", action="store_true", help="only trips, no 'at home' years")
    ap.add_argument("--min-photos", type=int, default=4, help="ignore smaller trips (default 4)")
    ap.add_argument("--per-trip", type=int, default=40, help="most photos per trip (default 40)")
    ap.add_argument("--max-photos", type=int, default=3000,
                    help="most photos in total, to fit the TV's storage (default 3000, about 1 GB)")
    ap.add_argument("--out", default=os.path.join(HERE, "library"))
    args = ap.parse_args()
    if not args.paths and args.apple_photos is None:
        ap.error("give a Takeout zip, a folder, or --apple-photos")
    fixed = None
    if args.home:
        try:
            fixed = tuple(float(v) for v in args.home.split(","))
            assert len(fixed) == 2
        except (ValueError, AssertionError):
            ap.error("--home looks like 48.85,2.35 (use --home=-33.8,151.2 for a negative latitude)")

    photos = []
    if args.apple_photos is not None:
        print("Reading the Photos library")
        photos += load_apple_photos(args.apple_photos)
    if args.paths:
        print("Reading files")
        photos += load_files(args.paths)
    removed = read_removed()
    if removed:
        before = len(photos)
        photos = [p for p in photos if p.key not in removed and p.id + ".jpg" not in removed]
        print(f"  leaving out {before - len(photos)} photos you removed on the TV")
    photos.sort(key=lambda p: p.time)
    total = len(photos)
    photos = fill_missing_locations(photos)
    print(f"{len(photos)} of {total} photos have a location")
    if not photos:
        sys.exit("Nothing to put on the globe. For Google Takeout, keep the .json files next to the photos.")

    print("Naming places")
    places = Places()
    for p in photos:
        p.place = places.lookup(p.lat, p.lon)
    homes = homes_by_month(photos, fixed)
    names = [places.lookup(*homes[y])[0] for y in sorted(homes)]
    print("  home: " + ", then ".join(dict.fromkeys(names)) + "   (wrong? pass --home LAT,LON)")

    groups = [(h, g) for h, g in group(photos, homes)
              if len(g) >= args.min_photos and not (h and args.no_home)]
    if not groups:
        sys.exit("No trips with enough photos. Try --min-photos 1.")
    limit = args.per_trip
    picks = [choose(g, limit) for _, g in groups]
    while sum(map(len, picks)) > args.max_photos and limit > 1:
        limit -= 1
        picks = [choose(g, limit) for _, g in groups]

    photo_dir = os.path.join(args.out, "photos")
    os.makedirs(photo_dir, exist_ok=True)
    todo = [p for pick in picks for p in pick]
    sizes, failed = {}, 0
    with concurrent.futures.ThreadPoolExecutor(os.cpu_count() or 4) as pool:
        jobs = {pool.submit(convert, p, photo_dir): p for p in todo}
        for i, job in enumerate(concurrent.futures.as_completed(jobs), 1):
            try:
                sizes[jobs[job].id] = job.result()
            except Exception as e:  # one bad photo must not stop the import
                failed += 1
                print(f"\n  skipped {jobs[job].name}: {e}")
            print(f"\rConverting {i}/{len(todo)}", end="", flush=True)
    print()

    trips = []
    for (is_home, everything), pick in zip(groups, picks):
        pick = [p for p in pick if p.id in sizes]
        if not pick:
            continue
        a, b = everything[0].time, everything[-1].time
        title, subtitle = describe(everything)
        top = collections.Counter(p.place for p in everything).most_common(1)[0][0]
        centre = [p for p in everything if p.place == top]
        centre = centre[len(centre) // 2]
        home = homes[a.year, a.month]
        trips.append({
            "title": title,
            "subtitle": "At home" if is_home else subtitle,
            "dates": str(a.year) if is_home else date_range(a, b),
            "year": a.year, "start": a.isoformat(), "home": is_home, "count": len(everything),
            "lat": round(centre.lat, 4), "lon": round(centre.lon, 4),
            "from": [round(home[0], 3), round(home[1], 3)],
            "photos": [{"f": p.id + ".jpg", "k": p.key, "lat": round(p.lat, 4), "lon": round(p.lon, 4),
                        "place": ", ".join(x for x in p.place if x),
                        "date": f"{p.time.day} {p.time.strftime('%B %Y')}", "fav": p.fav}
                       for p in pick]})
    trips.sort(key=lambda t: t["start"])

    keep = {ph["f"] for t in trips for ph in t["photos"]}
    for f in os.listdir(photo_dir):  # copies from an earlier import that are no longer used
        if re.fullmatch(r"[0-9a-f]{20}\.jpg", f) and f not in keep:
            os.remove(os.path.join(photo_dir, f))
    with open(os.path.join(args.out, "library.json"), "w", encoding="utf-8") as f:
        json.dump({"version": 1, "trips": trips}, f, ensure_ascii=False, separators=(",", ":"))

    for t in trips:
        print(f"  {t['dates']:>28}  {t['title']}" + (f", {t['subtitle']}" if t["subtitle"] else ""))
    mb = sum(sizes.values()) / 1e6
    print(f"{len(trips)} trips, {len(keep)} photos, {mb:.0f} MB in {args.out}")
    if failed:
        print(f"{failed} photos could not be converted")
    print("Next: TV_HOST=<Fire TV IP> python send_to_tv.py")


if __name__ == "__main__":
    main()
