# Changelog

All notable changes to LinkUnzip. The format follows [Keep a Changelog](https://keepachangelog.com/),
and versions follow [Semantic Versioning](https://semver.org/). The helper (`linkunzip.exe`) and
the extension share one version number; an update to the extension alone skips the helper, which
keeps its older version until the next full release.

## Unreleased

Planned as 1.5.0 (extension only).

### Added
- **7z, RAR, tar and ISO from a link.** The file list, the Cost Analysis, previews, ticks and
  Resume work as for a zip:
  - 7z: LZMA, LZMA2, PPMd, BZip2 and Deflate, with the BCJ and BCJ2 filters, and AES-256
    passwords, also when the file list itself is locked. Other methods (Zstandard, for one) are
    listed with the reason and skipped.
  - RAR: RAR5 and RAR4 (WinRAR 3 and 4), with passwords (also a locked file list) and
    self-extracting .exe files.
  - Tar: ustar, GNU and pax, read file by file with Range requests. A tar keeps no checksums, so
    its files are checked by their size, and the Done screen says so.
  - ISO: ISO 9660 with Joliet names. An image that keeps its files in UDF gets a message saying so.
  - Links, devices and the like inside an archive are listed and left out; the Done screen names them.
- **.tar.gz and .gz.** They have no file list at their start, so they are read once from the start.
  For a .tar.gz the popup offers three ways: extract everything, extract the files matching a
  pattern, or *Show the file list first* (one read to list it, then a second one that stops after
  the last picked file). A .gz is one file, extracted in one pass.
- **Solid 7z and RAR archives:** the Cost Analysis shows each block that has to be read from its
  start, and how much of it the picked files cost.
- **Archives in parts:** .zip.001, .z01 ... .zip, .7z.001, .part1.rar and the old .rar, .r00 names,
  opened as one archive from any part. The links found on a page show the parts of one archive as
  one row.
- **Save as one zip:** the picked files go into one new zip instead of a folder of files, from any
  of the formats above.
- **Done screen:** how the files were checked (CRC-32, or size only), the entries left out, and a
  note when programs (.exe, .bat, .msi and the like) came out of the archive.
- **Parquet preview:** a .parquet file in an archive shows its columns with their types, the row
  count and the first 200 rows. A file stored as it is in the archive is read in parts (its footer,
  then the first rows), so a big one costs little to look at; a compressed one is read whole, up to
  256 MB. Snappy, gzip and Zstandard pages are read; for Brotli, LZ4 and LZO only the columns are
  shown.
- **Russian and Ukrainian:** the extension now speaks 10 languages. It follows the browser, or
  pick one in Settings > Language.
- **Settings > Catch archive downloads** now catches every format above, with *Only when larger
  than* (any size, 10 MB, 100 MB or 1 GB) to let small downloads go to the browser as usual.

### Changed
- The popup's *Works with* list and the welcome page show the new formats, and no "coming next"
  group.
- On a server that sends a file only from its start, a 7z, RAR, ISO or archive in parts says it
  has to be downloaded normally. Those are read by asking for parts of the file, so there is no
  one pass for them as there is for a zip, a tar or a .tar.gz.
- An extracted folder is named after the archive without its extension or part number (backup.7z.001
  goes into `backup`).
- **Report it**, on the screen for a bug in LinkUnzip itself, opens linkunzip.app/report instead of
  a new GitHub issue. The page shows everything the report holds (no link, no file names, sizes
  only as powers of ten, the browser and the site only if ticked) and sends it only when you click
  *Send*. What is kept and for how long: the privacy policy's *Problem reports*. *Copy details*
  now gives the browser's main version and the operating system's name, without build numbers.
- For a solid 7z the Cost Analysis also shows the most the picked files can take: a 7z doesn't say
  where a file ends inside its block, so the amount is an estimate, and files that are nearly the
  same cost more for the first of them.
- Listing a RAR whose files sit far apart (big files) is about four times faster on a slow server:
  each request fetches only the next header. A RAR with tens of thousands of files can still take a
  while, since its headers can only be read one after another.
- While an index is read, a 7z, RAR, tar or ISO shows how much of it has been read instead of
  calling it "the zip's index".

### Fixed
- After the Windows helper was turned off (or wouldn't start), Resume, Start and Extract here on a
  job the helper had worked on did nothing: the job now goes to the usual folder and the browser
  extracts it.
- Chrome's download bubble stayed hidden when the engine page stopped during an extraction into
  Downloads.
- A password typed in the toolbar popup was asked for again in the LinkUnzip window.
- The popup kept showing the first error when a job went straight to a different one.
- A double click on *Show the list*, *Try again* or *Use my login* started two reads, and closing
  the archive stopped only one of them.
- Ticks made while *Select all* was still counting the search results were lost.
- A helper job cut off by a restart of the extension kept its percentage on the toolbar icon and
  gave no notification.

## 1.4.2 - 2026-12-01 (extension only)

### Added
- **Works with**: the popup's start screen and the welcome page list the archives LinkUnzip opens:
  zips, including over 4 GB, password zips and zips inside zips, and zips under another name
  (.jar, .apk, .docx, .xlsx, .pptx, .whl, .epub, .vsix). The ones coming next (.7z, .rar, .tar,
  .tar.gz, .gz, .iso) are shown apart, so nobody takes them for working yet.

### Fixed
- A finished extraction could be marked "LinkUnzip was interrupted" when Chrome restarted the
  extension's background worker at the wrong moment, and a long quiet step (Resume checking the
  files already there) could be taken for a lost job.
- Two clicks on Start, or Resume while a run was still going, could start two extractions into one
  folder; Stop then reached only one of them.
- A late reply could move a finished or ready zip to an error, and one question's error could
  answer another.
- Cancel while the index was still being read now stops that download too.
- *Allow every site* now shows up without reopening the popup after a connection error.
- The preview no longer shows the previous file when you move on quickly with Next.
- A caught .zip download offers *Continue Download* from the start, and Cancel also cancels the
  paused download.
- *Grid* and *Sample* on a file list you haven't clicked use the whole zip, not its first folder.
- The LinkUnzip window no longer stays blank while it starts an extraction handed over from the
  toolbar popup.
- A saved folder Chrome never answers about no longer makes Start do nothing: LinkUnzip asks you to
  choose the folder again.
- The popup keeps a margin under its last card.

## 1.4.1 - 2026-11-24 (extension only)

### Added
- **What's new** after an update: when LinkUnzip updates, the popup shows a small
  card (until you dismiss it) saying what the new version added, with a dot on each new button until you use it and a
  *What's new* link in the footer. *Got it* or the link clears the card. Nothing opens by itself,
  and a fresh install shows none of it.

## 1.4.0 - 2026-11-23 (extension only)

### Added
- **Recent zips** on the popup's start screen: the last zips you opened, one click to open again
  (from the saved index when it's still there), with their size and folder. Kept on this PC only;
  *Clear* empties the list and *Settings > Remember recent zips* turns it off.
- **Recent folders**: the last 5 folders you picked are offered under the folder row, one click
  each, no folder picker needed.
- **Sample...** in the file list: tick N random files from the folder shown, the search results or
  the whole zip, optionally of one file type. Drawn from the index, so nothing is downloaded to pick
  them, and the same seed gives the same files on every computer.
- **Share...** in the file list: *Copy share link* makes a `linkunzip.app/open` link that opens
  LinkUnzip with this zip and these ticks (a random sample travels as its seed); *Copy as command*
  gives the same files on another machine: a Python script that needs nothing installed (Linux,
  Mac or Windows PowerShell), a `remotezip` line, or the Windows helper's command line.
- **Image grid** (*Settings > Image grid*, off by default): a *Grid* button shows a folder's images
  as thumbnails in the preview tab, loaded only as you scroll, with tick boxes that stay in step
  with the file list.
- **Paste** next to the link box puts a copied link in it. The first click asks the browser for
  permission to read the clipboard (an optional permission: nothing is asked at install or update).
- The start screen says how many zip links it found on the page ("2 zips on this page").
- **Type filter** above the file list: *All*, *Media*, *Docs* and *Data*, offered for the kinds of
  files the zip has.
- **Data files in the preview**: JSON Lines as a table, JSON pretty-printed (exact numbers kept),
  NumPy `.npy` shape, type and first values.

### Changed
- The file list is a tree: folders open in place under their parent, with a line down each open
  folder to its last entry, a mark for each file type, the file count next to each folder, and
  keys like a file manager's (Right opens a folder, Left closes it, Space ticks). Screen readers get
  it as a tree with checked, partly checked and open states. *Select all* and *Select none* moved
  into the *More* menu (they stay next to the results while searching).
- Paste and Inspect are smaller, so the link box has room.
- A new setup page after install: what LinkUnzip does in one screen, the choices before you start
  (where files go, site access), and the three ways to use it, with pictures of the new popup.
- In Edge, LinkUnzip's texts say Edge instead of Chrome, its buttons open Edge's own downloads and
  settings pages, and the "ask where to save" tip describes Edge's setting. Texts that said
  "Windows" when they meant your computer are worded for every system ("Match system" in
  Settings).
- *Share...* puts *Copy share link* on its own line, so its buttons show their full names.
- The image grid says at the top what a preview downloads, and that nothing is saved.
- Opening a zip reads its totals from the file tree instead of a second pass over every entry, and
  finds the biggest files without sorting them all.
- One check of size and CRC-32 for extraction, one-pass extraction and the preview; the preview
  reads an image into one blob instead of copying every piece.
- The preview tab's header was nearly invisible in the light theme.
- In Edge, the rating line on the Done screen points to LinkUnzip on Edge Add-ons, where Edge
  installs come from, instead of the Chrome Web Store.

### Fixed
- Extracting a zip with tens of thousands of small files into a folder could freeze LinkUnzip
  after a minute or two: the popup stopped opening and the browser finally closed the extension.
  Files waiting for the browser to finish saving them made LinkUnzip use more and more memory.
  It now stays at about 25 MB, and the popup opens right away during the whole extraction.

### Tests
- `tools/command_test.mjs` (also in CI) runs the generated Python script against a local server
  and compares the files byte for byte. The engine tests cover the random sample and the share
  link format (every limit and refusal).

## 1.3.0 - 2026-11-11 (extension only)

### Added
- **The extension in 8 languages**: the popup, the file list, the preview tab, the setup page,
  notifications and the right-click entry in German, Spanish, French, Italian, Japanese,
  Brazilian Portuguese and Romanian, besides English (the languages of the store listing). It
  follows the browser's language; **Settings > Language** picks another. Numbers and sizes are
  written the language's way (925,6 MB in German, 925,6 Mo in French).

### Changed
- In a folder you chose, a small file is written in one go once it is complete and checked, and
  the download no longer waits for Chrome to open each file first.

### Tests
- `tools/i18n_check.mjs`: every sentence the extension shows is in every language, with the same
  placeholders. The popup end-to-end test checks every view in all 7 other languages at 400 px
  (nothing too wide, cut off or pushed out of its card).
- `tools/e2e/bench_folder.mjs`: how long a zip with many files takes into a folder or Downloads
  (Blender 4.2, 5,518 files: about 55 to 65 s into a folder, from a local copy or its server;
  Chrome's downloads save about 8 files a second, more at once is slower). `real_hosts.mjs` now
  extracts into the folder it sets up: before, it went into Downloads, which is why Blender took
  about 10 minutes there.

## 1.2.0 - 2026-11-05

Also contains everything under 1.1.1 below, which was not released on its own. The helper
(`linkunzip.exe`, the command line) gets If-Range, the archive-swap tests, the file
list's ticks and the top-folder rule for the extension's new switch; the rest is the extension.

### Added
- **Password-protected zips**: ZipCrypto and WinZip AES (128, 192 and 256 bit), as made by Windows,
  7-Zip, WinZip and libarchive. The popup asks for the password before Start and checks it on the
  first protected file before anything is written. Files with another password are left out and
  listed. The password stays in memory while LinkUnzip works on the zip; it is never saved.
- **GitHub's "Download ZIP" without the helper**: servers that can only send a zip from start to
  end are read in one pass, in the browser (no file list or size first). At the end the zip's own
  index is compared with what came, and files it lists differently are reported.
- **Zips inside zips**: a zip in the file list has an Open button that shows its own file list,
  read through the outer zip with range requests. A compressed inner zip is extracted in one pass.
  Up to 4 levels.
- **Video, audio and PDF previews of any size**, streamed straight from the zip instead of held in
  memory (the 200 MB limit is gone). A stored video can be seeked: only the part you jump to is
  downloaded. Compressed ones play from their start.
- **Settings > Extract with the Windows helper** (shown when the helper is installed, off by
  default): you choose whether the helper extracts. Before, it was used on its own for servers
  without Range support, so which program extracted a zip depended on the server. Turned on, the
  helper saves into `<Windows Downloads>\<zip name>` (faster for zips with thousands of files),
  and Open folder opens it in Explorer. Password zips, zips inside zips and links that need your
  login stay in the browser. Before Start the popup says which one extracts the zip, and why when
  it's the browser. The index, the file list and the preview always come from the browser. Only
  the link and the ticked files go to the helper (no cookies, no page address). It needs this
  version's helper (features `marks` and `drop_top`); with an older one the popup says so.
- The helper takes the file list's ticks as they are (`select.marks`, nearest mark wins, as in
  the browser) and `drop_top` (the zip's own top folder left out, as below).

### Changed
- Range requests name the version of the file they want (`If-Range`, with a strong ETag or
  Last-Modified), so a server whose file changed sends the new file instead of a part of it and the
  job stops. A server that answers a part to every If-Range (GitHub's and Hugging Face's CDNs do)
  is still checked after each answer, as before.
- **Open folder** in Downloads mode opens Downloads/<zip name> (Chrome's download list keeps one
  entry per job for it, removed when the job is closed), not Downloads itself.
- **No folder inside a folder of the same name**: when everything in blender-4.2.zip sits in
  blender-4.2/, its contents go straight into Downloads/blender-4.2, not
  Downloads/blender-4.2/blender-4.2 (also into a folder you chose, and in one-pass mode, so
  GitHub's "Download ZIP" too). A zip with anything outside that folder, or a folder of another
  name, is extracted as it is. Resuming an extraction started by an earlier version keeps its
  layout.
- The cookies permission is gone: nothing needs it now that the one-pass mode runs in the browser.
- The `downloads.open` permission is gone too: nothing has used it since 1.1.0.
- A response that fails its checks is no longer downloaded to its end in the background.

### Tests
- Archive-swap tests, for the extension's engine (`tools/engine_test.mjs`) and the helper
  (`tests/swap.rs`): the file replaced by another version of the same length after the index was
  read, and across a retried file, with strong, weak, Last-Modified and no validators, and servers
  that honour, ignore or always refuse If-Range. Each stops, and only the first version's files
  keep their names.
- The popup end-to-end test runs on the browser engine (no helper), with real extractions into
  Downloads, Stop and Resume, one pass and the new cards.
- The top folder rule in the engine tests (Downloads, a chosen folder, one pass, Resume of an
  earlier version's layout) and the helper's (`tests/top_folder.rs`), and `tools/e2e/helper.mjs`:
  the Settings switch in real Chrome with the helper just built, connected through a local bridge
  so the helper installed on the PC is left alone.

## 1.1.1 - not released (its changes came out in 1.2.0)

### Added
- **Search by type**: chips with the zip's most common file types (`*.jpg`, `*.json`), patterns
  like `*.jpg` in the search box, and **Select all N** in search results, which ticks every match,
  not only the rows on screen.
- **Progress while a big index downloads** (COCO's is about 12 MB).
- **Zips open faster the second time**: the index of the last 12 zips is kept on your PC for a week
  (Settings > Forget them). Also used when LinkUnzip reads an index again after its background
  page was closed.
- When you remove LinkUnzip, Chrome opens a short page on linkunzip.app that asks why. The address
  carries only the version number, and an answer reaches the project only if you send one (see the
  privacy policy).

### Changed
- **Any mix of ticks works**: a file ticked inside an unticked folder stays ticked, however many
  files the folder holds. Before, folders with more than 5,000 entries refused it with a hint.
- **Resume without starting over**: in a folder you chose, LinkUnzip keeps the helper's progress
  file (`.linkunzip-resume.jsonl`) while a job runs, and Resume skips the files it lists without
  reading them back, also when the stopped job was closed and the zip started again into the same
  folder. Into Downloads, Resume still knows what was saved after LinkUnzip's background page
  closed, and the popup offers to resume an earlier unfinished extraction of the same zip.
- **A dropped connection no longer restarts a stored file**: it carries on from the byte where it
  stopped. Compressed files still start again.
- **Faster on big zips**: the totals of a selection add up whole folders (70,000 files: 0.4 ms
  instead of 26 ms per change), the preview finds its file directly, and Previous / Next ask only
  for the neighbours (no more 20,000-file limit).
- **Caught .zip downloads are paused, not cancelled**, so a link that only works once isn't lost:
  Continue Download lets Chrome carry on; after an extraction the paused download goes.
- **The cookies permission is optional**: LinkUnzip asks for it only when the Windows helper's
  one-pass mode needs your login.
- Finished jobs are put away after a day (at most 10 kept), and job progress is saved less often.
- The toolbar icon's lines are lighter and thicker at 16 and 32 px, so it reads that small.
- The store name says "unzip", in each language's own word.

### Fixed
- Select none inside a folder that holds everything in the zip (COCO's `train2017/`) left Start
  Filtered Extraction clickable with 0 files. The list now says No files, the button is greyed
  out, and a file ticked next stays ticked.

## 1.1.0 - 2026-10-15 (extension only)

### Added
- LinkUnzip works without the helper: the extension reads the index, downloads only the parts it
  needs, inflates, checks every file (size and CRC-32) and saves it. Same rules as the helper for
  unsafe names, renames, zip bombs and resume. Works wherever Chrome does, not only on Windows.
- **Downloads by default**: files go into Downloads/<zip name> through Chrome's own downloads,
  with nothing to pick or allow, straight from the toolbar popup. Chrome's download list stays
  quiet while LinkUnzip works and keeps no entries. Chrome saves about 6 to 10 files a second this
  way, so for zips with thousands of files the popup suggests a folder you choose instead
  (Settings > Save extracted files to > A folder I choose), which is much faster. Names Chrome's
  downloads refuse (`.gitignore`, names with `~`, `desktop.ini`, `.lnk`) get a `_` and are listed.
- **Preview**: the eye at the end of a file row opens the file in a LinkUnzip tab without
  extracting it: text and code (the first 256 KB, then Load more), CSV as a table (first 1,000
  rows), images, PDF, audio and video. HTML is shown as source. Previous / Next (or the arrow keys)
  walk the folder.
- Settings: **Read zip links on every site** (one Chrome permission instead of one per site).

### Changed
- A folder you choose (welcome page, Settings, or Change... next to the folder) works for every
  zip or for one: each zip goes into its own subfolder of it. Chrome doesn't let extensions pick
  Downloads, Desktop or Documents themselves, only folders inside them. The popup shows the
  folder's name; Chrome doesn't tell extensions the full path.
- Logins: the browser sends its own cookies for the zip's site, only when you allowed it for that
  site (or in Settings for every site). They no longer go to a helper program.
- A link that sends the download on to another site (GitHub's "Download ZIP" goes on to
  codeload.github.com) while LinkUnzip may only read the first one now says so, with Allow every
  site, instead of retrying like a lost connection.
- The helper is optional: it is still used for servers that can't send parts of a file (stream
  mode) and for Open folder on its own jobs.

### Not in the browser version yet
- Free space on the drive (browsers don't tell extensions); a full disk still ends with the "Not
  enough free space" screen.
- Open folder after an extraction into a folder you chose (into Downloads, Open Downloads opens
  the Downloads folder).
- Servers without Range support (GitHub's "Download ZIP") without the helper.

## 1.0.1 - 2026-10-10 (extension only)

### Added
- The store name and summary in German, Spanish, French, Italian, Japanese, Brazilian Portuguese
  and Romanian. The extension itself is still in English.
- After the third extraction in which every file was verified, the Done screen asks once for a
  store rating. "Rate it" or "No thanks" removes it for good. The count stays on your PC.

## 1.0.0 - 2026-10-05

The first public release.

### Added
- The **File List**: folders with breadcrumbs, checkboxes, a Filter box that searches every name,
  select all or none, live totals; files you leave out are not downloaded. **Pattern...** keeps
  the glob filter (`*.dll, docs/*`) for power users, with a button that clears it.
- **Browse...** opens the Windows folder picker (`linkunzip debug pick-folder` tries it from the
  command line).
- Resume: a stopped or failed job can run again into the same folder and skips the files that
  are already finished and verified (CRC-32 and size); its progress bar carries on from where it
  stopped. A **Resume** button on stopped and failed jobs; `--overwrite` on the command line
  extracts everything again.
- Friendly errors with a **Copy details** button: a link that opens a web page instead of the
  file, a login that is needed, an expired link, a file that is gone, not a zip, a server error,
  a full disk, a folder that can't be written, a server that can't be reached.
- "All N files verified" on the done screen.
- The helper reports its version, protocol and features; the extension offers an update when the
  helper is too old, and keeps working with it meanwhile.
- Light and dark themes: follows Windows, or choose with the sun/moon button or
  Settings > Appearance. Visible keyboard focus, keyboard use of the file list, screen reader
  labels.
- A **Cancel** button on the ready screen.
- The Cost Analysis follows the files ticked in the File List (files to write, to download, a
  normal download, free space).
- Before asking Chrome for a site, the login card says where the cookies go: only to the helper on
  this PC, and from there only to that site.
- Release workflow for GitHub Releases (installer, store zip, `SHA256SUMS.txt`) with an optional
  code-signing step.
- Open-source repository: GPL-3.0-or-later licence, contributing guide, security policy, issue
  templates, privacy policy, CI and a release workflow.

### Changed
- New look: the LinkUnzip logo everywhere (extension, helper, installer), a dark header with
  LINKUNZIP, Cost Analysis and the File List in one panel, the main buttons always in view, a
  status bar, and the zinc colour palette.
- No "read and change all your data on all websites" warning at install: public links need no
  site permission, and LinkUnzip asks for a site only when a download needs your login there
  (or once for every site, if you turn that on in Settings).
- "Downloaded" now includes the zip's index, also shown on its own.

## 0.2.0 - 2026-10-04

### Changed
- Renamed from "zipstream" to **LinkUnzip**: program `linkunzip.exe`, helper registration
  `com.linkunzip.host`, installer `linkunzip-setup.exe` installing to
  `%LOCALAPPDATA%\Programs\LinkUnzip`, extension "LinkUnzip" with the menu entry
  *Extract with LinkUnzip*.
- The installer removes the browser registrations of the pre-release `com.zipstream.host`.

## 0.1.0 - pre-release as "zipstream" (2026-10-02 to 2026-10-04, not published)

### Added
- Command line: `inspect` (what extracting would need, compared with download-then-extract) and
  `extract`, reading only the zip's index and the selected entries over HTTP Range requests, with
  parallel connections and `--include` filters. The zip is never written to disk.
- ZIP64, constant memory, every file checked (CRC-32 and size) and renamed from `.part` only when
  correct; network retries restart only the current file.
- Safety: refuses path tricks and duplicate entries before writing, renames names Windows can't
  store, zip-bomb and free-space guards.
- `--stream` for servers without Range support (GitHub's *Download ZIP*): one pass, one
  connection.
- Chrome extension (Manifest V3): right-click *Extract with ...*, toolbar popup with the zip links
  on the page, cost preview, progress, Stop, notifications, *Stream it anyway*,
  *Download normally*, optional *Catch .zip downloads*, use of the browser login.
- Native-messaging helper and `host install | uninstall | status`.
- Per-user Windows installer (Inno Setup) and a setup page in the extension that detects the
  helper and offers the installer.
