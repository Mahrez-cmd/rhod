# Issues filed with Virtax

Three problems found while writing Rhod's helper, a guest service, on Virtax 0.1.19. All three were filed on 24 December 2026.
The same day Virtax changed its main branch so that none of the three should happen there any more ([#1986](https://github.com/boxd-sh/virtax/pull/1986) and
[#1989](https://github.com/boxd-sh/virtax/pull/1989)); that is read in their source, not tried.
Both changes are released in [0.1.20](https://github.com/boxd-sh/virtax/releases/tag/v0.1.20); 0.1.19, which Rhod was built and measured on, still has the three problems.
Virtax takes issues and no pull requests from outside
([CONTRIBUTING.md](https://github.com/boxd-sh/virtax/blob/v0.1.19/CONTRIBUTING.md)), so each patch is a suggestion
in its issue.

Both patches here apply to the tag `v0.1.19` (`git apply --check`); the second is filed as it fits their main branch. They have not been compiled or run. A search of
Virtax's issues beforehand found none of the three.

| | Seen on a cluster | Cause | Patch |
| - | - | - | - |
| [1. An answer with a Content-Length](https://github.com/boxd-sh/virtax/issues/1983) | yes | read in the source | yes |
| [2. Empty input](https://github.com/boxd-sh/virtax/issues/1984) | yes | read in the source | yes |
| [3. Input over 64 KiB](https://github.com/boxd-sh/virtax/issues/1985) | no | read in the source | no, it needs a decision |

## 1. `vx machine call` fails when the guest service's answer has a Content-Length

**Release:** 0.1.19

**What I ran:** a guest service written with Go's `net/http` over cleartext HTTP/2, which writes one short gRPC answer
and returns. Go adds a `content-length` to such an answer by itself. Then:

```sh
printf '\x0a\x00' | vx machine call "$M" SERVICE METHOD
```

**Expected:** the answer on standard output.

**What happened:** the call fails with `error reading a body from connection`. When the service flushes before it
writes, Go sends no `content-length` and the same call works.

**Cause:** `Services::call` in `guest/init/src/services.rs` puts the headers of the service's answer on its own answer,
`content-length` included. Its own body has each message wrapped in a `Chunk`, so it is longer than that header says.

**Suggested change:**

```diff
diff --git a/guest/init/src/services.rs b/guest/init/src/services.rs
index 9e1ff44..5578ed6 100644
--- a/guest/init/src/services.rs
+++ b/guest/init/src/services.rs
@@ -275,10 +275,12 @@ impl Services {
                 first.service
             ))
         })?;
-        let (metadata, answers, _) = client
+        let (mut metadata, answers, _) = client
             .streaming(tonic::Request::new(messages), path, Raw)
             .await?
             .into_parts();
+        // It counts the service's own body, not the longer one of Chunks sent here.
+        metadata.remove("content-length");
         let answers: BoxStream<Chunk> = Box::pin(answers.map(|answer| {
             answer.map(|bytes| Chunk {
                 bytes: bytes.to_vec(),
```

## 2. `vx machine call` sends no message when its input is empty

**Release:** 0.1.19

**What I ran:** an operation that takes one message with nothing in it:

```sh
vx machine call "$M" SERVICE METHOD < /dev/null
```

**Expected:** the service gets one empty message, which is how gRPC sends a message whose fields are all left out.

**What happened:** the service gets a request without a message and refuses it. Ours answers:

```
error: the request has no message
```

and `vx` exits with 2. Sending a field with an empty text (`printf '\x0a\x00'`) works.

**Cause:** `Call::run` in `cli/src/inside.rs` sends one message for each read of standard input, so none when the input
ends at once.

**Suggested change:**

```diff
diff --git a/cli/src/inside.rs b/cli/src/inside.rs
index b320f97..565f6cd 100644
--- a/cli/src/inside.rs
+++ b/cli/src/inside.rs
@@ -540,11 +540,16 @@ impl Call {
         let mut interrupt = listen_for(SignalKind::interrupt())?;
         let mut keys = stdin();
         tokio::spawn(async move {
+            let mut sent = false;
             while let Some(bytes) = keys.recv().await {
+                sent = true;
                 if sender.send(said(bytes)).await.is_err() {
                     return;
                 }
             }
+            if !sent {
+                let _ = sender.send(said(Vec::new())).await;
+            }
         });
         let mut answers = cx
             .control()
```

An operation that takes a stream would then get one empty message where it now gets none. If that matters, a flag would
do instead.

## 3. `vx machine call` splits input over 64 KiB into several messages

**Release:** 0.1.19

**From the source, not seen on a cluster:** our service reads only the first message, so it can't show this.

`stdin()` in `cli/src/inside.rs` reads at most 64 KiB at a time (`CHUNK`), and `Call::run` sends each read as a message
of its own. One request over 64 KiB therefore reaches the service as several gRPC messages, none of them whole. So can
a shorter one that is written to the pipe in parts.

**Expected:** one request on standard input arrives as one message, or the documentation says where it is cut. It now
says that `vx machine call` "sends standard input as the request".

**No patch:** joining everything up to the end of the input would fix operations that take one message, but would break
those that take a stream while the input is still open. Which of the two is meant is for Virtax to say.
