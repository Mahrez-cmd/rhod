# Rhod, the manual

Every command and option. [The README](../README.md) says what Rhod is and how it works; [the results](results.md) say how well.

- [Setup](#setup)
- [Demo](#demo)
- [Usage](#usage)
  - [rhod record](#rhod-record)
  - [rhod open, resume, close](#rhod-open-resume-close)
  - [rhod bisect](#rhod-bisect)
  - [rhod blame](#rhod-blame)
  - [rhod fix, apply](#rhod-fix-apply)
  - [rhod whatif](#rhod-whatif)
  - [rhod page](#rhod-page)
  - [demo/load.ts](#demoloadts)
  - [tinybank](#tinybank)
  - [A real bug, in Redis](#a-real-bug-in-redis)
  - [A bug nobody had reported, in Dragonfly](#a-bug-nobody-had-reported-in-dragonfly)
- [Tests](#tests)
- [Limits](#limits)

## Setup

[What you need](../README.md#what-you-need) is in the README. Machines have addresses that only their worker has a route to, and Rhod sends its copies requests at them, so it has to run on that server. `setup.sh` checks this.

Tell Rhod where your cluster is, for example in `~/.bashrc`. The key is only needed when it is not in
`~/virtax-one/.virtax-state/api-key`, where the installer of a single node puts it:

    export VIRTAX_API=192.168.1.20        # where your cluster's API answers
    export VIRTAX_API_KEY=$(cat /path/to/api-key)

`setup.sh` checks everything but the helper, the free memory and the free storage, and says what is missing. It
puts Node from nodejs.org in `~/.local` if there is none that runs TypeScript (Ubuntu's package does not), and
links the `rhod` command of this folder into `~/.local/bin`, in place of the link of another folder if there
is one. It does not use sudo, and there is nothing to `npm install`.

## Demo

    ./demo.sh          # 3,600 transfers, 3 to 5 minutes
    ./demo.sh 600      # a short one; from 200 to 3600

The bug of tinybank is planted: a transfer of exactly 137 from account 4 pays the receiver without charging the sender.

Each run removes the tinybank of the run before, with its saves, and makes a new one. That also frees
storage: Virtax keeps a layer of a machine's disk for every save, even a removed one, for as long as the
machine exists. The first run takes about a minute longer, to prepare a disk with Node on it.

A full run used about 10 GB of the pool in my tests and can need up to 45 GB. It also needs 2.5 GB of free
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

A save can take as much pool space as the machine has memory. For a 1 GB machine I saw from 0.3 GB, just
after it was made, to 1 GB, after hours of use.
Choose `--keep` to fit; `rhod record` warns when it may not. A removed save leaves part of its storage behind
until the machine itself is removed, so a long recording fills the pool whatever `--keep` is: see
[Storage](results.md#storage). The recorder, with its proxy, stops by itself when less is left than twice the machine's memory.

#### Several machines

    rhod record --machine splitbank --machine splitbank-db

saves them all at one moment. Virtax takes a point of one machine at a time, so `rhod` pauses every one of them,
captures each, and lets them go on only when every point is ready. Nothing that one of them does after its capture can
show up in another's: see [Two machines at one moment](results.md#two-machines-at-one-moment) for how that was tested. A message that was on its way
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
[Virtax's reserve](results.md#storage): a copy takes 64 MB as it starts and then what it writes, and without storage every machine stands still. The searches start fewer copies at once then.
`close` only removes machines labelled `rhod=copy`; `close --all` also removes the disks and networks of
copies that a crash left. Ctrl-C during `open`, `bisect` or `blame` removes the copies they opened. After a `kill -9` they stay, and the next search says so.

#### Without the memory

`--disk-only`, for `open`, `bisect` and `blame`, starts copies from the disks of a save and leaves its memory
out, the way a backup of the disks would. It is there to compare: see [what the memory is for](results.md#what-the-memory-is-for).
It refuses a machine that was given secrets or files. On Virtax 0.1.19 the disk can also be [older than the memory](#limits) of the same save.

#### The helper

`helper/` is a small Go program that runs inside the recorded machine as a Virtax
[guest service](https://docs.virtax.dev/setup/services.md). Virtax tells it when a copy starts from a save. It
then stops the app, writes a new `/etc/machine-id`, and waits for `rhod` to say whether the app should go on
or stay frozen. If nobody says so within 10 seconds, the app goes on. The original is never frozen.

It is optional: without it, or when it does not answer, `rhod` does the same from outside. Version 0.2.0
is the first under this name: it is 0.1.1 of `rewind-helper`, from before Rhod had its name, with nothing but the names changed. My cluster still has
that one, so all measurements here were made with it; 0.2.0 runs in [the live run](results.md#on-virtax-0120). Rhod works with either. [The README](../README.md#what-you-need) has the lines for `cluster.toml`. To add them to a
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
each other down. On plain Linux it took about half as long as the default; in my VirtualBox setup it was
not faster. See [Results](results.md#how-it-was-measured). Every copy needs as much memory as the original, and a round opens no more copies than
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
machine must have those. See [the results](results.md#what-if).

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
there. `demo/redis-load.ts` sends ordinary traffic, in which the worker falls behind once. See [the results](results.md#the-bug-in-redis).
`scripts/redis-queue.sh remove --all` removes the machine and the two disks it was prepared on.

### A bug nobody had reported, in Dragonfly

    scripts/redis-queue.sh start dragonfly  # Dragonfly 2.2.1, in the same machine
    test/live/dragonfly.sh 1                # or the whole hunt at once

[Dragonfly](https://github.com/dragonflydb/dragonfly) takes the same commands as Redis. While looking for a bug to try Rhod on, I sent random commands to it, to Redis 8.12.2 and to
Valkey 9.2.2, and compared the lag that each reports with the jobs that are there. Only Dragonfly was wrong: when old jobs are trimmed that no worker has
read, it goes on counting them. A worker that has stopped is just when somebody looks at that number. I found no report of it,
and filed [mine](https://github.com/dragonflydb/dragonfly/issues/9022) on 24 December 2026; [docs/dragonfly-lag.md](dragonfly-lag.md) has the details.

`demo/redis-load.ts --stall` sends the same ordinary traffic, in which the worker stops and the regular trim takes 5 to 7 unread jobs. See
[the results](results.md#the-bug-in-dragonfly).

## Tests

    npm test             # no cluster needed; also runs on GitHub with every push
    npm run test:helper  # the helper, needs Go 1.24; one test needs a pid namespace and is skipped where Linux forbids that
    npm run test:live    # against the running tinybank, about 15 minutes; resets it

GitHub also runs `setup.sh`, `hunt.sh`, `demo.sh` and five of the live tests on a real Virtax 0.1.21, installed for that run: see [On Virtax 0.1.21](results.md#on-virtax-0121).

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
- The app stands still for a moment at every save; see [Results](results.md#how-it-was-measured). That may be too much for some.
- It has only been tried with tinybank, whole and split in two, with Redis and Dragonfly behind a small server, and with Dragonfly as it is, on clusters of one
  worker, with machines of 256 MB to 1 GB.
- A copy cannot reach a machine that was not recorded with it, or any service outside.
- On Virtax 0.1.19 a save's disk [can be a little older than its memory](https://github.com/boxd-sh/virtax/issues/1987), and nothing marks it. An ordinary copy runs on from
  the memory, so `bisect` and `blame` are not touched by this. What starts a copy again from its disk is: `--disk-only`, "crash and restart" in `rhod whatif`, and fixes that restart the
  machine. Data missing there can be Virtax's doing, not the app's. 0.1.20 repairs it.
- Virtax 0.1.19 takes [no more than 63 saves](https://github.com/boxd-sh/virtax/issues/1935) of a running machine, until all of them are gone,
  and the 64th waits forever. So there, after 60 saves, 5 minutes at one every 5 s, the recorder removes them all and starts over. The
  machine runs on, and the next save came at its usual time in my test of 122 saves. But a bug from just before that moment can no longer be found.
  When one of the saves is of an error, the recorder stops instead and keeps them. A longer `--every` makes this rarer.
  From 0.1.20 on Virtax has no such limit, and the recorder goes on: then `--keep` and the storage decide. That was
  [tested on 0.1.21](results.md#far-more-than-63-saves); 0.1.20 is only recognised by the name of its build. When Rhod cannot tell which Virtax it is, it does as on 0.1.19.
- Storage limits how far back you can go, and how long you can record at all before the machine has to be made anew: see
  [Storage](results.md#storage).
