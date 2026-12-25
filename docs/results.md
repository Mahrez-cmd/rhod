# Rhod, the results

Everything that was measured, how, and what went wrong on the way. The short table is in [the README](../README.md#results).

- [On Virtax 0.1.20](#on-virtax-0120)
- [On Virtax 0.1.21](#on-virtax-0121)
- [Far more than 63 saves](#far-more-than-63-saves)
- [Compared with a reboot](#compared-with-a-reboot)
- [The bug in Redis](#the-bug-in-redis)
- [The bug in Dragonfly](#the-bug-in-dragonfly)
- [An unchanged app](#an-unchanged-app)
- [Blame put to the test](#blame-put-to-the-test)
- [Answers against the real app](#answers-against-the-real-app)
- [Replays against the real machine](#replays-against-the-real-machine)
- [Two machines at one moment](#two-machines-at-one-moment)
- [Which fix works](#which-fix-works)
- [What if](#what-if)
- [Storage](#storage)
- [What the memory is for](#what-the-memory-is-for)
- [In VirtualBox](#in-virtualbox)

## How it was measured

Measured on 24 December 2026 on one node, a laptop with an Intel Core i7-8565U (1.8 GHz, 4 cores) and 16 GB of
memory, on mains power unless it says otherwise. It runs Ubuntu 26.04 with Linux 7.0, and Virtax 0.1.19 directly on it. tinybank had
[the helper](usage.md#the-helper).

Every live test with a number of rounds below ran 50 times or more unless it says otherwise, in batches of 10, each batch with a new tinybank: `bench/repeat.sh TEST`. Every answer of every check is in
[bench/results/rounds.jsonl](../bench/results/rounds.jsonl), the failed ones too, and `bench/repeat.sh report` counts them. 50 of 50 means that the
true rate is most likely above 93% (95% Wilson interval), not that it is 100%.

Fifty runs of `bench/times.ts`, each a hunt of its own: a new recording, with the bug at a random request.
Each sends 460 transfers in 23 s to a 1 GB tinybank, saves it every 5 s, opens two copies, and then runs bisect
and blame:

| 1 GB machine | Median | Worst | Measured |
| - | - | - | - |
| App frozen during a save | 0.03 s | 0.08 s | 900 saves, in all 150 runs of this kind |
| Longest wait for an answer between saves | 0.01 s | 0.03 s | 750 gaps, in the same runs |
| Save ready | 0.20 s | 0.72 s | 300 saves |
| Storage counted per save | 291 MB | 291 MB | 50 runs |
| Copy open | 0.31 s | 0.42 s | 100 copies |
| Copy open and answering | 0.37 s | 0.45 s | 100 copies |
| Bisect over 6 saves, 4 or 5 checks, and the two it found asked once more, side by side | 4.5 s | 4.8 s | the last 20 runs |
| Blame, and its answer tried on six new copies, four at once | 4.3 s | 4.5 s | the last 20 runs |

With one copy at a time, as with `--ways 1`, the first 50 of these runs took 5.3 s to bisect and 8.0 s for blame. Eighty runs from before,
when neither asked again, took 2.7 s and 0.8 s, and opened a copy in 0.23 s. They are in the file too. So are ten that still looked for an older
wording of blame's answer and could not tell whether it was right; those are not counted.

**Bisect and blame named the right request in 70 of 70,** and in 80 of 80 before. "Frozen" is the longest time without an answer around
a save, asking again 10 ms after each answer. The raw times are in [bench/results/times.jsonl](../bench/results/times.jsonl), and
`bench/times.ts report 2026-12-24T20:30` prints such a table of the runs since then, and with `2026-12-24T22:10` that of the last 20.

At a save every 5 s, that is 209 GB for an hour of saves of this machine if none were removed, by the pool's own
count. `--keep 60`, the default, holds up to 5 minutes in about 17 GB; see [Limits](../README.md#limits) for what happens then.

Other measurements on the same setup, all with the 1 GB machine, from before bisect asked twice, which adds about 2 s, and before blame tried its answer again, about 3.5 s:

| | |
| - | - |
| Bisect over 60 saves, 10 runs | 8 checks, 5.5 s median, 5.6 s slowest |
| The same with `--ways 4`, 10 runs | 11 checks in 3 rounds, 2.9 s median, 2.9 s slowest |
| Bisect over 37 saves, 3 runs | 7 or 8 checks, 4 to 5 s |
| `./demo.sh`, 3 runs in a row | the right request every time, 189 to 191 s each |

The 60-save runs took turns, and all 20 found the right pair of saves. The raw times are in
[bench/results/bisect.jsonl](../bench/results/bisect.jsonl), and `bench/bisect.sh` repeats the measurement.

On battery it was slower: one run of `bench/times.ts`, not counted above, took 0.49 s to open a copy and 3.8 s
to bisect. These come from one run of `npm run test:live` just before, most likely on battery too:

| | |
| - | - |
| Bisect over 9 saves | 5 checks, 5 s; with `--ways 4`, 6 checks, 2 s |
| Save on an error | asked for 0.2 s after the bad transfer was sent, with `/verify` asked 5 times a second |
| Blame, 5 rounds with the bug at a random seq, before it tried its answer again | right 5 times of 5; 1 to 2 s to replay up to 128 requests |
| 2 minutes of recording under load | 24 saves, 1,604 health checks, none failed, slowest 0.09 s |

## On Virtax 0.1.20

All other results here, but for the next section, are from Virtax 0.1.19 on my laptop. This is one run on a computer that GitHub lends for free, new each time, with 4 processors and 16 GB: [the workflow](../.github/workflows/live.yml)
installed Virtax 0.1.20 on it with a pool of 64 GiB, of which Virtax keeps 32 back, and did what [Try it](../README.md#try-it) says. Nothing in it is simulated.
[The run](https://github.com/Mahrez-cmd/rhod/actions/runs/51696506869), of commit `6551cac`, and what it printed, with the seconds since each command began:

| | |
| - | - |
| `./setup.sh` | [Ready](live/setup.txt) |
| `./hunt.sh` | [named the request and reproduced the failure](live/hunt.txt), in 77 s |
| Requests that Rhod did not see | [NOT PROVEN](live/not-proven.txt), and none named |
| A check that sees the failure only half of the time | [INCONCLUSIVE](live/unreliable-check.txt), and none named |
| True replays between every two saves, compared with the real machine | the same in 30 of 30; with one request left out, noticed in 30 of 30 |
| `./demo.sh 600`, with the helper 0.2.0 in the machine | [the planted request](live/demo.txt), in 54 s |
| Copies cut off from the original, each other and the internet; two machines saved at one moment | all checks held |
| Left on the cluster afterwards | [no machine, disk, network or point](live/left.txt) |

It is one round of each, so it shows that Rhod works there, not how often. The workflow runs again at every change of `main`: [all runs](https://github.com/Mahrez-cmd/rhod/actions/workflows/live.yml).

## On Virtax 0.1.21

The same workflow on 25 December 2026, with a fresh Virtax 0.1.21 and nothing else changed: [the run](https://github.com/Mahrez-cmd/rhod/actions/runs/51786176580), of commit `2978d29`. Every check held, again in one round of each.
`./hunt.sh` took 71 s and `./demo.sh 600` 54 s, both named the right request, and 30 of 30 replays ended as the real machine did. Upgrading a cluster that is already there, with the raise of its rules, was not tried.

## Far more than 63 saves

Virtax 0.1.19 takes no more than 63 saves of a running machine, so there the recorder starts over after 60. On 0.1.21 it goes on. `test/live/long.sh` records the 1 GB
tinybank there, 20 transfers and one save a second, on one of GitHub's computers with a pool of 64 GiB, of which Virtax keeps half back. Two rounds on 25 December 2026,
[the first](https://github.com/Mahrez-cmd/rhod/actions/runs/51800541317) and [the second](https://github.com/Mahrez-cmd/rhod/actions/runs/51801797147), with the same outcome:

| | Every save kept | The newest 10 kept, and an early error |
| - | - | - |
| Saves until the recorder stopped, since storage ran low | 115 | 206 |
| Room left above Virtax's reserve a few seconds later | 1.8 GiB | 1.9 GiB |
| The app after that | went on | went on |
| Saves lost to starting over | none | none, and the save of the error was still there |
| Blame named the planted transfer | yes, sent after save 71 | yes |

A save was ready in 0.13 s to 0.17 s after the 60th, median of each recording, and in 0.56 s at the slowest; the slowest of the first 60 took 1.5 s. Copies of saves 3, 30, 62, 88 and 115,
five of each in each round, held exactly the transfers sent until then, 50 of 50. They answered after 0.50 s to 0.62 s in the first round and 0.62 s to 0.77 s in the second, median of
each save, and save 115 was as quick as save 3.

Starting over did not make a recording longer. In the second run a recorder that did as on 0.1.19 stopped after 211 saves, one that went on after 213, both with
`--keep 10` and one round each. The first had thrown away its history three times. Not tested: 0.1.20, a cluster that is upgraded while it is recorded, and saves over hours.

## Compared with a reboot

What one would do without Rhod is reboot and look, and then send the whole log again from the first request on, with a check after each.
Ten rounds of three lengths, each with a new tinybank, 100 transfers a second, a save every 2 s, and the bug in the last tenth
(`bench/reboot.ts 10`):

| Transfers in the log | Bug still there after a reboot | Reboot and replay all, median | Rhod, bisect and blame, median |
| - | - | - | - |
| 400 | 0 of 10 | 2.0 s | 4.0 s |
| 1,600 | 0 of 10 | 3.2 s | 5.3 s |
| 6,400 | 0 of 10 | 8.2 s | 6.5 s |

A reboot takes the bug away, and the evidence with it. Replaying the whole log found the right request in 30 of 30, and so did Rhod.
These are from before bisect and blame tried their answers again on new copies, which now adds about 5 s. So **for all three of these logs of tinybank the plain way is faster
today**, though it does not test its answer. Its time grows with the log, and Rhod's mostly with the seconds between two saves and
a little with the number of saves. The plain way also needs every request since the machine
started, and an app that begins the same way each time. Rhod needs only the requests since the last healthy save. The raw times are in
[bench/results/reboot.jsonl](../bench/results/reboot.jsonl).

**On the bug in Dragonfly**, with today's Rhod and its tests on new copies included, it is the other way round. Five rounds of two lengths, each with a new
Dragonfly, the clients of `hunt.sh` and the bug in the last tenth, all on mains power (`bench/reboot.ts dragonfly 5`). Here the plain way comes in two kinds:
a check after every request, and halving the log, with a reboot for every try and one check at its end:

| Requests in the log, median | Bug still there after a reboot | Reboot, a check after each, median | Reboot and halve, median | `rhod blame`, median |
| - | - | - | - | - |
| 1,008 | 0 of 5 | 29.3 s | 13.6 s | 8.1 s |
| 3,680 | 0 of 5 | 107.0 s | 20.9 s | 9.8 s |

All three named the right request in 10 of 10. So a careful halving finds it too, in about twice the time. It does not try its answer again, as Rhod does,
and it too needs the whole log. The reboots start from copies of a save, which is quicker than a real one. The check takes a few requests of its own here, so one after every request is slow; that of
tinybank is a single request. `--verify`, which finds what else the bug needs, is not in these times. The raw times are in
[bench/results/reboot-dragonfly.jsonl](../bench/results/reboot-dragonfly.jsonl).

## The bug in Redis

Sixty rounds of `test/live/redis.sh`, each with a new machine of 512 MB and the worker falling behind at a random moment:

| | |
| - | - |
| `rhod blame` | named the read after which the count is wrong, 60 of 60 |
| Replay with no fix | broken at that same command, 60 of 60 |
| `restart` | broken there too, 54 of 60; see below |
| `file=`, the `redis-server` of 7.2.9 in place of 7.2.8 | holds, 60 of 60 |

It names the read, where the count goes wrong, and not the trim just before it, which made that possible. `rhod fix` took the new release from
Redis's own image, so this is the upgrade, tried on a copy of the machine that needs it.

In six rounds the restart seemed to help. Redis does not write its count of reads to disk, so a restart clears it, and the next read sets
it again. In those six, and in no other, the save fell in the 0.3 s in which the worker had stopped reading, so nothing set it before the bad read. That
hides the bug until the worker falls behind again; it does not fix it.

## The bug in Dragonfly

Fifty rounds of `test/live/dragonfly.sh`, each with a new machine of 512 MB and the worker stopping at a random moment:
**`rhod blame` named the trim after which the count is wrong in 50 of 50.** The same commands leave Redis 7.2.9 and 8.12.2 and Valkey 9.2.2 right; that was
tried once each, outside a machine. Other trims just like it did no harm, so `rhod blame` suggests no request to keep out, only a corrected program,
and there is none yet.

In five rounds the test itself failed another check: it expected 5 or 6 jobs too many at the end, and there were 7, when a regular trim
had taken the turn of the worker's last read. It now allows for that.

## An unchanged app

Sixty rounds of `test/live/plain.sh`: the official release of Dragonfly 2.2.1 with nothing in front of it, asked over its own HTTP interface through
`rhod record --proxy`. Five clients send requests at the same time, about 70 a second, without a number in them, and one of them causes
[its bug](usage.md#a-bug-nobody-had-reported-in-dragonfly) at a random moment:

| | |
| - | - |
| `rhod blame` named the trim after which the count is wrong | 60 of 60 |
| A save has exactly the visits recorded up to it, counted with `INCR` | 180 of 180 saves |
| Replaying what lies between two saves leads to exactly the visits of the later one | 50 of 50; the first ten rounds did not test this |

The first 30 rounds ran on battery, the others on mains power.

## Blame put to the test

A hundred rounds of `test/live/verified.sh`, on Dragonfly as it is, each with a new machine, `--ways 4`, on mains power:

| | |
| - | - |
| It named the right trim, which failed 5 of 5 times with it and 0 of 5 without | 100 of 100 |
| It found what else the failure needs, 1 to 11 earlier requests, all of them new jobs, each needed in 3 of 3 | 100 of 100 |
| With a check that misses the failure half of the time, by chance, it called nothing reproducible | 100 of 100 |
| With that check, it named no request at all. The last 50 rounds, since blame tries its answer again | 50 of 50 |
| Copies started, and time, for the first two rows, in the last 50 rounds | median 189 and 54 s, at most 267 and 73 s |

How many jobs it needs depends on how many already waited in the save: the trim leaves ten, so it takes an eleventh. Most rounds found ten or eleven.

## Answers against the real app

Fifty rounds of `test/live/answers.sh`, on Dragonfly as it is, with five ordinary clients at once, on mains power:

| | |
| - | - |
| Answers of three copies between every two saves, the same as the real ones, but for ids | 47,212 of 47,212 |
| With one counting request left out by chance, though never the last one, some answer was another | 450 of 450 |
| `rhod blame` named the right request, with no wrong warning | 50 of 50 |

Clients that sent as fast as they could, about 2,000 requests a second, gave no wrong warning either: one recording with eight of them adding to one counter, and one with five
that each add their letter to one text, 21,464 requests together. These two are not in the raw results.

## Replays against the real machine

Fifty rounds of `test/live/matched.sh` on Dragonfly as it is, each with three recordings, a save every second:

| | |
| - | - |
| Ordinary clients, about 70 requests a second: replays that ended in just what the next save holds, between every two saves that follow each other | 1,353 of 1,353 |
| Five clients that race to add to the same value, about 170 requests a second: true replays, but between the two saves where one request was sent past the recorder | 50 of 50 rounds |
| blame named the right request, after 3 of 3 true replays | 50 of 50 rounds |
| Requests sent past the recorder all the time: `NOT PROVEN`, and none named | 50 of 50 rounds |

Does the comparison notice a missing request? `bench/leave-out.ts` left out every request of one recording in its turn, 852 of them. It noticed all 725 that add something, jobs and
visits and the group. Of the 127 reads and trims it noticed 14. After each of the others came one more of the same kind, which made up for it, so that the end was the same. So a match says that the replay
came to the same end, not that nothing on the way was different. In the 50 rounds the test left out one by chance, reads and trims too, and expected all to be noticed; that check failed in 26 of them. It now
leaves out only what adds something. The raw results are in [leave-out.jsonl](../bench/results/leave-out.jsonl) and [rounds.jsonl](../bench/results/rounds.jsonl).

A race between clients could have made replays differ, as Rhod only knows the order in which requests came to it. With this Dragonfly, which runs on one thread here, it did not; an app
with more threads may well do so, and then the answer is `NOT PROVEN`.

## Two machines at one moment

Fifty runs of the hunt on `splitbank`, each with new machines of 512 MB and the bug at a random request
(`test/live/group.sh`):

| | Median | Worst | Measured |
| - | - | - | - |
| From asking for the first capture until the last was made | 15 ms | 31 ms | 307 saves |
| Machines held, before they waited for the points to be ready; see below | 0.11 s | 0.23 s | 307 saves |
| Save ready | 0.19 s | 0.63 s | 307 saves |

**Blame named the right request in 50 of 50.** Both machines stand still
between the captures, so the 15 ms do not make their points disagree. The raw times are in
[bench/results/group.jsonl](../bench/results/group.jsonl).

Do the two agree in a save that is taken while they are busy? `bench/together.ts` sends them transfers as fast as they answer, 561 to 747 a second,
saves them in four ways in turns, opens a copy of every save, and compares the app's balances with the database's:

| How both are saved | They agree in the copy |
| - | - |
| Both held until both are captured | 110 of 110 |
| Two captures at once, nothing held | 110 of 110 |
| One capture right after the other | 60 of 60 |
| The second capture once the first save is ready, 0.10 to 0.32 s later | 0 of 50 |

That test could not tell a right way from a wrong one: two captures that follow at once agree without any hold. `bench/cut.ts` can. One machine
sends the other numbers, each as soon as the one before is answered, about 3,000 a second. In a copy of the save the receiver must have no number that the
sender has not sent, and the sender no answer to one that the receiver has not got. One of the four ways is wrong on purpose, to show that the test notices:

| Both saved | Worker | One moment | Farthest apart | Held, median |
| - | - | - | - | - |
| held until both saves are ready (`rhod record`) | quiet | 50 of 50 | 1 | 242 ms |
| held until both saves are ready (`rhod record`) | busy | 50 of 50 | 1 | 1003 ms |
| held until both captures are answered (before) | quiet | 50 of 50 | 1 | 148 ms |
| held until both captures are answered (before) | busy | 50 of 50 | 1 | 398 ms |
| first one resumed before the second is captured (wrong on purpose) | quiet | 0 of 50 | 142 | 210 ms |
| first one resumed before the second is captured (wrong on purpose) | busy | 0 of 50 | 101 | 572 ms |
| nothing held, one after the other | quiet | 0 of 50 | 391 | - |
| nothing held, one after the other | busy | 0 of 50 | 288 | - |

"Busy" is with every processor thread of the laptop at work. This is what is tested: two machines, one connection, on one worker.

Until 24 December Rhod let the machines go on as soon as Virtax had answered both captures. That held up here too, but it was wrong. An answered capture is
only asked for, and Virtax lets a machine run before it takes a capture that is still waiting, if it finds both at once. With another capture of the same machine just
before, 10 of 15 saves had something in them from after the hold, and none of 15 when Rhod waits until the points are ready, as it does now. That costs about 0.1 s more
standing still. The raw results are in [cut.jsonl](../bench/results/cut.jsonl), [together.jsonl](../bench/results/together.jsonl) and
[feasibility](../bench/results/feasibility).

`test/live/kill.sh` kills the recorder with SIGKILL while both machines are paused. Both ran again within 6 s in 10 of 10.

## Which fix works

A hundred rounds of `test/live/fix.sh`, each a new recording of tinybank with the bug at a random request, and five copies:

| | `/verify` after the replay |
| - | - |
| No fix | broken at the planted request, 100 of 100 |
| `restart` | broken, 100 of 100 |
| `run=rm -f /data/ledger.json`, which has nothing to do with it | broken, 100 of 100 |
| `block={"from":4,"amount":137}` | holds, 100 of 100 |
| `file=`, the server without the bug | holds, 100 of 100; one transfer refused in 6 of them |
| What `rhod blame` suggested, in the last 50 rounds | holds, 50 of 50 |

The suggestion was `{"from":4,"amount":137}`, exactly the bug, in 26 of the 50. In 19 it was `{"amount":137}`, and in 5 `{"from":4,"to":2}`: these would
also keep out transfers that are fine, only none such was in the log. So look at a suggestion before you use it.

The new server also reads its ledger when it starts, so that the restart loses nothing. At the end of the test `rhod apply` puts it on tinybank itself:
unconfirmed it changed nothing, and confirmed the bad transfer did no harm any more.

## What if

Fifty rounds of `test/live/whatif.sh`, each with new recordings:

| | tinybank | tinybank on two machines |
| - | - | - |
| No fault, or a freeze for 3 s | healthy | healthy |
| No network for 3 s | healthy | healthy, but broken in 5 of 50 rounds: see below |
| Crash and restart | healthy, see below | broken, whichever of the two crashes |
| Full disk | healthy, but 27 of 40 requests refused | healthy |

**The rounds found a bug that nobody had planted.** When the app loses its network just after the database has applied a transfer and before the
answer is back, it gives that transfer up after 0.8 s of trying. The database has it, the app does not, and the two never agree again. It depends on the
moment, so a single round hardly shows it. I caused the same in a test without machines, and left it in: it is a fair example of what `rhod whatif` is for.

They also found one in Rhod. An earlier 50 rounds had 4 in which a full disk had no effect. `rhod whatif` began with the requests of the 2 seconds before the
save, which the copy already had and ignored, and when the save was late enough these were all it sent: no fault in such a round met any work. It now
starts with the save. Those rounds are in the raw results too.

One run on the pair, nine copies one after the other, took 28 s. The pair breaks because the machine that crashed starts with new
accounts and the other one still has the old. tinybank alone loses its accounts in the same way, but its `/verify` only adds them up, and
new ones add up too. A fault that the health check does not see is not found.

## Storage

Three runs of `bench/storage.sh`: 30 saves of the 1 GB tinybank under load, one a second, of which the last 5
are kept. All three gave the same numbers:

| | Pool used |
| - | - |
| Each of the first 5 saves | about 0.3 GB |
| Each later save, while the oldest is removed | 0.2 GB |
| After 30 saves, 5 of them kept | 6.6 GB |
| After removing those 5 too | 4.3 GB |

So removing a save gives back only part of what it took. The rest comes back when the machine is removed;
restarting it is not enough.

Virtax keeps [a reserve](https://docs.virtax.dev/setup/monitoring.md) of the pool for new disks and saves: half of it for a pool of 64 GB. When no more than that
is free, the writes of machines wait. It happened to me twice, when tests made too many saves. The first time tinybank and a copy stood
still, and could not be stopped, not even with `--force`, since stopping waited for room as well. Since then the recorder
counts the reserve and stops before.
`scripts/remove-app.sh`, or the
next `./demo.sh`, makes room again.

The second time was during `bench/cut.ts`, for 10 of its 400 saves, two of them in each of the two quiet rows that were right in 50 of 50. In Virtax 0.1.12 to 0.1.20 an older write
[could land on a newer one](https://github.com/boxd-sh/virtax/issues/2024) in such a moment. The numbers of that test are only in memory and never on a disk, so it cannot have changed them.

The raw numbers are in [bench/results/storage.jsonl](../bench/results/storage.jsonl).

## What the memory is for

Fifty recordings, each with the bug at a random request, searched twice: with the memory of the saves, and from
their disks alone.

| Copies started from | Newest save, after the bug | Bisect |
| - | - | - |
| memory and disks | broken, 50 of 50 | found the stretch with the bad request, 50 of 50 |
| disks alone (`--disk-only`) | healthy, 50 of 50 | nothing to find, 50 of 50 |

tinybank keeps its accounts in memory. Started from its disks it begins with new ones, so the wrong total is
gone and so is the way to it. The disk is not without a trace: `/data/ledger.json` holds the wrong balances. But
tinybank does not read that file when it starts, so its health check cannot see them. An app that loads all its state from disk
would show the bug either way. `test/live/disk.sh 10` repeats this in about 3 minutes.

## In VirtualBox

Measured on 22 and 23 December with Virtax 0.1.18 on the same laptop, inside a VirtualBox machine with 4 CPUs,
9.2 GB of memory and an 80 GB disk, so with nested virtualization, and without the helper. More than one thing
changed since, so the difference is not down to VirtualBox alone.

Five runs of `bench/times.ts`:

| 1 GB machine | Median | Worst | Measured |
| - | - | - | - |
| App frozen during a save | 0.61 s | 1.27 s | 30 saves |
| Longest wait for an answer between saves | 0.07 s | 0.39 s | 25 gaps |
| Save ready | 0.42 s | 0.96 s | 30 saves |
| Storage counted per save | 291 MB | 291 MB | 5 runs |
| Copy open | 2.26 s | 2.92 s | 10 copies |
| Copy open and answering | 2.58 s | 3.17 s | 10 copies |
| Bisect over 6 saves, 4 checks | 12.7 s | 13.1 s | 5 runs |
| Blame, 50 to 140 requests replayed | 4.4 s | 5.0 s | 5 runs |

The raw times are in [bench/results/times-virtualbox.jsonl](../bench/results/times-virtualbox.jsonl).

Earlier measurements, most from before copies had a network of their own:

| | |
| - | - |
| Pause per save, 256 MB machine | 0.29 s median, 0.56 s worst of 36 |
| Copy from a save, 256 MB machine | under 1 s until it answers |
| Copy from a save, 1 GB machine | running in 0.5 to 0.7 s, first answer after about 3 to 4 s |
| Bisect over 9 saves, 1 GB machine | 5 checks, 24 s |
| `./demo.sh`, 3 runs in a row | the right request every time, 265 to 271 s each |
| Bisect over 37 saves, 1 GB machine | 7 checks, 34 to 40 s |
| Bisect over 60 saves, 1 GB machine, 10 runs | 8 checks, 35.5 s median, 43.2 s slowest |
| The same with `--ways 4`, 10 runs | 12 checks in 4 rounds, 42.5 s median, 80.5 s slowest |
| Save on an error, 1 GB machine | asked for 0.2 s after the bad transfer was sent, with `/verify` asked 5 times a second |
| Blame, 5 rounds with the bug at a random seq | right 5 times of 5; 7 s to replay up to 89 requests |
| 2 minutes of recording under load, 1 GB machine | 24 saves, 1,282 health checks, none failed, slowest 1.5 s |

The 60-save runs took turns, and all 20 found the right pair of saves. `--ways 4` was slower in every turn,
with room for only 3 copies at once. The laptop sped up partway, for a reason I did not find: `--ways 4`
took 79 to 81 s in the first four turns and 41 to 43 s in the other six, against 39 to 43 s and 29 to 39 s
for one copy at a time. The raw times are in
[bench/results/bisect-virtualbox.jsonl](../bench/results/bisect-virtualbox.jsonl).

After a restart of the laptop's virtual machine everything was faster: one search of 9 saves took 9 s, and
10 s with `--ways 4`, which then had room for 4 copies. The 60-save runs were not repeated there.

Details of the 256 MB measurements are in [bench/points/RESULTS.md](../bench/points/RESULTS.md).

While a machine is being saved, `vx machine tunnel` refuses new connections. Open connections and the
normal network are only delayed.
