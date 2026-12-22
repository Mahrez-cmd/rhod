# rewind

Go back to the moment before a bug. Built in parts; this is part 1, the demo app.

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

## Run it

    npm test               # unit tests, no virtax needed (or: node --test test/tinybank.test.js)
    demo/start-app.sh      # make the machine "tinybank" and wait until /verify answers
    demo/test-live.sh      # check the running machine; restarts the app between checks
    demo/remove-app.sh     # remove only what start-app.sh made

`start-app.sh` needs `vx`, `jq` and the API key in `~/virtax-one/.virtax-state/`.
The machine is made from the small busybox image, and `get-node.sh` adds Node from nodejs.org (checked
against its published SHA-256), because the `node:22-alpine` image would not download on this connection.
`MEMORY=512M demo/start-app.sh` makes a smaller machine.

Speed test results are in `speedtest/RESULTS.md`.
