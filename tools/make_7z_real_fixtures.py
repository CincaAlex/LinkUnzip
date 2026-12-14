"""More test archives for the .7z reader (tools/7z_test.mjs), made by 7-Zip itself.

make_7z_fixtures.py writes its archives with py7zr and a small writer of its own; this script
adds archives written by real 7-Zip (7z.exe), for what those two can't make or might make
differently: the branch filters for x86 (BCJ, BCJ2), ARM, ARM Thumb, ARM64, RISC-V, PowerPC,
SPARC and IA-64, Delta, multi-threaded LZMA2 and BZip2, solid blocks per extension, PPMd,
Deflate, Deflate64, AES with a locked file list, and volumes (.7z.001 ...).

Run make_7z_fixtures.py first (it starts the folder and manifest.json afresh), then:
    python tools/make_7z_real_fixtures.py [path to 7z.exe]
7z.exe is looked for in the argument, the SEVENZIP variable, then C:\\Program Files\\7-Zip.
The archives go into %LOCALAPPDATA%\\zipstream-test\\7z with names starting "real_", and are
added to its manifest.json with the SHA-256 of every file.
"""
import hashlib
import json
import os
import random
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

OUT = Path(os.environ["LOCALAPPDATA"]) / "zipstream-test" / "7z"
PASSWORD = "real 7z pw"


def find_7z():
    for p in (sys.argv[1] if len(sys.argv) > 1 else None, os.environ.get("SEVENZIP"), r"C:\Program Files\7-Zip\7z.exe"):
        if p and Path(p).is_file():
            return p
    sys.exit("7z.exe not found: pass its path, or set SEVENZIP")


def text_bytes(seed, size):
    rnd = random.Random(seed)
    words = ["archive", "block", "filter", "stream", "header", "folder", "packed", "solid", "range", "entry"]
    out = []
    n = 0
    while n < size:
        w = rnd.choice(words) + (" " if rnd.random() < 0.9 else "\n")
        out.append(w)
        n += len(w)
    return "".join(out).encode()[:size]


def random_bytes(seed, size):
    return random.Random(seed).randbytes(size)


def code_like(seed, size):
    """Bytes that look like machine code to every branch filter: runs of instruction-sized words,
    many with the bit patterns of calls and branches, and repeats so the packer has work."""
    rnd = random.Random(seed)
    words = [rnd.getrandbits(32) for _ in range(64)]
    out = bytearray()
    while len(out) < size:
        w = rnd.choice(words)
        r = rnd.random()
        if r < 0.15:
            out += bytes([0xE8]) + rnd.getrandbits(32).to_bytes(4, "little")  # x86 call
        elif r < 0.3:
            out += ((0x94 << 24) | rnd.getrandbits(26)).to_bytes(4, "little")  # ARM64 BL
        elif r < 0.4:
            out += ((rnd.getrandbits(20) << 12) | 0xEF).to_bytes(4, "little")  # RISC-V JAL
        else:
            out += w.to_bytes(4, "little")
    return bytes(out[:size])


def files_set(seed):
    return {
        "bin/app.exe": code_like(seed, 400_000),
        "bin/lib.so": code_like(seed + 1, 150_000),
        "docs/readme.txt": text_bytes(seed + 2, 60_000),
        "data/random.bin": random_bytes(seed + 3, 70_000),
        "data/empty.txt": b"",
    }


def write_tree(root, files, dirs=()):
    for name, data in files.items():
        p = root / name
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)
    for d in dirs:
        (root / d).mkdir(parents=True, exist_ok=True)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def main():
    exe = find_7z()
    version = subprocess.run([exe, "i"], capture_output=True, text=True).stdout.strip().splitlines()[0].split(":")[0].strip()
    manifest_path = OUT / "manifest.json"
    if not manifest_path.exists():
        sys.exit(f"no manifest.json in {OUT}: run make_7z_fixtures.py first")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    for name in [n for n in manifest if n.startswith("real_")]:
        del manifest[name]
    for p in OUT.glob("real_*"):
        p.unlink()

    # 7z.exe works in a temporary folder in the home folder, and the archives are copied into
    # OUT afterwards.
    work = Path(tempfile.mkdtemp(prefix="lu7z-", dir=Path.home()))
    try:
        cases = [
            # name, 7z switches, note, files seed, password, extra dirs
            ("real_lzma2.7z", ["-m0=LZMA2"], "LZMA2, x86 filter chosen by 7-Zip for .exe", 1),
            ("real_lzma2_mt.7z", ["-m0=LZMA2:d=1m:c=256k", "-mmt=4", "-ms=on"], "LZMA2 in four threads (chunked)", 2),
            ("real_lzma.7z", ["-m0=LZMA", "-mf=off"], "LZMA, no filter", 3),
            ("real_bcj2.7z", ["-mf=BCJ2"], "BCJ2, as 7-Zip writes it", 4),
            ("real_bcj2_lzma.7z", ["-m0=BCJ2", "-m1=LZMA:d=1m", "-m2=LZMA:d=64k", "-m3=LZMA:d=64k", "-mb0:1", "-mb0s1:2", "-mb0s2:3"], "BCJ2 with three LZMA coders bound by hand", 5),
            ("real_bcj.7z", ["-mf=BCJ"], "x86 BCJ", 6),
            ("real_arm.7z", ["-mf=ARM"], "ARM filter", 7),
            ("real_armt.7z", ["-mf=ARMT"], "ARM Thumb filter", 8),
            ("real_arm64.7z", ["-mf=ARM64"], "ARM64 filter", 9),
            ("real_riscv.7z", ["-mf=RISCV"], "RISC-V filter", 10),
            ("real_ppc.7z", ["-mf=PPC"], "PowerPC filter", 11),
            ("real_sparc.7z", ["-mf=SPARC"], "SPARC filter", 12),
            ("real_ia64.7z", ["-mf=IA64"], "IA-64 filter", 13),
            ("real_delta.7z", ["-mf=Delta:4"], "Delta:4 filter", 14),
            ("real_ppmd.7z", ["-m0=PPMd:mem=16m:o=8", "-mf=off"], "PPMd", 15),
            ("real_bzip2.7z", ["-m0=BZip2", "-mmt=4", "-mf=off"], "BZip2 in four threads", 16),
            ("real_deflate.7z", ["-m0=Deflate", "-mf=off"], "Deflate", 17),
            ("real_deflate64.7z", ["-m0=Deflate64", "-mf=off"], "Deflate64", 18),
            ("real_copy.7z", ["-m0=Copy", "-mf=off"], "Copy", 19),
            ("real_solid_ext.7z", ["-ms=e"], "a solid block per extension", 20),
            ("real_nonsolid.7z", ["-ms=off"], "a block per file", 21),
            ("real_aes.7z", ["-mhe=off", f"-p{PASSWORD}"], "AES-256, file list open", 22, PASSWORD),
            ("real_aes_hdr.7z", ["-mhe=on", f"-p{PASSWORD}"], "AES-256, file list locked", 23, PASSWORD),
            ("real_dirs.7z", [], "Unicode names, empty files and folders", 24, None, ["empty dir", "ünï cødé/empty sub"]),
            ("real_vol.7z", ["-v100k"], "volumes of 100 KB (.7z.001 ...)", 25),
        ]
        for case in cases:
            name, switches, note, seed = case[:4]
            password = case[4] if len(case) > 4 else None
            dirs = case[5] if len(case) > 5 else []
            files = files_set(seed * 100)
            if name == "real_dirs.7z":
                files = {"ünï cødé/naïve.txt": text_bytes(seed, 3000), "ünï cødé/空.txt": b"", "日本/データ.bin": random_bytes(seed, 5000)}
            src = work / f"src-{seed}"
            write_tree(src, files, dirs)
            target = work / name
            cmd = [exe, "a", "-t7z", "-bd", "-y", *switches, str(target), "."]
            r = subprocess.run(cmd, cwd=src, capture_output=True, text=True)
            if r.returncode != 0:
                print(f"skipped {name}: 7-Zip said {r.stderr.strip() or r.stdout.strip()[-200:]}")
                continue
            entry = {
                "files": {n.replace(os.sep, "/"): {"sha256": sha(d), "size": len(d)} for n, d in files.items()},
                "dirs": sorted(set(dirs)),
                "maker": version,
                "note": note,
            }
            if password:
                entry["password"] = password
            if "-mhe=on" in switches:
                entry["encrypted_header"] = True
            if name == "real_deflate64.7z":
                # LinkUnzip lists Deflate64 and leaves it out (like Zstandard in zstd.7z).
                entry["unsupported"] = "Deflate64"
                entry["note"] += ", unsupported: listed and refused"
            if name == "real_vol.7z":
                parts = sorted(p.name for p in work.glob("real_vol.7z.*"))
                for p in parts:
                    shutil.copy(work / p, OUT / p)
                entry["parts"] = parts
                manifest[parts[0]] = entry
            else:
                shutil.copy(target, OUT / name)
                manifest[name] = entry
            print(f"{name}: {note}")
    finally:
        shutil.rmtree(work, ignore_errors=True)

    manifest_path.write_text(json.dumps(manifest, indent=1, ensure_ascii=False), encoding="utf-8")
    print(f"{len([n for n in manifest if n.startswith('real_')])} archives by {version} added to {OUT}")


if __name__ == "__main__":
    main()
