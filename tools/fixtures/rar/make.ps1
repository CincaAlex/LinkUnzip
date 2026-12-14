# Rebuilds the RAR5 test archives in rar5/ and the SHA-256 manifest, with the exact commands used.
# Needs WinRAR 7.x (Rar.exe and UnRAR.exe) and Node. Run from anywhere:
#
#   powershell -ExecutionPolicy Bypass -File tools/fixtures/rar/make.ps1
#
# The RAR4 archives in rar4/ come from libarchive's test suite (see README.md); this script only
# extracts them with UnRAR.exe to record the SHA-256 of what is inside.

$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$rar = "C:\Program Files\WinRAR\Rar.exe"
$unrar = "C:\Program Files\WinRAR\UnRAR.exe"
$work = Join-Path $env:TEMP "linkunzip-rar-fixtures"
$src = Join-Path $work "src"
$out = Join-Path $here "rar5"

if (Test-Path $work) { Remove-Item -Recurse -Force $work }
New-Item -ItemType Directory -Force $src | Out-Null
New-Item -ItemType Directory -Force $out | Out-Null
Get-ChildItem $out -Filter "*.rar" | Where-Object { $_.Name -notlike "test_read_format_*" } | Remove-Item -Force

node (Join-Path $here "make_sources.mjs") $src
if ($LASTEXITCODE -ne 0) { throw "make_sources.mjs failed" }

# An x86 program for the E8/E8E9 filters: bsdcat.exe from libarchive's own RAR4 filter test (BSD-2-Clause).
& $unrar e -idq -y (Join-Path $here "rar4\test_read_format_rar_filter.rar") bsdcat.exe "$src\"
if ($LASTEXITCODE -ne 0) { throw "could not extract bsdcat.exe" }

# A symbolic link, when Windows allows this account to make one (Developer Mode or admin).
$haveLink = $true
try {
  New-Item -ItemType SymbolicLink -Path (Join-Path $src "link-to-text") -Target "text.txt" -ErrorAction Stop | Out-Null
} catch {
  $haveLink = $false
  Write-Host "no symbolic link fixture: this account cannot create symbolic links"
}

# Names with characters outside ASCII are picked up from the folder so this file can stay ASCII.
$uni = @(Get-ChildItem $src -Directory | Where-Object { $_.Name -match "[^\x00-\x7f]" } | ForEach-Object { $_.Name })
$small = @("text.txt", "random.bin", "empty.txt", "emptydir") + $uni
$all = @("text.txt", "random.bin", "zeros.bin", "empty.txt", "emptydir", "table.bin", "bsdcat.exe") + $uni

# -cfg- ignores any RAR settings of this machine, -idq keeps it quiet, -r takes folders whole.
$common = @("-cfg-", "-idq", "-y", "-r", "-ma5")

function Invoke-Rar([string]$name, [string[]]$switches, [string[]]$files) {
  Push-Location $src
  try {
    & $rar a @common @switches (Join-Path $out $name) @files
    if ($LASTEXITCODE -ne 0) { throw "Rar.exe failed for $name" }
  } finally {
    Pop-Location
  }
}

# Every method level on the same small set.
Invoke-Rar "m0.rar" @("-m0") $small
Invoke-Rar "m1.rar" @("-m1") @("text.txt", "zeros.bin", "random.bin")
Invoke-Rar "m2.rar" @("-m2") @("text.txt", "zeros.bin")
Invoke-Rar "m3.rar" @("-m3", "-s-") $all
Invoke-Rar "m4.rar" @("-m4") @("text.txt", "zeros.bin")
Invoke-Rar "m5.rar" @("-m5") @("text.txt", "bsdcat.exe", "zeros.bin")

# Solid: one stream through every file.
Invoke-Rar "solid.rar" @("-m3", "-s") $all

# x86 and delta filters, forced on so they are surely there.
Invoke-Rar "e8.rar" @("-m3", "-mcE+") @("bsdcat.exe")
Invoke-Rar "delta.rar" @("-m3", "-mc4D+") @("table.bin")

# Passwords: file data only (-p), and headers too (-hp), plus BLAKE2 with a password (MAC checksums).
Invoke-Rar "pass.rar" @("-m3", "-ptest123") @("text.txt", "random.bin", "empty.txt", "emptydir")
Invoke-Rar "pass-solid.rar" @("-m3", "-s", "-ptest123") @("text.txt", "bsdcat.exe", "table.bin")
Invoke-Rar "hp.rar" @("-m3", "-hptest123") @("text.txt", "random.bin", "emptydir")
Invoke-Rar "pass-blake.rar" @("-m3", "-htb", "-ptest123") @("text.txt", "random.bin")
Invoke-Rar "pass-m0.rar" @("-m0", "-ptest123") @("random.bin")

# Checksums and quick open information.
Invoke-Rar "blake.rar" @("-m3", "-htb") @("text.txt", "random.bin", "zeros.bin")
Invoke-Rar "qo-on.rar" @("-m3", "-qo+") @("text.txt", "random.bin", "emptydir")
Invoke-Rar "qo-off.rar" @("-m3", "-qo-") @("text.txt", "random.bin", "emptydir")

# A big dictionary on a small file: RAR shrinks it to fit the file, so the test patches the
# dictionary bits in a copy of this header to check the refusal of huge (RAR7) dictionaries.
Invoke-Rar "dict1g.rar" @("-m5", "-md1g") @("text.txt")

# Volumes: compressed and stored data split across files, and a header-encrypted set.
Invoke-Rar "vol.rar" @("-m3", "-v40k") @("text.txt", "bsdcat.exe")
Invoke-Rar "vol-m0.rar" @("-m0", "-v20k") @("random.bin", "text.txt")
Invoke-Rar "vol-solid.rar" @("-m3", "-s", "-v30k") @("text.txt", "bsdcat.exe", "random.bin")
Invoke-Rar "vol-hp.rar" @("-m3", "-hptest123", "-v30k") @("text.txt", "random.bin")

if ($haveLink) {
  # -ol stores the link itself instead of what it points to.
  Invoke-Rar "symlink.rar" @("-m3", "-ol") @("text.txt", "link-to-text")
}

# The manifest: SHA-256 of every source file (by its name in the archives) and of every file
# inside each libarchive RAR4 archive, as UnRAR.exe extracts it.
$x4 = Join-Path $work "rar4"
New-Item -ItemType Directory -Force $x4 | Out-Null
foreach ($a in Get-ChildItem (Join-Path $here "rar4") | Where-Object { $_.Name -notmatch "\.part000[2-9]\.rar$" }) {
  $dest = Join-Path $x4 $a.Name
  New-Item -ItemType Directory -Force $dest | Out-Null
  # Passwords come from the libarchive tests; files that need another password just stay out.
  # -o- never overwrites, and UnRAR deletes what fails its CRC check, so each file ends up
  # extracted with the first password that is right for it.
  $ErrorActionPreference = "Continue"
  foreach ($pw in @("-p-", "-ppassword", "-ppassword2", "-p12345678")) {
    & $unrar x -idq -o- $pw $a.FullName "$dest\" 2>&1 | Out-Null
  }
  $ErrorActionPreference = "Stop"
}
node (Join-Path $here "make_manifest.mjs") $src $x4 (Join-Path $here "manifest.json")
if ($LASTEXITCODE -ne 0) { throw "make_manifest.mjs failed" }
Get-ChildItem $out | Format-Table Name, Length
