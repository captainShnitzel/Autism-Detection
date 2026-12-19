"""Optional machine-wide load samples for a local, instrumented benchmark."""
from collections import defaultdict
import csv
import os
from pathlib import Path
import shutil
import statistics
import subprocess
import threading
import time

try:
    import psutil
except ImportError:
    psutil = None


class ProcessCounters:
    """Sample the server and its descendants. RSS can include shared pages."""
    def __init__(self):
        self.previous = {}
        self.last = time.monotonic()
        self.metrics = defaultdict(list)

    def sample(self):
        if not psutil:
            return
        try:
            current = {}
            root = psutil.Process()
            now = time.monotonic()
            seconds = max(now - self.last, .001)
            rss = threads = 0
            rates = defaultdict(float)
            for proc in [root, *root.children(recursive=True)]:
                try:
                    with proc.oneshot():
                        key = proc.pid, proc.create_time()
                        ct = proc.cpu_times()
                        rss += proc.memory_info().rss
                        threads += proc.num_threads()
                        counters = {"cpuCorePct": (ct.user+ct.system)*100}
                        if hasattr(proc, "io_counters"):
                            io = proc.io_counters()
                            counters.update(readMiBs=io.read_bytes/2**20, writeMiBs=io.write_bytes/2**20)
                    current[key] = counters
                    for name, value in counters.items():
                        prior = self.previous.get(key, {}).get(name)
                        if prior is not None and value >= prior:
                            rates[name] += (value-prior)/seconds
                except (OSError, psutil.Error):
                    continue
            mem = psutil.virtual_memory()
            rates.update(rssMiB=rss/2**20, availableMiB=mem.available/2**20,
                         ramUsedMiB=(mem.total-mem.available)/2**20, threads=threads)
            for name, value in rates.items():
                self.metrics[name].append(value)
            self.last, self.previous = now, current
        except (OSError, psutil.Error):
            pass



def cpu_times():
    """Return cumulative idle and total ticks from the host, or no sample."""
    try:
        if os.name == "nt":
            import ctypes
            idle, kernel, user = (ctypes.c_uint64() for _ in range(3))
            ok = ctypes.windll.kernel32.GetSystemTimes(
                ctypes.byref(idle), ctypes.byref(kernel), ctypes.byref(user))
            return (idle.value, kernel.value + user.value) if ok else None
        with Path("/proc/stat").open(encoding="ascii") as stream:
            ticks = [int(t) for t in stream.readline().split()[1:9]]
        return ticks[3] + ticks[4], sum(ticks)
    except (OSError, ValueError, IndexError, AttributeError):
        return None


def sample_nvidia(executable):
    """No device IDs, machine names, application lists or recording paths."""
    fields = "index,name,utilization.gpu,utilization.decoder,memory.used,memory.total,utilization.encoder"
    command = [executable, "--query-gpu=" + fields, "--format=csv,noheader,nounits"]
    try:
        result = subprocess.run(command, capture_output=True, timeout=2, check=True,
                                text=True, errors="replace",
                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except (OSError, subprocess.SubprocessError):
        return []
    samples = []
    for row in csv.reader(result.stdout.splitlines(), skipinitialspace=True):
        if len(row) not in (6, 7):
            continue
        item = {"index": row[0], "name": row[1]}
        for key, value in zip(("gpuPct", "decoderPct", "usedMiB", "totalMiB", "encoderPct"), row[2:]):
            try:
                item[key] = int(value)
            except ValueError:
                continue  # Unsupported counters must stay missing.
        samples.append(item)
    return samples


def summary(values):
    if not values:
        return None
    return {"samples": len(values), "mean": round(statistics.mean(values), 2),
            "peak": round(max(values), 2)}


class LoadMonitor:
    """Sample once a second outside the inference thread. No disk output."""
    def __init__(self):
        self.stop = threading.Event()
        self.cpu = []
        self.process = ProcessCounters()
        self.gpus = defaultdict(lambda: defaultdict(list))
        self.smi = shutil.which("nvidia-smi")
        self.worker = threading.Thread(target=self.sample, daemon=True)

    def __enter__(self):
        self.worker.start()
        return self

    def __exit__(self, *exc):
        self.stop.set()
        self.worker.join()

    def sample(self):
        last = cpu_times()
        while not self.stop.is_set():
            self.process.sample()
            if self.smi:
                for row in sample_nvidia(self.smi):
                    key = (row.pop("index"), row.pop("name"))
                    for metric, value in row.items():
                        self.gpus[key][metric].append(value)
            if self.stop.wait(1):
                break
            current = cpu_times()
            if current and last and current[1] > last[1]:
                usage = 100 * (1 - (current[0] - last[0]) / (current[1] - last[1]))
                if 0 <= usage <= 100:
                    self.cpu.append(usage)
            last = current

    def report(self):
        return {"scope": "CPU, available RAM and GPU are system-wide. Process CPU sums logical cores.",
                "processTree": {k: summary(v) for k, v in self.process.metrics.items()}, "cpuPct": summary(self.cpu),
                "nvidia": [{"index": index, "name": name, **{k: summary(v) for k, v in counts.items()}}
                           for (index, name), counts in self.gpus.items()]}
