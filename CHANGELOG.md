# Changelog

Format based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [0.11.0] - 2026-12-23

### Added
- A guard against ransomware. Before copying, the scan looks for what
  encrypted files leave behind: extensions ransomware gives them, ransom
  notes in several folders, files renamed with an extra extension, an
  extension no program uses on most of the copy, and far more changed files
  than the job usually copies. The preview then asks for an explicit yes,
  and a scheduled run refuses to copy, so the good copy in the backup is
  not replaced by encrypted files.
- The preview compares what the copy adds with the room left on the
  destination, and asks before a copy that cannot fit; a scheduled run
  refuses it.
- Each job card forecasts when its destination will be full at the rate it
  has been filling, and warns when copies to it have become much slower
  than before (a failing disk, a cable or port at a lower speed, a network
  link gone bad).
- Verify a backup from its card: a random sample, or in Advanced mode every
  file, read back and compared byte for byte with the source. It finds
  files that went bad in the backup while keeping their size and date,
  which a copy never replaces by itself, and lists them with the files
  missing from the backup. A versioned (restic) job has restic read back
  part or all of its data. The last verdict stays on the card.
- A USB drive is known by its volume, not its letter. Plugged in under
  another letter, the copy finds it; with another drive at its letter, the
  copy refuses to write (or delete) on it, and the card offers to make that
  drive the job's new one.
- The card warns when the destination disk reports a problem (its SMART
  verdict), names the disk in Advanced mode, ejects a removable drive, and
  offers to start the copy when the drive is plugged in while the window is
  open. A job can also eject its drive by itself after a good copy.
- Copy files that are open in other programs (an Outlook .pst, a database)
  from a shadow copy of the source's drive. Needs NASMirror to run as
  administrator, as a scheduled task can ("Run with highest privileges").
- Wake a job's NAS without copying, and see on each card whether its NAS
  answers or its drive is plugged in, and the room left on it.
- The average, fastest and slowest speed of a copy, while it runs and in
  its results.
- Settings for the ring: its frame rate (the display's own by default, or
  60 or 30 a second) and its quality.

### Changed
- Screens open at once, the History screen included, and the ring is drawn
  in step with the display's refresh rate.
- The ring's bars no longer shimmer (moiré) and it uses less of the GPU.
- The faintest text is lighter, to be readable (WCAG AA contrast).
- The home screen appears whole when the window opens: nothing moves as it
  loads, and jobs with runs no longer read "No runs yet" for a moment.

### Fixed
- In a short window, or with many jobs in trouble, the home screen's overview
  left the list of jobs no room, and **Start** could not be seen. There the
  whole page scrolls now.
- Jobs or a history that could not be read were shown as if there were none.
  The window now says that they could not be read, and why.
- A long job name without spaces was cut off.
- The size on a folder's tile was hard to read on the strongest orange.
- Spacing: the checkboxes in the advanced options, the room left under the
  ransomware warning, and the empty history.
- `nasmirror --help` wraps at the width of the terminal.
- `install.ps1` checks the installer it downloads against the SHA-256
  GitHub gives for it, and stops if they differ.

### Security
- Updated the cookie library past its advisory, and the Rust libraries
  serde_json, tokio, url, rustix and zbus past theirs.

## [0.10.0] - 2026-12-18

### Added
- A home screen that says where your backups stand: one line on whether
  everything is backed up, and if not, which job needs attention and why
  (it failed, or has gone longer than usual without a run). Below it, the
  data copied this week, the runs this month and how many were clean, a
  30-day activity chart, and each job's last 14 runs beside it. Only the
  list of jobs scrolls; the overview stays in place.
- A new look. The copy is shown as a metal ring drawn in 3D: its height
  around the circle is the speed over the last minute, and a line of light
  inside is how much is copied. Drag it to turn it; double-click to put it
  back. Beside it, the percentage, what is copied out of the total, the
  time left and the speed, in large type. Without WebGL the 2D speed chart
  takes its place.
- The ring is now a crown of 144 machined bars, each the speed over its
  own slice of time, with a hairline at the average and the newest bars
  still warm. Below it, choose what it spans: the last minute, the last
  five minutes or the whole copy. Point at a bar to read it.
- Easy and Advanced modes, at the top right and remembered. Easy shows
  what a job does in plain words. Advanced adds the steps and commands,
  files per second, the breakdown by folder and size, exit codes, logs and
  the job's advanced options.
- What a job copies, broken down live by type of file (photos, video,
  documents, code…, with their extensions), by folder (a treemap you can
  open folder by folder) and by size. It fills in while the scan compares,
  shows the plan in the preview, fills up type by type and folder by folder
  during the copy, and stays in the results. The size view says when most
  files are small, which is what makes a copy over the network slow.
- The preview and the copy show each step as it happens: checking the
  paths, waking the NAS, connecting to the share (and as which user),
  comparing, copying. Each has its time and the exact paths or command
  line. While comparing, a running count of the folders checked, the folder
  it is in and what it has found so far: a long scan over the network no
  longer looks stuck.
- Each job card shows its last run: when, how it ended, files, data and
  duration.
- The results screen names the job and its paths, gives robocopy's exit
  code, lists the steps with their commands, and shows the run's log in
  place.
- The copy log starts with the exact robocopy command.
- A run that copied everything but a few files or folders ends as
  **"Finished, but some items were not copied"** (amber, exit code 7), naming
  what is missing, instead of "Backup failed" (red, exit code 1). One file
  open in another program, or one unreadable folder, no longer makes a 50 GB
  copy read as if it had not happened. Robocopy's fatal errors (exit code 16)
  still fail the run. A restic snapshot missing unreadable files ends the same
  way, and exits with 7 instead of 4.
- An advanced option to copy what folder links point to (see below).

### Changed
- A quieter interface. No more pulsing dots, entrance animations,
  sliding underlines, rows that light up in orange, arrows on buttons or
  small capitals in typewriter type for labels. Labels are plain words;
  monospace is kept for paths, file names and commands; colour is kept for
  how a run went. The ring loses its legend and its hint, and what it shows
  under the pointer fits on a small plain panel. The job list loses its
  numbers and its count, History loses its own "Back to jobs" (the header
  has Jobs), and a time left reads "5–9 min".
- The window is all of a piece: NASMirror's own icon (a folder and its
  mirror, with the orange line) instead of Tauri's, a title bar in the app's
  near-black on Windows 11, and the title just "NASMirror". The content
  runs to the same right edge as the header.
- The ring: smoothed over about 10 seconds instead of 5, so robocopy's
  bursts no longer stripe its top; it tilts no further than a three-quarter
  view (from straight above the metal had nothing to reflect and looked
  like grey plastic); and the light inside fades in and out at its ends
  instead of cutting a dark wedge with straight edges.
- Every screen restyled: near-black with one orange, the Geist typeface
  (shipped with the app, nothing loaded from the web), and lists on fine
  rules instead of rounded cards. Screens fade in, and each file type has
  its own warmer colour.
- **The installer asks who gets NASMirror**: anyone who uses the computer
  (in `Program Files`, with a shortcut for every account) or only you (in your
  user folder, as before). An administrator account gets a Windows prompt; any
  account can still install it for itself. The installer is in English and
  Spanish, following Windows. The
  README now explains installing as download and double-click, with the
  PowerShell one-liner kept for terminal users.
- The README explains, for anyone, that NASMirror is a window on tools made by
  others (robocopy, SMB, Wake-on-LAN, Task Scheduler and restic), what each one
  does, and who makes it, with credits.
- **Folder links are skipped** (robocopy `/XJD`): junctions and directory
  symbolic links are no longer followed. Followed, they looped in user
  profiles ("Application Data" inside itself) and failed the run on links
  Windows cannot open, such as a Python environment made under WSL
  (`.venv\lib64`). A copy the destination already has of a skipped link is
  kept, not deleted as an extra; it is just no longer updated. A job that
  relies on a link to bring in another folder can follow links again in its
  advanced options.

### Fixed
- Opening NASMirror while it was already open started a second copy of the
  app, which knew nothing of the job running in the first. It now brings
  the open window forward.
- The ring lay nearly flat during a real copy. Robocopy reports in bursts
  (with /MT many files finish at once), and the ring took its scale from
  the highest burst while drawing a smoothed line well below it. It now
  takes the scale from the line it draws.
- The copy screen's footer no longer leads with "Other 46%": it names the
  types of file being copied.
- **A preview could be confirmed hours later, and the copy trusted it**:
  confirming skips the second scan, and with it the check of what mirror
  mode deletes. Left on screen while another disk took the destination's
  drive letter, it deleted whatever that disk held that the source did not,
  without asking. A preview now lasts 15 minutes: past that the window
  analyses again and says why, and the engine refuses an older preview, or
  one of a different disk, and copies or deletes nothing.
- **Connecting to the NAS, and disconnecting after each job, closed files
  other programs had open on it**: a document opened from the share in Word
  or Excel lost its file, and with it any unsaved work. NASMirror now only
  drops a connection nothing is using; on a conflict with another user's
  session it says to close what is open there.
- **The check for an earlier copy only looked among the 12 largest things
  to delete.** A folder named like the source, smaller than a dozen other
  items in the destination, went unnoticed: no confirmation, and `--job`
  deleted it. It is now found wherever it ranks, and the preview's list says
  how many more items it does not name, and their size.
- The window and a scheduled `--job` could run at the same time, two
  robocopy runs on the same NAS. A job now refuses to start while another
  NASMirror is running one, and copies or deletes nothing.
- While copying, every file read as "Deleted" (and the job as "Deleting what
  is not in the source…", even in add-only mode) when the source was typed
  with forward slashes (`D:/Photos`); deletions from a destination named like
  the source (`D:\Photos backup`) read as copies. The copy now says which
  each one is.
- Robocopy's exit code 4 was explained as harmless attribute differences
  with "the data itself was copied correctly". It means a name that is a
  file on one side and a folder on the other, and that file is not in the
  copy; the result now says so.
- A job that hit an internal error left the window on its progress screen,
  and every later Start was refused as "a job is already running" until
  NASMirror was restarted.
- A mistyped argument (`--dryrun`) exited with code 2, which means
  "Cancelled"; it now exits with 6.
- The result of a failed restic backup had no "View log" button, though its
  log is where restic says why.
- The steps said "Waking the destination" and "Connecting to the
  destination" when the NAS was the source.
- The history list wrote "1 files" and counts without thousands separators.
- **Mirror mode deleted an earlier copy without a clear warning.** A job
  pointed at the root of a share (`\\nas\copy`), while its earlier copy lived
  in `\\nas\copy\Photos`, deleted that copy and everything else on the share,
  and the preview only gave a count. Now:
  - the preview lists what would be deleted, folder by folder, with sizes;
  - when the destination has a folder named like the source, it says so and
    offers to use that folder as the destination, in one click;
  - deleting from a drive or share root, 1,000 or more items, or 1 GB or
    more needs a box ticked before the copy (the button reads "Delete N and
    copy");
  - an unattended run (`--job`) refuses such deletions, says why and copies
    nothing;
  - the job form warns when mirror mode points at a drive or share root.
- A copy that was only deleting sat at 0% for minutes with a flat chart:
  deletions are now counted on the bar, in a "Deleted" tile and as the latest
  item, and the chart shows files copied or deleted per second next to the
  data rate.
- Closing the window during a copy stopped it without a word; it now asks,
  and a confirmed close cancels the job properly first.
- Closing NASMirror, ending its task or a crash during a scan or a copy left
  robocopy (or restic) running on its own, unseen: still copying, or
  deleting in mirror mode, and competing with the next run for the NAS. They
  now end with NASMirror.
- Cancel pressed while a scan was still starting did nothing.
- The network password prompt has a Cancel button, besides Escape.
- The job form rejects paths that are not full paths, and a network user
  name on a job with no network path, before saving instead of at the next
  run.
- Network paths written as `//nas/share` or with spaces around them now get
  the job's credentials and Wake-on-LAN, like `\\nas\share`; paths are
  trimmed before validating.
- A `profiles.json` that cannot be read (held open by another program, no
  permission) is reported as an error instead of being overwritten with just
  the job being saved. A corrupt file is set aside with a timestamp.
- Restic exit code 3 (snapshot created, some files unreadable) is reported
  as "Finished with warnings" instead of "Backup failed"; retention is
  skipped for that run.
- The robocopy preview counted files that exist only in the destination as
  files to copy, so the mirror-mode deletion warning never showed and an
  add-only job with extra files in the destination never reported "no
  changes". They now count as deletions in mirror mode, are ignored in
  add-only mode, and no longer inflate the progress bar.
- The exclusion fields swallowed the space between entries, so only one
  folder or file pattern could be typed. Entries with spaces go in quotes.
- Number fields outside what robocopy and the job file accept (negative,
  decimals, more than 128 threads) are kept in range instead of failing the
  save or the copy.
- A job that failed at once (e.g. a missing source) could leave the window
  on an endless progress view instead of its result.
- Enter in the network password field starts the job; Escape closes the
  password prompt.
- Wake-on-LAN with no host set now waits for the NAS when it is the
  **source** (e.g. a NAS backed up to a USB drive), not only when it is the
  destination; before, the job only waited a fixed few seconds and could
  start before the NAS was up.
- A restic retention run (`forget --prune`) that fails is reported as
  "Finished with warnings" with the reason, instead of only in the log.
- The job form no longer saves Wake-on-LAN without a valid MAC address, or
  network credentials without a user name (every run would fail), and keeps
  a custom Wake-on-LAN timeout when the MAC or host is edited.
- The copy mode (mirror / add only) is hidden for restic jobs, which ignore
  it, instead of showing a misleading "Mirror" badge.
- **Delete** (job or history entry) and **Stop** never asked for
  confirmation: the dialog plugin replaces `window.confirm` with a function
  that always reads as "yes". They now ask in a native dialog, and anything
  but an explicit OK keeps the job, entry or copy. Lint (`no-alert`) keeps
  `alert` and `confirm` from coming back.
- One unreadable folder anywhere in the source (robocopy exit code 8 while
  scanning) aborted the whole job before copying anything. The rest is now
  copied; the preview warns, and the result names what could not be read.
  The preview also warns when robocopy reports a destination it cannot
  reach, instead of promising to copy every file there.
- A failed copy only said "Backup failed": the result and the history now
  carry robocopy's own explanation (e.g. the file in use and by what), in
  any Windows language, naming first the file robocopy gave up on rather
  than one it recovered from on retry. A failed scan says why instead of
  "exited with code 16".
- The progress counted a file that failed as copied, and a retried one once
  per attempt; files now count once robocopy has moved on from them.
- A new empty folder, when it was the only change, ended as "no changes"
  and was never created. The preview counts new folders too.
- A path that is not a full path (`\nas\share`, one backslash short, or a
  relative `backup`) was accepted and resolved against the current drive or
  the app's folder. It is now rejected before anything runs.
- Confirming the preview scanned the whole tree a second time; the copy now
  reuses what the preview found and starts at once.
- A cancelled copy was recorded as 0 files and 0 B; it now shows the files
  copied before stopping, without the folder count and exit code it cannot
  know.
- In mirror mode the result listed the deleted extras as "Files only in the
  destination"; it now says they were deleted.
- The time left showed nonsense (hundreds of hours) while robocopy worked
  through small files, since it went by bytes alone; it now follows files
  and bytes together, and waits for 10 s of data.
- The job form kept spaces around the paths and did not say why it could
  not be saved; it now names what is missing next to Save, and the job list
  shows the destination on its own line.

## [0.9.0] - 2026-09-24

First public release of NASMirror, a **Tauri 2 + React + Rust** desktop app.

### Added
- Several named sync jobs (profiles), stored in `%APPDATA%\NASMirror`.
  `profiles.json` is written atomically; a corrupt file is set aside as
  `profiles.json.corrupt` instead of being overwritten.
- A copy engine chosen per job: **robocopy** (direct copy) or **restic**
  (encrypted, deduplicated versions, with `forget --prune` retention).
- A real preview before copying (robocopy `/L`) that warns about deletions in
  mirror mode. The scan shows its phase (Wake-on-LAN, connection, scan) and
  can be cancelled.
- Path validation: the source and destination may not be the same, nor one
  inside the other. Local paths are normalised and canonicalised before the
  check.
- Live progress: 10 s / 60 s average speed, ETA as a range, and a speed chart
  interpolated to the monitor's refresh rate.
- SMB mounting through `WNetAddConnection2W` (non-interactive, 20 s timeout).
  Mapped network drives are never disconnected; common network errors are
  explained in plain language.
- Wake-on-LAN, waiting until the NAS answers on port 445.
- Robocopy output is decoded as UTF-8 with a fallback to the system OEM code
  page, so copies work on non-English Windows and accented paths display
  correctly.
- Unattended mode: `nasmirror.exe --job "<name>" [--dry-run]` with a real exit
  code, for Task Scheduler. Jobs that need a password exit with code 5.
- Run history: every real run leaves a record next to its log (a run rejected
  before copying, e.g. because the source is missing, too), and the History
  screen lists them (date, job, result, files, data and duration) with
  the full log one click away.
- A system notification when a copy ends, only if the window is not in the
  foreground.
- Unit tests for the engine (cargo test) and the frontend (vitest), CI on
  GitHub Actions (lint, build, both test suites, clippy) and a release
  workflow that builds MSI/NSIS installers.
- `install.ps1`: one-line install for the current user, adding
  `nasmirror.exe` to the PATH.
