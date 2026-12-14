"""Makes test fixtures for the 7z codecs in extension/engine/codecs (run by tools/codec_test.mjs).

    python tools/make_codec_fixtures.py <out dir>

Needs py7zr (test only, LGPL): python -m venv %LOCALAPPDATA%\\linkunzip-venv, then
pip install py7zr in it. For every case it writes a one-file 7z archive with py7zr, reads the
folder back (coders, properties, sizes), and stores the packed bytes as <case>.packed plus an
entry in manifest.json: the coders in decoding order, the expected size and SHA-256. A few raw
streams that 7z archives cannot hold (BZip2 with several streams) are written directly.
"""

import bz2
import glob
import hashlib
import json
import os
import random
import sys

import py7zr

MB = 1 << 20


def stdlib_text(limit):
    """Python's own library sources: plain text, the same on every machine with this Python."""
    root = os.path.dirname(os.__file__)
    out = bytearray()
    for path in sorted(glob.glob(os.path.join(root, "**", "*.py"), recursive=True)):
        with open(path, "rb") as f:
            out += f.read()
        if len(out) >= limit:
            break
    return bytes(out[:limit])


def native_code(limit, system=False):
    """x86-64 machine code: Python's DLLs and extension modules (and Windows' own, if asked)."""
    paths = sorted(glob.glob(os.path.join(sys.base_prefix, "DLLs", "*.pyd")))
    paths += sorted(glob.glob(os.path.join(sys.base_prefix, "*.dll")))
    if system:
        paths += sorted(glob.glob(os.path.join(os.environ.get("SystemRoot", r"C:\Windows"), "System32", "*.dll")))
    out = bytearray()
    for path in paths:
        try:
            with open(path, "rb") as f:
                out += f.read()
        except OSError:
            continue
        if len(out) >= limit:
            break
    return bytes(out[:limit])


def branchy(size, seed=7):
    """Random bytes full of branch instructions for every architecture the filters know."""
    rnd = random.Random(seed)
    buf = bytearray(rnd.randbytes(size))
    for i in range(0, size - 16, 16):
        kind = rnd.randrange(7)
        if kind == 0:  # x86 CALL/JMP rel32 within +/-16 MiB
            buf[i] = rnd.choice((0xE8, 0xE9))
            buf[i + 4] = rnd.choice((0x00, 0xFF))
        elif kind == 1:  # ARM BL
            buf[i + 3] = 0xEB
        elif kind == 2:  # ARM Thumb BL pair
            buf[i + 1] = 0xF0 | (buf[i + 1] & 7)
            buf[i + 3] = 0xF8 | (buf[i + 3] & 7)
        elif kind == 3:  # PowerPC bl
            buf[i] = 0x48 | (buf[i] & 3)
            buf[i + 3] = (buf[i + 3] & 0xFC) | 1
        elif kind == 4:  # SPARC call
            if rnd.random() < 0.5:
                buf[i], buf[i + 1] = 0x40, buf[i + 1] & 0x3F
            else:
                buf[i], buf[i + 1] = 0x7F, buf[i + 1] | 0xC0
        elif kind == 5:  # IA-64 bundle with a branch in slot 2 (template 0x10)
            bundle = int.from_bytes(buf[i:i + 16], "little")
            bundle = (bundle & ~0x1F) | 0x10
            slot = (bundle >> 87) & ((1 << 41) - 1)
            slot = (slot & ~(0xF << 37)) | (5 << 37)
            slot &= ~(7 << 9)
            bundle = (bundle & ~(((1 << 41) - 1) << 87)) | (slot << 87)
            buf[i:i + 16] = bundle.to_bytes(16, "little")
        else:  # ARM64 BL
            buf[i + 3] = 0x94 | (buf[i + 3] & 3)
    return bytes(buf)


def mixed(limit):
    """Text and machine code, for the large cases (window wrap, many LZMA2 chunks) and speed."""
    text = stdlib_text(limit // 2)
    code = native_code(limit - len(text), system=True)
    out = bytearray()
    step = 1 << 18
    for k in range(0, max(len(text), len(code)), step):
        out += text[k:k + step] + code[k:k + step]
    rnd = random.Random(3)
    while len(out) < limit:
        out += rnd.randbytes(min(step, limit - len(out)))
    return bytes(out[:limit])


def folder_chain(path):
    """The single folder of a one-file archive: packed bytes and the coders in decoding order."""
    with py7zr.SevenZipFile(path, "r") as z:
        ms = z.header.main_streams
        if ms is None:
            return None, []
        start = z.afterheader + ms.packinfo.packpos
        size = ms.packinfo.packsizes[0]
        folder = ms.unpackinfo.folders[0]
    with open(path, "rb") as f:
        f.seek(start)
        packed = f.read(size)
    coders = folder.coders
    feeds = {b.incoder: b.outcoder for b in folder.bindpairs}  # in-stream fed by out-stream
    order = [folder.packed_indices[0]]
    while True:
        nxt = [i for i, o in feeds.items() if o == order[-1]]
        if not nxt:
            break
        order.append(nxt[0])
    chain = []
    for i in order:
        c = coders[i]
        chain.append({
            "method": c["method"].hex(),
            "props": (c["properties"] or b"").hex(),
            "size": folder.unpacksizes[i],
        })
    return packed, chain


def main():
    out = sys.argv[1]
    os.makedirs(out, exist_ok=True)
    data = {
        "random": random.Random(1).randbytes(MB),
        "text": stdlib_text(3 * MB),
        "zeros": bytes(16 * MB),
        "empty": b"",
        "exe": native_code(8 * MB),
        "branchy": branchy(2 * MB),
        "small": b"abcabcabcd",
    }
    big = mixed(96 * MB)

    L = py7zr.FILTER_LZMA
    L2 = py7zr.FILTER_LZMA2
    cases = []
    for name in ("random", "text", "zeros", "empty", "small"):
        cases.append((f"lzma_{name}", name, [{"id": L, "preset": 6}]))
        cases.append((f"lzma2_{name}", name, [{"id": L2, "preset": 6}]))
    cases += [
        ("lzma_lc0lp2pb0_exe", "exe", [{"id": L, "preset": 6, "lc": 0, "lp": 2, "pb": 0}]),
        ("lzma2_lc4pb0_text", "text", [{"id": L2, "preset": 6, "lc": 4, "lp": 0, "pb": 0}]),
        ("lzma2_smalldict_exe", "exe", [{"id": L2, "preset": 1, "dict_size": 1 << 16}]),
        ("lzma_big", "big", [{"id": L, "preset": 5}]),
        ("lzma2_big", "big", [{"id": L2, "preset": 5}]),
    ]
    filters = [
        ("x86", py7zr.FILTER_X86),
        ("arm", py7zr.FILTER_ARM),
        ("armt", py7zr.FILTER_ARMTHUMB),
        ("ppc", py7zr.FILTER_POWERPC),
        ("sparc", py7zr.FILTER_SPARC),
        ("ia64", py7zr.FILTER_IA64),
    ]
    for fname, fid in filters:
        for dname in ("exe", "branchy"):
            cases.append((f"{fname}_{dname}", dname, [{"id": fid}, {"id": L2, "preset": 6}]))
    cases.append(("x86_lzma_exe", "exe", [{"id": py7zr.FILTER_X86}, {"id": L, "preset": 6}]))
    for dist in (1, 4, 256):
        cases.append((f"delta{dist}_branchy", "branchy", [{"id": py7zr.FILTER_DELTA, "dist": dist}, {"id": L2, "preset": 6}]))
    P = py7zr.FILTER_PPMD
    cases += [
        ("ppmd_o6_m24_text", "text", [{"id": P, "order": 6, "mem": 24}]),
        ("ppmd_o32_m20_text", "text", [{"id": P, "order": 32, "mem": 20}]),
        ("ppmd_o32_m26_exe", "exe", [{"id": P, "order": 32, "mem": 26}]),
        ("ppmd_o2_m11_text", "text", [{"id": P, "order": 2, "mem": 11}]),
        ("ppmd_o64_m22_text", "text", [{"id": P, "order": 64, "mem": 22}]),
        ("ppmd_o6_m24_random", "random", [{"id": P, "order": 6, "mem": 24}]),
        ("ppmd_o6_m24_zeros", "zeros", [{"id": P, "order": 6, "mem": 24}]),
        ("ppmd_o6_m24_empty", "empty", [{"id": P, "order": 6, "mem": 24}]),
        ("ppmd_o8_m16_small", "small", [{"id": P, "order": 8, "mem": 16}]),
        ("ppmd_big", "big", [{"id": P, "order": 6, "mem": 24}]),
    ]
    B = py7zr.FILTER_BZIP2
    for name in ("random", "text", "zeros", "empty", "small", "exe"):
        cases.append((f"bzip2_{name}", name, [{"id": B}]))
    cases.append(("bzip2_big", "big", [{"id": B}]))

    manifest = []
    for case, dname, flt in cases:
        content = big if dname == "big" else data[dname]
        arc = os.path.join(out, case + ".7z")
        if os.path.exists(arc):
            os.remove(arc)
        with py7zr.SevenZipFile(arc, "w", filters=flt) as z:
            z.writestr(content, "f.bin")
        packed, chain = folder_chain(arc)
        os.remove(arc)
        if packed is None:
            print(f"{case}: no stream (empty file), skipped")
            continue
        with open(os.path.join(out, case + ".packed"), "wb") as f:
            f.write(packed)
        manifest.append({
            "name": case,
            "coders": chain,
            "size": len(content),
            "sha256": hashlib.sha256(content).hexdigest(),
        })
        print(f"{case}: {len(content)} -> {len(packed)} bytes, " + " | ".join(c["method"] for c in chain), flush=True)

    # BZip2 streams one after another (what pbzip2 and lbzip2 write), level 1 and 9 mixed
    a = data["text"][: MB + 12345]
    b = data["random"]
    multi = bz2.compress(a, 1) + bz2.compress(b, 9) + bz2.compress(b"", 5)
    with open(os.path.join(out, "bzip2_multistream.packed"), "wb") as f:
        f.write(multi)
    manifest.append({
        "name": "bzip2_multistream",
        "coders": [{"method": "040202", "props": "", "size": len(a) + len(b)}],
        "size": len(a) + len(b),
        "sha256": hashlib.sha256(a + b).hexdigest(),
    })

    with open(os.path.join(out, "manifest.json"), "w") as f:
        json.dump(manifest, f, indent=1)
    print(f"{len(manifest)} cases in {out}")


if __name__ == "__main__":
    main()
