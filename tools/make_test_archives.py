#!/usr/bin/env python3
"""Test archives for the formats other than plain zips, with a manifest of every file's SHA-256.

    python tools/make_test_archives.py parts --out <dir>

parts: one zip, written as
  cut/      the zip cut into 3 pieces at awkward places (x.zip.001 ...), as 7-Zip's -v does
  split/    a split zip (x.z01, x.z02, ..., x.zip) laid out the way WinZip and Info-ZIP write
            them: a PK\\x07\\x08 marker first, headers never cut, offsets counted per part
  split-missing/  the same split zip without its second part
Each folder gets parts.manifest.json: the files inside and their SHA-256.
"""

import argparse
import hashlib
import io
import json
import os
import random
import struct
import zipfile


def sample_files(seed=7):
    rnd = random.Random(seed)
    files = []
    for i in range(12):
        size = rnd.choice([0, 1, 100, 5000, 70000, 300000])
        data = bytes(rnd.getrandbits(8) for _ in range(size)) if i % 3 == 0 else (f"line {i}\n" * (size // 7 + 1)).encode()[:size]
        files.append((f"dir{i % 3}/file{i}.{'bin' if i % 3 == 0 else 'txt'}", data))
    return files


def build_zip(files):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for i, (name, data) in enumerate(files):
            z.writestr(zipfile.ZipInfo(name, (2024, 1, 1, 0, 0, 0)), data, compress_type=zipfile.ZIP_STORED if i % 2 else zipfile.ZIP_DEFLATED)
    return buf.getvalue()


def manifest(files):
    return {"files": [{"name": n, "size": len(d), "sha256": hashlib.sha256(d).hexdigest()} for n, d in files]}


def write(dir_, name, data):
    os.makedirs(dir_, exist_ok=True)
    with open(os.path.join(dir_, name), "wb") as f:
        f.write(data)


def central_records(data):
    """(local offset, central record bytes) for every entry, and the EOCD's comment."""
    eocd = data.rfind(b"PK\x05\x06")
    count, cd_size, cd_off = struct.unpack_from("<HII", data, eocd + 10)
    out = []
    pos = cd_off
    for _ in range(count):
        n, e, c = struct.unpack_from("<HHH", data, pos + 28)
        rec = data[pos:pos + 46 + n + e + c]
        out.append((struct.unpack_from("<I", rec, 42)[0], rec))
        pos += len(rec)
    return out


def split_zip(data, seg):
    """The zip's bytes laid out as a split zip with parts of at most `seg` bytes."""
    records = central_records(data)
    starts = sorted(off for off, _ in records)
    ends = starts[1:] + [struct.unpack_from("<I", data, data.rfind(b"PK\x05\x06") + 16)[0]]
    parts = [bytearray(b"PK\x07\x08")]
    placed = {}

    def put(chunk, keep_whole):
        # A header may not be cut: when it doesn't fit, it starts the next part.
        if keep_whole and len(parts[-1]) + len(chunk) > seg:
            parts.append(bytearray())
        at = (len(parts) - 1, len(parts[-1]))
        while chunk:
            room = seg - len(parts[-1])
            if room <= 0:
                parts.append(bytearray())
                continue
            parts[-1] += chunk[:room]
            chunk = chunk[room:]
        return at

    for off, end in zip(starts, ends):
        n, e = struct.unpack_from("<HH", data, off + 26)
        header = data[off:off + 30 + n + e]
        placed[off] = put(header, True)
        put(data[off + 30 + n + e:end], False)
    cd_start = None
    cd_size = 0
    record_disks = []
    for off, rec in records:
        disk, rel = placed[off]
        rec = bytearray(rec)
        struct.pack_into("<H", rec, 34, disk)
        struct.pack_into("<I", rec, 42, rel)
        at = put(bytes(rec), True)
        record_disks.append(at[0])
        if cd_start is None:
            cd_start = at
        cd_size += len(rec)
    # The EOCD isn't cut either; "entries on this part" counts the records on the last part.
    if len(parts[-1]) + 22 > seg:
        parts.append(bytearray())
    last = len(parts) - 1
    on_last = record_disks.count(last)
    parts[-1] += struct.pack("<IHHHHIIH", 0x06054B50, last, cd_start[0], on_last, len(records), cd_size, cd_start[1], 0)
    return [bytes(p) for p in parts]


def make_parts(out):
    files = sample_files()
    data = build_zip(files)
    man = manifest(files)
    cut = os.path.join(out, "cut")
    pieces = [data[:12345], data[12345:len(data) - 777], data[len(data) - 777:]]
    for i, p in enumerate(pieces):
        write(cut, f"x.zip.{i + 1:03d}", p)
    write(cut, "parts.manifest.json", json.dumps({**man, "parts": len(pieces)}, indent=1).encode())
    parts = split_zip(data, 200_000)
    for where, skip in (("split", None), ("split-missing", 1)):
        d = os.path.join(out, where)
        for i, p in enumerate(parts):
            if i == skip:
                continue
            write(d, "x.zip" if i == len(parts) - 1 else f"x.z{i + 1:02d}", p)
        write(d, "parts.manifest.json", json.dumps({**man, "parts": len(parts)}, indent=1).encode())
    return len(parts)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("kind", choices=["parts"])
    ap.add_argument("--out", required=True)
    args = ap.parse_args()
    if args.kind == "parts":
        n = make_parts(os.path.join(args.out, "parts"))
        print(f"parts: cut into 3, split into {n}")


if __name__ == "__main__":
    main()
