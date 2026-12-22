# rewind

A dashcam for virtual machines. rewind saves a running [Virtax](https://docs.virtax.dev) machine every
few seconds, memory and disk together, so that you can go back to the moment before a bug.

Work in progress. Everything below works; a one-command setup and demo are next.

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

You need Linux, a Virtax 0.1.18 cluster with `vx` in `~/.local/bin`, `jq`, and Node 22.18 or later from
[nodejs.org](https://nodejs.org) (Ubuntu's package cannot run TypeScript files). There is nothing to
`npm install`.

The scripts expect the API at `10.0.2.15` and its key in `~/virtax-one/.virtax-state/api-key`. Set
`VIRTAX_API` and `VIRTAX_API_KEY` to use another cluster.

    git clone https://github.com/Mahrez-cmd/rewind && cd rewind
    ln -s "$PWD/bin/rewind.ts" ~/.local/bin/rewind
    npm run app:start

`app:start` creates the machine `tinybank` (1 CPU, 1 GB; set `MEMORY=512M` for a smaller one) from the
busybox image, with Node added from nodejs.org.

## Usage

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

The list of saves is `run/timeline.json`, oldest first. `askedAt` and `readyAt` are in milliseconds.
A save that Virtax refuses twice, or that is not ready within 30 s, is listed as `failed`. Only points
labelled `rewind=record` are ever removed. After a crash, the next `rewind record` brings the list back
in line with the cluster.

A save can take as much pool space as the machine has memory: 10 saves of a 1 GB machine took 10 GB.
Choose `--keep` to fit; `rewind record` warns when it may not.

### rewind open, resume, close

    rewind open --at 14:02:06     # from the last save at or before that time
    rewind open --index 12        # from row 12 of rewind list
    rewind open --index 12 --freeze
    rewind resume rw-copy-1
    rewind close rw-copy-1        # or --all

A copy is a new machine, `rw-copy-<number>`, on the same network as the original, with its own address,
disk and `/etc/machine-id`. The original is not touched, and a copy keeps working when its save is
removed. `open` prints the copy's name, its address and how long it took to start.

`--at` takes local time, with optional date and milliseconds (`"2026-12-22 14:02:06.250"`). A time without
a date is the latest one that has passed.

`--freeze` pauses the whole copy as soon as it has its own identity; requests to it wait until
`rewind resume`. It uses `vx machine pause`, because the app is process 1 in its machine and Linux ignores
a SIGSTOP sent to that from inside.

A copy can use as much memory as the original. `open` refuses when the worker has too little left.
`close` only removes machines labelled `rewind=copy`.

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
| `--path`, `--port` | `/verify`, `8080` | what to ask |
| `--log` | `run/requests.jsonl` | the request log |

The first save has to be healthy and the last one broken, and a machine that broke has to stay broken.
If the app was reset during the recording, use `--from` and `--to`. Stop `rewind record` first, or it may
remove a save that is still to be checked.

The list of requests may hold a few too many, because a save is taken a moment after it is asked for.

### rewind blame

    rewind blame                    # after rewind bisect; runs it first if needed
    rewind blame --good 5 --bad 6   # between two saves of your choice

Opens a copy of the last healthy save, sends it the requests logged from 2 seconds before that save until
the first broken one, in order, and asks for `/verify` after each. The first request after which that is
not 200 is the culprit. Requests the save already holds do no harm, because the app ignores a seq it has
applied. The original machine is not touched and the copy is always removed.

It takes `--path`, `--port` and `--log` like bisect, and `--send-to` (`/transfer`), where the requests go.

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
    npm run test:live    # against the running tinybank, about 15 minutes; resets it

## Results

Measured on one node in VirtualBox on a laptop, so with nested virtualization.

| | |
| - | - |
| Pause per save, 256 MB machine | 0.29 s median, 0.56 s worst of 36 |
| Copy from a save, 256 MB machine | under 1 s until it answers |
| Copy from a save, 1 GB machine | running in 0.5 to 0.7 s, first answer after about 3 to 4 s |
| Bisect over 9 saves, 1 GB machine | 5 checks, 24 s |
| Blame, 5 rounds with the bug at a random seq | right 5 times of 5; 7 s to replay up to 89 requests |
| 2 minutes of recording under load, 1 GB machine | 24 saves, 1,282 health checks, none failed, slowest 1.5 s |

Details are in [benchmarks/RESULTS.md](benchmarks/RESULTS.md).

While a machine is being saved, `vx machine tunnel` refuses new connections. Open connections and the
normal network are only delayed.

## Layout

    bin/         the rewind command
    src/         recorder, copies, bisect, blame, timeline, Virtax client
    demo/        tinybank and the load generator
    scripts/     create, reset and remove the tinybank machine
    test/        unit tests; test/live needs a cluster
    benchmarks/  point capture benchmark

## License

[MIT](LICENSE)
