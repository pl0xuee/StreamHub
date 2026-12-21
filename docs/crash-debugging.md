# Debugging renderer crashes

How to turn a crash on a user's machine into something that can be read. Written for the
`DedicatedWorker` SIGSEGV crashes (SEGV_ACCERR, faulting PC in no loaded module) seen on
Arch/Hyprland with v0.9.0, but the steps apply to any crash.

Everything below is local. StreamHub never uploads crash reports.

## 1. What the app now records

From the build that includes `src/crashlog.js` onwards:

| What | Where |
|---|---|
| Minidumps (every process) | `~/.config/streamhub/Crashpad/pending/*.dmp` |
| Crash log (one JSON line per crash) | `~/.config/streamhub/logs/crashes.log` |
| Worker log (opt-in, see below) | `~/.config/streamhub/logs/workers.log` |

The folder name is lowercase, from a run from source and from the AppImage alike. The first line
written each launch (`"event":"started"`) prints the exact minidump folder.

Each `render-process-gone` entry has the reason and exit code, the page URL, which service and pane
it was, and the Electron/Chrome versions. About five seconds later a `minidumps` entry names the
`.dmp` file(s) the crash produced. With worker logging on, the crash entry also lists the workers
that were running, and the iframe each one belonged to.

## 2. Turn on worker logging and wait for a crash

Quit StreamHub fully first (tray menu → Quit; closing the window is not enough with "Keep running in
tray" on). Only one copy runs at a time: a second launch just brings the running window forward and
ignores the flags it was given. A fresh `"event":"started"` line with
`"workerLog":true` at the end of `crashes.log` is how to tell it took; for the step-5 flags, the
`pgrep` check at the end of step 5. A `"flags-ignored"` line instead means a copy was already
running and kept going without them.

```sh
~/Applications/StreamHub.AppImage --streamhub-log-workers
```

(Use the AppImage's real path. `STREAMHUB_LOG_WORKERS=1` works too.) This attaches the DevTools
protocol to every page to watch for workers. It adds nothing to the pages and does not pause
workers, but it is still a change, so it is off by default.

After the next crash:

```sh
cd ~/.config/streamhub/logs
tail -n 5 crashes.log
grep -B2 -A2 '"render-process-gone"' crashes.log | tail -n 20
```

## 3. Symbolize a minidump

StreamHub uses castLabs' Widevine build of Electron, so the symbols have to come from castLabs,
not from electron/electron. The module IDs won't match otherwise.

```sh
mkdir -p ~/streamhub-symbols && cd ~/streamhub-symbols

# Symbols for exactly this build (~136 MB). Change the version if `crashes.log` says otherwise.
curl -LO 'https://github.com/castlabs/electron-releases/releases/download/v45.5.0%2Bwvcus/electron-v45.5.0%2Bwvcus-linux-x64-symbols.zip'
unzip -q electron-v45.5.0+wvcus-linux-x64-symbols.zip -d sym

# A stack walker: Mozilla's rust-minidump (prebuilt; or `cargo install minidump-stackwalk`).
curl -LO https://github.com/rust-minidump/rust-minidump/releases/download/v0.28.1/minidump-stackwalk-x86_64-unknown-linux-gnu.tar.xz
curl -LO https://github.com/rust-minidump/rust-minidump/releases/download/v0.28.1/minidump-stackwalk-x86_64-unknown-linux-gnu.tar.xz.sha256
sha256sum -c minidump-stackwalk-x86_64-unknown-linux-gnu.tar.xz.sha256
tar xJf minidump-stackwalk-x86_64-unknown-linux-gnu.tar.xz
WALK=$(find . -name minidump-stackwalk -type f | head -1)

# The newest dump:
DMP=$(ls -t ~/.config/streamhub/Crashpad/pending/*.dmp | head -1)
"$WALK" --symbols-path sym/breakpad_symbols "$DMP" > stack.txt
less stack.txt
```

In `stack.txt`, the parts to send back are:

- the `Crash reason` and `Crash address` lines;
- the crashing thread's stack, top 30 frames;
- the `page_host` annotation, which names the site the renderer was showing.

The frames below the JIT frame are the useful ones. A V8 JIT frame has no symbol of its own, but
the frames under it (`v8::internal::Execution::Call`, `wasm::…`, `Builtins_…`) say whether it was
JavaScript, WebAssembly, or a builtin.

## 4. Read the existing core dumps (no new build needed)

Truncated cores still carry the signal details, which separate the two likely kinds of fault:

```sh
coredumpctl list --since=-7d | grep -i streamhub
coredumpctl debug <PID>        # opens gdb on that core
```

Inside gdb:

```gdb
p/x $_siginfo._sifields._sigfault.si_addr
p $_siginfo.si_code
p/x $pc
info registers
```

- **`si_addr` equals `$pc`:** the thread jumped to memory that was not executable at that moment.
  That points at a corrupted code pointer, or at a race on a JIT page's permissions.
- **`si_addr` differs from `$pc`:** code that was itself executable read or wrote a protected page.
  That points at a guard region: either a WebAssembly bounds trap that V8's trap handler failed to
  catch, or a V8-sandbox guard region reached through a corrupted pointer.

To stop future cores being truncated:

```sh
sudo mkdir -p /etc/systemd/coredump.conf.d
printf '[Coredump]\nProcessSizeMax=8G\nExternalSizeMax=8G\n' | sudo tee /etc/systemd/coredump.conf.d/streamhub.conf
```

## 5. Experiments: one at a time, for a day each

As in step 2, quit StreamHub fully (tray menu → Quit) before each launch below, or the running copy
comes forward without the new flag and the day's data is for the wrong configuration. Confirm with
the `pgrep` check below every time.

Each line is a whole launch command. Run StreamHub the way it usually crashes (same services, same
kind of use), note the start time, and check `crashes.log` afterwards. Three crashes in ~24 h means
a quiet 24–48 h is a weak signal, not proof. Run each for at least two days if you can.

```sh
A=~/Applications/StreamHub.AppImage

# a) No JIT at all (JS interpreted, WebAssembly disabled entirely).
#    Sites that need WebAssembly (Twitch's player, for one) will not play in this mode.
"$A" --streamhub-log-workers --js-flags=--jitless

# b) If (a) stops the crashes, narrow down which tier: optimizing compilers off, baseline kept.
"$A" --streamhub-log-workers --js-flags=--max-opt=1

# c) WebAssembly with the baseline compiler only (no TurboFan for wasm).
"$A" --streamhub-log-workers --js-flags=--liftoff-only

# d) WebAssembly bounds checks done in code rather than by catching SIGSEGV.
#    Directly tests the "uncaught wasm trap" reading of SEGV_ACCERR.
"$A" --streamhub-log-workers --disable-features=WebAssemblyTrapHandler
```

GPU video decoding (the VA-API features on the command line) is a setting, not a flag: turn
**Settings → Decode video on the graphics card** off, restart StreamHub, and run as usual. Turn it
back on afterwards. GPU decoding runs in the GPU process, which stayed up through every crash, so
this is the weakest lead. It is cheap to rule out, though.

To confirm a flag actually reached the renderers, run this while StreamHub is open:

```sh
pgrep -af 'type=renderer' | grep -o -- '--js-flags=[^ ]*\|--disable-features=[^ ]*' | sort -u
```

## 6. What to send back

- `~/.config/streamhub/logs/crashes.log` and `workers.log`
- `stack.txt` from step 3, for at least one crash
- the four gdb values from step 4, for one existing core
- which experiment from step 5 was running, and from when to when

A note on what is in those two logs. `crashes.log` and `workers.log` record the address of each
page and worker, but without its query string or fragment: a `?…` marks where one was, so sign-in
codes, tokens and account ids in an address are not written down. Pages the app itself shows (the
`file:` ones, such as the offline page) keep only their file name. The paths themselves are kept —
`https://www.netflix.com/watch/81234567` says which title was open — so read both files through
before posting them anywhere public, and send them privately if you would rather not.
