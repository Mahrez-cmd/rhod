#!/usr/bin/env python3
"""Speed test of virtax points. Usage:
  speedtest.py setup | manual N | loop INTERVAL SECONDS | restore [N] | clean
Ids it made are in state.json (clean removes only those); raw numbers in raw.jsonl."""
import json, os, socket, statistics, struct, subprocess, sys, threading, time
HERE = os.path.dirname(os.path.abspath(__file__)); V = os.path.expanduser("~/virtax-one")
ENV = dict(os.environ, VIRTAX_API="10.0.2.15", VIRTAX_API_KEY=open(V+"/.virtax-state/api-key").read().strip())
VX = os.path.expanduser("~/.local/bin/vx"); STATE = HERE+"/state.json"; MEM = "256M"
now = time.monotonic

def vx(*a, timeout=60):
    r = subprocess.run([VX, "--json", *a], env=ENV, capture_output=True, text=True, timeout=timeout)
    if r.returncode: raise RuntimeError(f"vx {' '.join(a)}: {r.stdout} {r.stderr}")
    try: return json.loads(r.stdout)
    except ValueError: return r.stdout
def load():
    return json.load(open(STATE)) if os.path.exists(STATE) else {"machines": [], "disks": [], "points": []}
def durable(path, text, mode):
    with open(path, mode) as f: f.write(text); f.flush(); os.fsync(f.fileno())
def save(s): durable(STATE+".tmp", json.dumps(s, indent=1), "w"); os.replace(STATE+".tmp", STATE)
def note(**k):
    k["at"] = time.strftime("%H:%M:%S"); durable(HERE+"/raw.jsonl", json.dumps(k)+"\n", "a"); print(json.dumps(k), flush=True)
def node(): return vx("node", "get", "worker-0", timeout=15)
def health():
    """Stop before the laptop gets into trouble."""
    mem = {l.split(":")[0]: int(l.split()[1])//1024 for l in open("/proc/meminfo")}["MemAvailable"]
    psi = {k: float(open("/proc/pressure/"+k).readline().split()[1].split("=")[1]) for k in ("cpu", "io", "memory")}
    h = dict(mem_free_mb=mem, load1=os.getloadavg()[0], **{"wait_"+k: v for k, v in psi.items()})
    if mem < 2000 or h["load1"] > 6 or psi["memory"] > 10 or psi["io"] > 60:
        note(kind="STOPPED", why="laptop under strain", **h); sys.exit(2)
    return h

class Probe(threading.Thread):
    """Asks the app for its counter every ~5 ms from outside and keeps the answers."""
    def __init__(self, machine, port):
        super().__init__(daemon=True); self.s = []; self.errors = []; self.go = True
        self.tun = subprocess.Popen([VX, "machine", "tunnel", machine, "8080", "--listen", f"127.0.0.1:{port}"],
                                    env=ENV, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.port = port; self.c = None; self.start()
    def ask(self, q=b"x"):
        if not self.c:
            self.c = socket.create_connection(("127.0.0.1", self.port), timeout=15); self.c.setsockopt(6, 1, 1)
        self.c.sendall(q); d = b""
        while len(d) < 16:
            x = self.c.recv(16-len(d))
            if not x: raise OSError("closed")
            d += x
        return struct.unpack("<QQ", d)
    def run(self):
        while self.go:
            t = now()
            try: n, gap = self.ask(); self.s.append((t, now(), n, gap))
            except OSError as e: self.errors.append((t, str(e))); self.c = None; time.sleep(.02)
            time.sleep(.005)
    def ready(self, limit=60):
        t = now()
        while not self.s:
            if now()-t > limit: raise RuntimeError(f"app never answered: {self.errors[-1:]}")
            time.sleep(.002)
        return self.s[0][1]
    def window(self, a, b):
        """Longest time without an answer, and longest time the write counter stood still, in ms."""
        s = [x for x in self.s if x[1] >= a and x[0] <= b]
        noans = max((x[1]-x[0] for x in s), default=0)
        noans = max([noans]+[q[1]-p[1] for p, q in zip(s, s[1:])])
        still = 0; last = s[0]
        for x in s[1:]:
            still = max(still, x[1]-last[1])
            if x[2] != last[2]: last = x
        return round(noans*1000, 1), round(still*1000, 1)
    def close(self): self.go = False; self.join(16); self.tun.terminate(); self.tun.wait()

def capture(s, label):
    h = health(); t0 = now()
    pt = vx("machine", "capture", s["machines"][0], "--name", "speedtest2-"+label, "--label", "speedtest2=1")
    t1 = now(); s["points"].append(pt["id"]); save(s)
    if t1-t0 > 15: note(kind="STOPPED", why="capture call took over 15 s", s=t1-t0); sys.exit(2)
    return pt["id"], t0, t1, h

def setup():
    s = load(); assert not s["machines"], "already set up"
    health(); note(kind="before", pool_free=node()["poolFree"], **health())
    d = vx("disk", "from-image", "docker.io/library/busybox:1.37", "--name", "speedtest2-boot", "--label", "speedtest2=1")["id"]
    s["disks"].append(d); save(s); vx("disk", "wait", d, timeout=90)
    m = vx("machine", "create", d, "--name", "speedtest2", "--label", "speedtest2=1", "--cpus", "1", "--memory", MEM, "--wait",
           "--", "sh", "-c", "while [ ! -e /go ]; do sleep 1; done; exec /app", timeout=90)["id"]
    s["machines"].append(m); save(s)
    vx("machine", "fs", "write", m, "/app", "--input", HERE+"/app", "--mode", "755")
    vx("machine", "exec", m, "--", "touch", "/go")
    p = Probe(m, 18080); p.ready(); a = p.s[0]; time.sleep(5); b = p.s[-1]
    note(kind="setup", machine=m, writes_per_s=round((b[2]-a[2])/(b[1]-a[1])), **health()); p.close()

def baseline(p):
    p.ready(); t = now(); time.sleep(10); a = p.window(t, now())
    note(kind="baseline_no_points", no_answer_ms=a[0], writes_still_ms=a[1])

def manual(n):
    s = load(); p = Probe(s["machines"][0], 18080); baseline(p)
    for i in range(n):
        free = node()["poolFree"]
        pid, t0, t1, h = capture(s, f"manual-{i+1}")
        vx("point", "wait", pid, timeout=60); t2 = now(); time.sleep(3)
        w = p.window(t0, now()); nd = node()
        note(kind="manual", n=i+1, command_ms=round((t1-t0)*1000), no_answer_ms=w[0], writes_still_ms=w[1],
             ready_s=round(t2-t0, 2), pool_used_mb=round((free-nd["poolFree"])/1e6, 1), errors=len(p.errors), **h)
        time.sleep(4)
    p.close()

def loop(every, secs):
    s = load(); p = Probe(s["machines"][0], 18080); baseline(p)
    first = node()["poolFree"]; start = now(); marks = []; i = 0
    while i*every < secs:
        time.sleep(max(0, start+i*every-now())); i += 1
        pid, t0, t1, h = capture(s, f"every{every}-{i}"); marks.append((t0, t1))
        time.sleep(min(2.5, every/2)); w = p.window(t0, now()); nd = node()
        note(kind="loop", every=every, n=i, t=round(t0-start, 1), command_ms=round((t1-t0)*1000), no_answer_ms=w[0], writes_still_ms=w[1],
             pool_used_mb=round((first-nd["poolFree"])/1e6, 1), unpushed_mb=round(nd["diskUnpushed"]/1e6, 1), errors=len(p.errors), **h)
        if first-nd["poolFree"] > 15e9: note(kind="STOPPED", why="pool use over 15 GB"); break
    time.sleep(every); end = now(); a, b = p.s[0], p.s[-1]
    vx("point", "wait", s["points"][-1], timeout=120); drained = now(); time.sleep(2)
    fz = [p.window(x, (marks[j+1][0] if j+1 < len(marks) else end)) for j, (x, _) in enumerate(marks)]
    f = lambda v: dict(median=round(statistics.median(v), 1), worst=max(v))
    note(kind="loop_summary", every=every, points=len(marks), seconds=round(end-start), no_answer_ms=f([x[0] for x in fz]),
         writes_still_ms=f([x[1] for x in fz]), command_ms=f([round((y-x)*1000) for x, y in marks]),
         writes_per_s=round((b[2]-a[2])/(b[1]-a[1])), last_point_ready_after_s=round(drained-end, 1),
         pool_total_mb=round((first-node()["poolFree"])/1e6, 1), errors=len(p.errors))
    p.close()

def restore(n):
    s = load(); pts = s["points"]; src = s["machines"][0]
    pick = [pts[0], pts[len(pts)//2], pts[-1]][:n]
    for k, pid in enumerate(pick):
        h = health(); t0 = now(); d = vx("point", "get", pid)["disks"]
        frozen = next(x["disk"] for x in d if x["name"] == "boot") if isinstance(d, list) else d["boot"]
        c = vx("disk", "copy", frozen, "--name", "speedtest2-copy", "--label", "speedtest2=1")["id"]; s["disks"].append(c); save(s)
        vx("disk", "wait", c); t1 = now()
        m = vx("machine", "create", c, "--point", pid, "--name", f"speedtest2-fork{k+1}", "--label", "speedtest2=1", "--wait", timeout=90)["id"]
        t2 = now(); s["machines"].append(m); save(s)
        p = Probe(m, 18090+k); t3 = p.ready(); n0 = p.s[0][2]
        while p.s[-1][2] == n0 and now()-t3 < 30: time.sleep(.002)
        t4 = now(); time.sleep(1)
        note(kind="restore", point=pid, point_number=pts.index(pid)+1, disk_copy_s=round(t1-t0, 2), machine_running_s=round(t2-t0, 2),
             first_answer_s=round(t3-t0, 2), writing_again_s=round(t4-t0, 2), counter_at_start=n0, still_writing=p.s[-1][2] > n0, **h)
        p.close(); vx("machine", "stop", m, "--wait"); vx("machine", "remove", m, "--disks", "all")
        s["machines"].remove(m); s["disks"].remove(c); save(s); time.sleep(3)

def clean():
    s = load()
    for m in list(s["machines"]):
        vx("machine", "stop", m, "--wait"); vx("machine", "remove", m); s["machines"].remove(m); save(s)
    for i, p in enumerate(list(s["points"])):
        vx("point", "remove", p); s["points"].remove(p); save(s); time.sleep(.3)
    for d in list(s["disks"]): vx("disk", "remove", d); s["disks"].remove(d); save(s)
    time.sleep(10); note(kind="after_clean", pool_free=node()["poolFree"], left=s)

if __name__ == "__main__":
    c, a = sys.argv[1], [int(x) for x in sys.argv[2:]]
    {"setup": setup, "manual": manual, "loop": loop, "restore": lambda n=3: restore(n), "clean": clean}[c](*a)
