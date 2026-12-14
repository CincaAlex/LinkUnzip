"""Test archives for the .7z reader (tools/7z_test.mjs).

Writes into %LOCALAPPDATA%\\zipstream-test\\7z (never into the repository):

* archives made with py7zr (in the venv at %LOCALAPPDATA%\\linkunzip-venv): Copy, LZMA, LZMA2,
  one solid block with many files, BCJ + LZMA2, Delta, PPMd, BZip2, Deflate, Zstd (which
  LinkUnzip refuses), AES with and without encrypted names, empty files and folders, Unicode
  names, and a .7z.001/.002/.003 cut of one of them;
* archives written by the small 7z writer below, for what py7zr can't make: several blocks,
  one block per file (non-solid), BCJ2 (four packed streams), a header packed inside a packed
  header, and the hostile cases (start header CRC wrong, header offset past the end, huge
  counts, a folder that holds more than it says, ".." names, packed headers nested too deep, a
  coder graph with a loop, the next header's CRC wrong).

manifest.json lists every archive with the SHA-256 of each file it holds (or the error it must
give). Run with the venv's Python:

    %LOCALAPPDATA%\\linkunzip-venv\\Scripts\\python tools\\make_7z_fixtures.py
"""

import hashlib
import json
import lzma
import os
import random
import shutil
import struct
import zlib
from pathlib import Path

import py7zr

OUT = Path(os.environ["LOCALAPPDATA"]) / "zipstream-test" / "7z"
SRC = OUT / "_src"
PASSWORD = "secret pw 7z"

manifest = {}


def sha(data):
    return hashlib.sha256(data).hexdigest()


# ------------------------------------------------------------------------------------------
# File contents
# ------------------------------------------------------------------------------------------


def text_bytes(seed, size):
    rnd = random.Random(seed)
    words = ["alpha", "beta", "gamma", "delta", "lorem", "ipsum", "seven", "zip", "block", "folder", "\n"]
    out = []
    n = 0
    while n < size:
        w = rnd.choice(words) + " "
        out.append(w)
        n += len(w)
    return "".join(out).encode()[:size]


def random_bytes(seed, size):
    return random.Random(seed).randbytes(size)


def exe_like(seed, size):
    """Bytes with many E8/E9 (CALL/JMP) and 0F 8x (Jcc) followed by small offsets, like x86 code."""
    rnd = random.Random(seed)
    out = bytearray()
    while len(out) < size:
        r = rnd.random()
        if r < 0.15:
            out.append(rnd.choice([0xE8, 0xE9]))
            out += struct.pack("<i", rnd.randint(-5000, 5000))
        elif r < 0.2:
            out += bytes([0x0F, 0x80 | rnd.randint(0, 15)])
            out += struct.pack("<i", rnd.randint(-3000, 3000))
        else:
            out += bytes(rnd.choice([0x55, 0x89, 0xE5, 0x8B, 0x45, 0x08, 0xC3, 0x90, 0x48, 0x83, 0xEC]) for _ in range(rnd.randint(1, 6)))
    return bytes(out[:size])


def write_tree(folder, files):
    """files: {relative name: bytes or None for a folder}."""
    if folder.exists():
        shutil.rmtree(folder)
    folder.mkdir(parents=True)
    for name, data in files.items():
        p = folder / name
        if data is None:
            p.mkdir(parents=True, exist_ok=True)
        else:
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(data)


def files_manifest(files):
    return {name: {"sha256": sha(data), "size": len(data)} for name, data in files.items() if data is not None}


def dirs_of(files):
    return sorted(name for name, data in files.items() if data is None)


def py7z(name, files, filters=None, password=None, header_encryption=False, note=""):
    tree = SRC / name.replace(".", "_")
    write_tree(tree, files)
    path = OUT / name
    if path.exists():
        path.unlink()
    with py7zr.SevenZipFile(path, "w", filters=filters, password=password, header_encryption=header_encryption) as z:
        for rel in sorted(files):
            z.write(tree / rel, rel)
    manifest[name] = {"files": files_manifest(files), "dirs": dirs_of(files), "maker": "py7zr", "note": note}
    if password:
        manifest[name]["password"] = password
    # py7zr reads its own archive back the same: a check on the fixture, not on LinkUnzip.
    readback(path, password, {rel: sha(data) for rel, data in files.items() if data is not None})
    return path


def readback(path, password, want):
    """py7zr extracts the archive again and every file matches `want` (name -> SHA-256)."""
    out = SRC / "_readback"
    if out.exists():
        shutil.rmtree(out)
    with py7zr.SevenZipFile(path, "r", password=password) as z:
        z.extractall(out)
    for rel, digest in want.items():
        assert sha((out / rel).read_bytes()) == digest, (path.name, rel)
    shutil.rmtree(out)


# ------------------------------------------------------------------------------------------
# A small 7z writer (DOC/7zFormat.txt), for layouts py7zr doesn't make
# ------------------------------------------------------------------------------------------


def num(n):
    """7z variable-length number."""
    if n < 0x80:
        return bytes([n])
    for i in range(1, 8):
        if n < (1 << (8 * i + 7 - i)):
            first = ((0xFF << (8 - i)) & 0xFF) | (n >> (8 * i))
            return bytes([first]) + n.to_bytes(8, "little")[:i]
    return b"\xff" + n.to_bytes(8, "little")


def bits(flags):
    out = bytearray((len(flags) + 7) // 8)
    for i, f in enumerate(flags):
        if f:
            out[i >> 3] |= 0x80 >> (i & 7)
    return bytes(out)


def digests(crcs):
    return b"\x01" + b"".join(struct.pack("<I", c) for c in crcs)


def crc(data):
    return zlib.crc32(data) & 0xFFFFFFFF


LZMA_ID = bytes.fromhex("030101")
LZMA2_ID = bytes.fromhex("21")
COPY_ID = bytes.fromhex("00")
BCJ_ID = bytes.fromhex("03030103")
BCJ2_ID = bytes.fromhex("0303011b")


def lzma_raw(data, filters):
    c = lzma.LZMACompressor(format=lzma.FORMAT_RAW, filters=filters)
    return c.compress(data) + c.flush()


def lzma1(data, dict_size=1 << 20):
    """(packed, props) for 7z's LZMA coder (030101)."""
    f = {"id": lzma.FILTER_LZMA1, "dict_size": dict_size, "lc": 3, "lp": 0, "pb": 2}
    props = lzma._encode_filter_properties(f)
    return lzma_raw(data, [f]), props


def lzma2(data, pre=None, dict_size=1 << 20):
    """(packed, props) for LZMA2, optionally after BCJ (pre=lzma.FILTER_X86)."""
    f = {"id": lzma.FILTER_LZMA2, "dict_size": dict_size}
    props = lzma._encode_filter_properties(f)
    chain = ([{"id": pre}] if pre else []) + [f]
    return lzma_raw(data, chain), props


def coder(cid, props=b"", nin=1):
    return {"id": cid, "props": props, "nin": nin}


def simple_folder(data, method="lzma2"):
    """A folder with one coder (or BCJ + LZMA2) over `data`: (folder description, packed streams)."""
    if method == "copy":
        return {"coders": [coder(COPY_ID)], "bonds": [], "packed": [0], "unpack": [len(data)]}, [data]
    if method == "lzma":
        packed, props = lzma1(data)
        return {"coders": [coder(LZMA_ID, props)], "bonds": [], "packed": [0], "unpack": [len(data)]}, [packed]
    if method == "lzma2":
        packed, props = lzma2(data)
        return {"coders": [coder(LZMA2_ID, props)], "bonds": [], "packed": [0], "unpack": [len(data)]}, [packed]
    if method == "bcj+lzma2":
        packed, props = lzma2(data, pre=lzma.FILTER_X86)
        return {"coders": [coder(BCJ_ID), coder(LZMA2_ID, props)], "bonds": [(0, 1)], "packed": [1], "unpack": [len(data), len(data)]}, [packed]
    raise ValueError(method)


class RangeEncoder:
    """The LZMA range encoder, as BCJ2 uses it for its one bit per CALL/JMP/Jcc."""

    def __init__(self):
        self.low = 0
        self.range = 0xFFFFFFFF
        self.cache = 0
        self.cache_size = 1
        self.out = bytearray()
        self.probs = [1024] * (2 + 256)

    def shift_low(self):
        if self.low < 0xFF000000 or self.low >= 1 << 32:
            carry = self.low >> 32
            temp = self.cache
            while True:
                self.out.append((temp + carry) & 0xFF)
                temp = 0xFF
                self.cache_size -= 1
                if self.cache_size == 0:
                    break
            self.cache = (self.low >> 24) & 0xFF
        self.cache_size += 1
        self.low = (self.low & 0x00FFFFFF) << 8

    def bit(self, i, b):
        p = self.probs[i]
        bound = (self.range >> 11) * p
        if b == 0:
            self.range = bound
            self.probs[i] = p + ((2048 - p) >> 5)
        else:
            self.low += bound
            self.range -= bound
            self.probs[i] = p - (p >> 5)
        while self.range < 1 << 24:
            self.range = (self.range << 8) & 0xFFFFFFFF
            self.shift_low()

    def finish(self):
        for _ in range(5):
            self.shift_low()
        return bytes(self.out)


def bcj2_encode(data):
    """The four BCJ2 streams (main, call, jump, range coder) for `data`."""
    main = bytearray()
    call = bytearray()
    jump = bytearray()
    rc = RangeEncoder()
    n = len(data)
    i = 0
    prev = 0
    while i < n:
        b = data[i]
        main.append(b)
        i += 1
        if (b & 0xFE) == 0xE8 or (prev == 0x0F and (b & 0xF0) == 0x80):
            if i == n:
                break
            idx = 2 + prev if b == 0xE8 else (1 if b == 0xE9 else 0)
            # convert targets whose top byte is 00 or FF (near calls), leave the rest as they are
            if i + 4 <= n and data[i + 3] in (0x00, 0xFF):
                rel = int.from_bytes(data[i : i + 4], "little")
                absolute = (rel + i + 4) & 0xFFFFFFFF
                (call if b == 0xE8 else jump).extend(absolute.to_bytes(4, "big"))
                rc.bit(idx, 1)
                prev = data[i + 3]
                i += 4
            else:
                rc.bit(idx, 0)
                prev = b
        else:
            prev = b
    return bytes(main), bytes(call), bytes(jump), rc.finish()


def bcj2_folder(data, packer="lzma"):
    """BCJ2 as 7-Zip lays it out: BCJ2 + LZMA (main) + LZMA (call) + LZMA (jump), the range coder
    stream stored. Packed streams in file order: main, call, jump, range coder."""
    main, call, jump, rcs = bcj2_encode(data)
    if packer == "copy":
        coders = [coder(BCJ2_ID, nin=4), coder(COPY_ID), coder(COPY_ID), coder(COPY_ID)]
        streams = [main, call, jump, rcs]
    else:
        pm, pp = lzma1(main)
        cm, cp = lzma1(call)
        jm, jp = lzma1(jump)
        coders = [coder(BCJ2_ID, nin=4), coder(LZMA_ID, pp), coder(LZMA_ID, cp), coder(LZMA_ID, jp)]
        streams = [pm, cm, jm, rcs]
    # in-streams: BCJ2 0..3, then 4, 5, 6 for the three LZMA coders
    f = {"coders": coders, "bonds": [(0, 1), (1, 2), (2, 3)], "packed": [4, 5, 6, 3], "unpack": [len(data), len(main), len(call), len(jump)]}
    return f, streams


def folder_bytes(f):
    out = num(len(f["coders"]))
    for c in f["coders"]:
        flags = len(c["id"])
        if c["nin"] != 1:
            flags |= 0x10
        if c["props"]:
            flags |= 0x20
        out += bytes([flags]) + c["id"]
        if c["nin"] != 1:
            out += num(c["nin"]) + num(1)
        if c["props"]:
            out += num(len(c["props"])) + c["props"]
    for a, b in f["bonds"]:
        out += num(a) + num(b)
    if len(f["packed"]) > 1:
        for p in f["packed"]:
            out += num(p)
    return out


def streams_info(pack_pos, pack_sizes, folders, subs=None, folder_crcs=None, num_pack=None, num_folders=None):
    """subs: per folder a list of (size, crc) for the files inside it."""
    out = b"\x06" + num(pack_pos) + num(len(pack_sizes) if num_pack is None else num_pack) + b"\x09" + b"".join(num(s) for s in pack_sizes) + b"\x00"
    out += b"\x07\x0b" + num(len(folders) if num_folders is None else num_folders) + b"\x00"
    out += b"".join(folder_bytes(f) for f in folders)
    out += b"\x0c" + b"".join(num(u) for f in folders for u in f["unpack"])
    if folder_crcs is not None:
        out += b"\x0a" + digests(folder_crcs)
    out += b"\x00"
    if subs is not None:
        out += b"\x08\x0d" + b"".join(num(len(s)) for s in subs)
        sizes = [size for s in subs for size, _ in s[:-1]]
        if sizes:
            out += b"\x09" + b"".join(num(x) for x in sizes)
        crcs = [c for s in subs for _, c in s]
        if crcs:
            out += b"\x0a" + digests(crcs)
        out += b"\x00"
    out += b"\x00"
    return out


def utf16(name):
    return name.encode("utf-16-le") + b"\x00\x00"


def files_info(entries, num_files=None):
    """entries: dicts with name, kind ('file' with data, 'empty' file, 'dir')."""
    n = len(entries)
    out = b"\x05" + num(n if num_files is None else num_files)
    empty = [e["kind"] != "file" for e in entries]
    if any(empty):
        v = bits(empty)
        out += b"\x0e" + num(len(v)) + v
        ef = bits([e["kind"] == "empty" for e in entries if e["kind"] != "file"])
        out += b"\x0f" + num(len(ef)) + ef
    names = b"\x00" + b"".join(utf16(e["name"]) for e in entries)
    # kDummy, as 7-Zip writes it to align the names: must be skipped
    out += b"\x19" + num(2) + b"\x00\x00"
    out += b"\x11" + num(len(names)) + names
    attrs = b"\x01\x00" + b"".join(struct.pack("<I", 0x10 if e["kind"] == "dir" else 0x20) for e in entries)
    out += b"\x15" + num(len(attrs)) + attrs
    out += b"\x00"
    return out


def start_header(offset, size, header_crc, fix_crc=True):
    body = struct.pack("<QQI", offset, size, header_crc)
    return b"7z\xbc\xaf\x27\x1c\x00\x04" + struct.pack("<I", crc(body) if fix_crc else (crc(body) ^ 1)) + body


def encode_header(header, data_len, method="lzma"):
    """The header packed into a folder of its own: (packed bytes, encoded header record)."""
    f, packs = simple_folder(header, method)
    packed = b"".join(packs)
    rec = b"\x17" + streams_info(data_len, [len(p) for p in packs], [f], folder_crcs=[crc(header)])
    return packed, rec


def write_7z(path, blocks, extra_entries=(), encoded=0, header_method="lzma", tamper=None):
    """blocks: list of (folder, packed streams, [(name, data)]); extra_entries: empty files/dirs.
    encoded: how many times the header is packed into an encoded header."""
    data = b"".join(p for _, packs, _ in blocks for p in packs)
    folders = [f for f, _, _ in blocks]
    pack_sizes = [len(p) for _, packs, _ in blocks for p in packs]
    subs = [[(len(d), crc(d)) for _, d in files] for _, _, files in blocks]
    entries = [{"name": n, "kind": "file"} for _, _, files in blocks for n, _ in files] + list(extra_entries)
    t = tamper or {}
    si = streams_info(0, pack_sizes, folders, subs, num_pack=t.get("num_pack"), num_folders=t.get("num_folders"))
    header = b"\x01\x04" + si + files_info(entries, num_files=t.get("num_files")) + b"\x00"
    for _ in range(encoded):
        packed, header = encode_header(header, len(data), header_method)
        data += packed
    hcrc = crc(header) ^ (1 if t.get("bad_header_crc") else 0)
    offset = len(data) + t.get("offset_add", 0)
    out = start_header(offset, len(header), hcrc, fix_crc=not t.get("bad_start_crc")) + data + header
    path.write_bytes(out)
    return out


def record(name, blocks=(), extra_entries=(), error=None, note=""):
    files = {n: d for _, _, fl in blocks for n, d in fl}
    entry = {"files": files_manifest(files), "dirs": sorted(e["name"] for e in extra_entries if e["kind"] == "dir"), "maker": "writer", "note": note}
    empties = [e["name"] for e in extra_entries if e["kind"] == "empty"]
    for n in empties:
        entry["files"][n] = {"sha256": sha(b""), "size": 0}
    if error:
        entry["error"] = error
    manifest[name] = entry


def check_with_py7zr(name):
    """py7zr reads what the writer made: a check on the writer itself."""
    m = manifest[name]
    readback(OUT / name, m.get("password"), {rel: info["sha256"] for rel, info in m["files"].items()})


# ------------------------------------------------------------------------------------------
# The archives
# ------------------------------------------------------------------------------------------


def main():
    if OUT.exists():
        shutil.rmtree(OUT)
    OUT.mkdir(parents=True)

    basic = {
        "readme.txt": text_bytes(1, 5000),
        "data/random.bin": random_bytes(2, 70000),
        "data/text.txt": text_bytes(3, 300000),
        "data/nested/deep.txt": text_bytes(4, 1234),
    }
    py7z("copy.7z", basic, [{"id": py7zr.FILTER_COPY}])
    py7z("lzma.7z", basic, [{"id": py7zr.FILTER_LZMA}])
    py7z("lzma2.7z", basic, [{"id": py7zr.FILTER_LZMA2, "preset": 7}])
    many = {f"many/f{i:03d}.txt": text_bytes(100 + i, 50 + (i * 37) % 3000) for i in range(300)}
    many["many/big.bin"] = random_bytes(5, 200000)
    py7z("solid_many.7z", many, [{"id": py7zr.FILTER_LZMA2}], note="one solid block with 301 files")
    exe = {"app.exe": exe_like(6, 400000), "lib.dll": exe_like(7, 90000)}
    py7z("bcj_lzma2.7z", exe, [{"id": py7zr.FILTER_X86}, {"id": py7zr.FILTER_LZMA2}])
    wav = {"tone.raw": bytes((i * 7 + (i >> 4)) & 0xFF for i in range(120000))}
    py7z("delta.7z", wav, [{"id": py7zr.FILTER_DELTA, "dist": 4}, {"id": py7zr.FILTER_LZMA2}])
    py7z("ppmd.7z", basic, [{"id": py7zr.FILTER_PPMD, "order": 6, "mem": 20}])
    py7z("bzip2.7z", basic, [{"id": py7zr.FILTER_BZIP2}])
    py7z("deflate.7z", basic, [{"id": py7zr.FILTER_DEFLATE}])
    py7z("zstd.7z", {"z.txt": text_bytes(8, 4000)}, [{"id": py7zr.FILTER_ZSTD}], note="unsupported: Zstd")
    manifest["zstd.7z"]["unsupported"] = "Zstd"
    secret = {"secret/plan.txt": text_bytes(9, 40000), "secret/key.bin": random_bytes(10, 3000)}
    py7z("aes.7z", secret, [{"id": py7zr.FILTER_LZMA2}, {"id": py7zr.FILTER_CRYPTO_AES256_SHA256}], password=PASSWORD)
    py7z("aes_hdr.7z", secret, [{"id": py7zr.FILTER_LZMA2}, {"id": py7zr.FILTER_CRYPTO_AES256_SHA256}], password=PASSWORD, header_encryption=True)
    manifest["aes_hdr.7z"]["encrypted_header"] = True
    uni = {
        "Ünïcödé/naïve café.txt": text_bytes(11, 900),
        "日本語/ファイル.txt": text_bytes(12, 1500),
        "emoji 😀/smile.txt": text_bytes(13, 10),
        "empty.txt": b"",
        "empty dir": None,
        "has/empty sub": None,
    }
    py7z("unicode_empty.7z", uni, [{"id": py7zr.FILTER_LZMA2}])
    manifest["unicode_empty.7z"]["files"]["empty.txt"] = {"sha256": sha(b""), "size": 0}

    # cut into three parts, like 7-Zip's -v option: just the bytes
    whole = (OUT / "lzma2.7z").read_bytes()
    third = len(whole) // 3 + 1
    for i in range(3):
        (OUT / f"cut.7z.{i + 1:03d}").write_bytes(whole[i * third : (i + 1) * third])
    manifest["cut.7z.001"] = {**manifest["lzma2.7z"], "parts": ["cut.7z.001", "cut.7z.002", "cut.7z.003"], "maker": "cut"}

    # -- written here --------------------------------------------------------------------
    blocks = []
    for b in range(4):
        files = [(f"block{b}/f{i}.txt", text_bytes(200 + 10 * b + i, 2000 + 997 * i)) for i in range(5)]
        f, packs = simple_folder(b"".join(d for _, d in files), "lzma2")
        blocks.append((f, packs, files))
    write_7z(OUT / "blocks.7z", blocks, encoded=1)
    record("blocks.7z", blocks, note="four solid blocks of five files")
    check_with_py7zr("blocks.7z")

    methods = ["copy", "lzma", "lzma2", "bcj+lzma2", "lzma2", "copy"]
    nonsolid = []
    for i, m in enumerate(methods):
        data = exe_like(300 + i, 30000) if m == "bcj+lzma2" else text_bytes(300 + i, 20000 + 5000 * i)
        f, packs = simple_folder(data, m)
        nonsolid.append((f, packs, [(f"ns/{i}-{m}.bin", data)]))
    extra = [{"name": "ns/empty.txt", "kind": "empty"}, {"name": "ns/emptydir", "kind": "dir"}]
    write_7z(OUT / "nonsolid.7z", nonsolid, extra, encoded=1)
    record("nonsolid.7z", nonsolid, extra, note="one block per file, Copy/LZMA/LZMA2/BCJ")
    # not read back with py7zr: it expects BCJ after LZMA2 in the coder list (its own order),
    # while this folder lists BCJ first and binds LZMA2 to it, as 7-Zip does

    # BCJ2: four packed streams. py7zr can't write BCJ2, and (as of 1.1) can't read it either.
    exe2 = exe_like(400, 300000)
    f, packs = bcj2_folder(exe2, "lzma")
    other = text_bytes(401, 50000)
    f2, packs2 = simple_folder(other, "lzma2")
    bcj2_blocks = [(f, packs, [("bcj2/app.exe", exe2)]), (f2, packs2, [("bcj2/after.txt", other)])]
    write_7z(OUT / "bcj2.7z", bcj2_blocks, encoded=1)
    record("bcj2.7z", bcj2_blocks, note="BCJ2 + 3x LZMA (four packed streams), then an LZMA2 block")
    exe3 = exe_like(402, 60000)
    f3, packs3 = bcj2_folder(exe3, "copy")
    write_7z(OUT / "bcj2_copy.7z", [(f3, packs3, [("raw.exe", exe3[:20000]), ("raw2.exe", exe3[20000:])])])
    record("bcj2_copy.7z", [(f3, packs3, [("raw.exe", exe3[:20000]), ("raw2.exe", exe3[20000:])])], note="BCJ2 with stored streams, two files in the block")

    nest_files = [("nested/ok.txt", text_bytes(500, 3000))]
    f, packs = simple_folder(nest_files[0][1], "lzma")
    write_7z(OUT / "nested_ok.7z", [(f, packs, nest_files)], encoded=3, header_method="copy")
    record("nested_ok.7z", [(f, packs, nest_files)], note="header packed three times over (within the limit)")

    # -- hostile -----------------------------------------------------------------------------
    small = [("h/a.txt", text_bytes(600, 5000))]
    f, packs = simple_folder(small[0][1], "lzma2")
    good = [(f, packs, small)]
    write_7z(OUT / "h_start_crc.7z", good, tamper={"bad_start_crc": True})
    record("h_start_crc.7z", error="start header's CRC-32")
    write_7z(OUT / "h_next_crc.7z", good, tamper={"bad_header_crc": True})
    record("h_next_crc.7z", error="header's CRC-32")
    write_7z(OUT / "h_offset.7z", good, tamper={"offset_add": 1 << 40})
    record("h_offset.7z", error="outside the file")
    write_7z(OUT / "h_files.7z", good, tamper={"num_files": 1 << 40})
    record("h_files.7z", error="more than the archive can hold")
    write_7z(OUT / "h_packs.7z", good, tamper={"num_pack": (1 << 50) + 3})
    record("h_packs.7z", error="more than the archive can hold")
    write_7z(OUT / "h_folders.7z", good, tamper={"num_folders": 1 << 33})
    record("h_folders.7z", error="more than the archive can hold")
    write_7z(OUT / "h_deep.7z", good, encoded=6, header_method="copy")
    record("h_deep.7z", error="too many times")

    # a folder that holds more than it says: LZMA2 and LZMA, both declared at half their size
    bomb = text_bytes(700, 100000)
    for m in ("lzma2", "lzma"):
        f, packs = simple_folder(bomb, m)
        f = {**f, "unpack": [len(bomb) // 2]}
        write_7z(OUT / f"h_bomb_{m}.7z", [(f, packs, [("bomb.txt", bomb[: len(bomb) // 2])])])
        record(f"h_bomb_{m}.7z", [(f, packs, [("bomb.txt", bomb[: len(bomb) // 2])])], error="expands beyond")
    write_7z(OUT / "h_dotdot.7z", [(simple_folder(b"evil", "copy")[0], [b"evil"], [("../../evil.txt", b"evil")])])
    record("h_dotdot.7z", [(simple_folder(b"evil", "copy")[0], [b"evil"], [("../../evil.txt", b"evil")])], error="path traversal")

    # coder graph with a loop: coder 0 (main) reads the packed stream, coders 1 and 2 feed each other
    data = b"loop"
    loop = {
        "coders": [coder(COPY_ID), coder(COPY_ID), coder(COPY_ID)],
        "bonds": [(1, 2), (2, 1)],
        "packed": [0],
        "unpack": [4, 4, 4],
    }
    write_7z(OUT / "h_loop.7z", [(loop, [data], [("loop.txt", data)])])
    record("h_loop.7z", error="loop")

    (OUT / "manifest.json").write_text(json.dumps(manifest, indent=1, ensure_ascii=False), encoding="utf-8")
    shutil.rmtree(SRC)
    print(f"{len(manifest)} archives in {OUT}")


if __name__ == "__main__":
    main()
