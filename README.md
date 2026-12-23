<p align="center">
  <img src="docs/screenshots/hero.png" alt="NASMirror copying a folder to a USB drive: the percentage, data and time left, and a 3-D ring of bars where each bar is the copy speed over a fraction of a second" width="900">
</p>

<h1 align="center">NASMirror</h1>

<p align="center">
  <strong>Keep a copy of your folders on a NAS or an external drive, in one click.</strong><br>
  A simple window for tools that already come with Windows: see what will change
  before anything happens, copy only what changed, and get it done faster than
  dragging the folder in File Explorer.
</p>

<p align="center">
  <a href="https://github.com/abarriuso/nasmirror/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/abarriuso/nasmirror"></a>
  <a href="https://github.com/abarriuso/nasmirror/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/abarriuso/nasmirror/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="Windows 10 and 11" src="https://img.shields.io/badge/Windows-10%20%7C%2011-0078D6">
  <a href="LICENSE"><img alt="MIT licence" src="https://img.shields.io/badge/licence-MIT-green"></a>
</p>

<p align="center">
  <a href="https://github.com/abarriuso/nasmirror/releases/latest"><strong>Download for Windows</strong></a> ·
  <a href="#install">Install</a> ·
  <a href="#why-not-just-drag-the-folder-in-file-explorer">Why not File Explorer?</a> ·
  <a href="#benchmark">Benchmark</a> ·
  <a href="#usage">Usage</a>
</p>

> [!WARNING]
> **Work in progress.** NASMirror is under active development: features, the
> job format and the CLI may change between versions. Try it on non-critical
> data first, and keep an independent copy of anything you can't afford to
> lose, especially before using **mirror** mode, which deletes files from the
> destination.

## What it is

NASMirror is a free, open-source Windows app (MIT licence) for one everyday
task: keeping a copy of a folder (photos, documents, projects) on a NAS
(Synology, QNAP, TrueNAS, Unraid or any Windows network share) or on an
external drive.

### NASMirror is a window, not a new copy program

NASMirror does not copy, wake or connect anything by itself. **All the real
work is done by tools that already exist, made by other people**, most of
them built into Windows. None of them was written by NASMirror's author.

What NASMirror adds is a simple window that puts those tools together, so you
don't need to learn their commands, plus a few safety checks around them.

Think of it as a remote control: the TV does the work, and the remote just
puts the buttons you need in one place.

These are the tools it uses, and what each one does:

| What you need | Tool that does it | Who makes it | What NASMirror does with it |
|---|---|---|---|
| **Copy the files** | **Robocopy** ("Robust File Copy"), a command-line copy program | Microsoft. It comes with Windows, so there is nothing to install | Writes the robocopy command for you. Runs it once to see what would change and shows you, then runs it again to copy. Turns its text output into progress, speed and a history |
| **Wake up a NAS that is asleep** | **Wake-on-LAN**, a network standard: a special message, the *magic packet*, that tells a device to switch on | Nobody owns it. It has been around since the 1990s, and your NAS must support it and have it turned on | Sends the magic packet to the NAS and waits until it answers |
| **Open the shared folder on the NAS** (`\\nas\photos`) | **SMB**, the system Windows uses for network folders | Built into Windows. NAS devices speak it too | Signs in to the shared folder with the user and password you type, through Windows itself (the same as `net use`). The password is never saved |
| **Run a job on its own**, say every night | **Task Scheduler**, the scheduler built into Windows | Microsoft | Has a mode that runs a saved job with no window (`nasmirror.exe --job "Photos to the NAS"`), which Task Scheduler can start. NASMirror does not create the scheduled task for you yet: you set it up in Task Scheduler ([how](#unattended-mode)) |
| **Backups with old versions** (optional) | **[restic](https://restic.net/)**, a backup program that encrypts your files and keeps every past version | The restic open-source project | Runs restic for you and shows its progress. You install restic separately |

Everything in this table works without NASMirror too, if you are comfortable
typing commands. NASMirror is for people who would rather press a button and
see, before anything happens, what is going to change.

### What a job looks like

You set up a job once, say *Photos to the NAS*. From then on, every time you
press **Start**, NASMirror:

1. wakes the NAS if it is asleep (Wake-on-LAN), and connects to the shared
   folder (SMB);
2. asks robocopy to compare the folder with the copy, and shows what will be
   copied and, in mirror mode, deleted, **before touching anything**;
3. asks robocopy to copy only new and changed files, several at a time, and
   shows live progress, speed and time left;
4. tells you how it went, and keeps the log of every run.

It is for anyone who copies the same folders to a NAS or a drive every so
often and has watched File Explorer crawl through thousands of small files,
stop halfway on an error, or ask *Replace or skip?* about files that never
changed.

### Is this a backup?

Only with the **restic** engine. With **robocopy**, NASMirror *synchronises*:
the destination holds just the latest state of the source, with no history.
In mirror mode, anything deleted, corrupted or encrypted (by ransomware, say)
in the source is carried over to the destination on the next run. If you need
to go back in time, use restic, or keep a versioned backup alongside (NAS
snapshots, for instance).

## Why not just drag the folder in File Explorer?

Explorer is fine for a one-off copy of a few big files. For keeping a folder
in step with a NAS, this is what changes. The figures come from the
[benchmark](#benchmark) below.

| | File Explorer | NASMirror |
|---|---|---|
| **Thousands of small files** (documents, code) | 102 files/s | 739 files/s: **7× faster**, because it copies 16 files at a time |
| **Copying again** next week | Copies everything again (*Replace*): 55 s for the 6,000 files, even if only a few changed. Or skips every name that already exists, edited files included (*Skip*) | Copies only new and changed files: 1.7 s with 120 of the 6,000 edited, **32× faster** |
| **Files you deleted** from the PC | Stay on the copy forever | Removed from the copy too (mirror mode), after you have seen the list; large deletions need an explicit yes |
| **A file open in another program** | The copy stops at that file and waits for you: 2,500 of 6,000 files copied in the test | Retries it once, skips it, copies the other 5,999 and says so at the end |
| **The network drops halfway** | Start again, and choose between *Replace* and *Skip* | Run the job again: it copies what is missing |
| **A sleeping NAS, a share that needs a login** | Up to you | Wake-on-LAN and the network login are part of the job |
| **What was copied, and when** | No record | A history of every run, with its full log |
| **Doing it regularly** | Remember to | Saved jobs, one click; or Windows Task Scheduler with `nasmirror --job` |

## Benchmark

NASMirror's copy (robocopy with exactly the options the app uses, its preview
comparison included) against the copy engine File Explorer uses when you drag
a folder, both copying the same test folders from a PC to a NAS.

| Test | File Explorer | NASMirror | |
|---|---|---|---|
| **6,000 small files**, 1–64 KB, 89 MB in all (documents, code) | 58.6 s (58.1–59.3)<br>102 files/s | 8.1 s (8.0–8.6)<br>739 files/s | **7.2× faster** |
| **Copying them again**, nothing changed | 54.9 s (54.4–55.3)<br>*Replace* copies all 6,000 again | 1.6 s (1.6–1.7)<br>compares, copies nothing | **35× faster** |
| **Copying them again**, 120 files (2%) edited | 54.9 s, the same: all 6,000 again | 1.7 s (1.7–1.8)<br>copies the 120 | **32× faster** |

**How it was measured**

- **Setup:** Windows 11 Pro, Ryzen 7 5700X3D, NVMe SSD, gigabit Ethernet,
  a home NAS over SMB. A different NAS or network gives different absolute
  numbers; the gap between the two tools is the point.
- **Test files:** generated random data (incompressible, like photos and
  video), so neither compression nor deduplication can help either tool.
- **Runs:** 3 per tool and test. For the first copy, alternating which tool
  goes first, into an empty folder every time. The table shows the median,
  and the fastest and slowest run in brackets. Both tools read the source
  from memory (every file was read once beforehand), so the PC's disk is not
  part of the result.
- **File Explorer** is Windows' shell copy engine (`SHFileOperation`), the one
  behind Explorer's copy and paste; driving it through Explorer's scripting
  interface (`Shell.Application.CopyHere`) took the same time.
- **NASMirror** is `robocopy <source> <destination> /MIR /BYTES /NP /NC /FP
  /R:1 /W:2 /NDL /MT:16`, timed together with the preview comparison
  (`robocopy … /L`) it runs first.
- **Copying again:** the 6,000 files were copied to the NAS once, then each
  tool copied the folder over that copy: with nothing changed, and with 120
  files rewritten with new content before each run. Explorer was told to
  *Replace* every file, the only choice that brings edited files across
  (*Skip* would have left them out).
- **Big files** (photos, video) are not in the table yet. On the test NAS,
  writing fell to 3–10 MB/s after the first gigabyte or two, whichever tool
  was copying, while reading from it ran at 120 MB/s (the full gigabit), so
  those runs measured the NAS's disks, not the tools.
- **A file open in another program:** one of the 6,000 small files was held
  open, without sharing, by another process (copying to a local folder).
  Explorer's engine stopped there with a sharing violation; in the Explorer
  window you would see a dialog asking to try again, skip or cancel.
  NASMirror retried it once, two seconds later, skipped it and copied the
  rest (robocopy exit code 9: files copied, one failed).
- **A path longer than 260 characters:** both copied it (Windows 11 with long
  paths enabled), so it is not in the table.

The scripts are in [`docs/benchmark`](docs/benchmark), to repeat the test on
your own NAS.

## Screenshots

<table>
  <tr>
    <td width="50%"><img src="docs/screenshots/jobs.png" alt="The home screen: which job needs attention and why, data copied this week, runs this month, a 30-day activity chart, and the list of jobs with their recent runs"><br><b>Home</b>: where your backups stand, what needs attention, and each job's recent runs.</td>
    <td width="50%"><img src="docs/screenshots/preview.png" alt="The preview before a mirror copy: what will be copied by type of file, and the folders mirror mode will delete"><br><b>Before copying</b>: what will be copied, by type, folder or size, and what will be deleted.</td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/results.png" alt="The results panel: files copied and deleted, data, duration, robocopy's exit code in plain words, and what was copied by type"><br><b>When it ends</b>: what was done, in plain words, with the log one click away.</td>
    <td width="50%"><img src="docs/screenshots/job-form.png" alt="The job form: source, destination, direct copy or versioned snapshots, add-only or mirror"><br><b>A job</b>: source and destination, direct copy or versioned snapshots, add-only or mirror.</td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/screenshots/history.png" alt="The history: every run with its date, result, files, data, duration and destination"><br><b>History</b>: every run, how it went, and its log.</td>
    <td width="50%"></td>
  </tr>
</table>

The screenshots use made-up jobs and paths.

## Install

Like any other Windows program:

1. Open the [latest release](https://github.com/abarriuso/nasmirror/releases/latest)
   and, under **Assets**, download **`NASMirror_…_x64-setup.exe`**.
2. Open the file you downloaded. The installer is not code-signed yet, so
   Windows may say *Windows protected your PC*: choose **More info → Run
   anyway**.
3. If your Windows account is an administrator, Windows asks whether to let
   the installer make changes to your device: choose **Yes**.
4. Choose who gets NASMirror:
   - **Anyone who uses this computer**: installed in `Program Files`, with a
     shortcut for every account on the PC. Only an administrator account can
     choose this;
   - **Only for me**: installed in your own user folder, for your account only.
     Any account can choose this, administrator or not.
5. Press **Install**, then **Finish**. NASMirror is in the Start menu, and on
   the desktop if you leave *Create desktop shortcut* ticked.

The installer speaks English and Spanish, following the language of Windows.

To update, download and open the setup of the new version: it replaces the
old one and keeps your jobs and history. To uninstall: **Settings → Apps →
Installed apps → NASMirror → Uninstall**. Your jobs and logs stay in
`%APPDATA%\NASMirror`, in case you install it again; delete that folder to
remove them too.

> [!NOTE]
> Versions up to 0.9.0 always installed **only for you**. If you had one and
> now choose **anyone who uses this computer**, uninstall the old version
> first, or the PC ends up with two copies.

**Other ways to install**

- **`.msi`** (in the same release): for IT departments deploying it to many
  PCs. It always installs for everyone.
- **PowerShell**, for people at home in a terminal. It downloads the latest
  setup, installs it and adds `nasmirror.exe` to your PATH, for the
  [unattended mode](#unattended-mode):

  ```powershell
  irm https://raw.githubusercontent.com/abarriuso/nasmirror/main/install.ps1 | iex
  ```

### Requirements

- Windows 10 or 11 (with WebView2, which ships with Windows 11).
- For restic: `winget install restic.restic`.
- For network destinations: a user with access to the share.

## Usage

1. Open **NASMirror**.
2. Press **+ New job** and set the source, the destination, the copy method
   (direct copy or versioned) and the mode (add only or mirror). Save it.
3. Press **Start** on the job card. If the job logs in to the network, type
   the password (it is never stored) and press **Preview**.
4. Check what will be copied and deleted, and press **Copy now** (in mirror
   mode, **Delete N and copy**).
5. When it ends, the results panel shows the summary and links to the log.
   Every run is also in **History**.

### Unattended mode

The same executable runs a saved job with no window (by name or id), which is
what Windows Task Scheduler needs:

```
nasmirror.exe --job "Photos to the NAS"
nasmirror.exe --job "Photos to the NAS" --dry-run   # scan only: copies and deletes nothing
```

Every real run shows up in the **History** screen with its result, including
one that fails before copying (an unplugged drive, a NAS that does not wake
up). Exit codes 3 and 5 below are refusals, not runs, and are not recorded.
To run a job every night at 02:00 as your user (jobs live in your
`%APPDATA%`, so the task has to run as you):

```powershell
$action  = New-ScheduledTaskAction -Execute "$env:LOCALAPPDATA\NASMirror\nasmirror.exe" `
           -Argument '--job "Photos to the NAS"'
$trigger = New-ScheduledTaskTrigger -Daily -At 2am
Register-ScheduledTask -TaskName 'NASMirror - Photos to the NAS' -Action $action -Trigger $trigger
```

That path is for an install **only for me**. If you installed it for anyone
who uses the computer, or with the `.msi`, the program is in
`$env:ProgramFiles\NASMirror`.

Task Scheduler waits for the job and shows its exit code as the task's
**Last Run Result**. A terminal does not: the installed build is a windowed
app, so PowerShell returns at once and prints nothing. To wait for the result
by hand:

```powershell
(Start-Process nasmirror.exe -ArgumentList '--job "Photos to the NAS"' -Wait -PassThru).ExitCode
```

| Code | Meaning                                                             |
|------|---------------------------------------------------------------------|
| 0    | Copy succeeded, or nothing to do                                    |
| 1    | The copy failed, it could not connect, the saved jobs could not be read, a mirror run refused deletions that need a yes in the window, or another NASMirror (the window or another task) was already running a job (in the last two, nothing was copied or deleted) |
| 2    | Cancelled                                                           |
| 3    | Job not found                                                       |
| 4    | Finished with warnings (robocopy: a name that is a file on one side and a folder on the other, not copied; restic: old versions could not be cleaned up) |
| 5    | The job needs a password (network or restic) and cannot run headless |
| 6    | The arguments were not understood (a typo such as `--dryrun`, or `--job` with no name) |
| 7    | Finished, but some files or folders could not be copied or read (open in another program, no permission, a link Windows cannot open); everything else was copied. The history entry names them |

## Features

- **Several named jobs** — create, edit and delete sync jobs. Each one
  remembers its source, destination, engine, mode, network credentials and
  advanced options.
- **Preview** (robocopy) — before copying, the app works out what needs doing
  and shows a summary (files to copy, new folders, data, deletions in mirror
  mode). While it compares, it shows the folders checked so far, the one it is
  in and what it has found; confirming the preview starts the copy without
  comparing again. Restic jobs go straight to the snapshot.
- **Every step in view** — checking the paths, waking the NAS, connecting to
  the share (and as whom), comparing, copying: each with its time and the
  exact command line it runs.
- **Home screen** — says in one line whether everything is backed up, and if
  not, which job needs attention and why (failed, or not run for longer than
  usual). Data copied this week, runs this month and how many were clean, a
  30-day activity chart, and each job's last 14 runs at a glance. Only the
  list of jobs scrolls; the overview stays put.
- **Live progress** — percentage, transferred/total, speed and time left, and
  a 3-D ring of 144 bars, each one the copy speed over a slice of time: the
  last minute, the last five, or the whole run. Hover a bar to read it.
- **What is in the copy** (robocopy) — the files to copy grouped by type
  (photos, video, documents, code, archives...), by folder or by size: in the
  preview, filling in live while it copies, and in the results.
- **Mirror and add-only modes** — mirror leaves the destination identical to
  the source (deleting whatever is left over); add-only only adds and updates,
  never deletes. Point a mirror at a folder of its own (`\\nas\copy\Photos`),
  never at the root of a drive or share. The preview lists what a mirror
  would delete, folder by folder. Deleting from a root, deleting 1,000 items
  or 1 GB or more, or deleting a folder named like the source needs an
  explicit yes, and an unattended run refuses it.
- **Ransomware guard** (robocopy) — if what is about to be copied looks
  encrypted (known extensions, ransom notes, files renamed in bulk, far more
  changes than usual), the preview asks for an explicit yes and an unattended
  run refuses. It is a warning, not a protection: only versioned copies
  (restic) let you go back.
- **Verify a backup** — reads the copy back and compares it byte for byte with
  the source, a sample or all of it, to find files that went bad.
- **Knows your drive** — a USB drive is recognised by its volume, whatever
  letter it gets, and another drive at that letter is never written to. The
  card shows whether the drive or NAS is there, the room left, when it will
  be full and its health, and can eject it.
- **Files in use** (optional) — copies files open in other programs from a
  Windows shadow copy. Needs NASMirror to run as administrator.
- **Wake-on-LAN** — if the NAS is off, it wakes it over the network first.
- **SMB credentials** — connects to network shares with a user name and
  password. The password is never written to disk.
- **Advanced options** — threads (`/MT`), unbuffered I/O (`/J`), retries, time
  tolerance (`/FFT`), folder and file exclusions.
- **Restic retention** — set how many daily, weekly and monthly versions to
  keep.
- **History** — every run is recorded with its date, result, files, data and
  duration; the full log of each run is one click away.
- **Finished notifications** — a system notification when a job ends and the
  window is not in the foreground.
- **Unattended mode (CLI)** — `nasmirror --job "name"` runs a saved job with no
  window and returns the real exit code, meant for Windows Task Scheduler.
  Jobs that need a password (SMB credentials or restic) cannot run headless
  yet.

## How it works

The window is a React app inside Tauri's WebView2; everything that touches the
disk, the network or another process runs in Rust. The same engine serves the
window and the unattended CLI.

```mermaid
flowchart LR
  subgraph win["Window (WebView2)"]
    UI["React 19 + TypeScript<br/>jobs · form · live view · history"]
  end
  subgraph core["Rust backend (Tauri 2)"]
    CMD["commands.rs<br/>start_job · cancel_job · profiles · history"]
    ENG["engine::run_job"]
    PROF[("profiles.json<br/>%APPDATA%/NASMirror")]
    HIST[("logs + history")]
  end
  CLI["nasmirror.exe --job name<br/>Task Scheduler, no window"] --> ENG
  UI -->|invoke| CMD
  CMD --> ENG
  ENG -->|events: phase · progress · scan · finished| UI
  CMD --> PROF
  ENG --> HIST
  ENG --> WOL["Wake-on-LAN<br/>magic packet"]
  ENG --> NET["net use<br/>password kept in memory only"]
  ENG --> RC["robocopy.exe"]
  ENG --> RS["restic.exe"]
  RC & RS --> DEST[("NAS share or drive")]
```

What a job goes through, phase by phase:

```mermaid
flowchart TD
  S([Start job]) --> W{"Wake-on-LAN set?"}
  W -->|yes| WA["Waking target<br/>magic packet, wait for the host to answer"]
  W -->|no| C
  WA --> C{"Network share?"}
  C -->|yes| CO["Connecting<br/>net use with the password typed in"]
  C -->|no| E
  CO --> E{"Engine"}
  E -->|robocopy| SC["Scanning: robocopy /L<br/>preview of copies and deletions"]
  SC --> OK{"Copy now?<br/>the CLI does not ask"}
  OK -->|yes| CP["Copying: robocopy /MIR or add-only<br/>live speed, files and ETA"]
  E -->|restic| RB["Copying: restic backup --json<br/>then forget --prune (retention)"]
  CP & RB --> F["Finished: history entry and log<br/>notification if the window is in the background"]
```

### Built with

| Layer      | Technology                                     |
|------------|------------------------------------------------|
| Framework  | [Tauri 2](https://tauri.app/) (Rust + WebView)  |
| Frontend   | React 19 + TypeScript + Vite                    |
| Backend    | Rust (tokio, clap, windows-rs, chrono)          |
| Engines    | Robocopy (ships with Windows) / Restic          |

### Layout

| Path                         | What lives there                                  |
|------------------------------|---------------------------------------------------|
| `app/src/`                   | React frontend (components, API, types)           |
| `app/src-tauri/src/`         | Rust backend (commands, engine, profiles, history) |
| `app/src-tauri/src/engine/`  | Copy engines (robocopy, restic, netuse, wol)      |
| `docs/`                      | Screenshots and the benchmark scripts             |
| `%APPDATA%/NASMirror/`       | Jobs (`profiles.json`) and logs (`logs/`)         |

## Development

You need [Node.js](https://nodejs.org/) 22 (or 20.19+) and
[Rust](https://rustup.rs/) stable (with the
[Tauri prerequisites for Windows](https://tauri.app/start/prerequisites/)).

```bash
cd app
npm install
npm run tauri dev     # window with hot reload
npm run lint          # oxlint
npm test              # frontend tests (vitest)
npm run test:rust     # engine tests (cargo test)
npm run test:lighthouse  # performance and accessibility of the window (needs Chrome or Edge)
npm run tauri build   # MSI + NSIS installers in src-tauri/target/release/bundle
```

### Publishing a version

1. Bump the version in `app/package.json`, `app/src-tauri/Cargo.toml` and
   `app/src-tauri/tauri.conf.json`, and write the changes down in
   `CHANGELOG.md`.
2. `git tag vX.Y.Z && git push origin vX.Y.Z`
3. The **Release** workflow builds the installers and creates a draft release
   on GitHub; review it and publish it.

## Security

- The network password and the restic repository password are **never stored**
  on disk. They are asked for on every run and live only in memory while the
  job runs.

## Roadmap

- Passwords from environment variables in the CLI, so restic and
  authenticated SMB jobs can run from Task Scheduler.
- Built-in scheduling instead of setting up Task Scheduler by hand.
- Restoring from restic snapshots inside the app (today: `restic restore`).
- Log rotation / a cap on the logs folder.
- Export and import of jobs.
- Auto-update from GitHub Releases.

## Credits

NASMirror only puts a window on other people's work:

- **Robocopy**, **SMB** and **Task Scheduler** are part of Microsoft Windows.
- **Wake-on-LAN** is an open network standard.
- **[restic](https://restic.net/)** is made by the restic project and its
  contributors (BSD 2-Clause licence).
- The window is built with **[Tauri](https://tauri.app/)**,
  **[React](https://react.dev/)** and **[Rust](https://www.rust-lang.org/)**.

NASMirror is an independent project. It is not made, endorsed or supported
by Microsoft or by the restic project. Windows and Robocopy are Microsoft
trademarks.

## Licence

NASMirror's own code is released under the MIT licence. See the `LICENSE`
file. The tools it uses keep their own licences.
