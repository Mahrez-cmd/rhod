# rewind

Go back to the moment before a bug. Built in parts; so far: part 1, the demo app; part 2, the load generator; part 3, the recorder.

## tinybank (`demo/server.js`)

A tiny bank: accounts 0 to 9 start with 1,000 each, so the total must always be 10,000.
After every change the balances are written to `/data/ledger.json`. Port 8080:

- `POST /transfer` with `{"seq":123,"from":3,"to":7,"amount":50}` moves money. The app remembers
  the highest seq it applied and ignores that seq and every lower one, so send them in rising order.
- `GET /verify` answers 200 if the total is 10,000, else 500 with the wrong total.
- `GET /state` answers the balances and the last applied seq.

A transfer that the sender cannot afford is refused (409), and a malformed one too (400).
A fresh start always begins with new accounts: the ledger is written, never read back.

### The bug is planted, on purpose

When the amount is exactly 137 **and** the sender is account 4, the receiver gets the money but the
sender does not lose it. The total becomes wrong and `/verify` answers 500. We put this bug in
ourselves so that rewind has something to find. It is marked in `demo/server.js`.

## The recorder (`rewind record`)

    rewind record --machine tinybank --every 5s --keep 60
    rewind list

Saves the machine (memory and disk, a virtax point) on a timer, like a dashcam, and removes the oldest
saves beyond `--keep`. Ctrl-C finishes the save in hand and stops. The list is in `run/timeline.json`,
oldest first; for each save:

    {"point":"pnt_...","name":"rw-tinybank-1797976044665","machine":"mch_...",
     "askedAt":1797976044665,"readyAt":1797976044968,"status":"ready"}

Times are milliseconds on the laptop's clock, the same clock as the request log. `askedAt` is just
before the save was asked for. `readyAt` is null for a failed save, and for one taken in after a crash.

- "Not possible right now" from virtax: tried once more after a second, then listed as failed.
- A save that is not ready in 30 s is listed as failed and its point removed.
- Only points this recorder made are ever removed: they carry the label `rewind=record`.
- After a crash, the next `rewind record` makes the list agree with virtax again.
- A save takes up to about the machine's memory size of the pool: 10 saves of tinybank (1 GB) took
  about 10 GB. So the default of 60 would all but fill a 64 GB pool; use `--keep 30`, or a machine
  with less memory. `rewind record` warns when `--keep` may not fit.
- While a machine is being saved (a fraction of a second) `vx machine tunnel` refuses new connections.
  Open connections and the normal network are only delayed.

`rewind` is `bin/rewind.ts`; to have it as a command: `ln -s ~/rewind/bin/rewind.ts ~/.local/bin/rewind`.

## The load generator (`demo/load.ts`)

Sends transfers seq 1, 2, 3 and so on, one at a time, and writes each to `run/requests.jsonl`, the
request log that replay uses later. One line per request:

    {"seq":150,"sentAt":1797975532456,"body":{"seq":150,"from":4,"to":2,"amount":137},"status":200}

`sentAt` is milliseconds on the laptop's clock. `status` is null when no answer came.

- `--rate` requests per second (20)
- `--count` how many to send (3000)
- `--bug-at` the seq that is the planted bad transfer; 0 for none (random in the middle third, printed)

All the other transfers are random ones that the sender can afford. tinybank must be fresh, since seq
starts at 1: run `demo/reset-app.sh` between runs. The log of the run before is kept as
`run/requests.jsonl.previous`.

## Run it

    npm test               # unit tests, no virtax needed (or: node --test)
    demo/start-app.sh      # make the machine "tinybank" and wait until /verify answers
    demo/load.ts           # send transfers to it
    demo/reset-app.sh      # fresh accounts, seq 0
    demo/test-live.sh      # check the running machine; restarts the app between checks
    demo/test-load-live.sh # check the load generator against it
    demo/test-record-live.sh # record it for 2 minutes and check the saves
    demo/remove-app.sh     # remove only what start-app.sh made

`load.ts` needs Node 22.18 or later from nodejs.org: Ubuntu's own build cannot run TypeScript files.
`start-app.sh` needs `vx`, `jq` and the API key in `~/virtax-one/.virtax-state/`.
The machine is made from the small busybox image, and `get-node.sh` adds Node from nodejs.org (checked
against its published SHA-256), because the `node:22-alpine` image would not download on this connection.
`MEMORY=512M demo/start-app.sh` makes a smaller machine.

Speed test results are in `speedtest/RESULTS.md`.
