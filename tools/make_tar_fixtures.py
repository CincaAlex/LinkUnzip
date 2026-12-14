"""Test archives for the tar and gzip readers (tools/tar_test.mjs).

    python tools/make_tar_fixtures.py [--out DIR] [--no-big]

Writes into %LOCALAPPDATA%\\zipstream-test\\tar by default, with manifest.json: for every
archive, the files it should give (path, size, SHA-256), the entries it should list, or the
error it should give. --no-big leaves out the 100,000-file tar and the gzip bomb.
"""

import argparse
import gzip
import hashlib
import io
import json
import os
import random
import struct
import sys
import tarfile
import time
import zlib

MTIME = 1_700_000_000
manifest = {}


def sha(data):
    return hashlib.sha256(data).hexdigest()


def rand_bytes(seed, n):
    return random.Random(seed).randbytes(n)


def text_bytes(seed, n):
    r = random.Random(seed)
    words = [b"tar", b"gzip", b"block", b"header", b"stream", b"pax", b"ustar", b"\n"]
    out = bytearray()
    while len(out) < n:
        out += r.choice(words) + b" "
    return bytes(out[:n])


def add_file(t, name, data, mtime=MTIME):
    info = tarfile.TarInfo(name)
    info.size = len(data)
    info.mtime = mtime
    info.mode = 0o644
    t.addfile(info, io.BytesIO(data))


def add_dir(t, name):
    info = tarfile.TarInfo(name)
    info.type = tarfile.DIRTYPE
    info.mode = 0o755
    info.mtime = MTIME
    t.addfile(info)


def add_link(t, name, target, kind):
    info = tarfile.TarInfo(name)
    info.type = kind
    info.linkname = target
    info.mtime = MTIME
    t.addfile(info)


def files_entry(files):
    return [{"name": n, "size": len(d), "sha256": sha(d)} for n, d in files]


def build_tar(fmt, files, dirs=(), links=(), extra=None):
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w", format=fmt) as t:
        for d in dirs:
            add_dir(t, d)
        for n, d in files:
            add_file(t, n, d)
        for name, target, kind in links:
            add_link(t, name, target, kind)
        if extra:
            extra(t)
    return buf.getvalue()


def write(out, name, data, expect):
    with open(os.path.join(out, name), "wb") as f:
        f.write(data)
    manifest[name] = expect


def checksum(block):
    b = bytearray(block)
    b[148:156] = b" " * 8
    return sum(b)


def set_checksum(block):
    b = bytearray(block)
    b[148:156] = b"%06o\x00 " % checksum(b)
    return bytes(b)


def header(name, size, typeflag=b"0", fmt=tarfile.GNU_FORMAT, linkname=""):
    info = tarfile.TarInfo(name)
    info.size = size
    info.mtime = MTIME
    info.type = typeflag
    info.linkname = linkname
    return bytearray(info.tobuf(fmt, "utf-8", "surrogateescape"))


def pad(data):
    return data + b"\0" * (-len(data) % 512)


END = b"\0" * 1024


# ------------------------------------------------------------------------------------------
# gzip pieces
# ------------------------------------------------------------------------------------------


def deflate_raw(data, level=6):
    c = zlib.compressobj(level, zlib.DEFLATED, -15)
    return c.compress(data) + c.flush()


def gz_member(data, name=None, comment=None, extra=None, hcrc=False, mtime=MTIME, crc=None, isize=None):
    flags = 0
    rest = b""
    if extra is not None:
        flags |= 4
        rest += struct.pack("<H", len(extra)) + extra
    if name is not None:
        flags |= 8
        rest += name.encode("latin-1") + b"\0"
    if comment is not None:
        flags |= 16
        rest += comment.encode("latin-1") + b"\0"
    head = b"\x1f\x8b\x08" + bytes([flags | (2 if hcrc else 0)]) + struct.pack("<I", mtime) + b"\x00\x03" + rest
    if hcrc:
        head += struct.pack("<H", zlib.crc32(head) & 0xFFFF)
    crc = zlib.crc32(data) if crc is None else crc
    isize = len(data) & 0xFFFFFFFF if isize is None else isize
    return head + deflate_raw(data) + struct.pack("<II", crc & 0xFFFFFFFF, isize)


def bgzf(data, block=65280):
    out = b""
    for at in range(0, len(data), block):
        piece = data[at : at + block]
        body = deflate_raw(piece)
        # BC subfield: total block size minus 1.
        bsize = 12 + 6 + len(body) + 8 - 1
        extra = b"BC" + struct.pack("<HH", 2, bsize)
        out += b"\x1f\x8b\x08\x04" + struct.pack("<I", 0) + b"\x00\xff" + struct.pack("<H", len(extra)) + extra + body + struct.pack("<II", zlib.crc32(piece) & 0xFFFFFFFF, len(piece))
    # bgzip's empty end block
    out += bytes.fromhex("1f8b08040000000000ff0600424302001b0003000000000000000000")
    return out


def gzip_cat(data, pieces):
    """`data` cut into `pieces` parts, each its own gzip member (what `cat a.gz b.gz` makes)."""
    step = -(-len(data) // pieces)
    return b"".join(gz_member(data[i : i + step]) for i in range(0, len(data), step))


# ------------------------------------------------------------------------------------------
# The archives
# ------------------------------------------------------------------------------------------


def make_normal(out):
    common = [
        ("readme.txt", text_bytes(1, 3000)),
        ("data/blob.bin", rand_bytes(2, 200_000)),
        ("data/exact.bin", rand_bytes(3, 512)),
        ("data/empty.txt", b""),
        ("data/one.bin", b"x"),
        ("data/deep/a/b/c/file.txt", text_bytes(4, 70_000)),
        ("big.bin", rand_bytes(5, 3_000_000)),
    ]
    dirs = ["data/", "data/deep/"]
    for fmt, name in [(tarfile.USTAR_FORMAT, "ustar.tar"), (tarfile.GNU_FORMAT, "gnu.tar"), (tarfile.PAX_FORMAT, "pax.tar")]:
        files = list(common)
        if fmt != tarfile.USTAR_FORMAT:
            files.append(("long/" + "n" * 150 + "/" + "x" * 120 + ".txt", text_bytes(6, 1234)))
        if fmt == tarfile.PAX_FORMAT:
            files.append(("unicode/çafé ünïcødé 日本語.txt", "ünïcødé".encode() * 100))
            files.append(("unicode/emoji \U0001f600.bin", rand_bytes(7, 5000)))
        data = build_tar(fmt, files, dirs)
        write(out, name, data, {"files": files_entry(files), "dirs": dirs})
        if name == "pax.tar":
            write(out, "pax.tar.gz", gzip.compress(data, mtime=MTIME), {"files": files_entry(files), "dirs": dirs})
            write(out, "pax-multi.tgz", gzip_cat(data, 5), {"files": files_entry(files), "dirs": dirs, "members": 5})
            write(out, "pax-bgzf.tar.gz", bgzf(data), {"files": files_entry(files), "dirs": dirs})
        if name == "gnu.tar":
            write(out, "gnu.tgz", gzip.compress(data, mtime=MTIME), {"files": files_entry(files), "dirs": dirs})

    # ./ prefixes and the archive's own root folder, as `tar -C dir .` writes them.
    files = [("./top.txt", b"top\n"), ("./sub/inner.txt", b"inner\n")]
    data = build_tar(tarfile.GNU_FORMAT, files, ["./", "./sub/"])
    write(out, "dotslash.tar", data, {"files": files_entry([("top.txt", b"top\n"), ("sub/inner.txt", b"inner\n")]), "dirs": ["sub/"]})


def make_v7(out):
    """Old v7 headers: no magic, no type for files (NUL), folders named with a trailing slash."""
    files = [("v7/a.txt", text_bytes(10, 1000)), ("v7/b.bin", rand_bytes(11, 4097))]
    data = b""
    for name, content in [("v7/", None)] + files:
        h = header(name, 0 if content is None else len(content), b"5" if content is None else b"0", tarfile.USTAR_FORMAT)
        h[257:512] = b"\0" * 255
        h[156] = 0
        h = set_checksum(h)
        data += h + (pad(content) if content else b"")
    write(out, "v7.tar", data + END, {"files": files_entry(files), "dirs": ["v7/"]})


def make_base256(out):
    content = rand_bytes(12, 777)
    h = header("b256.bin", len(content))
    h[124:136] = b"\x80" + len(content).to_bytes(11, "big")
    data = set_checksum(h) + pad(content)
    write(out, "base256.tar", data + END, {"files": files_entry([("b256.bin", content)])})


def make_links(out):
    files = [("real.txt", b"real file\n")]

    def extra(t):
        add_link(t, "sym.txt", "real.txt", tarfile.SYMTYPE)
        add_link(t, "hard.txt", "real.txt", tarfile.LNKTYPE)
        for name, kind in [("dev/char", tarfile.CHRTYPE), ("dev/block", tarfile.BLKTYPE), ("dev/fifo", tarfile.FIFOTYPE)]:
            info = tarfile.TarInfo(name)
            info.type = kind
            t.addfile(info)

    data = build_tar(tarfile.GNU_FORMAT, files, extra=extra)
    write(out, "links.tar", data, {"files": files_entry(files), "listed": {"real.txt": "file", "sym.txt": "symlink", "hard.txt": "hardlink"}, "left_out": ["dev/char", "dev/block", "dev/fifo"]})


def make_sparse(out):
    """An old GNU sparse file with one extension block, and a PAX 1.0 sparse file."""
    stored = rand_bytes(13, 1024)
    h = header("sparse/gnu.bin", len(stored), b"S")
    # Sparse map in the header: 4 slots of (offset, numbytes); one used.
    h[386:410] = b"%011o\0%011o\0" % (0, 512)
    h[482] = 1  # isextended
    h[483:495] = b"%011o\0" % 100_000
    ext = bytearray(512)
    ext[0:24] = b"%011o\0%011o\0" % (99_488, 512)
    ext[504] = 0
    data = set_checksum(h) + bytes(ext) + pad(stored)
    # PAX sparse 1.0: the map is the first block of the data.
    sparse_map = pad(b"1\n0\n512\n")
    body = sparse_map + rand_bytes(14, 512)
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w", format=tarfile.PAX_FORMAT) as t:
        info = tarfile.TarInfo("sparse/GNUSparseFile.0/pax.bin")
        info.size = len(body)
        info.mtime = MTIME
        info.pax_headers = {"GNU.sparse.major": "1", "GNU.sparse.minor": "0", "GNU.sparse.name": "sparse/pax.bin", "GNU.sparse.realsize": "50000"}
        t.addfile(info, io.BytesIO(body))
        add_file(t, "after.txt", b"after the sparse files\n")
    tail = buf.getvalue()
    write(out, "sparse.tar", data + tail, {"files": files_entry([("after.txt", b"after the sparse files\n")]), "listed": {"sparse/gnu.bin": "sparse", "sparse/pax.bin": "sparse", "after.txt": "file"}, "sizes": {"sparse/gnu.bin": 100_000, "sparse/pax.bin": 50_000}})


def make_many(out, n=100_000):
    t0 = time.time()
    buf = io.BytesIO()
    r = random.Random(15)
    digest = hashlib.sha256()
    with tarfile.open(fileobj=buf, mode="w", format=tarfile.GNU_FORMAT) as t:
        for i in range(n):
            data = b"file %d %s\n" % (i, r.randbytes(r.randint(0, 40)).hex().encode())
            digest.update(data)
            add_file(t, "shard/%03d/%06d.txt" % (i // 1000, i), data)
    data = buf.getvalue()
    expect = {"count": n, "sample": {}}
    # A few files to check by name.
    r = random.Random(15)
    for i in range(n):
        d = b"file %d %s\n" % (i, r.randbytes(r.randint(0, 40)).hex().encode())
        if i in (0, 1, 999, 1000, 54321, n - 1):
            expect["sample"]["shard/%03d/%06d.txt" % (i // 1000, i)] = {"size": len(d), "sha256": sha(d)}
    write(out, "many.tar", data, expect)
    write(out, "many.tar.gz", gzip.compress(data, compresslevel=6, mtime=MTIME), expect)
    print(f"  many.tar: {n} files, {len(data) / 1e6:.0f} MB, {time.time() - t0:.1f}s")


def make_dali(out):
    """A WebDataset shard and DALI's index for it, as DALI's tools/wds2idx.py writes it."""
    samples = []
    buf = io.BytesIO()
    files = []
    with tarfile.open(fileobj=buf, mode="w", format=tarfile.GNU_FORMAT) as t:
        for i in range(40):
            parts = []
            for ext, content in [("jpg", rand_bytes(100 + i, 1000 + i * 37)), ("cls", b"%d" % (i % 7)), ("json", b'{"i": %d}' % i)]:
                name = "%06d.%s" % (i, ext)
                add_file(t, name, content)
                files.append((name, content))
                parts.append((ext, name))
            samples.append(parts)
        # A long name: its header has the GNU long-name record before it.
        long_name = "long-" + "q" * 120 + ".txt"
        add_file(t, long_name, b"long name\n")
        files.append((long_name, b"long name\n"))
        samples.append([("txt", long_name)])
    data = buf.getvalue()
    with tarfile.open(fileobj=io.BytesIO(data)) as t:
        where = {m.name: (m.offset_data, m.size) for m in t.getmembers()}
    lines = ["v1.2 %d" % len(samples)]
    for parts in samples:
        lines.append(" ".join("%s %d %d %s" % (ext, where[name][0], where[name][1], name) for ext, name in parts))
    idx = "\n".join(lines) + "\n"
    write(out, "dali.tar", data, {"files": files_entry(files)})
    with open(os.path.join(out, "dali.idx"), "w", newline="\n") as f:
        f.write(idx)
    # An index that belongs to another tar: two names swapped.
    bad = idx.replace("000003.jpg", "XXXX").replace("000004.jpg", "000003.jpg").replace("XXXX", "000004.jpg")
    with open(os.path.join(out, "dali-wrong.idx"), "w", newline="\n") as f:
        f.write(bad)
    shifted = lines[0] + "\n" + lines[1].replace(" %d " % where["000000.jpg"][0], " %d " % (where["000000.jpg"][0] + 512), 1) + "\n" + "\n".join(lines[2:]) + "\n"
    with open(os.path.join(out, "dali-shifted.idx"), "w", newline="\n") as f:
        f.write(shifted)


def make_gzip(out):
    data = text_bytes(20, 300_000) + rand_bytes(21, 100_000)
    one = [("ignored", data)]
    write(out, "fname.gz", gz_member(data, name="original-name.txt", comment="a comment", extra=b"AB\x04\x00test", hcrc=True), {"gz_name": "original-name.txt", "size": len(data), "sha256": sha(data)})
    write(out, "plain-data.csv.gz", gz_member(data), {"gz_name": "plain-data.csv", "size": len(data), "sha256": sha(data)})
    write(out, "multi.gz", gzip_cat(data, 4), {"gz_name": "multi", "size": len(data), "sha256": sha(data), "members": 4})
    write(out, "bgzf.gz", bgzf(data), {"gz_name": "bgzf", "size": len(data), "sha256": sha(data)})
    write(out, "padded.gz", gz_member(data, name="padded.bin") + b"\0" * 1000, {"gz_name": "padded.bin", "size": len(data), "sha256": sha(data)})
    write(out, "empty.gz", gz_member(b"", name="empty.txt"), {"gz_name": "empty.txt", "size": 0, "sha256": sha(b"")})
    write(out, "badcrc.gz", gz_member(data, crc=zlib.crc32(data) ^ 1), {"error": "CRC-32 mismatch"})
    write(out, "badisize.gz", gz_member(data, isize=len(data) + 1), {"error": "trailer says"})
    good = gz_member(data)
    write(out, "truncated.gz", good[: len(good) // 2], {"error": "ended"})
    write(out, "garbage.gz", good + b"this is not gzip", {"error": "unexpected data"})
    hc = bytearray(gz_member(data, name="x.txt", hcrc=True))
    hc[16] ^= 0xFF  # inside the CRC16 of the header
    write(out, "badhcrc.gz", bytes(hc), {"error": "header's checksum"})
    write(out, "notgzip.gz", b"PK\x03\x04 not gzip at all" * 10, {"error": "not gzip"})


def make_bomb(out):
    """1.2 GB of zeros in about 1.2 MB."""
    c = zlib.compressobj(9, zlib.DEFLATED, -15)
    zeros = b"\0" * (1 << 24)
    body = []
    total = 1200 << 20
    crc = 0
    for _ in range(total >> 24):
        body.append(c.compress(zeros))
        crc = zlib.crc32(zeros, crc)
    body.append(c.flush())
    head = b"\x1f\x8b\x08\x08" + struct.pack("<I", MTIME) + b"\x00\x03" + b"zeros.bin\0"
    data = head + b"".join(body) + struct.pack("<II", crc, total & 0xFFFFFFFF)
    write(out, "bomb.gz", data, {"error": "expands more than", "unpacked": total})
    print(f"  bomb.gz: {total >> 20} MB of zeros in {len(data) / 1e6:.2f} MB")


def make_hostile(out):
    def tar_of(*blocks):
        return b"".join(blocks) + END

    ok = b"ok\n"
    write(out, "slip.tar", build_tar(tarfile.GNU_FORMAT, [("ok.txt", ok), ("../evil.txt", b"evil\n")]), {"refused": "../evil.txt", "why": "path traversal"})
    write(out, "absolute.tar", build_tar(tarfile.GNU_FORMAT, [("ok.txt", ok), ("/tmp/evil.txt", b"evil\n")]), {"refused": "/tmp/evil.txt", "why": "absolute path"})
    # PAX path with ../ while the header's own name looks harmless.
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w", format=tarfile.PAX_FORMAT) as t:
        add_file(t, "ok.txt", ok)
        info = tarfile.TarInfo("harmless.txt")
        info.size = 5
        info.pax_headers = {"path": "../../pax-evil.txt"}
        t.addfile(info, io.BytesIO(b"evil\n"))
    write(out, "paxslip.tar", buf.getvalue(), {"refused": "../../pax-evil.txt", "why": "path traversal"})
    # A file that says it is bigger than what follows.
    h = header("toobig.bin", 10_000_000)
    write(out, "pastend.tar", set_checksum(h) + pad(b"a" * 1000) + END, {"index_error": "past the end"})
    # The second header's checksum is wrong.
    data = bytearray(build_tar(tarfile.GNU_FORMAT, [("a.txt", ok), ("b.txt", ok)]))
    data[1024 + 148 : 1024 + 150] = b"77"
    write(out, "badsum.tar", bytes(data), {"index_error": "wrong checksum"})
    # A negative base-256 size.
    h = header("neg.bin", 0)
    h[124:136] = b"\xff" * 12
    write(out, "negsize.tar", tar_of(set_checksum(h)), {"index_error": "negative"})
    # A PAX record whose length runs far past its header.
    rec = b"99999999 path=x\n"
    h = header("././@PaxHeader", len(rec), b"x", tarfile.USTAR_FORMAT)
    h2 = header("victim.txt", 3, b"0", tarfile.USTAR_FORMAT)
    write(out, "paxhuge.tar", tar_of(set_checksum(h), pad(rec), set_checksum(h2), pad(ok)), {"index_error": "runs past the end of its header"})
    # A hard link to ../
    write(out, "hardslip.tar", build_tar(tarfile.GNU_FORMAT, [("ok.txt", ok)], links=[("link.txt", "../../etc/passwd", tarfile.LNKTYPE)]), {"unsupported": "link.txt", "why": "hard link"})
    # A web page where the tar should be.
    write(out, "page.tar", b"<!doctype html><title>Sign in</title>" + b" " * 600, {"index_error": "web page", "code": "html_page"})


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--out", default=os.path.join(os.environ.get("LOCALAPPDATA", "."), "zipstream-test", "tar"))
    p.add_argument("--no-big", action="store_true")
    a = p.parse_args()
    os.makedirs(a.out, exist_ok=True)
    make_normal(a.out)
    make_v7(a.out)
    make_base256(a.out)
    make_links(a.out)
    make_sparse(a.out)
    make_dali(a.out)
    make_gzip(a.out)
    make_hostile(a.out)
    if not a.no_big:
        make_many(a.out)
        make_bomb(a.out)
    with open(os.path.join(a.out, "manifest.json"), "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=1, ensure_ascii=False)
    print(f"wrote {len(manifest)} archives to {a.out}")


if __name__ == "__main__":
    sys.exit(main())
