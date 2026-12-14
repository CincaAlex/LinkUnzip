"""ISO images for tools/iso_test.mjs, with a manifest of what each one should give.

Run with the test venv's Python, which has pycdlib (LGPL, used for test fixtures only):

    %LOCALAPPDATA%\\linkunzip-venv\\Scripts\\python tools\\make_iso_fixtures.py

Writes the images and manifest.json into %LOCALAPPDATA%\\zipstream-test\\iso. The hostile cases
and the multi-extent file are made by patching the directory records pycdlib wrote: pycdlib only
splits a file into several extents past 4 GB, so a small file gets its records rewritten instead
(see make_multi).
"""

import hashlib
import io
import json
import os
import random
import struct
import sys

import pycdlib

OUT = os.path.join(os.environ.get("LOCALAPPDATA", "."), "zipstream-test", "iso")
SECTOR = 2048
MANIFEST = {}


def data(seed, n):
    return random.Random(seed).randbytes(n)


def sha(b):
    return hashlib.sha256(b).hexdigest()


class Case:
    """One image: what pycdlib is given, and what the reader should list."""

    def __init__(self, name, **new):
        self.name = name
        self.iso = pycdlib.PyCdlib()
        self.iso.new(**new)
        self.files = {}
        self.dirs = []
        self.links = []
        self.keep = []

    def dir(self, listed, **kw):
        self.iso.add_directory(**kw)
        self.dirs.append(listed.rstrip("/") + "/")

    def file(self, listed, content, **kw):
        fp = io.BytesIO(content)
        self.keep.append(fp)
        self.iso.add_fp(fp, len(content), **kw)
        if listed:
            self.files[listed] = {"sha256": sha(content), "size": len(content)}

    def write(self, expect=None, **extra):
        path = os.path.join(OUT, self.name)
        self.iso.write(path)
        self.iso.close()
        entry = {"files": self.files, "dirs": sorted(self.dirs), "links": sorted(self.links)}
        if expect:
            entry["expect"] = expect
        entry.update(extra)
        MANIFEST[self.name] = entry
        return path


# ------------------------------------------------------------------------------------------
# Reading the images back (to patch them)
# ------------------------------------------------------------------------------------------


def records(img, start, size):
    """(offset, record bytes) of every record of the folder at `start`."""
    out = []
    p = start
    while p < start + size:
        n = img[p]
        if n == 0:
            p = (p // SECTOR + 1) * SECTOR
            continue
        out.append((p, bytes(img[p : p + n])))
        p += n
    return out


def root_of(img):
    pvd = 16 * SECTOR
    rec = img[pvd + 156 : pvd + 190]
    return struct.unpack_from("<I", rec, 2)[0] * SECTOR, struct.unpack_from("<I", rec, 10)[0]


def find(img, folder, ident):
    """The record named `ident` (bytes, as stored) in `folder` (start, size)."""
    for at, rec in records(img, *folder):
        if rec[33 : 33 + rec[32]] == ident:
            return at, rec
    raise KeyError(ident)


def extent(rec):
    return struct.unpack_from("<I", rec, 2)[0], struct.unpack_from("<I", rec, 10)[0]


def set_both32(img, at, value):
    struct.pack_into("<I", img, at, value)
    struct.pack_into(">I", img, at + 4, value)


def patch(name, out, fn, expect, files=None, dirs=None, links=None):
    src = os.path.join(OUT, name)
    img = bytearray(open(src, "rb").read())
    fn(img)
    open(os.path.join(OUT, out), "wb").write(img)
    base = MANIFEST[name]
    MANIFEST[out] = {
        "files": base["files"] if files is None else files,
        "dirs": base["dirs"] if dirs is None else dirs,
        "links": base["links"] if links is None else links,
        "expect": expect,
    }


# ------------------------------------------------------------------------------------------
# The images
# ------------------------------------------------------------------------------------------


def make_plain():
    c = Case("plain.iso", interchange_level=1)
    c.dir("DIR1", iso_path="/DIR1")
    c.dir("DIR1/SUB", iso_path="/DIR1/SUB")
    c.file("README.TXT", b"plain ISO 9660\n", iso_path="/README.TXT;1")
    c.file("NOEXT", data(1, 3000), iso_path="/NOEXT.;1")
    c.file("EMPTY.BIN", b"", iso_path="/EMPTY.BIN;1")
    c.file("DIR1/BIG.BIN", data(2, 300_000), iso_path="/DIR1/BIG.BIN;1")
    c.file("DIR1/SUB/DEEP.TXT", b"deeper\n", iso_path="/DIR1/SUB/DEEP.TXT;1")
    # Enough records for several sectors of one folder.
    c.dir("MANY", iso_path="/MANY")
    for i in range(240):
        c.file(f"MANY/F{i:04d}.BIN", data(1000 + i, 1 + i * 7), iso_path=f"/MANY/F{i:04d}.BIN;1")
    # Two names for one extent.
    c.iso.add_hard_link(iso_old_path="/DIR1/BIG.BIN;1", iso_new_path="/SAME.BIN;1")
    c.files["SAME.BIN"] = c.files["DIR1/BIG.BIN"]
    c.write()


def make_blocks512():
    c = Case("blocks512.iso", interchange_level=3, log_block_size=512)
    c.dir("A", iso_path="/A")
    c.file("A/ONE.BIN", data(3, 5000), iso_path="/A/ONE.BIN;1")
    c.file("TWO.TXT", b"512-byte blocks\n", iso_path="/TWO.TXT;1")
    c.write()


def make_joliet():
    c = Case("joliet.iso", interchange_level=1, joliet=3)
    c.dir("Über straße", iso_path="/DIR1", joliet_path="/Über straße")
    c.dir("Über straße/日本語のフォルダ", iso_path="/DIR1/SUB", joliet_path="/Über straße/日本語のフォルダ")
    c.file("Über straße/naïve résumé.txt", data(4, 9000), iso_path="/DIR1/A.TXT;1", joliet_path="/Über straße/naïve résumé.txt")
    c.file("Über straße/日本語のフォルダ/ファイル名.bin", data(5, 70_000), iso_path="/DIR1/SUB/B.BIN;1", joliet_path="/Über straße/日本語のフォルダ/ファイル名.bin")
    c.file("A Joliet name of sixty-four characters, spaces and commas, o.dat", data(6, 100), iso_path="/C.DAT;1", joliet_path="/A Joliet name of sixty-four characters, spaces and commas, o.dat")
    c.write()


def make_rr(name="rr.iso", joliet=False):
    kw = {"interchange_level": 3, "rock_ridge": "1.12"}
    if joliet:
        kw["joliet"] = 3
    c = Case(name, **kw)
    j = (lambda p: {"joliet_path": p}) if joliet else (lambda p: {})
    c.dir("Mixed Case Dir", iso_path="/MIXED", rr_name="Mixed Case Dir", **j("/joliet name dir"))
    c.file("Mixed Case Dir/lower case.txt", data(7, 12_345), iso_path="/MIXED/LOWER.TXT;1", rr_name="lower case.txt", **j("/joliet name dir/joliet.txt"))
    long = "a-very-long-rock-ridge-name-" + "x" * 200 + ".bin"
    c.file(long, data(8, 4321), iso_path="/LONG.BIN;1", rr_name=long, **j("/long.bin"))
    c.file("utf8 ünïcödé.txt", "Rock Ridge names are bytes\n".encode(), iso_path="/UTF8.TXT;1", rr_name="utf8 ünïcödé.txt", **j("/utf8.txt"))
    c.file("empty", b"", iso_path="/EMPTY.;1", rr_name="empty", **j("/empty"))
    # Folders nested 10 deep: Rock Ridge moves the eighth level to rr_moved ("CL" / "RE").
    path_iso, path_rr = "", ""
    if joliet:
        c.iso.add_directory(joliet_path="/deep")
    for i in range(10):
        path_iso += f"/D{i}"
        path_rr += ("/" if path_rr else "") + f"level {i}"
        c.dir(path_rr, iso_path=path_iso, rr_name=f"level {i}", **j("/deep" + path_iso.lower()))
    c.file(path_rr + "/bottom.txt", b"ten folders down\n", iso_path=path_iso + "/BOTTOM.TXT;1", rr_name="bottom.txt", **j("/deep" + path_iso.lower() + "/bottom.txt"))
    c.file(path_rr.rsplit("/", 2)[0] + "/at eight.txt", b"level eight\n", iso_path=path_iso.rsplit("/", 2)[0] + "/EIGHT.TXT;1", rr_name="at eight.txt", **j("/deep" + path_iso.rsplit("/", 2)[0].lower() + "/eight.txt"))
    c.iso.add_symlink(symlink_path="/LINK.;1", rr_symlink_name="a link", rr_path="Mixed Case Dir/lower case.txt", **j("/link"))
    c.links.append("a link")
    c.iso.add_hard_link(iso_old_path="/MIXED/LOWER.TXT;1", iso_new_path="/HARD.TXT;1", rr_name="hard link.txt")
    c.files["hard link.txt"] = c.files["Mixed Case Dir/lower case.txt"]
    c.write()


def make_multi():
    """
    A plain image, then two files' records rewritten into multi-extent files:
    MULTI.BIN is MULTA + MULTB + MULTC (contiguous: the first two are whole blocks), and
    ZPX.BIN is ZPA's extent then ZPM's extent, with ZPB's data in the gap between (ZPM's record
    takes ZPB's data in exchange).
    """
    c = Case("multi.iso", interchange_level=1)
    a, b, cc = data(10, 4096), data(11, 6144), data(12, 1000)
    za, zb, zm = data(13, 2048), data(14, 3000), data(15, 2500)
    for ident, content in (("MULTA", a), ("MULTB", b), ("MULTC", cc), ("ZPA", za), ("ZPB", zb), ("ZPM", zm)):
        c.file(None, content, iso_path=f"/{ident}.BIN;1")
    c.file("OTHER.TXT", b"after them\n", iso_path="/OTHER.TXT;1")
    path = c.write()
    img = bytearray(open(path, "rb").read())
    root = root_of(img)
    for ident in (b"MULTA.BIN;1", b"MULTB.BIN;1", b"MULTC.BIN;1"):
        at, rec = find(img, root, ident)
        img[at + 33 : at + 33 + len(ident)] = b"MULTI.BIN;1"
        if ident != b"MULTC.BIN;1":
            img[at + 25] |= 0x80
    pa, ra = find(img, root, b"ZPA.BIN;1")
    pb, rb = find(img, root, b"ZPB.BIN;1")
    pm, rm = find(img, root, b"ZPM.BIN;1")
    eb, em = extent(rb), extent(rm)
    assert eb[0] < em[0], "pycdlib laid ZPB's data after ZPM's"
    set_both32(img, pb + 2, em[0])
    set_both32(img, pb + 10, em[1])
    set_both32(img, pm + 2, eb[0])
    set_both32(img, pm + 10, eb[1])
    img[pa + 33 : pa + 42] = b"ZPX.BIN;1"
    img[pb + 33 : pb + 42] = b"ZPX.BIN;1"
    img[pa + 25] |= 0x80
    open(path, "wb").write(img)
    c.files.update(
        {
            "MULTI.BIN": {"sha256": sha(a + b + cc), "size": len(a + b + cc), "extents": 3, "contiguous": True},
            "ZPX.BIN": {"sha256": sha(za + zm), "size": len(za + zm), "extents": 2, "contiguous": False},
            "ZPM.BIN": {"sha256": sha(zb), "size": len(zb)},
        }
    )


def make_udf():
    # A UDF bridge image whose ISO 9660 side holds only a README, like a Windows install ISO.
    c = Case("udf-bridge.iso", interchange_level=3, udf="2.60")
    c.file("README.TXT", b"This disc contains a UDF file system.\n", iso_path="/README.TXT;1", udf_path="/README.TXT")
    c.file(None, data(20, 5 * 1024 * 1024), udf_path="/install.wim")
    c.write(expect={"code": "udf"})
    # The same with the files on both sides: read as ISO 9660.
    c = Case("udf-both.iso", interchange_level=3, udf="2.60")
    c.file("BIG.BIN", data(21, 5 * 1024 * 1024), iso_path="/BIG.BIN;1", udf_path="/big.bin")
    c.file("SMALL.TXT", b"both trees\n", iso_path="/SMALL.TXT;1", udf_path="/small.txt")
    c.write()
    # Only a volume recognition sequence (BEA01, NSR02, TEA01), no ISO 9660 descriptor at all.
    img = bytearray(40 * SECTOR)
    for i, ident in enumerate((b"BEA01", b"NSR02", b"TEA01")):
        at = (16 + i) * SECTOR
        img[at] = 0
        img[at + 1 : at + 6] = ident
        img[at + 6] = 1
    open(os.path.join(OUT, "udf-only.iso"), "wb").write(img)
    MANIFEST["udf-only.iso"] = {"files": {}, "dirs": [], "links": [], "expect": {"code": "udf"}}


def make_hostile():
    # A file whose extent lies past the end: listed, refused when picked.
    def past_end(img):
        at, _ = find(img, root_of(img), b"README.TXT;1")
        set_both32(img, at + 2, 0x7FFFFFF0)

    patch("plain.iso", "past-end.iso", past_end, {"extract": "README.TXT", "text": "past the end of the image"})

    # A folder that points back at the root.
    def loop(img):
        root = root_of(img)
        at, _ = find(img, root, b"DIR1")
        sub = extent(find(img, root, b"DIR1")[1])
        at2, _ = find(img, (sub[0] * SECTOR, sub[1]), b"SUB")
        set_both32(img, at2 + 2, root[0] // SECTOR)
        set_both32(img, at2 + 10, root[1])

    patch("plain.iso", "loop.iso", loop, {"code": "failed", "text": "loop"})

    # A folder of 4 GB.
    def huge(img):
        at, _ = find(img, root_of(img), b"DIR1")
        set_both32(img, at + 10, 0xFFFFF000)

    patch("plain.iso", "huge-dir.iso", huge, {"code": "failed", "text": "past the end of the image"})

    # Rock Ridge names ".." and "a/b", made by rewriting two NM fields of the same length.
    c = Case("rr-names.iso", interchange_level=3, rock_ridge="1.12")
    c.file(None, b"one\n", iso_path="/ONE.TXT;1", rr_name="zz")
    c.file(None, b"two\n", iso_path="/TWO.TXT;1", rr_name="abc")
    c.file("fine.txt", b"fine\n", iso_path="/FINE.TXT;1", rr_name="fine.txt")
    path = c.write()
    img = bytearray(open(path, "rb").read())
    for old, new in ((b"NM\x07\x01\x00zz", b"NM\x07\x01\x00.."), (b"NM\x08\x01\x00abc", b"NM\x08\x01\x00a/b")):
        i = img.find(old)
        assert i > 0, old
        img[i : i + len(old)] = new
    open(path, "wb").write(img)
    MANIFEST["rr-names.iso"]["names"] = ["..", "a_b", "fine.txt"]
    MANIFEST["rr-names.iso"]["expect"] = {"refused": ["..", "a_b"]}

    # A Rock Ridge continuation area ("CE") that points outside the image.
    def ce_out(img):
        i = img.find(b"CE\x1c\x01")
        assert i > 0
        set_both32(img, i + 4, 0x7FFFFFF0)

    patch("rr.iso", "ce-out.iso", ce_out, {"code": "failed", "text": "continuation area"})


def main():
    os.makedirs(OUT, exist_ok=True)
    make_plain()
    make_blocks512()
    make_joliet()
    make_rr()
    make_rr("rr-joliet.iso", joliet=True)
    make_multi()
    make_udf()
    make_hostile()
    with open(os.path.join(OUT, "manifest.json"), "w", encoding="utf-8") as f:
        json.dump(MANIFEST, f, indent=1, ensure_ascii=False)
    print(f"wrote {len(MANIFEST)} images to {OUT}")


if __name__ == "__main__":
    sys.exit(main())
