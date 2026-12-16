"""Optional machine-wide load samples for a local, instrumented benchmark."""
from collections import defaultdict
import csv
import os
from pathlib import Path
import shutil
import statistics
import subprocess
import threading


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
    fields = "index,name,utilization.gpu,utilization.decoder,memory.used,memory.total"
    command = [executable, "--query-gpu=" + fields, "--format=csv,noheader,nounits"]
    try:
        result = subprocess.run(command, capture_output=True, timeout=2, check=True,
                                text=True, errors="replace",
                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    except (OSError, subprocess.SubprocessError):
        return []
    samples = []
    for row in csv.reader(result.stdout.splitlines(), skipinitialspace=True):
        if len(row) != 6:
            continue
        item = {"index": row[0], "name": row[1]}
        for key, value in zip(("gpuPct", "decoderPct", "usedMiB", "totalMiB"), row[2:]):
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
        return {"scope": "whole machine, including other programs", "cpuPct": summary(self.cpu),
                "nvidia": [{"index": index, "name": name, **{k: summary(v) for k, v in counts.items()}}
                           for (index, name), counts in self.gpus.items()]}
