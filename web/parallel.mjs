import {estimateSmiles} from "./smiles.mjs";

// The worker receives face measurements only. Never copy video, gaze decisions,
// camera calibration, 3D templates or clinician labels into smile analysis.
export function smileInput({timestamp_ms, head, reason, passes, tracking, expression,
                             expression_passes, left, right, fitted}) {
  return {timestamp_ms, head, reason, passes, tracking:{paired_crop:tracking?.paired_crop},
    expression, expression_passes, left, right, fitted:{lids:fitted?.lids}};
}

// Start before the synchronous gaze review. Changing a gaze option, comparing
// labels or running a movement review must not launch another smile analysis.
export class SmileAnalysis {
  clear() {
    this.cancel?.();
    this.track = this.result = this.pending = this.cancel = null;
  }

  start(track, durationMs) {
    if (track === this.track && durationMs === this.durationMs) return this.pending;
    this.clear();
    this.track = track;
    this.durationMs = durationMs;
    this.pending = new Promise((resolve, reject) => {
      let worker, timer, finished = false;
      const close = () => {
        finished = true;
        clearTimeout(timer);
        worker?.terminate();
        this.cancel = null;
      };
      this.cancel = () => {
        close();
        resolve(null);
      };
      const complete = (data, mode) => {
        if (finished) return;
        close();
        this.result = {...data, mode};
        resolve(this.result);
      };
      const fallback = () => {
        if (finished) return;
        try {
          complete(estimateSmiles(track.observations, durationMs), "local fallback");
        } catch (error) {
          close();
          reject(error);
        }
      };
      try {
        worker = new Worker(new URL("./smile-worker.mjs", import.meta.url), {type:"module"});
        worker.onmessage = event => complete(event.data, "parallel worker");
        worker.onerror = event => {
          event.preventDefault();
          fallback();
        };
        worker.onmessageerror = fallback;
        timer = setTimeout(fallback, 60000);
        worker.postMessage({observations:track.observations.map(smileInput), durationMs});
      } catch {
        queueMicrotask(fallback);
      }
    });
    return this.pending;
  }
}
