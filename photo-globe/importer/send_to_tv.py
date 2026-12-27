#!/usr/bin/env python3
"""Copy the library made by import_photos.py to the Photo Globe app on the TV, over ADB.

    TV_HOST=192.168.1.50 python send_to_tv.py [library folder]

Only new photos are sent, so running it again after another import is quick. The app must be
installed first (../build-and-install.sh).

Photos removed with the remote stay removed. To bring them back, run this with --restore-removed,
then import and send again.
"""
import base64
import hashlib
import json
import os
import re
import sys
import tarfile
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "tools"))
import tv  # noqa: E402

PKG = "com.gathin.photoglobe"
REMOTE_TAR = "/data/local/tmp/photoglobe.tar"
BATCH = 4_000_000  # bytes; small because long pushes can hang (see the README's gotchas)
CHUNK = 48 * 1024  # raw bytes per command when falling back to base64


class TV:
    """One ADB connection that can be reopened after a hang."""

    def __init__(self):
        self.dev = tv.connect()
        self.fast = True
        self.uid = 0

    def shell(self, cmd, timeout=180.0):
        return self.dev.shell(cmd, read_timeout_s=timeout)

    def run(self, cmd):
        """Run a command and stop with its output if it fails."""
        out = self.shell(f"{cmd} && echo __ok__")
        if "__ok__" not in out:
            sys.exit(f"\nThe TV refused: {cmd[:120]}\n{out.strip()[:600]}")
        return out.replace("__ok__", "").strip()

    def upload(self, local):
        """Copy a file to REMOTE_TAR and verify it: a normal push first, base64 if that fails."""
        with open(local, "rb") as f:
            data = f.read()
        want = hashlib.md5(data).hexdigest()
        if self.fast:
            try:
                self.dev.push(local, REMOTE_TAR, transport_timeout_s=30.0, read_timeout_s=30.0)
                if want in self.shell(f"md5sum {REMOTE_TAR}", 60.0):
                    return
            except Exception as e:  # adb_shell raises many types for a stalled transfer
                print(f"\n  push stalled ({type(e).__name__}), switching to the slower method")
                self.dev.close()
                self.dev = tv.connect()
            self.fast = False
        self.run(f"rm -f {REMOTE_TAR}")
        for i in range(0, len(data), CHUNK):
            part = base64.b64encode(data[i:i + CHUNK]).decode()
            self.run(f"echo '{part}' | base64 -d >> {REMOTE_TAR}")
        if want not in self.shell(f"md5sum {REMOTE_TAR}", 60.0):
            sys.exit("\nThe upload arrived damaged. Is the TV out of storage?")


def send(dev, root, names, tmp):
    """Pack files into one tar, push it, check it, unpack it inside the app's private storage."""
    local = os.path.join(tmp, "batch.tar")
    with tarfile.open(local, "w", format=tarfile.USTAR_FORMAT) as tar:
        for n in names:
            info = tarfile.TarInfo(n)
            info.size, info.mode = os.path.getsize(os.path.join(root, n)), 0o600
            info.uid = info.gid = dev.uid  # Android's tar insists on setting the owner
            with open(os.path.join(root, n), "rb") as f:
                tar.addfile(info, f)
    dev.upload(local)
    dev.run(f"cat {REMOTE_TAR} | run-as {PKG} tar -xf - -C files/library")


def sync_removed(dev, restore):
    """Merge the TV's list of removed photos into ours, or clear both."""
    path = os.path.join(HERE, "removed.txt")
    if restore:
        dev.run(f"run-as {PKG} rm -f files/library/removed.txt")
        if os.path.exists(path):
            os.remove(path)
        return set()
    names = set()
    if os.path.exists(path):
        with open(path, encoding="utf-8") as f:
            names = set(f.read().split())
    listed = dev.shell(f"run-as {PKG} cat files/library/removed.txt 2>/dev/null").split()
    names |= {n for n in listed if re.fullmatch(r"[0-9a-f]{16,20}(\.jpg)?", n)}
    if names:
        with open(path, "w", encoding="utf-8") as f:
            f.write("\n".join(sorted(names)) + "\n")
    return names


def main():
    args = [a for a in sys.argv[1:] if a != "--restore-removed"]
    restore = len(args) < len(sys.argv) - 1
    root = os.path.abspath(args[0] if args else os.path.join(HERE, "library"))
    index = os.path.join(root, "library.json")
    if not os.path.exists(index):
        sys.exit(f"No library in {root}. Run import_photos.py first.")
    with open(index, encoding="utf-8") as f:
        photos = [p for t in json.load(f)["trips"] for p in t["photos"]]

    dev = TV()
    if PKG not in dev.shell(f"pm path {PKG}"):
        sys.exit("Photo Globe is not installed on the TV. Run build-and-install.sh first.")
    dev.uid = int(dev.run(f"run-as {PKG} id -u"))
    dev.run(f"run-as {PKG} mkdir -p files/library/photos")
    removed = sync_removed(dev, restore)
    wanted = {p["f"]: os.path.getsize(os.path.join(root, "photos", p["f"])) for p in photos
              if p["f"] not in removed and p.get("k") not in removed}
    listing = dev.run(f"run-as {PKG} ls -l files/library/photos")
    have = {}
    for line in listing.splitlines():
        m = re.search(r"\s(\d+)\s+\d{4}-\d\d-\d\d \d\d:\d\d ([0-9a-f]{20}\.jpg)$", line.strip())
        if m:
            have[m[2]] = int(m[1])
    new = sorted(f for f, size in wanted.items() if have.get(f) != size)
    old = sorted(f for f in have if f not in wanted)
    print(f"{len(wanted)} photos: {len(new)} to send, {len(wanted) - len(new)} already on the TV")

    with tempfile.TemporaryDirectory() as tmp:
        batch, size, done = [], 0, 0
        for i, f in enumerate(new):
            batch.append("photos/" + f)
            size += wanted[f]
            if size >= BATCH or i == len(new) - 1:
                send(dev, root, batch, tmp)
                done += len(batch)
                print(f"\rsent {done}/{len(new)}", end="", flush=True)
                batch, size = [], 0
        if new:
            print()
        send(dev, root, ["library.json"], tmp)  # last, so the app never lists a missing photo
    for i in range(0, len(old), 50):
        names = " ".join("files/library/photos/" + f for f in old[i:i + 50])
        dev.run(f"run-as {PKG} rm -f {names}")
    dev.shell(f"rm -f {REMOTE_TAR}")
    dev.shell(f"am force-stop {PKG}")
    dev.shell(f"am start -n {PKG}/.MainActivity")
    dev.dev.close()
    print("Done. Photo Globe is opening on the TV.")


if __name__ == "__main__":
    main()
