# LinkUnzip privacy policy

Effective 14 December 2026. Applies to the LinkUnzip browser extension (Chrome, Edge, Brave and other
Chromium browsers) and the optional LinkUnzip helper program for Windows (`linkunzip.exe`). Since
version 1.1.0 the extension works on its own; the helper is only used if you install it.

**In short:** LinkUnzip has no accounts, no analytics and no ads. It does not collect, sell or share
any data about you. It connects only to the server of the link you chose, and the files you extract
stay on your PC. The only things that can reach the project are an answer you choose to send from
the page that opens when you remove the extension, and a bug report you choose to send (see *Problem
reports* below).

## What happens when you extract a zip

1. You choose a link (right-click *Extract with LinkUnzip*, the toolbar popup, or a caught `.zip`
   download).
2. LinkUnzip, inside your browser, connects to the server in that link and downloads only the parts
   of the zip it needs: the index first, then the files you ticked. It can only read sites you
   allowed: Chrome asks the first time you use a link on a new site, unless you allowed every site
   at once. If the server redirects the download to another address (download mirrors and CDNs
   often do), the browser follows it, as for any download.
3. Each file is checked and saved on your PC: into your Downloads folder through Chrome's own
   downloads, or into a folder you chose. The zip itself is never saved.

The requests go out from your browser with its usual headers, so the server sees them like a
download from your browser, made by the LinkUnzip extension. Nothing goes to the LinkUnzip project
or anyone else.

**Preview** works the same way: only that one file is downloaded and shown in a LinkUnzip tab on
your PC. Videos, audio and PDFs are passed from the server to that tab by the extension's own
background page as they arrive, so even a big one is never held whole. LinkUnzip keeps nothing from
it after you close the tab.

Servers that can only send a file from start to end are read the same way, in one pass from the
first byte.

**With the optional helper:** only when you turn on *Extract with the Windows helper* in Settings,
the extension passes the link of a zip you start, with the files you ticked, to the helper on your
own PC through the browser's native messaging. Nothing else goes to it: no cookies and no page
address (links that need your login are extracted in the browser). The helper connects to that
server, follows redirects as a browser would, and writes the extracted files into
`Downloads\<zip name>` on your PC. In extension versions before 1.1.0 (and for one-pass reads up
to version 1.1.1), the extension also passed the address of the page where you found the link and
your browser's name and version (the same `Referer` and `User-Agent` your browser sends for a
normal download).

## Your browser login (cookies)

Some downloads only work when you are logged in to the site. For those, LinkUnzip can use your
login for that one site, **only if you allowed it**:

- LinkUnzip asks the first time a download needs your login on a site (for example *Use my login
  on example.com*) and remembers your answer for that site.
- In Settings you can instead allow *Use my login on every site*. It is off unless you turn it on.
- With that permission, your browser sends its own cookies for that site with LinkUnzip's requests
  to it, as it does when you click a download link. LinkUnzip itself does not read them. If the
  download is redirected to another site, the browser sends that site only its own cookies, if it
  has any, following its usual rules.
- LinkUnzip never reads your cookies itself and has no permission to. (Versions 1.1.1 and before
  could ask for Chrome's cookies permission for the optional helper's one-pass mode; that mode now
  runs in the browser, so the permission is gone.)
- Cookies are never stored by LinkUnzip, never written to disk by it, and never sent anywhere else.

Without that permission, LinkUnzip's requests carry no cookies at all.

## Passwords of protected zips

When a zip is password-protected, LinkUnzip asks for its password and uses it on your PC to decrypt
the files. It keeps the password in memory only while it works on that zip, never writes it to
storage or disk, and never sends it anywhere.

## What is stored, and where

- **Settings** (where files go, number of connections, login options, *Catch archive downloads*
  and its size limit, *Extract with the Windows helper*, light or dark theme): in the browser's
  extension storage on your PC.
- **The sites where you allowed your login**, and **a count of finished extractions** (for a
  one-time question asking for a store rating): in the same storage.
- **The folder you chose**, if any: the browser keeps a reference to it in the extension's storage,
  and Chrome decides when to ask you again for permission to write there.
- **The state of current jobs** (link, page address, folder, progress, file names, what you ticked)
  so the popup can show it, and **of open previews** (the link and where the file sits in the zip):
  in the browser's session storage, cleared when the browser closes. Never a zip's password.
- **Extracted files**: in your Downloads folder or the folder you chose. They are yours; LinkUnzip
  never uploads them. While a file is being handed to Chrome's downloads, the browser holds it
  briefly (in memory, or in its own temporary storage for large files) until it is saved.
- **Chrome's download list**: LinkUnzip removes its own entries as soon as each file is saved.
  Files Chrome holds back (such as `.dll` files) stay in the list until you keep or remove them.
- **Zip indexes** (from version 1.1.1): the list of files inside the last few zips you opened, with
  their links, so opening one again doesn't download its index again. In the browser's extension
  storage on your PC (IndexedDB): at most 12, each for at most a week. *Settings > Forget them*
  removes them at once.
- **Resume information**: in a folder you chose, LinkUnzip (like the helper for its own jobs) keeps
  a small progress file (`.linkunzip-resume.jsonl`) in that folder while a job is unfinished: the
  zip's size and version, then the name, size and checksum of each finished file. It is deleted
  when the job finishes. For Downloads, LinkUnzip remembers which files of a zip it saved, in the
  extension's storage on your PC (IndexedDB), until that extraction finishes (at most 30 days).
- **Recent zips** (from version 1.4.0): the link, name, size and destination folder of the last
  20 zips you opened, shown on the popup's start screen. In the browser's extension storage on your
  PC. *Clear* on that list removes it; *Settings > Remember recent zips* turns it off.
- **Recent folders** (from version 1.4.0): references to the last 5 folders you picked, so the popup
  can offer them again. In the extension's storage on your PC, like the folder you chose.
- LinkUnzip and the helper keep no logs. Apart from the zip indexes and the recent zips above, they
  keep no history of what you opened.

## Share links and commands

*Copy share link* (from version 1.4.0) makes a link to `https://linkunzip.app/open` that carries
the zip's address and your ticks after the `#`. That part of a link is never sent to a server:
the page reads it in the browser and hands it to LinkUnzip on that computer. LinkUnzip only
accepts such messages from `https://linkunzip.app`, and only to show the zip with those ticks; it
never starts an extraction from a link. *Copy as command* puts a command on your clipboard; it
contains the zip's address and your ticks, never a password or your browser login. Nothing is
sent anywhere until you paste the link or the command yourself.

## Other things the extension can see

- **Archive links on the current page**: when you open the toolbar popup, the extension looks at
  the page you are on for links to archives (`.zip`, `.7z`, `.rar`, `.tar`, `.tar.gz`, `.gz`,
  `.iso` and their parts) and lists them in the popup. Nothing is kept or
  sent.
- **Downloads**: LinkUnzip saves extracted files through Chrome's downloads. While it does, it hides
  Chrome's download bubble (so it doesn't pop up once per file) and shows it again when the job
  ends. If you turn on *Catch archive downloads* (off by default), the extension notices when the
  browser starts downloading an archive (a `.zip`, `.7z`, `.rar`, `.tar`, `.tar.gz`, `.gz` or
  `.iso`, larger than the size you set), pauses that download and offers it to LinkUnzip instead.
  Once LinkUnzip has extracted the files it cancels the paused download; you can also let Chrome
  continue it. Your other downloads are ignored.
- **Image grid previews** (from version 1.4.0, off by default): each thumbnail downloads that one
  image from the zip's site, is shrunk in memory and shown in the preview tab. Nothing is written
  to disk (LinkUnzip's downloads also skip the browser's cache), and the previews are gone when you
  close the tab.
- **The clipboard** (from version 1.4.0): only when you click *Paste* next to the link box. The
  first click asks for Chrome's permission to read the clipboard (an optional permission, so
  LinkUnzip doesn't have it until you allow it, and you can remove it in the extension's details).
  The popup reads the text once, puts it in the box if it is a link, and keeps nothing.
- **Copy details**: after an error, this button copies the versions, your operating system's name
  and your browser's name and main version, which engine was used (the browser or the helper), the error code, HTTP status,
  the host name and the technical error text to your clipboard. Web addresses are cut down to their
  host name, so the full link is never included; for a disk error, the text can name the file or
  folder on your PC that failed. It is sent nowhere; you decide whether to paste it into a bug
  report.

## The data the store listings name

The Chrome Web Store and Edge Add-ons ask every extension which kinds of user data it handles,
even when the data never leaves the user's PC. By their definitions LinkUnzip handles three kinds,
all of them only on your PC:

- **Authentication information:** a site's cookies, only after you allowed that site (see *Your
  browser login* above). Your browser sends them only to that site. They never go to the optional
  helper.
- **Web history:** the link you chose and the address of the page it was on, kept in the job state
  on your PC, and the link with the zip's index for at most a week (see *What is stored* above).
  The link (not the page address) goes to the helper only if you turned it on in Settings.
- **Website content:** the `.zip` links on the page you are on, read when you open the toolbar
  popup so it can list them, and the files of the zip you extract or preview, which are saved or
  shown only on your PC.

Where any of it is kept is listed under *What is stored, and where* above. None of it reaches the
LinkUnzip project or anyone else, except the name of a site in a problem report if you tick that
line (see *Problem reports* below).

## Connections LinkUnzip makes

- The extension connects to the servers of the links you choose (and the addresses they redirect
  to), and only on sites you allowed. Nothing else.
- The optional helper, if you installed it, connects to those same servers for the jobs it does.
- The setup page links to the helper's installer on the project's GitHub releases page
  (<https://github.com/CincaAlex/LinkUnzip/releases>). If you download it, that happens under
  GitHub's own privacy policy.
- No analytics, no automatic crash reporting, no update checks and no remote code. Updates to the
  extension come through the browser's extension store.
- From version 1.5.0, when LinkUnzip hits a bug of its own, **Report it** opens
  <https://linkunzip.app/report> in a new tab with the report after the `#` in the address.
  Browsers never send that part to a server, so opening the page sends nothing. See *Problem
  reports* below.
- From version 1.1.1, when you remove the extension, the browser opens
  <https://linkunzip.app/uninstalled> in a new tab. The address carries the extension's version
  number (for example `?v=1.1.1`) and nothing else. The page asks why you removed LinkUnzip.
  Answering is optional: if you click *Send*, the site saves the reason you picked, the text you
  typed, that version number and the date, and nothing else (no name, no IP address, no cookies).
  To stop floods of fake answers, Cloudflare counts the answers from each IP address for one
  minute (at most 3); the address is only used for that count and is not saved. Answers are kept in the project's storage at Cloudflare, the company that serves linkunzip.app,
  are only used to decide what to fix, and are deleted after two years at the latest. Details:
  <https://linkunzip.app/privacy#feedback>.

## Problem reports

When LinkUnzip hits a bug of its own (not a server error or a wrong password), its error screen
offers **Report it**. That opens linkunzip.app/report, which shows every line of the report before
anything is sent:

- the LinkUnzip version (and the helper's, if it did the job), the error code, where in LinkUnzip's
  own code it happened, and the error's text with links and anything in quotes taken out;
- the server's answer, the job's last steps with the seconds between them, how far it got, where
  it was saving and the number of connections;
- the archive's type, its size and file count as powers of ten (for example "1 to 10 GB", never
  the exact numbers), whether it is password-protected, in parts or inside another zip.

Two more lines can be left out on that page: your browser's name and main version with your
operating system's name (ticked), and the name of the site the file came from (not ticked). A
report never holds the link, the names of files or folders, or anything about who you are.

Nothing is sent unless you click *Send* there. Then the site saves those lines, your note if you
wrote one, and the day. Nothing else is saved: no name, no IP address, no cookies, no ID. As for the
removal page, Cloudflare counts what each IP address sends for one minute (at most 3) and doesn't
save the address. Reports are kept in the project's storage at Cloudflare, are only used to find
and fix bugs, and are deleted after 90 days. The page shows a short code after sending: to have
that report deleted sooner, open an issue on GitHub with the code. Details:
<https://linkunzip.app/privacy#reports>.

## Sharing and selling

LinkUnzip does not sell, rent, share or transfer any data and does not use data for advertising or
credit decisions. The only data the project receives is an answer you choose to send from the
removal page or a problem report you choose to send, and neither is ever shared or sold.

## Removing everything

1. Remove the extension: `chrome://extensions` (or `edge://extensions`), LinkUnzip, **Remove**.
   This deletes its settings, its job state, the folders you chose, the sites where you allowed
   your login and the site permissions you granted. (To withdraw access to one site only, remove
   it under *Site access* on the extension's **Details** page: without access, LinkUnzip can't
   contact that site at all. To stop using your login everywhere, turn off *Use my login on every
   site* in Settings.)
2. If you installed the helper: Windows *Settings > Apps > Installed apps*, **LinkUnzip**,
   **Uninstall**. This deletes the program and its browser registrations. If you installed it from
   the command line with `linkunzip host install`, run `linkunzip host uninstall` instead.
3. Extracted files stay where you put them until you delete them.

## Changes

If this policy changes, the new version is published here with a new date, and the change is
visible in the project's public history. A change that would collect or share data in a new way
would be announced in the release notes first.

## Contact

Questions about this policy: open an issue at <https://github.com/CincaAlex/LinkUnzip/issues>.
Security problems: report them privately at
<https://github.com/CincaAlex/LinkUnzip/security/advisories/new>.
