"""Local resource admission for isolated tracking processes, independent of labels."""
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass, field
import itertools
import os
import queue
import shutil
import subprocess
import threading
import time

from frame_store import setting
from load_monitor import sample_nvidia

_current = ContextVar("scheduled_job", default=None)


@dataclass(eq=False)
class Job:
    kind: str
    key: str
    cancelled: threading.Event = field(default_factory=threading.Event)
    lock: threading.Lock = field(default_factory=threading.Lock)
    process: object = None
    options: dict = field(default_factory=dict)
    submitted: float = field(default_factory=time.monotonic)
    wait: float = 0

    def cancel(self):
        self.cancelled.set()
        with self.lock:
            if self.process and self.process.poll() is None:
                try:
                    self.process.terminate()
                except OSError:
                    pass


def checkpoint():
    job = _current.get()
    if job and job.cancelled.is_set():
        raise ValueError("Analysis cancelled.")


def worker_options():
    job = _current.get()
    return job.options.copy() if job else {}


def preference():
    return worker_options().get("GAZE_DEVICE", os.getenv("GAZE_DEVICE", "auto")).lower()


def metrics():
    job = _current.get()
    if not job:
        return {}
    return {"queueSeconds": round(job.wait, 4), "threadBudget": int(job.options["GAZE_THREADS"]),
            "frameBufferMiB": int(job.options["GAZE_BUFFER_MIB"]),
            "admission": job.options.get("GAZE_ADMISSION", "normal")}


@contextmanager
def launch(*args, **kwargs):
    checkpoint()
    job = _current.get()
    if job:
        kwargs["env"].update(job.options)
    with subprocess.Popen(*args, **kwargs) as proc:
        if job:
            with job.lock:
                job.process = proc
            if job.cancelled.is_set():
                job.cancel()
        try:
            yield proc
            checkpoint()
        finally:
            if job:
                with job.lock:
                    job.process = None


def free_mib():
    smi = shutil.which("nvidia-smi")
    if not smi:
        return None
    for card in sample_nvidia(smi):
        if "totalMiB" in card and "usedMiB" in card:
            return card["totalMiB"] - card["usedMiB"]
    return None


class Scheduler:
    """Face and arm jobs have independent tracking state. Never wait for arms
    before running face. A worker waiting for a face result holds no process.
    """
    def __init__(self):
        self.jobs = set()
        self.lock = threading.Lock()
        self.counter = itertools.count()
        self.pending = queue.PriorityQueue()
        self.threads = []
        self.stopped = False
        self.reserved = 0

    def submit(self, kind, key, fn, *args):
        job = Job(kind, key)
        with self.lock:
            if self.stopped:
                raise RuntimeError("Analysis server is stopping.")
            self.jobs.add(job)
            self.pending.put(({"face":0, "arms":1, "research":2}[kind], next(self.counter), job, fn, args))
            # Face, arms and model inference can share the same immutable frames.
            if len(self.threads) < 3:
                worker = threading.Thread(target=self._run, name="analysis-dispatch", daemon=True)
                self.threads.append(worker)
                worker.start()
        return job

    def admit(self, job):
        cpu = max(1, (os.cpu_count() or 2)-1)
        with self.lock:
            shared = any(other is not job and other.key == job.key for other in self.jobs)
        divisor = 3 if shared and job.kind == "research" else 1 if job.kind == "research" else 2
        threads = max(1, min(setting("GAZE_THREADS", 6), cpu//divisor))
        options = {k:str(threads) for k in ("GAZE_THREADS", "OMP_NUM_THREADS", "MKL_NUM_THREADS")}
        options.update(OPENBLAS_NUM_THREADS="1", GAZE_BUFFER_MIB="0")
        job.options = options
        if preference() == "cpu" or job.cancelled.is_set():
            return 0
        free = free_mib()
        if free is None:
            options["GAZE_BUFFER_MIB"] = "256"
            return 0
        with self.lock:
            spare = free - max(2048,setting("GAZE_RESERVE_MIB", 2560)) - self.reserved
            model = 2048 if job.kind == "research" else 512
            if spare < model + 256:
                options.update(GAZE_DEVICE="cpu", GAZE_ADMISSION="low GPU memory")
                return 0
            buffer = min(1024, max(256,(spare-model)//3))
            options["GAZE_BUFFER_MIB"] = str(buffer)
            self.reserved += model + buffer
            return model + buffer

    def _run(self):
        while True:
            _, _, job, fn, args = self.pending.get()
            if job is None:
                return
            token = _current.set(job)
            amount = 0
            try:
                amount = self.admit(job)
                job.wait = time.monotonic() - job.submitted
                fn(*args)
            finally:
                _current.reset(token)
                with self.lock:
                    self.reserved -= amount
                    self.jobs.discard(job)

    def cancel(self, key):
        with self.lock:
            jobs = [job for job in self.jobs if job.key == key]
        for job in jobs:
            job.cancel()
        return len(jobs)

    def close(self):
        with self.lock:
            if self.stopped:
                return
            self.stopped = True
            jobs = list(self.jobs)
            for _ in self.threads:
                self.pending.put((99,next(self.counter),None,None,None))
        for job in jobs:
            job.cancel()
        for worker in self.threads:
            worker.join(timeout=5)
