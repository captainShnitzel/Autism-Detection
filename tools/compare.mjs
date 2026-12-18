// Replay one compressed track locally. No media or reference labels are uploaded.
import {readFileSync} from "node:fs";
import {gunzipSync} from "node:zlib";
import {pathToFileURL} from "node:url";
import {parseArgs} from "node:util";
import {compareIntervals,parseIntervals} from "../web/intervals.mjs";
import {parseFrameLabels,scoreFrames} from "../web/framescore.mjs";
import {reviewGaze,defaults} from "../web/review.mjs";
import {detectGaze} from "../web/gaze.mjs";
import {compareEvents, lastTowardBoundaries, exclusionMask, parseCameraIntervals, parseTimes,
  defaultIntervalToleranceMs, defaultPointToleranceMs} from "../web/validation.mjs";

const usage = 'node tools/compare.mjs track.json.gz duration-ms ("departure times" | --intervals away.txt) ' +
  '[--camera "start-end,start-end"] [--starts "onset times"] [--tolerance-ms N] [--frames labels.csv] [--history]';

export function benchmark(track, {durationMs, departures, awayIntervals, starts, frameLabels, cameraIntervals = [],
  toleranceMs = awayIntervals ? defaultIntervalToleranceMs : defaultPointToleranceMs, history=true}) {
  const {gaze, observations} = track;
  if (awayIntervals) {
    if (departures != null) throw new Error("Choose departure times or an interval file.");
    departures = awayIntervals.map(pair => pair[0]);
  }
  if (!Number.isSafeInteger(durationMs) || durationMs <= 0) throw new Error("Use a positive duration in ms.");
  if (!Number.isSafeInteger(toleranceMs) || toleranceMs < 0) throw new Error("Invalid tolerance in ms.");
  if (!Array.isArray(gaze) || !gaze.length || !Array.isArray(observations) ||
      observations.length !== gaze.length || gaze.some((row, i) =>
        !Number.isSafeInteger(row?.[0]) || row[0] < 0 || row[0] >= durationMs ||
        (i && row[0] <= gaze[i-1][0]) || observations[i]?.timestamp_ms !== row[0])) {
    throw new Error("Check the clip duration, gaze track and frame timestamps.");
  }
  const {keep, overlap, scoredMs} = exclusionMask(cameraIntervals, durationMs, toleranceMs);
  if (!scoredMs) throw new Error("No time remains outside the padded calibration intervals.");
  function score(events, labels) {
    const scored = events.filter(event => keep(event.startMs));
    const refs = labels.filter(keep);
    return {total: events.length, scored: scored.length, referenceCount: refs.length,
      ...compareEvents(scored, refs, toleranceMs)};
  }

  const control = {estimator: "legacy", socketDown: false, enhancedMotion: false};
  const adaptive = {...control, estimator: "adaptive"};
  const combined = {...adaptive, socketDown: true};
  const full = {...combined, enhancedMotion: true};
  const geometry = {...control, estimator: "geometry"};
  const geometryDown = {...geometry, socketDown: true};
  const partial = {...geometryDown, partialDown: true};
  const review = {...partial, supportedGapsOnly: true, enhancedMotion: true};
  const lids = {...review, reviewLids:true};
  const turns = {...lids,sideTurns:true};
  const previous = {...control, enhancedMotion:true, sideTurns:true};
  const opening = {...defaults};
  // The programmatic benchmark keeps old variants available for regression
  // tests. The CLI only includes those arms on an explicit --history request.
  const arms = {opening, unstabilized:{...opening,stabilize:false}};
  if (history) Object.assign(arms, {previous, control, independent: {...control, estimator: "independent"},
    adaptive, socketDown: {...control, socketDown: true}, combined, full, geometry, geometryDown, partial, review, lids, turns});
  if (cameraIntervals.length) {
    arms.openingCalibrated = {...opening, cameraIntervals};
    arms.unstabilizedCalibrated = {...arms.unstabilized, cameraIntervals};
  }
  if (history && cameraIntervals.length) {
    arms.calibrated = {...full, cameraIntervals};
    arms.turnsCalibrated = {...turns, cameraIntervals};
    arms.lidsCalibrated = {...lids, cameraIntervals};
    arms.reviewCalibrated = {...review, cameraIntervals};
    arms.controlCalibrated = {...control, cameraIntervals};
  }

  const variants = {};
  for (const [name, options] of Object.entries(arms)) {
    const start = performance.now();
    const r = Object.hasOwn(options, "stabilize")
      ? reviewGaze(track, durationMs, "camera", options)
      : detectGaze(gaze, durationMs, "camera", observations, true, true, true, true, true, options);
    const elapsedMs = performance.now() - start;
    // Match the app's scorable-time definition, including its exclusion of inferred away time.
    let observableMs = r.observableMs;
    for (const s of r.spans) if (s.kind !== "uncertain") observableMs -= overlap(s.startMs, s.endMs);
    for (const f of r.frames) if (f.inferred && f.kind === "away") observableMs += overlap(f.time, f.end);
    const toward = r.intervals.filter(s => s.startMs > 0);
    const motionFrames = {};
    for (const f of r.frames) {
      const label = f.motion.refined;
      if (label) motionFrames[label] = (motionFrames[label] ?? 0) + 1;
    }
    const disengagements=score(r.events,departures);
    variants[name] = {
      options, elapsedMs, gapPolicy:r.gapPolicy, endpointOnlyGaps:r.candidates.length,
      supportedGaps:r.recovered.length, cameraBias: r.cameraBias ?? null, observableMs, coverage: observableMs / scoredMs,
      fullClipCoverage: r.observableMs / durationMs,
      fullClipDiagnostics: {estimator: r.estimator, candidatesUsed: r.candidatesUsed, conflicts: r.conflicts,
        recoveredDirections: r.recoveredDirections, socket: r.socket, lids: r.lids, turns: r.turns, motionFrames},
      disengagements,
      ...(awayIntervals ? {awayIntervals: compareIntervals(r.events, awayIntervals, toleranceMs, cameraIntervals, durationMs)} : {}),
      unmatchedPerScorableMinute: observableMs>0 ? disengagements.fp*60000/observableMs : null,
      ...(frameLabels ? {frameScores: scoreFrames(r,frameLabels,keep)} : {}),
      lastTowardBoundaries: score(lastTowardBoundaries(r.events),departures),
      towardStarts: score(toward, starts ?? departures),
      observedStarts: score(toward.filter(s => s.startObserved), starts ?? departures),
    };
  }
  const candidateFrames = observations.filter(o => o.fitted?.candidate?.gaze).length;
  return {
    durationMs, scoredMs, toleranceMs, frames: gaze.length,
    candidateFrames,
    onsetReference: starts ? "Separate onset labels" : "Timing check against departures only",
    notes: [
      ...(!candidateFrames ? ["No independent eye candidates. Check the track version and fit quality before comparing estimators."] : []),
      "Last-toward boundaries give an alternative timing for the same departures. A gap makes the time uncertain.",
      "Toward starts exclude time zero and include tracking resumptions. Observed starts require a preceding away state.",
      "Each variant excludes all camera intervals plus tolerance on both sides from event scoring and coverage.",
      ...(awayIntervals ? ["Interval matches require overlapping spans and both boundaries within tolerance. Inferred gaps count in span overlap and are excluded from observable time."] : []),
      "Timing measures replay of cached observations. All scores describe agreement on this clip.",
    ],
    variants,
  };
}

function main() {
  const {values, positionals} = parseArgs({allowPositionals: true, options: {
    history:{type:"boolean", default:false}, intervals: {type:"string"}, frames: {type:"string"}, starts: {type: "string"}, camera: {type: "string", default: ""},
    "tolerance-ms": {type: "string"}, help: {type: "boolean"},
  }});
  if (values.help) return console.log(usage + "\nEnter reference and camera times in seconds or mm:ss.sss." +
    "\nThe default tolerance is ±" + defaultIntervalToleranceMs + " ms on both interval boundaries" +
    " and ±" + defaultPointToleranceMs + " ms for point-only runs.");
  if (positionals.length !== (values.intervals == null ? 3 : 2)) throw new Error(usage);
  const [path, duration, times] = positionals;
  const durationMs = Number(duration);
  const track = JSON.parse(gunzipSync(readFileSync(path)));
  const output = benchmark(track, {
    history:values.history, durationMs,
    toleranceMs: values["tolerance-ms"] == null ? undefined : Number(values["tolerance-ms"]),
    ...(values.intervals == null ? {departures: parseTimes(times, durationMs)} :
      {awayIntervals: parseIntervals(readFileSync(values.intervals,"utf8"), durationMs)}),
    frameLabels: values.frames == null ? undefined : parseFrameLabels(readFileSync(values.frames,"utf8"),durationMs),
    starts: values.starts == null ? undefined : parseTimes(values.starts, durationMs),
    cameraIntervals: parseCameraIntervals(values.camera, durationMs),
  });
  console.log(JSON.stringify(output, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(); }
  catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
