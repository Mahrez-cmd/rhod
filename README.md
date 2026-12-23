# rewind

A dashcam for virtual machines. rewind saves a running [Virtax](https://docs.virtax.dev) machine every
few seconds, memory and disk together, so that you can go back to the moment before a bug.

    ./setup.sh && ./demo.sh

The demo starts a small bank with a planted bug, records it for 3 minutes under load, notices that money
has appeared from nowhere, finds the exact request that did it, and opens the bank as it was just before.

## How it works

1. `rewind record` captures a Virtax point (a snapshot with memory) on a timer and removes the oldest
   ones. The machine pauses for a fraction of a second per save.
2. Requests to the app are logged with a sequence number and the time they were sent.
3. `rewind open` starts a live copy of the machine from any save, beside the original.
4. `rewind bisect` halves its way through the saves to find the two between which the machine broke.
5. `rewind blame` replays the logged requests on a copy of the last healthy save, one at a time, and
   names the one that broke it.
6. Saves and requests share one clock, so for any save you know which requests came after it.

The demo app is tinybank, a bank with 10 accounts whose total must always be 10,000. It has a bug
planted on purpose: a transfer of exactly 137 from account 4 pays the receiver without charging the
sender.

## Setup

You need Linux on x86-64, a Virtax 0.1.18 cluster with `vx` in `~/.local/bin`, `curl`, `jq` and `xz`. The
scripts expect the API at `10.0.2.15` and its key in `~/virtax-one/.virtax-state/api-key`; set `VIRTAX_API`
and `VIRTAX_API_KEY` to use another cluster.

    git clone https://github.com/Mahrez-cmd/rewind && cd rewind
    ./setup.sh

To have the helper too, add it to `cluster.toml` before you install Virtax. It is optional; see
[The helper](#the-helper).

    [[cluster.guest_services]]
    name = "rewind-helper"
    image = "ghcr.io/mahrez-cmd/rewind-helper:0.1.0"
    command = ["/rewind-helper"]
    hooks = ["after-start-from-point"]

`setup.sh` checks everything but the helper and says what is missing. It puts Node from nodejs.org in `~/.local` if there
is none that runs TypeScript (Ubuntu's package does not), and links the `rewind` command into
`~/.local/bin`. It does not use sudo, and there is nothing to `npm install`.

## Demo

    ./demo.sh          # 3,600 transfers, about 5 minutes
    ./demo.sh 600      # a short one

Each run removes the tinybank of the run before, with its saves, and makes a new one. That also frees
storage: Virtax keeps a layer of a machine's disk for every save, even a removed one, for as long as the
machine exists. The first run takes about a minute longer, to prepare a disk with Node on it.

A full run used about 10 GB of the pool in our tests and can need up to 45 GB. It also needs 2 GB of free
memory. tinybank and its saves are left for
you to look at; `scripts/remove-app.sh` removes them, and with `--all` the prepared disk too.

## Usage

`npm run app:start` makes tinybank without the demo (1 CPU, 1 GB; `MEMORY=512M` for a smaller one).
Record in one terminal and send traffic in another:

    rewind record --machine tinybank --every 5s --keep 30
    demo/load.ts --count 600 --bug-at 400

Ctrl-C stops the recorder. Then:

    rewind list

### rewind record

| Option | Default | |
| - | - | - |
| `--machine` | required | name or id |
| `--every` | `5s` | time between saves |
| `--keep` | `60` | how many saves to keep |
| `--proxy` | off | a port on this computer; see below |
| `--port` | `8080` | where the app listens in the machine, for `--proxy` |

The list of saves is `run/timeline.json`, oldest first. `askedAt` and `readyAt` are in milliseconds.
A save that Virtax refuses twice, or that is not ready within 30 s, is listed as `failed`. Only points
labelled `rewind=record` are ever removed. After a crash, the next `rewind record` brings the list back
in line with the cluster.

A save can take as much pool space as the machine has memory. For a 1 GB machine we saw from 0.3 GB, just
after it was made, to 1 GB, after hours of use.
Choose `--keep` to fit; `rewind record` warns when it may not.

#### Saving on an error

    rewind record --machine tinybank --proxy 8081
    demo/load.ts --url http://127.0.0.1:8081
    curl http://127.0.0.1:8081/verify

With `--proxy`, the recorder also passes HTTP requests on to the app, and saves the machine as soon as the
app answers one with 500 or above. The timer goes on as before. `rewind list` shows what the error was:

      1  2026-12-23 00:32:32.567  ready
      2  2026-12-23 00:32:36.723  ready  500 on GET /verify

The last 3 of these saves, each with the save before it, are kept on top of `--keep` until the next
`rewind record`, which lets them go like any other. So a bug can still be
found with `rewind bisect` and `rewind blame` long after it happened, if the error showed before the next
save on the timer.

- A request that goes on failing is saved once, and again only after it has worked in between. There is at
  most one such save per `--every`.
- Only errors that pass through the proxy count. tinybank answers the bad transfer itself with 200; it is
  `/verify` that fails, so something has to ask for it.
- The answer is not held back for the save, and a save already in progress is finished first, so a few more
  requests may get in.
- If the app does not answer at all, the proxy returns 502 and nothing is saved.
- It listens on 127.0.0.1 only, and does not do HTTPS or WebSockets.

### rewind open, resume, close

    rewind open --at 14:02:06     # from the last save at or before that time
    rewind open --index 12        # from row 12 of rewind list
    rewind open --index 12 --freeze
    rewind resume rw-copy-1
    rewind close rw-copy-1        # or --all

A copy is a new machine, `rw-copy-<number>`, with its own address, disk and `/etc/machine-id`. The original
is not touched, and a copy keeps working when its save is removed.

A copy cannot reach the original, other copies or the internet, so it cannot send anything real. It is on a
network of its own, and nothing is let out of it (`--egress eth0=none`) from the moment it starts. This computer can still
send it requests. An app that needs another machine, such as a database, does not find it in a copy.

`open` prints the copy's name, its address and how long it took to start.

`--at` takes local time, with optional date and milliseconds (`"2026-12-22 14:02:06.250"`). A time without
a date is the latest one that has passed.

`--freeze` pauses the whole copy as soon as it has its own identity; requests to it wait until
`rewind resume`. It uses `vx machine pause`, because the app is process 1 in its machine and Linux ignores
a SIGSTOP sent to that from inside.

If the machine has the [helper](#the-helper), that does both from inside, sooner: it freezes the app and
changes the machine id as the copy starts, before `rewind` can reach it.

A copy can use as much memory as the original. `open` refuses when the worker has too little left.
`close` only removes machines labelled `rewind=copy`.

#### The helper

`helper/` is a small Go program that runs inside the recorded machine as a Virtax
[guest service](https://docs.virtax.dev/setup/services.md). Virtax tells it when a copy starts from a save. It
then stops the app, writes a new `/etc/machine-id`, and waits for `rewind` to say whether the app should go on
or stay frozen. If nobody says so within 10 seconds, the app goes on. The original is never frozen.

It is optional: without it, or when it does not answer, `rewind` does the same from outside. It has not run on
a real cluster yet, only in its own tests. [Setup](#setup) has the lines for `cluster.toml`. To add them to a
cluster that is already there, stop or hibernate every machine first, and then run
`virtax-install up cluster.toml`, which restarts the cluster's services. `scripts/start-app.sh` gives tinybank the helper when the cluster has it; for another machine use
`vx machine services MACHINE rewind-helper`. Only saves made after that have it.

The image, for x86-64, holds only the compiled program. The workflow `helper image` builds and publishes it.

### rewind bisect

    $ rewind bisect
    save   9  2026-12-22 22:37:06.797  broken   (500)
    save   1  2026-12-22 22:36:26.793  healthy  (200)
    save   5  2026-12-22 22:36:46.797  healthy  (200)
    save   7  2026-12-22 22:36:56.796  broken   (500)
    save   6  2026-12-22 22:36:51.797  broken   (500)

    It broke between save 5 (2026-12-22 22:36:46.797) and save 6 (2026-12-22 22:36:51.797).
    Checked 5 of 9 saves in 24 s.
    Requests sent in between: seq 430 to 531 (102 of them). To find the one: rewind blame
    Last healthy moment: rewind open --index 5

Each check starts a copy of a save, asks it for `/verify` and removes it. 200 is healthy and any other
answer is broken; no answer within a minute ends the search, since it says nothing either way.

| Option | Default | |
| - | - | - |
| `--from`, `--to` | all | rows of `rewind list` to search |
| `--ways` | `1` | how many copies to check at once, up to 16 |
| `--path`, `--port` | `/verify`, `8080` | what to ask |
| `--log` | `run/requests.jsonl` | the request log |

The first save has to be healthy and the last one broken, and a machine that broke has to stay broken.
If the app was reset during the recording, use `--from` and `--to`. Stop `rewind record` first, or it may
remove a save that is still to be checked.

The list of requests may hold a few too many, because a save is taken a moment after it is asked for.

`--ways 4` checks up to four saves per round, which cuts what is left into five pieces instead of two. That
takes fewer rounds but more checks, so it only pays off where copies start side by side without slowing
each other down. In our VirtualBox setup it has not been faster than the default; see
[Results](#results). Every copy needs as much memory as the original, and a round opens no more copies than
the worker has room for.

### rewind blame

    rewind blame                    # after rewind bisect; runs it first if needed
    rewind blame --good 5 --bad 6   # between two saves of your choice

Opens a copy of the last healthy save, sends it the requests logged from 2 seconds before that save until
the first broken one, in order, and asks for `/verify` after each. The first request after which that is
not 200 is the culprit. Requests the save already holds do no harm, because the app ignores a seq it has
applied. The original machine is not touched and the copy is always removed.

It takes `--path`, `--port`, `--log` and `--ways` like bisect, and `--send-to` (`/transfer`), where the requests go.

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

## Tests

    npm test             # no cluster needed
    npm run test:helper  # the helper, needs Go 1.24; one test needs root and is skipped without
    npm run test:live    # against the running tinybank, about 17 minutes; resets it

## Results

Measured on one node in VirtualBox on a laptop, so with nested virtualization.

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
for one copy at a time. The raw times are in [bench/results/bisect.jsonl](bench/results/bisect.jsonl), and
`bench/bisect.sh` repeats the measurement.

After a restart of the laptop's virtual machine everything was faster: one search of 9 saves took 9 s, and
10 s with `--ways 4`, which then had room for 4 copies. The 60-save runs have not been repeated since.

Details of the 256 MB measurements are in [bench/points/RESULTS.md](bench/points/RESULTS.md).

While a machine is being saved, `vx machine tunnel` refuses new connections. Open connections and the
normal network are only delayed.

## Layout

    setup.sh     checks the requirements
    demo.sh      the whole story in one command
    bin/         the rewind command
    src/         recorder, proxy, copies, bisect, blame, timeline, Virtax client
    demo/        tinybank and the load generator
    helper/      the program inside the machine
    scripts/     create, reset and remove the tinybank machine
    test/        unit tests; test/live needs a cluster
    bench/       benchmarks and their raw results

## License

[MIT](LICENSE)
