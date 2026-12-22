# Rewind speed test: results (22 Dec 2026)

**Verdict: GO.** A point every 5 seconds works. Typical freeze 0.3 s, worst 0.84 s (limit: about 1 s).

Setup: virtax 0.1.18, single node, Ubuntu in VirtualBox (nested). One machine, 1 CPU, 256 MB,
writing 4 KB to a file about 100 times a second. The app was asked for an answer about every 5 ms from
outside; "freeze" is the longest time without one. With no points being taken that is already about 0.1 s.

| Measure | Result |
| - | - |
| Freeze, 4 points by hand | 0.84, 0.25, 0.32, 0.33 s |
| Freeze, every 5 s for 3 min (36 points) | median 0.29 s, worst 0.56 s |
| Longest pause in file writing (same 36) | median 0.32 s, worst 0.57 s |
| Pool space counted per point | 268 MB (the machine's full memory size) |
| Pool space counted, 36 points | 9.7 GB |
| Real growth of the pool file, 36 points | 1.3 GB, about 36 MB per point |
| New machine from an old point, until it answers | 0.95, 0.86, 0.90 s (points 1, 21, 40 of 40) |

Laptop during the test: at least 5.8 GB memory free, load at most about 3 on 4 CPUs, no strain.
10 and 30 second intervals were not run, as 5 seconds passed.

## Watch out for
- By the pool's own count, the 64 GB pool holds about 250 points of this machine: about 21 minutes
  at one every 5 s. Rewind must delete or thin out old points.
- After clean-up the pool's free space returned to its starting value, but the pool file on the
  laptop's disk had not shrunk (2.2 GB, was 0.6 GB before the 3-minute run).
- Only a 256 MB machine with light writing was tested. Bigger or busier ones may be slower and larger.

## Files
`speedtest.py` (script: setup, manual, loop, restore, clean), `app.c` / `app` (test program),
`raw.jsonl` (every measurement), `state.json` (ids of what the script made; empty after clean).

