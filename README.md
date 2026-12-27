# Rhod

**A dashcam for virtual machines.** Rhod saves a running [Virtax](https://docs.virtax.dev) machine every few seconds, memory and disk together.
When something turns out to be wrong, it goes back, finds the moment it broke, and names the request that did it. It does this on copies, while the real machine runs on.

[**Watch the video**](https://youtu.be/1sXhOJmk_zo) · [**Try it**](#try-it) · [**See it run on GitHub**](https://github.com/Mahrez-cmd/rhod/actions/workflows/live.yml) · [Real bugs](#real-bugs) · [How it works](#how-it-works) · [Results](#results) · [Limits](#limits) · [Manual](docs/usage.md)

![The page of Rhod: the search narrowing down to two saves, the request that triggers the failure among the others, and the tests on copies that show it](docs/timeline.png)

## Why

A small bank has 10 accounts with 10,000 in all. Transfers only move money around, so the total must never change. One night it is 10,137.

Nothing crashed. Every request was answered with 200. Thousands of transfers have gone in since. Which one did it?

The logs do not say, because nothing looked like an error. A reboot does not help either: the accounts are in memory, so it takes the bug away, and the evidence with it.

Rhod was recording, so it can go back and look:

    Seq 277 triggers the failure, sent at 2026-12-23 00:49:33.076:
      {"seq":277,"from":4,"to":2,"amount":137}
    After it, /verify answered 500 {"ok":false,"total":10137,"expected":10000}

The bank kept running all the while, and a copy from just before the bug is one command away. This bank is the demo, tinybank, and its bug is planted.
The [real bugs](#real-bugs) below are not.

## How it works

                requests
                   |
                   v
            +--------------+   a save every 5 s: memory and disk
            |   tinybank   |------------------------------------------.
            |  (original)  |                                          |
            +--------------+                                          v
                   |            time -->   o   o   o   o   o   o   o   o   o
                   |                       1   2   3   4   5   6   7   8   9
         every request, with               |       |   |   |           |
         its number and time              ok      ok  ok  BAD         BAD   <- bisect: a copy of
                   |                                   |   |                   each save it checks
                   v                                   |   |
             request log ------ those from 4 to 5 -----+---'
                                       |
                                       v
                          a copy of save 4, cut off from
                          everything: replay one at a time   -->  "Seq 277 triggers the failure"

1. **Record.** `rhod record` saves the machine on a timer, as a Virtax point: a snapshot with its memory. The app stands still for about 0.03 s per save.
   The requests are written down with their time, by Rhod's proxy or by the app's own log.
2. **Find the moment.** `rhod bisect` starts copies of a few saves, asks each whether it is healthy, and halves its way to the two saves between which it broke.
3. **Find the request.** `rhod blame` replays the requests between those two on a copy of the healthy save, one at a time, with a check after each.
4. **Test the answer.** It replays again on six new copies, three with that request and three without it. Only when it breaks every time with it and never without does Rhod name it.
   Otherwise it says `INCONCLUSIVE`, and names none. `--verify` goes on to find which earlier requests the failure needs.
5. **Try a fix.** `rhod fix` tries your fixes on copies. The real machine is only changed by `rhod apply`, once you have typed its name.

A copy cannot reach the real machine, other copies or the internet, so a replay cannot send anything real.

With the same saves, `rhod open` gives you a live copy from any of them, and `rhod whatif` shows what a crash, a freeze, a lost network or a full disk would have done.
Several machines can be [saved at one moment](docs/usage.md#several-machines), for a bug that only shows between them.

## Real bugs

**In Dragonfly: [dragonflydb/dragonfly#9022](https://github.com/dragonflydb/dragonfly/issues/9022).** Dragonfly 2.2.1, the newest release when I filed this, goes on counting jobs
as waiting after they were trimmed. I found no earlier report of it. I came across it with random commands, while looking for a bug to try Rhod on. Then Rhod recorded the official release through it,
unchanged, and named the command after which the count is wrong:

    Seq 109 triggers the failure, sent at 2026-12-24 09:49:27.467:
      {"seq":109,"command":["XTRIM","jobs","MAXLEN","10"]}
    After it, /verify answered 500 {"ok":false,"lag":16,"left":10}

It did so in 50 of 50 rounds with a small server in front of Dragonfly, and in 60 of 60 with nothing in front of it but Rhod's proxy.
On 27 December, another developer ran this report on Dragonfly 2.2.1 and [confirmed both cases](https://github.com/dragonflydb/dragonfly/issues/9022). [More about the bug](docs/dragonfly-lag.md).

**In Redis 7.2.8, a known one: [redis/redis#13957](https://github.com/redis/redis/issues/13957).** Rhod named the command in 60 of 60 rounds, and showed on a copy that Redis 7.2.9 repairs it.
[More about it](docs/usage.md#a-real-bug-in-redis).

**In Virtax itself, three, which I found while building Rhod:** [#1983](https://github.com/boxd-sh/virtax/issues/1983), [#1984](https://github.com/boxd-sh/virtax/issues/1984) and
[#1985](https://github.com/boxd-sh/virtax/issues/1985), all in how `vx machine call` passes messages to a program inside a machine. Virtax changed all three on its main branch the day I filed them,
and released that in [0.1.20](https://github.com/boxd-sh/virtax/releases/tag/v0.1.20). [More about them](docs/upstream-issues.md).

## Try it

**No cluster at hand?** GitHub [runs all of this](https://github.com/Mahrez-cmd/rhod/actions/workflows/live.yml) at every change of `main`, on a computer that has never seen Rhod, with a fresh Virtax 0.1.21.
Here is [what it printed on 0.1.20](docs/results.md#on-virtax-0120), and [how it went on 0.1.21](docs/results.md#on-virtax-0121).

**With a cluster,** on the server that runs your Virtax machines, since they cannot be reached from another computer:

    git clone https://github.com/Mahrez-cmd/rhod && cd rhod
    export VIRTAX_API=192.168.1.20                    # where your Virtax cluster's API answers
    export VIRTAX_API_KEY=$(cat /path/to/api-key)     # not needed when it is in ~/virtax-one/.virtax-state
    ./setup.sh                                        # says what is missing, or Ready
    ./hunt.sh                                         # the bug in Dragonfly, from start to end, in 1 to 3 minutes

`hunt.sh` starts Dragonfly in a new machine, sends it ordinary requests from five clients, and lets Rhod find the one that makes it count wrong. Then it
[checks its replay against the real machine](docs/usage.md#did-the-replay-do-what-really-happened), [puts the answer to the test](docs/usage.md#is-it-really-that-request), and removes the machine.
From [the run on GitHub](docs/live/hunt.txt), with Virtax 0.1.20, shortened:

    It broke between save 6 (2026-12-25 00:48:32.707) and save 7 (2026-12-25 00:48:33.708).
    The replay is true to what happened: 3 of 3 replays of all 132 ended in just what save 7 [...] holds
    Request 582 triggers the failure, sent at 2026-12-25 00:48:33.266:
      {"request":"POST /api","body":["XTRIM","jobs","MAXLEN","10"]}
    After it, the check said: lag 15, really waiting 10
    REPRODUCIBLE: fails 5 of 5 with it, 0 of 5 without.

The first time it also downloads Dragonfly and a small Debian image, which can take longer than the hunt.

`./demo.sh` plays the story of the bank, in 3 to 5 minutes, and `./demo.sh 600` a short one. `rhod page` then shows it as in the picture above.

### What you need

- Linux on x86-64, with `curl`, `jq`, `tar` and `xz`
- Virtax 0.1.19, 0.1.20 or 0.1.21 with one worker, and to run Rhod on that server
- `vx` in `~/.local/bin` or on the `PATH`
- 2.5 GB of memory free on the worker, for tinybank, a copy of it and 0.5 GB to spare, and up to 45 GB of its pool for the full demo
- Node 22.18 or later; `setup.sh` gets it if it is missing. There is nothing to `npm install`

Rhod works with any machine as it is. [A small helper](docs/usage.md#the-helper) inside it is optional, and makes a copy stop sooner. To have it, add this to `cluster.toml` before you install Virtax:

    [[cluster.guest_services]]
    name = "rhod-helper"
    image = "ghcr.io/mahrez-cmd/rhod-helper:0.2.0"
    command = ["/rhod-helper"]
    hooks = ["after-start-from-point"]

[The manual](docs/usage.md) has every command and option.

## Built on Virtax

Rhod is possible because Virtax can save a running machine with its memory, and start another from that save, each in a fraction of a second. Rhod is a client of `vx`; it changes nothing in Virtax.

| For | Commands |
| - | - |
| Saving | `vx machine capture`, `vx point wait`, `list`, `remove` |
| Opening a copy | `vx point get`, `vx disk copy`, `vx disk wait`, `vx network create`, `vx machine create --point ... --net ... --egress eth0=none` |
| In a copy | `vx machine exec` for a new machine id, `vx machine pause`, `resume`, `call` |
| Removing a copy | `vx machine stop --force`, `vx machine remove --disks all`, `vx disk remove`, `vx network remove` |
| Finding the machine and its address | `vx machine list`, `vx machine get` |
| Checking for room | `vx node list`, `vx node get` |
| Setting up tinybank | `vx disk from-image`, `vx machine fs write`, `vx machine tunnel`, `vx guest-service list` |

### What is new

Many tools save a machine and go back to a save, and `git bisect` finds the commit that broke a program. Rhod does something else: it names
the **request that broke a machine while it was running**, afterwards, and shows on a copy what would have prevented it.

- **After the fact.** Nobody has to know that something is wrong while it happens, or to have prepared for this bug. The recording and
  the log are enough. A crash is not needed either: every request of tinybank's bug was answered with 200.
- **In memory.** The state that broke is often in no file. Started from its disks alone, tinybank looked healthy in 50 of 50 rounds, with the bug
  in it.
- **In software as it is.** Redis and Dragonfly run from their official releases, unchanged. Nothing has to be installed in the machine; the helper
  is optional.
- **While it runs on.** A save stops the app for 0.03 s. The search and the replay happen on copies that are cut off from the original
  and the internet from their start.
- **To the end.** It suggests what to try against the request it named, tries that and your own fixes on copies, and touches the real machine only
  with `rhod apply`, once you typed its name.
- **Across machines.** Several are saved at one moment, and the copies find each other again, so a bug that only shows between them is found
  too.

What it builds on is Virtax's: points of a running machine with its memory, and machines started from them.

## Results

Measured on one laptop with Virtax 0.1.19, unless it says otherwise. [All results](docs/results.md) has how each was measured and what went wrong on the way, and the raw data is in [bench/results](bench/results).

| | |
| - | - |
| The app stands still for a save | 0.03 s, median of 900 saves of a 1 GB machine |
| Open a copy | 0.31 s, median of 100 |
| Find the moment and the request, planted bug of tinybank | right in 150 of 150 hunts, now about 9 s each |
| Name the request in Dragonfly, as released | right in 60 of 60 |
| Put that answer to the test with `--verify` | reproduced in 100 of 100, with what else the failure needs |
| The same with a check that misses the failure half of the time | no request named in 50 of 50 |
| Replays compared with what the real machine held | the same in 1,353 of 1,353 |
| Requests sent past the recorder | `NOT PROVEN`, and none named, in 50 of 50 |
| Two machines saved at one moment | right in 50 of 50, for a bug that only the two together show |
| Tell fixes that work from those that do not | right in 100 of 100 |
| Ask what a crash, a freeze or a full disk would have done | in 50 rounds it found [a bug in the demo that nobody had planted](docs/results.md#what-if) |

**Is it faster than doing it by hand?** It depends. In a log of about 3,700 requests to Dragonfly, `rhod blame` took 9.8 s; to reboot and halve the log took 20.9 s, and a check after every request 107 s.
With tinybank, whose check is a single request, [the plain way is still faster](docs/results.md#compared-with-a-reboot). But that needs every request since the machine started, and does not test its answer.

## Limits

- It needs a health check that tells right from wrong. A bug that the check does not see is not found.
- It is not a deterministic replay. The requests, their order and the memory are the same; the clock, threads and random numbers are not. A bug that needs two requests at the same moment may not show up again.
- Rhod names the request that triggers the failure, not the fault in the code.
- It records plain HTTP. HTTPS, WebSockets and other protocols are not recorded.
- It has only been tried on clusters of one worker, with machines of 256 MB to 1 GB.
- Saves take storage, so that limits how far back you can go. On Virtax 0.1.19, which takes no more than 63 saves of a running machine, the recorder also starts over after 60. On 0.1.21 it goes on: [115 saves in a row, all kept](docs/results.md#far-more-than-63-saves), until the storage ran low.

[All limits](docs/usage.md#limits), with the details.

## In this repository

    setup.sh     checks the requirements
    hunt.sh      the bug in Dragonfly in one command
    demo.sh      the whole story of tinybank in one command
    bin/         the rhod command
    src/         recorder, proxy, copies, bisect, blame and its tests, timeline, page, Virtax client
    demo/        tinybank, the same on two machines, the queue in Redis, and their load generators
    docs/        the manual, the results, the bugs I filed, and what the live run printed
    helper/      the program inside the machine
    scripts/     create, reset and remove the machines of the demo
    test/        unit tests; test/live needs a cluster
    bench/       benchmarks and their raw results

    npm test             # the unit tests; no cluster needed; also run on GitHub with every push
    npm run test:live    # against a running tinybank, about 15 minutes; see the manual

## Team

Mahrez. Everything here was built during the Virtax hackathon, 21 December 2026 to 2 January 2027.

## License

[MIT](LICENSE)
