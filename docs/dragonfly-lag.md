# A bug in Dragonfly

Filed on 24 December 2026 as [dragonflydb/dragonfly#9022](https://github.com/dragonflydb/dragonfly/issues/9022).
On 27 December 2026 another developer ran the commands below on Dragonfly 2.2.1 and on Redis 7.4.12, and confirmed both cases there.

Found on 24 December 2026 in Dragonfly 2.2.1, the newest release then, while looking for a bug to try Rhod on. A search of
Dragonfly's issues and pull requests that day found no report of it. The nearest,
[#8830](https://github.com/dragonflydb/dragonfly/issues/8830), is about another case: a lag of nil after a delete, where Redis
gives nil too. It is an ordinary wrong number, not a security problem. The report:

## `XINFO GROUPS` reports too much lag after unread entries are trimmed

**Version:** `df-v2.2.1`, the release binary for x86-64, with its default options. The code is the same on `main` on 24 December 2026.

```text
XGROUP CREATE jobs workers 0 MKSTREAM
XADD jobs 1-0 n 1
XREADGROUP GROUP workers w STREAMS jobs >
XADD jobs 2-0 n 2
XADD jobs 3-0 n 3
XTRIM jobs MAXLEN 1
XINFO GROUPS jobs
XRANGE jobs (1-0 +
```

**What happened:** `lag` is 2, and `XRANGE` returns the one entry, `3-0`, that the group can still read.

**Expected:** `lag` is 1, as in Redis 7.2.9 and 8.12.2 and Valkey 9.2.2.

`XADD` with `MAXLEN` does the same. With a stream kept at 5 entries and a group that stopped reading, the lag was 20 with 5
entries left. It stays too high until the group has read everything, so an autoscaler or an alert sees work that is not there.

When every unread entry is gone, the lag never goes back to 0 by reading, as there is nothing to read:

```text
XGROUP CREATE q workers 0 MKSTREAM
XADD q 1-0 n 1
XREADGROUP GROUP workers w STREAMS q >
XADD q 2-0 n 2
XDEL q 1-0 2-0
XINFO GROUPS q
```

`lag` is 1, and the stream is empty.

**Cause:** `StreamCGLag` in `src/server/stream_family.cc` takes `entries_added - entries_read`, which counts the trimmed entries
as still to be read. Redis's `streamReplyWithCGLag` handles two cases before that, which `StreamCGLag` does not have: an
empty stream has a lag of 0, and when the group's last ID and the newest deleted ID are both before the first entry, the
lag is the length of the stream.

**Note:** the test `ConsumerGroupLagWithXTrim` expects the present number. After `XTRIM x MINID = 7-0` it wants a lag of 2 for `g1`, whose
last ID is `5-0`, with only `7-0` left in the stream.
