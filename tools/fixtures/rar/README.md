# RAR test archives

Used by `tools/rar_test.mjs`. `manifest.json` holds the SHA-256 of every file inside them, so a
test can check what the reader produces without UnRAR.

## rar5/ (made here)

Built by `make.ps1` with WinRAR 7.13 (`Rar.exe -cfg- -idq -y -r -ma5`) from the files that
`make_sources.mjs` writes (the same bytes on every run): `text.txt`, `random.bin`, `zeros.bin`,
`empty.txt`, `table.bin`, two files with non-Latin names in non-Latin folders, an empty folder,
and `bsdcat.exe` (taken from libarchive's `test_read_format_rar_filter.rar`, see below).

| Archive | Options |
| --- | --- |
| `m0.rar` to `m5.rar` | `-m0` to `-m5` |
| `solid.rar` | `-m3 -s` (`m3.rar` is `-s-`) |
| `e8.rar`, `delta.rar` | `-mcE+`, `-mc4D+` (forced x86 and delta filters) |
| `blake.rar` | `-htb` (BLAKE2sp instead of CRC-32) |
| `pass.rar`, `pass-solid.rar`, `pass-m0.rar` | `-ptest123` |
| `pass-blake.rar` | `-ptest123 -htb` |
| `hp.rar` | `-hptest123` (encrypted headers) |
| `qo-on.rar`, `qo-off.rar` | `-qo+`, `-qo-` (quick open record) |
| `dict1g.rar` | `-m5 -md1g` |
| `vol.part*.rar` | `-v40k` (4 volumes) |
| `vol-m0.part*.rar` | `-m0 -v20k` (13 volumes) |
| `vol-solid.part*.rar` | `-s -v30k` (7 volumes) |
| `vol-hp.part*.rar` | `-hptest123 -v30k` (4 volumes) |

The password for all of them is `test123`. The exact command lines are in `make.ps1`.

## From libarchive (BSD-2-Clause)

These come from the test suite of libarchive (https://github.com/libarchive/libarchive,
`libarchive/test/*.rar.uu`, decoded from uuencode), Copyright (c) 2003-2018 Tim Kientzle and the
libarchive contributors, under the BSD 2-Clause licence.

`rar5/`:

- `test_read_format_rar5_arm.rar`: the ARM filter
- `test_read_format_rar5_symlink.rar`, `test_read_format_rar5_hardlink.rar`: link records

`rar4/`:

| Archive | What it covers | Password |
| --- | --- | --- |
| `test_read_format_rar.rar` | RAR 2.9 LZ, a Unix symlink, folders | |
| `test_read_format_rar3_lowdist_reset.rar` | low distance repeats across blocks | |
| `test_read_format_rar4_encrypted.rar` | AES-128, two files encrypted | `password` (`d.txt`: `password2`) |
| `test_read_format_rar4_encrypted_filenames.rar` | encrypted headers | `password` |
| `test_read_format_rar4_solid_encrypted.rar` | solid and encrypted | `password` |
| `test_read_format_rar4_solid_encrypted_filenames.rar` | solid, encrypted headers | `password` |
| `test_read_format_rar_compress_best.rar` | PPMd (`-m5`) | |
| `test_read_format_rar_compress_normal.rar` | LZ (`-m3`) | |
| `test_read_format_rar_encryption_data.rar` | encrypted data | `12345678` |
| `test_read_format_rar_encryption_header.rar` | encrypted headers | `12345678` |
| `test_read_format_rar_encryption_partially.rar` | one of two files encrypted | `12345678` |
| `test_read_format_rar_filter.rar` | the E8 filter as a RAR VM program | |
| `test_read_format_rar_multi_lzss_blocks.rar` | 20 MB over many LZ blocks | |
| `test_read_format_rar_multivolume.part0001.rar` to `part0004` | a file split over volumes, 241 MB | |
| `test_read_format_rar_noeof.rar` | no end of archive block | |
| `test_read_format_rar_ppmd_lzss_conversion.rar` | PPMd and LZ blocks in turn, 241 MB | |
| `test_read_format_rar_sfx.exe` | a self-extracting archive | |
| `test_read_format_rar_subblock.rar` | an old style sub-block | |
| `test_read_format_rar_unicode.rar` | Unicode and code page names, PPMd | |
| `test_read_format_rar_windows.rar` | an archive made on Windows | |

None of these use RAR 2.0 compression (their RAR 2.0 entries are stored), the RAR 2.0 audio
mode, or the RAR 3 RGB and audio filters, so those paths have no fixture here.

## make.ps1

    powershell -ExecutionPolicy Bypass -File tools/fixtures/rar/make.ps1

Needs WinRAR 7.x (`Rar.exe`, `UnRAR.exe`) and Node. It rebuilds everything in `rar5/` (except the
libarchive files), then extracts every archive in `rar4/` with UnRAR.exe, trying the passwords
above in turn, and writes `manifest.json` with `make_manifest.mjs`. Unix symlinks are not
extracted on Windows, so the tests check those entries by their CRC-32 only.

## Licence

The libarchive files keep their BSD 2-Clause licence:

    Copyright (c) 2003-2018 Tim Kientzle and the libarchive contributors
    All rights reserved.

    Redistribution and use in source and binary forms, with or without modification, are
    permitted provided that the following conditions are met:
    1. Redistributions of source code must retain the above copyright notice, this list of
       conditions and the following disclaimer.
    2. Redistributions in binary form must reproduce the above copyright notice, this list of
       conditions and the following disclaimer in the documentation and/or other materials
       provided with the distribution.

    THIS SOFTWARE IS PROVIDED BY THE AUTHOR(S) ``AS IS'' AND ANY EXPRESS OR IMPLIED
    WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND
    FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE AUTHOR(S) BE LIABLE
    FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES
    (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
    DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY,
    WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING
    IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH
    DAMAGE.

The archives in `rar5/` that are made here, and their source files, are part of this project
and share its licence.
