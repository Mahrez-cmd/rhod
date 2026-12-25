# Rhod

A dashcam for virtual machines. Rhod saves a running [Virtax](https://docs.virtax.dev) machine every few seconds, memory and disk
together. When something turns out to be wrong, it finds the moment it broke and names the request that did it, on copies, while the machine runs on.

## Try it

On the server that runs your Virtax machines, since they cannot be reached from another computer:

    git clone https://github.com/Mahrez-cmd/rhod && cd rhod
    export VIRTAX_API=192.168.1.20                    # where your Virtax cluster's API answers
    export VIRTAX_API_KEY=$(cat /path/to/api-key)     # not needed when it is in ~/virtax-one/.virtax-state
    ./setup.sh                                        # says what is missing, or Ready; see Setup
    ./hunt.sh                                         # a real bug in Dragonfly, from start to end, in 1 to 3 minutes

`hunt.sh` starts the official release of Dragonfly in a new machine, sends it ordinary requests from five clients, and lets Rhod find the one that makes it count wrong.
Then it [checks its replay against the real machine](#did-the-replay-do-what-really-happened), [puts the answer to the test](#is-it-really-that-request) on copies, and removes the machine. The first time it also downloads Dragonfly and a small Debian image, which can take longer than the hunt.

**No cluster at hand?** GitHub [does just that](https://github.com/Mahrez-cmd/rhod/actions/workflows/live.yml) on a computer that has never seen Rhod, with a fresh Virtax 0.1.20: see [what it said](#on-virtax-0120).

## Real bugs

**In Dragonfly, of which we found no earlier report: [dragonflydb/dragonfly#9022](https://github.com/dragonflydb/dragonfly/issues/9022).** Dragonfly 2.2.1, the newest release, goes on counting jobs
as waiting after they were trimmed. We found it with random commands while looking for a bug to try Rhod on. Then Rhod recorded the unchanged release through it,
and named the command after which the count is wrong in 50 of 50 rounds:

    Seq 109 triggers the failure, sent at 2026-12-24 09:49:27.467:
      {"seq":109,"command":["XTRIM","jobs","MAXLEN","10"]}
    After it, /verify answered 500 {"ok":false,"lag":16,"left":10}

**In Virtax itself, three, changed on its main branch the same day we filed them:** [#1983](https://github.com/boxd-sh/virtax/issues/1983),
[#1984](https://github.com/boxd-sh/virtax/issues/1984) and [#1985](https://github.com/boxd-sh/virtax/issues/1985), all in how `vx machine call` passes messages to a program inside a machine. We ran into
them while writing [the helper](#the-helper); the changes are [#1986](https://github.com/boxd-sh/virtax/pull/1986) and
[#1989](https://github.com/boxd-sh/virtax/pull/1989). All are released in [Virtax 0.1.20](https://github.com/boxd-sh/virtax/releases/tag/v0.1.20), on which [Rhod runs too](#on-virtax-0120). [More about them](docs/upstream-issues.md).

**In Redis 7.2.8, known: [redis/redis#13957](https://github.com/redis/redis/issues/13957).** Rhod named the command in 60 of 60 rounds, and showed on a copy that Redis 7.2.9 repairs it.

More on [Dragonfly](#a-bug-nobody-had-reported-in-dragonfly) and [Redis](#a-real-bug-in-redis).

## More to try, and what it does

`./demo.sh` shows the rest, with a small bank that has a planted bug, [tinybank](#the-demo-tinybank). It takes 3 to 5 minutes; `./demo.sh 600` is a short one.

![The page of Rhod: the search narrowing down to two saves, the request that triggers the failure among the others, and the tests on copies that show it](docs/timeline.png)

| It can | Measured |
| - | - |
| [Record](#rhod-record) a running machine, memory included | the app stands still for 0.03 s per save, median of 900 |
| Find [when](#rhod-bisect) it broke and [which request](#rhod-blame) did it | the right request in 150 of 150 hunts, now about 9 s each |
| Do that for [a bug of Redis itself](#a-real-bug-in-redis) | the right command in 60 of 60 |
| Do that for [a bug nobody had reported](#a-bug-nobody-had-reported-in-dragonfly), in Dragonfly | the right command in 50 of 50 |
| Name a request only [when the replay did what really happened](#did-the-replay-do-what-really-happened) | replays matched the real machine's data in 1,353 of 1,353; NOT PROVEN in 50 of 50 with traffic that Rhod had not seen |
| Put its answer [to the test](#is-it-really-that-request), and find what else the failure needs | 50 of 50 reproduced, and nothing called a cause in 50 of 50 when the check itself was unreliable |
| Record [several machines at one moment](#several-machines) | the right request in 50 of 50, for a bug that only two together show |
| Try [your fixes](#rhod-fix-apply) on copies | told those that work from those that don't in 100 of 100 rounds |
| Suggest [a fix to try](#a-fix-to-try) | it held on a copy in 50 of 50 rounds |
| Ask [what if](#rhod-whatif) a machine crashed, froze or ran full | 50 rounds, in which it found a bug in our demo that nobody had planted |

Everything here was built during the Virtax hackathon (21 December 2026 to 2 January 2027), by [Mahrez](#team).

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

1. `rhod record` captures a Virtax point (a snapshot with memory) on a timer and removes the oldest
   ones. The app stands still for about 0.03 seconds per save on plain Linux, and about 0.6 in
   VirtualBox (see [Results](#results)).
2. The load generator, `demo/load.ts`, logs every request it sends with a sequence number and the time.
3. `rhod open` starts a live copy of the machine from any save, beside the original.
4. `rhod bisect` halves its way through the saves to find the two between which the machine broke.
5. `rhod blame` replays the logged requests on a copy of the last healthy save, one at a time, and
   names the one that broke it.
6. Saves and requests share one clock, so for any save you know which requests came after it.

### What it uses of Virtax

Rhod is a client of `vx`; it changes nothing in Virtax.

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

## Setup

You need:

- Linux on x86-64, with `curl`, `jq`, `tar` and `xz`
- Virtax 0.1.19 or 0.1.20 with one worker, and to run Rhod on that server. Machines have addresses that only their worker has a route to, and Rhod
  sends its copies requests at them. `setup.sh` checks this
- `vx` in `~/.local/bin` or on the `PATH`
- 2.5 GB of memory free on the worker, for tinybank, a copy of it and 0.5 GB to spare, and up to 45 GB of its
  pool for the full demo
- Node 22.18 or later; `setup.sh` gets it if it is missing

Tell Rhod where your cluster is, for example in `~/.bashrc`. The key is only needed when it is not in
`~/virtax-one/.virtax-state/api-key`, where the installer of a single node puts it:

    export VIRTAX_API=192.168.1.20        # where your cluster's API answers
    export VIRTAX_API_KEY=$(cat /path/to/api-key)

To have the helper too, add it to `cluster.toml` before you install Virtax. It is optional; see
[The helper](#the-helper).

    [[cluster.guest_services]]
    name = "rhod-helper"
    image = "ghcr.io/mahrez-cmd/rhod-helper:0.2.0"
    command = ["/rhod-helper"]
    hooks = ["after-start-from-point"]

`setup.sh` checks everything but the helper, the free memory and the free storage, and says what is missing. It
puts Node from nodejs.org in `~/.local` if there is none that runs TypeScript (Ubuntu's package does not), and
links the `rhod` command of this folder into `~/.local/bin`, in place of the link of another folder if there
is one. It does not use sudo, and there is nothing to `npm install`.

## The demo, tinybank

tinybank is a small bank: 10 accounts, 10,000 in all. Transfers move money around, so the total must never
change. One afternoon it is 10,137. Nothing crashed, every request was answered with 200, and thousands of
transfers have gone in since. Which one did it?

Rhod was recording. It opens copies of the bank from its saves, asks each whether the total is right, and
after a handful of them knows the two saves between which it went wrong. Then it replays the requests of
those few seconds on a copy, one at a time, and names the one:

    Seq 277 triggers the failure, sent at 2026-12-23 00:49:33.076:
      {"seq":277,"from":4,"to":2,"amount":137}
    After it, /verify answered 500 {"ok":false,"total":10137,"expected":10000}

The bank itself keeps running all the while, and a copy from just before the bug is one command away.
`./demo.sh` plays this from start to end. The bug is planted: a transfer of exactly 137 from account 4 pays
the receiver without charging the sender.

## Demo

    ./demo.sh          # 3,600 transfers, 3 to 5 minutes
    ./demo.sh 600      # a short one; from 200 to 3600

Each run removes the tinybank of the run before, with its saves, and makes a new one. That also frees
storage: Virtax keeps a layer of a machine's disk for every save, even a removed one, for as long as the
machine exists. The first run takes about a minute longer, to prepare a disk with Node on it.

A full run used about 10 GB of the pool in our tests and can need up to 45 GB. It also needs 2.5 GB of free
memory. tinybank and its saves are left for you to look at; `scripts/remove-app.sh` removes them, and with
`--all` the prepared disk too. To see the run as a picture, start `rhod page` afterwards.

## Usage

`npm run app:start` makes tinybank without the demo (1 CPU, 1 GB; `MEMORY=512M` for a smaller one).
Record in one terminal and send traffic in another:

    rhod record --machine tinybank --every 5s --keep 30
    demo/load.ts --count 600 --bug-at 400

Ctrl-C stops the recorder. Then:

    rhod list

### rhod record

| Option | Default | |
| - | - | - |
| `--machine` | required | name or id; give it again for [several machines](#several-machines) |
| `--every` | `5s` | time between saves |
| `--keep` | `60` | how many saves to keep |
| `--proxy` | off | a port on this computer; see below |
| `--port` | `8080` | where the app listens in the machine, for `--proxy` |

The list of saves is `run/timeline.json`, oldest first. `askedAt` and `readyAt` are in milliseconds.
A save that Virtax refuses twice, or that is not ready within 30 s, is listed as `failed`. Only points
labelled `rhod=record` are ever removed. After a crash, the next `rhod record` brings the list back
in line with the cluster. The list is of one machine, or one set of them: recording another starts a new one. The saves of the
first stay in the cluster and are listed again when you record that machine.

A save can take as much pool space as the machine has memory. For a 1 GB machine we saw from 0.3 GB, just
after it was made, to 1 GB, after hours of use.
Choose `--keep` to fit; `rhod record` warns when it may not. A removed save leaves part of its storage behind
until the machine itself is removed, so a long recording fills the pool whatever `--keep` is: see
[Storage](#storage). The recorder, with its proxy, stops by itself when less is left than twice the machine's memory.

#### Several machines

    rhod record --machine splitbank --machine splitbank-db

saves them all at one moment. Virtax takes a point of one machine at a time, so `rhod` pauses every one of them,
captures each, and lets them go on only when every point is ready. Nothing that one of them does after its capture can
show up in another's: see [Two machines at one moment](#two-machines-at-one-moment) for how that was tested. A message that was on its way
in the network at that moment is in neither machine, as when a connection is cut.

The rest works as with one machine. `open` starts a copy of all of them, `rhod-copy-1`, `rhod-copy-1-2` and so on, on one
network cut off from everything else, and `close` and `resume` take them together. The first `--machine` is the one that is
asked for its health and sent the requests. In a copy the machines have new addresses, so they have to find each other by name
(`--known-as` of `vx machine create`) and connect again when a connection is lost.

A small process of its own watches over this. When `rhod record` is killed or hangs while the machines stand still, that process lets them go on.
Only when it is killed as well, or the computer goes down, can they stay paused. The next `rhod record` then says so, and
`vx machine resume` lets them go on.

`scripts/split-bank.sh start` makes such a pair: tinybank with its accounts in a database machine, while the app keeps
the balances in memory too. After its planted bug the two no longer agree. The totals in the database stay right, so neither
machine shows it alone.

#### Saving on an error

    rhod record --machine tinybank --proxy 8081
    demo/load.ts --url http://127.0.0.1:8081
    curl http://127.0.0.1:8081/verify

With `--proxy`, the recorder also passes HTTP requests on to the app. It writes them down for [`rhod blame`](#an-app-as-it-is), and saves the machine as soon as the
app answers one with 500 or above, or does not answer at all. The timer goes on as before. `rhod list` shows what the error was:

      1  2026-12-23 00:32:32.567  ready
      2  2026-12-23 00:32:36.723  ready  500 on GET /verify

The last 3 of these saves, each with the save before it, are kept on top of `--keep` until the next
`rhod record`, which lets them go like any other. So a bug can still be
found with `rhod bisect` and `rhod blame` long after it happened, if the error showed before the next
save on the timer.

- A request that goes on failing is saved once, and again only after it has worked in between. There is at
  most one such save per `--every`.
- Only errors that pass through the proxy count. tinybank answers the bad transfer itself with 200; it is
  `/verify` that fails, so something has to ask for it.
- For each save the proxy keeps new requests waiting until it is ready, about 0.2 s, so that it is clear which ones the save holds.
- The answer is not held back for the save, and a save already in progress is finished first, so a few more
  requests may get in.
- When there is no answer, because the app refuses the connection or drops it, the proxy returns 502 and the save
  is listed with `no answer on GET /verify`. A client that gives up waiting does not count.
- It listens on 127.0.0.1 only. It does not do HTTPS, and refuses WebSockets.
- **When the disk here is full**, so that nothing can be written down, requests are passed on all the same. The recorder says how many are missing, and goes on writing
  when there is room. A replay across such a gap warns of it. In ten rounds of `test/live/full.sh`, with the disk full for 5 of 14 seconds, all 2,800 requests reached
  the app and were answered.
- When it can make no more saves, because the storage is almost full or Virtax takes no more, it goes on passing requests to the app until Ctrl-C.
- When `rhod record` ends or is killed, the proxy ends with it.

### rhod open, resume, close

    rhod open --at 14:02:06     # from the last save at or before that time
    rhod open --index 12        # from row 12 of rhod list
    rhod open --index 12 --freeze
    rhod resume rhod-copy-1
    rhod close rhod-copy-1        # or --all

A copy is a new machine, `rhod-copy-<number>`, with its own address, disk and `/etc/machine-id`. The original
is not touched, and a copy keeps working when its save is removed.

A copy cannot reach the original, other copies or the internet, so it cannot send anything real. It is on a
network of its own, and nothing is let out of it (`--egress eth0=none`) from the moment it starts. This computer can still
send it requests. An app that needs another machine, such as a database, finds it in a copy only if
[both were recorded](#several-machines).

`open` prints the copy's name, its address and how long it took to start.

`--at` takes local time, with optional date and milliseconds (`"2026-12-22 14:02:06.250"`). A time without
a date is the latest one that has passed.

`--freeze` pauses the whole copy as soon as it has its own identity; requests to it wait until
`rhod resume`. It uses `vx machine pause`, because the app is process 1 in its machine and Linux ignores
a SIGSTOP sent to that from inside.

If the machine has the [helper](#the-helper), that does both from inside, sooner: it freezes the app and
changes the machine id as the copy starts, before `rhod` can reach it.

A copy can use as much memory as the original. `open` refuses when the worker has too little left, and so it does when less than about 1.25 GB of storage is left above
[Virtax's reserve](#storage): a copy takes 64 MB as it starts and then what it writes, and without storage every machine stands still. The searches start fewer copies at once then.
`close` only removes machines labelled `rhod=copy`; `close --all` also removes the disks and networks of
copies that a crash left. Ctrl-C during `open`, `bisect` or `blame` removes the copies they opened. After a `kill -9` they stay, and the next search says so.

#### Without the memory

`--disk-only`, for `open`, `bisect` and `blame`, starts copies from the disks of a save and leaves its memory
out, the way a backup of the disks would. It is there to compare: see [what the memory is for](#what-the-memory-is-for).
It refuses a machine that was given secrets or files. On Virtax 0.1.19 the disk can also be [older than the memory](#limits) of the same save.

#### The helper

`helper/` is a small Go program that runs inside the recorded machine as a Virtax
[guest service](https://docs.virtax.dev/setup/services.md). Virtax tells it when a copy starts from a save. It
then stops the app, writes a new `/etc/machine-id`, and waits for `rhod` to say whether the app should go on
or stay frozen. If nobody says so within 10 seconds, the app goes on. The original is never frozen.

It is optional: without it, or when it does not answer, `rhod` does the same from outside. Version 0.2.0
is the first under this name: it is 0.1.1 of `rewind-helper`, from before Rhod had its name, with nothing but the names changed. Our cluster still has
that one, so all measurements here were made with it; 0.2.0 runs in [the live run](#on-virtax-0120). Rhod works with either. [Setup](#setup) has the lines for `cluster.toml`. To add them to a
cluster that is already there, stop or hibernate every machine first, and then run
`virtax-install up cluster.toml`, which restarts the cluster's services. With `version = "latest"` in that file
it also updates Virtax when there is a newer release; put `version = "0.1.19"` there to stay on the one the
helper was tested with. `scripts/start-app.sh` gives tinybank the helper when the cluster has it; for another machine
use `vx machine services MACHINE rhod-helper`. Only saves made after that have it.

The image, for x86-64, holds only the compiled program. The workflow `helper image` builds and publishes it.

### rhod bisect

    $ rhod bisect
    save   9  2026-12-24 00:49:42.401  broken   (500)
    save   1  2026-12-24 00:49:02.397  healthy  (200)
    save   5  2026-12-24 00:49:22.400  healthy  (200)
    save   7  2026-12-24 00:49:32.400  broken   (500)
    save   6  2026-12-24 00:49:27.403  broken   (500)

    It broke between save 5 (2026-12-24 00:49:22.400) and save 6 (2026-12-24 00:49:27.403).
    Checked 5 of 9 saves in 5 s.
    Requests sent in between: seq 434 to 540 (107 of them). To find the one: rhod blame
    Last healthy moment: rhod open --index 5

Each check starts a copy of a save, asks it for `/verify` and removes it. 200 is healthy and any other
answer is broken, also a redirect, which is not followed; no answer within a minute ends the search, since it says nothing either way.

| Option | Default | |
| - | - | - |
| `--from`, `--to` | all | rows of `rhod list` to search |
| `--ways` | `1` | how many copies to check at once, up to 16 |
| `--all` | no | check every save |
| `--path`, `--port` | `/verify`, `8080` | what to ask |
| `--log` | `run/requests.jsonl` | the request log |

The first save has to be healthy and the last one broken, and the search takes it that a machine that broke stays broken. For a failure that came and went,
`rhod bisect --all` checks every save and lists each time it broke:

    It was broken 2 times:
      healthy at save 1, broken at save 2, healthy again at save 4: rhod blame --good 1 --bad 2
      healthy at save 6, broken at save 7, and from then on

`rhod blame` then looks at the last of them, unless it is told otherwise. What broke and recovered between two saves shows in neither. For a path of the
app only the status counts: one that says `"ok": false` with a 200 is healthy to Rhod, and needs [`--check`](#an-app-as-it-is).

If the app was reset during the recording, use `--from` and `--to`. Stop `rhod record` first, or it may
remove a save that is still to be checked.

The list of requests may hold a few too many, because a save is taken a moment after it is asked for.

`--ways 4` checks up to four saves per round, which cuts what is left into five pieces instead of two. That
takes fewer rounds but more checks, so it only pays off where copies start side by side without slowing
each other down. On plain Linux it took about half as long as the default; in our VirtualBox setup it was
not faster. See [Results](#results). Every copy needs as much memory as the original, and a round opens no more copies than
the worker has room for.

### rhod blame

    rhod blame                    # after rhod bisect; runs it first if needed
    rhod blame --good 5 --bad 6   # between two saves of your choice

Opens a copy of the last healthy save, sends it the requests logged from 2 seconds before that save until
the first broken one, in order, and asks for `/verify` after each. The first request after which that is
not 200 is the suspect. Requests the save already holds do no harm, because the app ignores a seq it has
applied. The original machine is not touched and the copy is always removed.

A check that misses the failure now and then would make that a later request than the right one. So blame replays the same on six new copies, three with the
suspect and three without it, and checks each five times. It has four of them open at once, or as many as there is room for, unless you give `--ways`. Only when it is broken every time with the request and never without does blame name it. Otherwise it
gives the counts and names none:

    INCONCLUSIVE: it failed after request 220344, but on 6 new copies the check said broken 8 of 15 times with it and 3 of 15 without. So no request is named.

The right one was request 220341 there. It is INCONCLUSIVE too when a copy gives no answer within 10 s to a request that the real app had answered, since that copy did not do
what the real machine did.

The two saves are those of the last `rhod bisect`, if it asked the same `--path` and `--port`. Otherwise
`rhod blame` runs a new one first, over all saves.

It takes `--path`, `--port`, `--log` and `--ways` like bisect, and `--send-to` (`/transfer`), where the requests go.

#### An app as it is

Saves made with `rhod record --proxy` need no log and no numbers in the requests:

    rhod record --machine redisqueue --proxy 8083 --port 6379
    rhod blame --port 6379 --check demo/lag-check.sh

The proxy writes every request to `run/recorded.jsonl` as it came, and numbers it. Every save knows the last request that it holds. So blame sends a copy only
those after it, each once, in the order they came, with the same method, path, headers and body. The file can hold passwords and
cookies, so only you can read it.

`--check COMMAND`, also for bisect, fix and whatif, asks the copy with a command on this computer in place of a path of the app. The copy is at `$RHOD_URL`. Exit code 0
means healthy and 1 broken; at any other it is asked again.

What it can do that with, and what not:

| | |
| - | - |
| Plain HTTP, all of it through the proxy, also from several clients at once | recorded, and replayed one at a time in the order it came |
| Requests that must not be done twice, such as `INCR` | sent once, or not at all when the save has them |
| A request that takes over a second while a save is made | the save does not wait for it; blame says that the save may hold only part of it |
| A request that was never answered | sent all the same; blame says that nobody knows whether the app had done it |
| A body over 10 MB | passed on but not kept; a replay stops there and says so |
| The recorder was not running for a while, or could not write | blame says that requests are missing, and in the second case how many |
| The copy answers with another status than the original did | blame says which |
| HTTPS, WebSockets, the Redis protocol | not recorded |
| What reaches the app beside the proxy, its own timers, two requests that race | not seen, and blame cannot know that |

#### Did the copies answer as the real app did?

    Compared with the recording, on 6 copies: 113 of 113 requests got the answer that the real app gave, 37 of them but for ids and times.

The proxy keeps the app's answers too, and blame compares them with those of its copies, without being asked. When a request is missing in the recording, a counter
in some later answer is one behind, and blame shows the first such answers:

    Compared with the recording, on 6 copies: 60 of 112 requests got the answer that the real app gave, 37 of them but for ids and times.
    warning: so this replay is not quite what happened. 52 got another answer than in the recording, on every copy. Something is missing in it, or two requests raced. The first:
      request 347890 {"request":"POST /api","body":["INCR","visits"]}
        real: 200 {"result":268}
        copy: 200 {"result":267}

That is the same recording twice, the second time with one request, 347887, taken out of the file.

- An id or a time is new in every replay, so it may differ, if it looks like one: a time of about then, a UUID, the id of a stream entry, or 16 letters and digits or more. An id
  has to stand for the same one from then on. Everything else has to be the same.
- What differs from copy to copy as well, such as how long something took, is counted apart and says nothing.
- Of an answer over 8 KB, or one that is no text, only a hash is kept. When that differs, the answer is left out.
- It is a warning, and the request is named all the same, with what the copies showed. What no answer tells is not noticed: for that there is `--state`.

#### Did the replay do what really happened?

    rhod blame --state demo/dragonfly-state.sh --check demo/lag-check.sh --port 6379

A replay sends the same requests to the same memory, but the clock is another and threads run in another order. So it could go another way than the real machine did, and
the request that it names would be the wrong one. The first broken save shows what really happened. With `--state`, blame replays everything between the two saves on three
copies and compares what they hold at the end with what that save holds. Only when all three are the same does it go on and name a request. Otherwise:

    NOT PROVEN: 3 of 3 replays of all 114 did not end in what save 5 of the real machine holds, so no request is named.
      line 1
        real: "beside" = "11"
        copy: "beside" = "8"
    Something played a part that is not in the recording, or not in this order.

Here somebody had sent requests past the recorder.

`--state` is a command on this computer, with the copy at `$RHOD_URL`, or a path of the app such as `/state`. It prints all that the app holds, as text. **What it leaves out is not compared**,
and neither is the rest of the machine's memory. `demo/dragonfly-state.sh` prints every key with its value, and of a stream every entry in its order, its counters, and what each group and reader has
been given. It leaves out the ids that Dragonfly makes from the clock, and has the place of the entry instead, and how long ago a reader was there. Rhod also asks two copies of the
same save, and stops when they say something else. It needs saves made with `rhod record --proxy`.

#### Is it really that request?

    rhod blame --verify              # --ways 4 for four copies at once

The request after which the check fails need not be all that it takes. With `--verify`, blame replays on, every time on a new copy:

1. All requests from the save up to the named one, five times with it and five times without. Then the whole recording without it, five times: when that fails as well,
   something later leads to the failure too, and blame says so.
2. The named request alone. If that is enough, it tries from up to five earlier saves, since what it needs may be in the save already.
3. If it is not enough, ever fewer of the requests before it, until none can be left out.
4. Then only those that are left, five times with the named one and five times without. And each of them left out in its turn, three times.

It says one of these, with the counts:

| | |
| - | - |
| `REPRODUCIBLE` | it failed every time with the request and never without, and the same holds for each request that it lists as needed |
| `INCONCLUSIVE` | some of those counts were neither all nor none, or a copy gave no answer to a request that the real app had answered |
| `NOT THIS REQUEST` | it fails without it just as well |
| `NOT REPRODUCED` | it did not fail again |

This is about what reproduces the failure, not about where the fault is in the code. The set that it finds is one that is enough and from which nothing can be left out. There may be others:
in Dragonfly any eleven waiting jobs will do. After 400 copies it stops leaving things out, and says that the set may not be the smallest.

#### A fix to try

At the end blame suggests a fix to try:

    Suggested fix, to try on a copy: keep requests like it out until the code is right. No other in the log is.
      rhod fix --try 'block={"from":4,"amount":137}'

It takes the fewest fields of the bad request that no other request in the log has together. That is a guess from the log, not an understanding of the
code: it can block too little or too much, and `rhod fix` shows whether it holds. When other requests were just the same and did no
harm, it says so, and that only a corrected program will do. It never tries or changes anything by itself.

### rhod fix, apply

    rhod fix --try restart --try 'block={"from":4,"amount":137}' --try file=server-fixed.js:/app/server.js

    Copies of save 3 (2026-12-24 03:43:03.003), each sent seq 82 to 165.
    BROKEN  (500)  no fix; after seq 139
    BROKEN  (500)  restart; after seq 139
    holds   (200)  block={"from":4,"amount":137}; 1 blocked
    holds   (200)  file=server-fixed.js:/app/server.js; 1 of 84 refused

Tries fixes that you propose, or the one that `rhod blame` suggested. Each gets a copy of the last healthy save, which is then sent the
requests that led to the bug, with a check after every one. The first copy has no fix and has to break. Like blame, it uses the pair of saves of the last bisect, or `--good` and
`--bad`, and takes the same options.

| Fix | |
| - | - |
| `block={"field":value}` | leaves out requests whose body has these values |
| `file=HERE:/THERE` | puts a file of this computer in the machine, and restarts it |
| `run=COMMAND` | runs a command in the machine with `sh`, for example to change its configuration |
| `restart` | stops and starts the machine |

With several machines the fix goes to the first. "Holds" means that the health check passed until the first broken save, not that nothing else changed:
look at the refused requests too. Here one is right: the bug had left account 4 with 137 too much, and a later
transfer in the log spends it.

`fix` never changes the real machine. That is a command of its own:

    rhod apply file=server-fixed.js:/app/server.js --machine tinybank

It shows the difference between the files, or the command, and whether the machine will restart, and does nothing unless you type the machine's name.
It has to be run in a terminal, so no script does this by accident. It repairs the code, not the data that is already wrong. A `block`
cannot be applied: it belongs in whatever passes requests on to the app.

### rhod whatif

    $ rhod whatif --index 1
    Copies of save 1 (2026-12-24 03:38:16.718), each sent seq 1 to 40, with a fault a third of the way in.
    no fault                              healthy  (200)
    crash and restart, splitbank          BROKEN   (500)
    crash and restart, splitbank-db       BROKEN   (500)
    freeze for 3 s, splitbank             healthy  (200)
    ...
    full disk, splitbank-db               healthy  (200)

    /verify fails after: crash and restart, splitbank; crash and restart, splitbank-db

Asks what would have happened. Each line is a copy of the same healthy save that gets the same logged requests, from that save
on, and one ordinary fault while they arrive: a crash (stopped by force and started again), a freeze, no network, or
a full disk, for each machine of the save. Then it is asked for `/verify`. The first copy has no fault; if that one breaks too, the
others would say nothing, and it stops there.

It takes `--count` (`40`), how many requests to send, and `--path`, `--port`, `--log` and `--send-to` like blame. A request
without an answer is sent again after 10 seconds. The faults are caused with `sh`, `ip`, `df`, `dd` and `fallocate` in the copy, so the
machine must have those. See [the results](#what-if).

### rhod page

    rhod page                   # http://127.0.0.1:8082, or --port
    rhod page --save run.html   # the same as one file, to send to somebody

Every save is a dot. Under them is a line for each check of the last bisect, with the stretch in which the
moment could still be, so you see it narrow down to two saves; "Replay the search" plays that again. Once
`rhod blame` has run, the request it named is the title, and below is what there is to show for it: where that request and those it needs lie among the others, every
test on copies with a mark for each copy, broken or healthy, and whether the copies did what the real machine did. When nothing is proven, it says that instead. Click a save to open a copy of it, and to close
that copy again. The page follows a recording or a search while it is going on.

It listens on 127.0.0.1 only. A saved file shows everything but cannot open copies.

### demo/load.ts

| Option | Default | |
| - | - | - |
| `--rate` | `20` | requests per second |
| `--count` | `3000` | how many to send |
| `--bug-at` | random, middle third | which request is the bad one; `0` for none |
| `--url` | tunnel to tinybank | where the app answers |
| `--log` | `run/requests.jsonl` | the request log |

tinybank has to be fresh, because numbering starts at 1. Run `npm run app:reset` between runs.

### tinybank

| Request | Answer |
| - | - |
| `POST /transfer` `{"seq":1,"from":3,"to":7,"amount":50}` | moves money; a seq at or below the last applied one is ignored |
| `GET /verify` | 200 if the total is 10,000, else 500 |
| `GET /state` | balances and last applied seq |

Balances are written to `/data/ledger.json` after every change. A restart begins with new accounts.

### A real bug, in Redis

    scripts/redis-queue.sh start            # Redis 7.2.8 in a machine of its own, without internet
    test/live/redis.sh 1                    # or the whole hunt at once, with a new machine; about 25 s

tinybank's bug is planted. This one is not: [redis/redis#13957](https://github.com/redis/redis/issues/13957), in Redis 7.2.8 and
[fixed](https://github.com/redis/redis/pull/13958) in 7.2.9. A Redis stream can serve as a queue of jobs, and Redis reports its lag:
how many jobs the workers still have to read. When jobs are trimmed before the workers got to them, the next read leaves that number
wrong, and it stays wrong. No job is lost; it is the count that lies, to whatever watches it.

Redis runs from its official image, unchanged. It does not speak HTTP, so `demo/redis-queue.js` stands in front of it: each request is
a Redis command, such as `{"seq":7,"command":["XADD","jobs","7-0","job","7"]}`, and `/verify` compares the lag with the jobs that are
there. `demo/redis-load.ts` sends ordinary traffic, in which the worker falls behind once. See [the results](#the-bug-in-redis).
`scripts/redis-queue.sh remove --all` removes the machine and the two disks it was prepared on.

### A bug nobody had reported, in Dragonfly

    scripts/redis-queue.sh start dragonfly  # Dragonfly 2.2.1, in the same machine
    test/live/dragonfly.sh 1                # or the whole hunt at once

[Dragonfly](https://github.com/dragonflydb/dragonfly) takes the same commands as Redis. While looking for a bug to try Rhod on, we sent random commands to it, to Redis 8.12.2 and to
Valkey 9.2.2, and compared the lag that each reports with the jobs that are there. Only Dragonfly was wrong: when old jobs are trimmed that no worker has
read, it goes on counting them. A worker that has stopped is just when somebody looks at that number. We found no report of it,
and filed [ours](https://github.com/dragonflydb/dragonfly/issues/9022) on 24 December 2026; [docs/dragonfly-lag.md](docs/dragonfly-lag.md) has the details.

`demo/redis-load.ts --stall` sends the same ordinary traffic, in which the worker stops and the regular trim takes 5 to 7 unread jobs. See
[the results](#the-bug-in-dragonfly).

## Tests

    npm test             # no cluster needed; also runs on GitHub with every push
    npm run test:helper  # the helper, needs Go 1.24; one test needs a pid namespace and is skipped where Linux forbids that
    npm run test:live    # against the running tinybank, about 15 minutes; resets it

GitHub also runs `setup.sh`, `hunt.sh`, `demo.sh` and four of the live tests on a real Virtax 0.1.20, installed for that run: see [On Virtax 0.1.20](#on-virtax-0120).

## Results

Measured on 24 December 2026 on one node, a laptop with an Intel Core i7-8565U (1.8 GHz, 4 cores) and 16 GB of
memory, on mains power unless it says otherwise. It runs Ubuntu 26.04 with Linux 7.0, and Virtax 0.1.19 directly on it. tinybank had
[the helper](#the-helper).

Every live test with a number of rounds below ran 50 times or more unless it says otherwise, in batches of 10, each batch with a new tinybank: `bench/repeat.sh TEST`. Every answer of every check is in
[bench/results/rounds.jsonl](bench/results/rounds.jsonl), the failed ones too, and `bench/repeat.sh report` counts them. 50 of 50 means that the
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
a save, asking again 10 ms after each answer. The raw times are in [bench/results/times.jsonl](bench/results/times.jsonl), and
`bench/times.ts report 2026-12-24T20:30` prints such a table of the runs since then, and with `2026-12-24T22:10` that of the last 20.

At a save every 5 s, that is 209 GB for an hour of saves of this machine if none were removed, by the pool's own
count. `--keep 60`, the default, holds up to 5 minutes in about 17 GB; see [Limits](#limits) for what happens then.

Other measurements on the same setup, all with the 1 GB machine, from before bisect asked twice, which adds about 2 s, and before blame tried its answer again, about 3.5 s:

| | |
| - | - |
| Bisect over 60 saves, 10 runs | 8 checks, 5.5 s median, 5.6 s slowest |
| The same with `--ways 4`, 10 runs | 11 checks in 3 rounds, 2.9 s median, 2.9 s slowest |
| Bisect over 37 saves, 3 runs | 7 or 8 checks, 4 to 5 s |
| `./demo.sh`, 3 runs in a row | the right request every time, 189 to 191 s each |

The 60-save runs took turns, and all 20 found the right pair of saves. The raw times are in
[bench/results/bisect.jsonl](bench/results/bisect.jsonl), and `bench/bisect.sh` repeats the measurement.

On battery it was slower: one run of `bench/times.ts`, not counted above, took 0.49 s to open a copy and 3.8 s
to bisect. These come from one run of `npm run test:live` just before, most likely on battery too:

| | |
| - | - |
| Bisect over 9 saves | 5 checks, 5 s; with `--ways 4`, 6 checks, 2 s |
| Save on an error | asked for 0.2 s after the bad transfer was sent, with `/verify` asked 5 times a second |
| Blame, 5 rounds with the bug at a random seq, before it tried its answer again | right 5 times of 5; 1 to 2 s to replay up to 128 requests |
| 2 minutes of recording under load | 24 saves, 1,604 health checks, none failed, slowest 0.09 s |

### On Virtax 0.1.20

All other results here are from Virtax 0.1.19 on our laptop. This is one run on a computer that GitHub lends for free, new each time, with 4 processors and 16 GB: [the workflow](.github/workflows/live.yml)
installs Virtax 0.1.20 on it with a pool of 64 GiB, of which Virtax keeps 32 back, and does what [Try it](#try-it) says. Nothing in it is simulated.
[The run](https://github.com/Mahrez-cmd/rhod/actions/runs/51696506869), of commit `6551cac`, and what it printed, with the seconds since each command began:

| | |
| - | - |
| `./setup.sh` | [Ready](docs/live/setup.txt) |
| `./hunt.sh` | [named the request and reproduced the failure](docs/live/hunt.txt), in 77 s |
| Requests that Rhod did not see | [NOT PROVEN](docs/live/not-proven.txt), and none named |
| A check that sees the failure only half of the time | [INCONCLUSIVE](docs/live/unreliable-check.txt), and none named |
| True replays between every two saves, compared with the real machine | the same in 30 of 30; with one request left out, noticed in 30 of 30 |
| `./demo.sh 600`, with the helper 0.2.0 in the machine | [the planted request](docs/live/demo.txt), in 54 s |
| Copies cut off from the original, each other and the internet; two machines saved at one moment | all checks held |
| Left on the cluster afterwards | [no machine, disk, network or point](docs/live/left.txt) |

It is one round of each, so it shows that Rhod works there, not how often. The workflow runs again at every change of `main`: [all runs](https://github.com/Mahrez-cmd/rhod/actions/workflows/live.yml).

### Compared with a reboot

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
[bench/results/reboot.jsonl](bench/results/reboot.jsonl).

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
[bench/results/reboot-dragonfly.jsonl](bench/results/reboot-dragonfly.jsonl).

### The bug in Redis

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

### The bug in Dragonfly

Fifty rounds of `test/live/dragonfly.sh`, each with a new machine of 512 MB and the worker stopping at a random moment:
**`rhod blame` named the trim after which the count is wrong in 50 of 50.** The same commands leave Redis 7.2.9 and 8.12.2 and Valkey 9.2.2 right; that was
tried once each, outside a machine. Other trims just like it did no harm, so `rhod blame` suggests no request to keep out, only a corrected program,
and there is none yet.

In five rounds the test itself failed another check: it expected 5 or 6 jobs too many at the end, and there were 7, when a regular trim
had taken the turn of the worker's last read. It now allows for that.

### An unchanged app

Sixty rounds of `test/live/plain.sh`: the official release of Dragonfly 2.2.1 with nothing in front of it, asked over its own HTTP interface through
`rhod record --proxy`. Five clients send requests at the same time, about 70 a second, without a number in them, and one of them causes
[its bug](#a-bug-nobody-had-reported-in-dragonfly) at a random moment:

| | |
| - | - |
| `rhod blame` named the trim after which the count is wrong | 60 of 60 |
| A save has exactly the visits recorded up to it, counted with `INCR` | 180 of 180 saves |
| Replaying what lies between two saves leads to exactly the visits of the later one | 50 of 50; the first ten rounds did not test this |

The first 30 rounds ran on battery, the others on mains power.

### Blame put to the test

A hundred rounds of `test/live/verified.sh`, on Dragonfly as it is, each with a new machine, `--ways 4`, on mains power:

| | |
| - | - |
| It named the right trim, which failed 5 of 5 times with it and 0 of 5 without | 100 of 100 |
| It found what else the failure needs, 1 to 11 earlier requests, all of them new jobs, each needed in 3 of 3 | 100 of 100 |
| With a check that misses the failure half of the time, by chance, it called nothing reproducible | 100 of 100 |
| With that check, it named no request at all. The last 50 rounds, since blame tries its answer again | 50 of 50 |
| Copies started, and time, for the first two rows, in the last 50 rounds | median 189 and 54 s, at most 267 and 73 s |

How many jobs it needs depends on how many already waited in the save: the trim leaves ten, so it takes an eleventh. Most rounds found ten or eleven.

### Answers against the real app

Fifty rounds of `test/live/answers.sh`, on Dragonfly as it is, with five ordinary clients at once, on mains power:

| | |
| - | - |
| Answers of three copies between every two saves, the same as the real ones, but for ids | 47,212 of 47,212 |
| With one counting request left out by chance, though never the last one, some answer was another | 450 of 450 |
| `rhod blame` named the right request, with no wrong warning | 50 of 50 |

Clients that sent as fast as they could, about 2,000 requests a second, gave no wrong warning either: one recording with eight of them adding to one counter, and one with five
that each add their letter to one text, 21,464 requests together. These two are not in the raw results.

### Replays against the real machine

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
leaves out only what adds something. The raw results are in [leave-out.jsonl](bench/results/leave-out.jsonl) and [rounds.jsonl](bench/results/rounds.jsonl).

A race between clients could have made replays differ, as Rhod only knows the order in which requests came to it. With this Dragonfly, which runs on one thread here, it did not; an app
with more threads may well do so, and then the answer is `NOT PROVEN`.

### Two machines at one moment

Fifty runs of the hunt on `splitbank`, each with new machines of 512 MB and the bug at a random request
(`test/live/group.sh`):

| | Median | Worst | Measured |
| - | - | - | - |
| From asking for the first capture until the last was made | 15 ms | 31 ms | 307 saves |
| Machines held, before they waited for the points to be ready; see below | 0.11 s | 0.23 s | 307 saves |
| Save ready | 0.19 s | 0.63 s | 307 saves |

**Blame named the right request in 50 of 50.** Both machines stand still
between the captures, so the 15 ms do not make their points disagree. The raw times are in
[bench/results/group.jsonl](bench/results/group.jsonl).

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
standing still. The raw results are in [cut.jsonl](bench/results/cut.jsonl), [together.jsonl](bench/results/together.jsonl) and
[feasibility](bench/results/feasibility).

`test/live/kill.sh` kills the recorder with SIGKILL while both machines are paused. Both ran again within 6 s in 10 of 10.

### Which fix works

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

### What if

Fifty rounds of `test/live/whatif.sh`, each with new recordings:

| | tinybank | tinybank on two machines |
| - | - | - |
| No fault, or a freeze for 3 s | healthy | healthy |
| No network for 3 s | healthy | healthy, but broken in 5 of 50 rounds: see below |
| Crash and restart | healthy, see below | broken, whichever of the two crashes |
| Full disk | healthy, but 27 of 40 requests refused | healthy |

**The rounds found a bug that nobody had planted.** When the app loses its network just after the database has applied a transfer and before the
answer is back, it gives that transfer up after 0.8 s of trying. The database has it, the app does not, and the two never agree again. It depends on the
moment, so a single round hardly shows it. We caused the same in a test without machines, and left it in: it is a fair example of what `rhod whatif` is for.

They also found one in Rhod. An earlier 50 rounds had 4 in which a full disk had no effect. `rhod whatif` began with the requests of the 2 seconds before the
save, which the copy already had and ignored, and when the save was late enough these were all it sent: no fault in such a round met any work. It now
starts with the save. Those rounds are in the raw results too.

One run on the pair, nine copies one after the other, took 28 s. The pair breaks because the machine that crashed starts with new
accounts and the other one still has the old. tinybank alone loses its accounts in the same way, but its `/verify` only adds them up, and
new ones add up too. A fault that the health check does not see is not found.

### Storage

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
is free, the writes of machines wait. It happened to us once, when a test made too many saves: tinybank and a copy stood
still, and could not be stopped, not even with `--force`, since stopping waited for room as well. Since then the recorder
counts the reserve and stops before.
`scripts/remove-app.sh`, or the
next `./demo.sh`, makes room again.

The raw numbers are in [bench/results/storage.jsonl](bench/results/storage.jsonl).

### What the memory is for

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

### In VirtualBox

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

The raw times are in [bench/results/times-virtualbox.jsonl](bench/results/times-virtualbox.jsonl).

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
with room for only 3 copies at once. The laptop sped up partway, for a reason we did not find: `--ways 4`
took 79 to 81 s in the first four turns and 41 to 43 s in the other six, against 39 to 43 s and 29 to 39 s
for one copy at a time. The raw times are in
[bench/results/bisect-virtualbox.jsonl](bench/results/bisect-virtualbox.jsonl).

After a restart of the laptop's virtual machine everything was faster: one search of 9 saves took 9 s, and
10 s with `--ways 4`, which then had room for 4 copies. The 60-save runs were not repeated there.

Details of the 256 MB measurements are in [bench/points/RESULTS.md](bench/points/RESULTS.md).

While a machine is being saved, `vx machine tunnel` refuses new connections. Open connections and the
normal network are only delayed.

## Limits

- It needs a health check that tells right from wrong, and a machine that stays broken once it broke. A bug
  that comes and goes, or that `/verify` does not see, is not found.
- It is not a deterministic replay. Rhod sends the same requests in the same order to the same memory, but the clock, the
  scheduling of threads and random numbers are new each time. `--state` shows whether that made a difference, in what your command prints and no more, and at the next save, not on the way there.
- A bug that needs two requests at the same moment, or the time of day, may not show up in the replay.
- The fix that `rhod blame` suggests only keeps a request out. It cannot say what is wrong in the code.
- `rhod blame` names the request after which the health check fails. What made that possible may have come earlier; `--verify` looks for it, but no further back
  than five saves.
- `rhod blame` needs to know what was sent: all of it over plain HTTP through `rhod record --proxy`, see [what that can do](#an-app-as-it-is).
  Without the proxy it needs a log like that of `demo/load.ts`, of requests with a number, and an app that ignores a number it has already applied.
- The app stands still for a moment at every save; see [Results](#results). That may be too much for some.
- It has only been tried with tinybank, whole and split in two, with Redis and Dragonfly behind a small server, and with Dragonfly as it is, on clusters of one
  worker, with machines of 256 MB to 1 GB.
- A copy cannot reach a machine that was not recorded with it, or any service outside.
- On Virtax 0.1.19 a save's disk [can be a little older than its memory](https://github.com/boxd-sh/virtax/issues/1987), and nothing marks it. An ordinary copy runs on from
  the memory, so `bisect` and `blame` are not touched by this. What starts a copy again from its disk is: `--disk-only`, "crash and restart" in `rhod whatif`, and fixes that restart the
  machine. Data missing there can be Virtax's doing, not the app's. 0.1.20 repairs it.
- Virtax 0.1.19 takes [no more than 63 saves](https://github.com/boxd-sh/virtax/issues/1935) of a running machine, until all of them are gone,
  and the 64th waits forever. So after 60 saves, 5 minutes at one every 5 s, the recorder removes them all and starts over. The
  machine runs on, and the next save came at its usual time in our test of 122 saves. But a bug from just before that moment can no longer be found.
  When one of the saves is of an error, the recorder stops instead and keeps them. A longer `--every` makes this rarer.
- Storage limits how far back you can go, and how long you can record at all before the machine has to be made anew: see
  [Storage](#storage).

## Layout

    setup.sh     checks the requirements
    hunt.sh      the bug in Dragonfly in one command
    demo.sh      the whole story of tinybank in one command
    bin/         the rhod command
    src/         recorder, its proxy and its watcher, copies, bisect, blame, its comparison and its test, timeline, page, Virtax client
    demo/        tinybank, the same on two machines, the queue in Redis, and their load generators
    docs/        the picture above, the issues we filed with Virtax, the bug in Dragonfly, and what the live run printed
    helper/      the program inside the machine
    scripts/     create, reset and remove the machines of the demo
    test/        unit tests; test/live needs a cluster
    bench/       benchmarks and their raw results

## Team

Mahrez.

## License

[MIT](LICENSE)
