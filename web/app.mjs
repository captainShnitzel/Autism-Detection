import {movementReview} from "./movement.mjs";
import {expressionReview} from "./smiles.mjs";
import {SmileAnalysis} from "./parallel.mjs";
import {clipSummary, reviewLabels, frameAt} from "./overlay.mjs";
import {exportMP4} from "./export.mjs";
import {installBatchQueue,readAnnotations} from "./batch.mjs";
import {parseVisual, annotationReadiness, compareAnnotations, copy, reviewSheet} from "./annotations.mjs";
import {installClinicalPanel} from "./clinical-panel.mjs";
import {endReasons, rollingRate, summarize, timecode} from "./metrics.mjs";
import {drawEyeOverlay, drawTimeline, drawReviewLanes, reviewTimeAtPointer, timeAtPointer} from "./charts.mjs";
import {parseFrameLabels, scoreFrames, prediction} from "./framescore.mjs";
import {frameText, frameCsv, runCsv, comparisonCsv, methodColumns, methodValues, trackingState} from "./diagnostics.mjs";
import {parseIntervals, compareIntervals} from "./intervals.mjs";
import {parseCameraIntervals, lastTowardBoundaries, exclusionMask, parseTimes, tolerances, compareEvents,
  intervalTolerances, defaultIntervalToleranceMs, defaultPointToleranceMs} from "./validation.mjs";
import {drawModel} from "./charts.mjs";
import {drawDensity} from "./fusion.mjs";
import {defaults, reviewGaze, reviewColumns, version} from "./review.mjs";
import {references} from "./gaze.mjs";

const field = id => document.getElementById(id);
field("release").textContent = "v" + version + " · Clinician review v0.3.9";
document.title = "Annotation review · Gaze Review v" + version;
const video = field("video");
const timeline = field("timeline");
const reference = field("reference");
let publishing=false;
const annotation = {visual:null, sheet:null, preview:null, error:"", epoch:0};
const rolling = field("rolling");
const metrics = ["gaze-time", "looks", "breaks", "range-rate", "coverage", "gaze-share"];
const exports = ["export-events", "export-intervals", "export-summary", "export-rate", "export-frames", "export-run", "export-gaps"];
const state = {
  project: null, busy: false, faceEnabled: false, phase: "idle", timer: null,
  cameraIntervals: [], references: {},
  run: null, scores: null, durationMs: 0, track: null, result: null, ratePoints: [],
};

const smiles = new SmileAnalysis();
const lanes = field("review-lanes");
let renderVersion = 0;
const clinic = installClinicalPanel({field, state, reference, request, seekButton, exportCsv, syncControls, drawOverlay, syncGpuWorker, refreshSummary, renderResults, readControls});
const currentMs = () => Math.round((video.currentTime || 0) * 1000);
const seconds = ms => (ms / 1000).toFixed(3);
const rateText = rate => rate === null ? "—" : rate.toFixed(2);
const percentage = (part, total) => total > 0 ? `${(part * 100 / total).toFixed(1)}%` : "—";

for (const [id, item] of Object.entries(references)) {
  reference.add(new Option(item.label, id));
}

async function request(url, body) {
  const options = body === undefined ? {} : {
    method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body),
  };
  const response = await fetch(url, options);
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.error || "The project could not be loaded.");
  return payload;
}

function notice(message = "") {
  field("notice").hidden = !message;
  field("notice").textContent = message;
}

function syncControls() {
  const pending = state.trackingArms || state.trackingScene || state.profileTrial;
  for (const id of ["play", "back", "forward", "seek", "mute"]) field(id).disabled = !state.durationMs;
  for (const id of ["open", "source-path", "recent", "batch-open"]) field(id).disabled = processing();
  reference.disabled = rolling.disabled = !state.durationMs || state.busy;
  field("show-overlay").disabled = !state.result;
  field("show-tracking").disabled = !state.result;
  field("show-arms").disabled = !state.result || !state.run?.limbs?.joints;
  field("export-tracking").disabled = !state.result || state.busy;
  field("export-comparison").disabled = pending || state.busy || !state.scores?.some(score=>score.rows.length);
  field("export-mp4").disabled = state.busy || pending || state.phase !== "ready" || !state.result;
  syncAnnotations();
  field("scene-run").disabled = field("movement-run").disabled = state.busy || pending;
  field("analyze").hidden = !state.faceEnabled || state.phase !== "error";
  field("rerun").hidden = !state.result || state.phase !== "ready" || !state.faceEnabled;
  field("rerun").disabled = field("analyze").disabled = state.busy || pending;
  field("load-intervals").disabled = field("compare").disabled = !state.result || state.busy;
  field("recover").disabled = !state.result || state.busy;
  field("mesh").disabled = !state.result || state.busy || !state.track?.scene?.template;
  field("fit-eyes").disabled = field("mesh").disabled || !field("mesh").checked || !state.track?.scene?.eyes;
  const fitOff=field("fit-eyes").disabled || !field("fit-eyes").checked;
  const cameraOff=fitOff || reference.value!=="camera";
  field("estimator").disabled=fitOff;
  field("restore-defaults").disabled = field("stabilize").disabled = !state.result || state.busy;
  field("score-labels").disabled = !state.result || state.busy;
  field("side-turns").disabled = cameraOff;
  const recommended = Object.entries(readControls()).every(([key,value])=>defaults[key]===value);
  field("preset-note").textContent = "v" + version + (recommended ? " · Recommended settings" : " · Custom settings") +
    (state.cameraIntervals.length ? " · Reset keeps calibration windows" : "");
  field("camera-apply").disabled=field("camera-intervals").disabled=cameraOff;
  field("camera-clear").disabled=state.busy || !state.result;
  field("confirm-returns").disabled = !state.result || state.busy;
  field("fusion").disabled = !state.result || state.busy || reference.value !== "camera";
  for (const id of [...exports,"clinical-summary","clinical-export","expression-export","scene-save"])
    field(id).disabled = !state.result || state.busy || pending;
}

function plotOptions() {
  return {
    profileMarkers: state.run?.limbs?.profileReview?.markers,
    armJoints: field("show-arms").checked ? state.run?.limbs?.joints : null,
    showEyes: field("eye-dots").checked,
    showMouth: field("mouth-dots").checked,
    showHead: field("head-vector").checked,
    showGaze: field("gaze-vector").checked,
    vectorScale: Number(field("vector-scale").value),
    radius: Number(field("marker-size").value),
    opacity: Number(field("marker-opacity").value) / 100,
  };
}

function drawOverlay(time = video.currentTime) {

  const ms = Math.round(time * 1000);
  const result = state.result;
  const overlay = field("overlay");
  overlay.hidden = !result || !field("show-tracking").checked;
  field("review-labels").hidden = !result || !field("show-overlay").checked;
  field("clip-summary").hidden = field("review-labels").hidden;
  if (!result) return;
  const labels = reviewLabels(result, ms);
  if (!field("review-labels").hidden) {
    field("arm-label").hidden=labels.length<3;
    for (const [i, id] of ["gaze-label","smile-status","arm-label"].slice(0,labels.length).entries()) {
      const node = field(id);
      if (node.dataset.kind !== labels[i].kind || node.textContent !== labels[i].text) {
        node.dataset.kind = labels[i].kind;
        node.textContent = labels[i].text;
      }
    }
  }
  const options = {frames:result.frames, ...plotOptions()};
  if (!overlay.hidden) drawEyeOverlay(overlay, video, state.track, time, labels[0].kind, options);
  if (field("diagnostics").open) {
    const tracking = drawEyeOverlay(field("position-plot"), video, state.track, time, labels[0].kind, options);
    const frame = result.frames[tracking?.index];
    const expression = frameAt(result.expressions.frames, ms);
    const lipCount = state.track.lipSamples?.[tracking?.index]?.filter(Boolean).length ?? 0;
    const scores = state.track.observations?.[tracking?.index]?.expression;
    const cheek = result.expressions.method === "cheekSquint" ? expression?.cheek : expression?.lift;
    const activity = (value, flag) => !Number.isFinite(value) ? "unavailable" : flag ? "active" : "inactive";
    const angles = frame?.motion?.gazeVector
      ? frame.fusedAngles ?? frame.obs?.meshAngles ?? state.track.gaze[tracking.index] : null;
    const degrees = n => Number.isFinite(n) ? n.toFixed(1)+"°" : "—";
    const reading = n => Number.isFinite(n) ? n.toFixed(3) : "—";
    field("position-info").textContent = [
      "Gaze yaw " + degrees(angles?.[1]) + " / pitch " + degrees(angles?.[2]),
      "Lip points " + lipCount + " / " + (state.track.lipIndices?.length ?? 0),
      "Mouth (AU12) " + activity(expression?.mouth, expression?.au12) + " · intensity " + reading(expression?.mouthIntensity),
      "Mouth smile L / R " + reading(scores?.smileLeft) + " / " + reading(scores?.smileRight),
      "Eye region (AU6) " + activity(cheek, expression?.au6) + " · " + result.expressions.method + " " + reading(cheek),
      "Quality (mouth / eye region) " + reading(expression?.mouthQuality) + " / " + reading(expression?.cheekQuality),
      "Smile analysis · " + result.expressions.mode,
    ].join(" · ");
    const [evidence, quality, signals, recovery] = frameText(frame);
    field("frame-evidence").textContent = evidence;
    field("frame-tracking").textContent = signals;
    field("frame-recovery").textContent = recovery;
    field("frame-recovery").hidden = !recovery;
    field("frame-quality").textContent = quality;
    const model = frame?.obs?.meshActive ? frame.obs.mesh : null;
    const temporal = frame?.obs?.temporal;
    if (field("scene-panel").open) drawModel(field("scene"),state.track?.scene?.template,
      model ?? temporal, Number(field("orbit").value), frame?.obs?.fitActive ? state.track.scene.eyes : null);
    const m = frame?.motion;
    const fmt = (v, unit) => Number.isFinite(v) ? v.toFixed(2) + unit : "—";
    const vector = v => v ? "[" + v.map(x => x.toFixed(2)).join(", ") + "]" : "—";
    const lid = k => {
      const profile = model?.lids?.[k];
      return profile ? fmt(profile.visible * 100,"%") : "—";
    };
    field("fit-frame").textContent = [
      "Movement — " + (m?.refined ?? m?.pattern ?? "unavailable"),
      "Gaze speed " + fmt(m?.angularSpeed,"°/s"),
      ...(frame?.obs?.fitActive ? [
        "Estimated visible iris (R/L) " + lid("right") + " / " + lid("left"),
        "Eye rotation speed (R/L) " + fmt(model?.rightSpeed,"°/s") + " / " + fmt(model?.leftSpeed,"°/s"),
        "Filter uncertainty " + fmt(model?.sigma, "°"),
      ] : []),
    ].join(" · ");
    field("motion-info").textContent = [
      frame?.obs?.directionSource ? "Source " + frame.obs.directionSource.replaceAll("_"," ") +
        " · Model difference " + fmt(frame.obs.modelDelta,"°") :
        state.result?.estimator === "legacy" ? "Control blend" : "No model comparison",
      frame?.obs?.meshActive && state.result.estimator==="geometry" ? "Eye rays for inspection only" :
      model?.gaze ? "3D contribution " + fmt(100*frame.obs.meshWeight,"%") : "Original eye estimate or unavailable",
      model ? "3D fit error " + fmt(model.error," spans") : temporal ? "Inferred 3D orientation" :
        frame?.obs?.head ? "Original pose" : "No head orientation",
      model?.gaze ? "Right " + vector(model.right) + " · Left " + vector(model.left) : "No 3D eye pair",
      model?.vergence ? "Closest approach " + fmt(model.vergence.distance," spans") + " · miss " + fmt(model.vergence.miss," spans") : "Range unavailable",
      temporal ? "Dashed blue arrow for inferred head direction" : "Head " + vector(m?.headVector),
      "Gaze " + vector(m?.gazeVector),
      "Pixel weight " + fmt(frame?.pixelWeight, ""),
      ...(frame?.obs?.reliability ? [
        "Reliability weights (head / eyes) " + fmt(frame.obs.reliability.head, "") + " / " +
          fmt(frame.obs.reliability.eyes, "") + " (heuristic)",
      ] : []),
      "Head speed " + fmt(m?.head?.speed, "°/s"),
      "Head acceleration " + fmt(m?.head?.acceleration, "°/s²"),
      "Iris speed " + fmt(m?.eyes?.speed, " eye widths/s"),
      "Outward speed " + fmt(m?.fixation?.outward, "°/s"),
      !m?.fixation ? "Fixation unavailable" : m.fixation.stable ? "Stable direction" :
        m.fixation.departing ? "Moving off fixation" : "Fixation unconfirmed",
    ].join(" · ");
  }
}

function drawChart() {
  drawTimeline(timeline, state.result, state.ratePoints, currentMs(), state.durationMs);
}

function refreshPlayhead() {
  field("seek").value = String(currentMs());
  moveLanePlayhead(currentMs());
  field("clock").textContent = timecode(currentMs());
  field("play").textContent = video.paused ? "Play" : "Pause";
  drawChart();
}

function moveLanePlayhead(ms) {
  const fraction = state.durationMs ? Math.min(1, Math.max(0, ms / state.durationMs)) : 0;
  field("lane-position").style.left = (100 * fraction) + "%";
}

function jump(ms) {
  if (!state.durationMs) return;
  video.pause();
  video.currentTime = Math.max(0, Math.min(video.duration, ms / 1000));
  refreshPlayhead();
}

function seekButton(ms) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "table-action";
  button.textContent = timecode(ms);
  button.addEventListener("click", () => jump(ms));
  return button;
}

function refreshSummary() {
  const result=state.result;
  if (result) {
    result.limbs=movementReview(state.track,state.run?.limbs);
    if(result.rawExpressions) {
      result.expressions=expressionReview(result.rawExpressions,result.expressionRun,
        result.limbs?.profileReview);
      drawReviewLanes(lanes,result);
    }
  }
  field("clip-summary").replaceChildren(...(result ? clipSummary(result) : []).map(([kind, label, value]) => {
    const row = document.createElement("div");
    row.dataset.kind = kind;
    const name = document.createElement("dt");
    const reading = document.createElement("dd");
    name.textContent = label;
    reading.textContent = value;
    row.append(name, reading);
    return row;
  }));
}

async function renderResults() {
  const revision = ++renderVersion;
  const {track, durationMs} = state;
  let result = null;
  if (track && durationMs) {
    try {
      const expressions = smiles.start(track, durationMs);
      const options={...readControls(), cameraIntervals:state.cameraIntervals, sceneRun:state.run?.sceneRun};
      result = reviewGaze(track, durationMs, reference.value, options);
      result.rawExpressions = smiles.result ?? await expressions;
      result.expressions = result.rawExpressions;
      if (revision !== renderVersion) return;
    } catch (error) {
      if (revision !== renderVersion) return;
      result = null;
      smiles.clear();
      analysisFailed(state.project, error);
    }
  } else {
    smiles.clear();
  }
  state.result = result;
  field("assist-status").textContent=!result ? "" : result.sceneAssisted
    ? "PyAFAR and gaze assistance active for the camera target."
    : result.expressionRun ? "PyAFAR expression assistance active. Fixed-target gaze uses the standard track."
    : !state.run?.sceneRun ? "Standard review. Check model status above."
    : !field("assist").checked ? "Standard review. Model assistance is off."
    : state.run.sceneRun.autoFocus ? "Infant focus active. Inspect the side-view evidence separately when the full-face track is missing."
    : "Standard review. No compatible model evidence for this track and subject.";
  field("review-strip").hidden = !result;
  refreshSummary();
  clinic.render();
  // The remaining plots and diagnostics are independent of the review queue.
  syncAnnotations();
  const eventRows = field("event-rows");
  const intervalRows = field("interval-rows");
  eventRows.replaceChildren();
  intervalRows.replaceChildren();

  field("return-rows").replaceChildren();
  field("return-list").hidden = !result?.rejected.length;
  field("return-summary").textContent = "Unconfirmed returns (" + (result?.rejected.length ?? 0) + ")";
  for (const entry of result?.rejected ?? []) {
    const row = field("return-rows").insertRow();
    row.insertCell().append(seekButton(entry.startMs));
    row.insertCell().append(seekButton(entry.endMs));
    row.insertCell().textContent = seconds(entry.firmMs) + " s";
  }
  field("recovered-rows").replaceChildren();
  field("recovered-list").hidden = !result?.recovered.length;
  field("gap-rows").replaceChildren();
  field("gap-list").hidden = !result?.candidates.length;
  field("diagnostics").hidden = field("interval-note").hidden = !result;
  field("model-note").textContent = field("camera-note").textContent = "";
  field("fit-note").textContent = "";
  field("fit-detail").textContent = "";
  if (result) {
    const bias=result.cameraBias;
    field("model-note").textContent = [
      result.estimator==="legacy" ? "Control blend" : result.estimator==="geometry" ?
        "3D head and lids, original gaze direction before pixel correction" : result.candidatesUsed + " independent 3D pairs used",
      result.stabilized ? "Adaptive stabilization on" : "Stabilization off",
      result.turns ? result.turns.count + " frames inferred during side turns (" + result.turns.ms +
        " ms excluded from measured time)" : "",
      result.gapPolicy==="supported" ? result.candidates.length + " gaps set aside for review" : "",
    ].filter(Boolean).join(" · ");
    field("camera-note").textContent = !state.cameraIntervals.length ? "" :
      !bias ? "Camera calibration paused for this reference." :
      bias.active ? "Calibrated from " + bias.count + " frames in " + bias.windows +
        (bias.windows===1 ? " window." : " windows.") + " Head-relative correction (yaw, pitch) " + bias.offset.map(x=>(-x).toFixed(1)+"°").join(", ") + "." :
      "Calibration inactive. " + bias.reason;
    const run = state.run;
    const scene = state.track.scene;
    const camera = scene?.camera;
    field("fit-note").textContent = !scene?.eyes
      ? (scene?.fitStatus ?? "Eye fitting unavailable") + ". Using original estimates."
      : !field("mesh").checked ? "Enable 3D to use the fitted eye model."
      : "Changes use the existing measurements for this clip.";
    if (result.fittedHeads && camera) {
      const method = camera.method === "centered prior"
        ? "Camera intrinsics assumed (fit unavailable or rejected)" : "Estimated camera (" + camera.method + ")";
      field("fit-detail").textContent = [
        method, "Focal length " + Math.round(camera.f) + " px",
        "Optical center (" + Math.round(camera.cx) + ", " + Math.round(camera.cy) + ") px",
        "Eye radius (R/L) " + scene.eyes.right.radius + " / " + scene.eyes.left.radius + " eye widths",
        "Iris radius (R/L) " + scene.eyes.right.irisRadius + " / " + scene.eyes.left.irisRadius + " eye widths",
      ].join(" · ");
    }
    const states = result.frames.map(f => trackingState(f.obs).head);
    const headed = states.filter(s => ["measured","redetected","reverse","crop","body"].includes(s)).length;
    const inferredHeads = states.filter(s => s === "inferred").length;
    const twoEyes = result.frames.filter(f => f.obs?.eyes?.eyes_used === 2).length;
    drawDensity(field("density"), result.frames);
    field("tracking-stats").textContent = [
      (run.independentPairs ?? 0)+" independent eye pairs available · "+result.recoveredDirections+
        " missing directions recovered · "+result.conflicts+" model disagreements withheld",
      result.fittedHeads ? "Fitted model on " + result.fittedHeads + " frames" : "Eye fitting inactive",
      result.meshHeads ? "3D head fits " + result.meshHeads + " · 3D pairs applied to direction " + result.meshPairs : "3D model inactive",
      result.fusion ? "Pixel correction on " + result.fusion.adjusted + " frames · " + result.fusion.anchors +
        " calibration samples · " + result.fusion.resolved + " temporal ties resolved" : "Pixel correction inactive",
      (run.pixelPairs ?? 0) + " paired pixel measurements · " + (run.targetFrames ?? 0) + " color region frames",
      run.passes === 1 ? "Forward only" : "Reverse pass " + (run.reverseFrames ?? 0) + "/" + run.processed +
        " frames · " + (run.reverseRecovered ?? 0) + " directions recovered · " +
        (run.conflicts ?? 0) + " conflicts · " + (run.cropFits ?? 0) + " binocular crop fits",
      "Stable binocular time toward reference " + seconds(result.focus.reduce((n,s)=>n+s.endMs-s.startMs,0)) + " s",
      "Eye geometry uses 21 points per eye",
      (run.pairedCropFrames ?? 0) + " binocular estimates recovered from matching crops",
      run.cropMouthFrames == null ? "Reanalyze to enable independent mouth recovery" :
        run.cropMouthFrames + " additional mouth measurements from matching crops",
      "Head measurements " + percentage(headed, run.processed),
      states.filter(s => s === "redetected").length + " heads recovered by full-frame retry",
      inferredHeads + " interpolated head poses for display only",
      "Two usable eyes " + percentage(twoEyes, run.processed),
      "Inferred profile gaps " + seconds(result.inferredMs) + " s (excluded from coverage)",
    ].join(" · ");
    field("timing-stats").textContent = Object.entries(run.timingsSeconds ?? {})
      .map(([step, duration]) => step + " " + duration.toFixed(2) + " s").join(" · ");
    field("device-detail").textContent = [
      "MediaPipe " + run.mediaPipeVersion,
      run.systemLoad?.processTree?.rssMiB && "Process tree peak RSS " + run.systemLoad.processTree.rssMiB.peak + " MiB",
      run.systemLoad?.cpuPct && "System CPU mean " + run.systemLoad.cpuPct.mean + "%",
      ...Object.values(run.systemLoad?.nvidia ?? {}).map(g =>
        [g.gpuPct && "GPU mean " + g.gpuPct.mean + "%", g.usedMiB && "VRAM peak " + g.usedMiB.peak + " MiB"].filter(Boolean).join(" / ")), run.renderer, run.gpuFallback,
      run.webTaskMs != null && "Browser tasks " + (run.webTaskMs / 1000).toFixed(2) + " s within the steps above",
      run.gpuCalls != null && run.gpuCalls + " inference calls in " + run.gpuExchanges + " local exchanges",
      run.roundTripMs != null && (run.roundTripMs/1000).toFixed(2) + " s round trip including browser tasks",
      run.resultBytes != null && (run.resultBytes/1e6).toFixed(2) + " MB results",
      run.workerCpuSeconds != null && run.workerCpuSeconds.toFixed(2) + " CPU s in Python worker",
      run.prefetch != null && (run.prefetch ? "Decode overlap on" : "Decode overlap off"),
      run.pixelBytes != null && (run.pixelBytes / 1e9).toFixed(2) + " GB local pixel transfer",
      run.elapsedSeconds && (run.processed / run.elapsedSeconds).toFixed(1) + " frames/s",
    ].filter(Boolean).join(" · ");
    const recovered = result.events.filter(e => e.recovered).length;
    field("recovered-summary").textContent = "Supported gaps (" + result.recovered.length + ")";
    field("recovered-note").textContent = field("recover").value!=="none"
      ? "Included in the totals at the first observed away frame."
      : "Listed separately. Enable recovery above to include these estimates in totals and comparisons.";
    for (const gap of result.recovered) {
      const row = field("recovered-rows").insertRow();
      row.insertCell().append(seekButton(gap.startMs));
      row.insertCell().append(seekButton(gap.endMs));
      row.insertCell().textContent = seconds(gap.endMs - gap.startMs) + " s";
    }
    field("interval-note").textContent = result.intervals.length + " green intervals grouped into " +
      result.episodes + " estimated looks. " + (result.events.length - recovered) +
      " standard departures. " + recovered + " of " + (result.recovered.length + result.candidates.length) +
      " gaps over 150 ms counted. Observed starts require a preceding away state.";
    field("gap-summary").textContent = (result.gapPolicy==="all" ? "Counted gaps to review" : "Gaps held for review")
      + " (" + result.candidates.length + ")";
    field("gap-note").textContent = "Tracking could not verify the transition. " +
      (result.gapPolicy==="all" ? "These gaps count in totals." : "These gaps are excluded from totals.") +
      " Select the first time to inspect the preceding second.";
    for (const gap of result.candidates) {
      const row = field("gap-rows").insertRow();
      row.insertCell().append(seekButton(Math.max(0,gap.startMs-1000)));
      row.insertCell().append(seekButton(gap.startMs));
      row.insertCell().append(seekButton(gap.endMs));
      row.insertCell().textContent = seconds(gap.endMs - gap.startMs) + " s";
    }
    const summary = summarize(result.intervals, 0, result.durationMs);
    field("gaze-time").textContent = `${seconds(summary.gazeMs)} s`;
    field("looks").textContent = summary.starts;
    field("breaks").textContent = result.events.length;
    field("range-rate").textContent = rateText(summary.rate);
    field("coverage").textContent = percentage(result.observableMs, result.durationMs);
    field("gaze-share").textContent = percentage(summary.gazeMs, result.observableMs);
    field("clip-rate").textContent = `Clip average ${rateText(summary.rate)}`;
    state.ratePoints = rollingRate(result.intervals, result.durationMs, Number(rolling.value) * 1000);

    for (const event of result.events) {
      const row = eventRows.insertRow();
      const onset = row.insertCell();
      onset.append(seekButton(event.startMs));
      if (event.motionMs != null) onset.append(document.createElement("br"), "Movement ", seekButton(event.motionMs));
      if (event.recovered) onset.append(event.gapEvidence === "supported" ? " · supported" : " · endpoints only");
      if (event.gapMs) onset.append(` (after ${event.gapMs} ms gap)`);
      row.insertCell().textContent = `${seconds(event.endMs - event.startMs - (event.inferredMs ?? 0))} s`;
      row.insertCell().append(seekButton(event.endMs));
    }
    for (const interval of result.intervals) {
      const row = intervalRows.insertRow();
      row.insertCell().textContent = interval.episode;
      row.insertCell().append(seekButton(interval.startMs));
      row.insertCell().append(seekButton(interval.endMs));
      row.insertCell().textContent = `${seconds(interval.endMs - interval.startMs)} s`;
      row.insertCell().textContent = interval.recovered ? "Recovered after gap" : endReasons[interval.endReason];
    }
  } else {
    for (const id of metrics) field(id).textContent = "—";
    field("clip-rate").textContent = "Clip average —";
    state.ratePoints = [];
  }

  field("event-table").hidden = !result?.events.length;
  field("look-list").hidden = !result?.intervals.length;
  field("event-empty").hidden = Boolean(result?.events.length);
  field("event-empty").textContent = !result ? "Events appear after gaze analysis."
    : result.observableMs ? "No scorable disengagements detected." : "Gaze was uncertain throughout the clip.";
  if (state.scores) compare();
  if (state.frameLabels) showFrameScores();
  field("chart-detail").textContent = "";
  drawOverlay();
  drawChart();
  syncControls();
}

async function loadRecent() {
  const results = await request("/api/projects");
  state.faceEnabled = results.faceReady;
  const select = field("recent");
  select.replaceChildren(new Option("Recent projects", ""));
  for (const project of results.projects) {
    select.add(new Option(project.name + (project.available ? "" : " (source moved)"), project.id));
  }
  select.value = state.project?.id || "";
  syncControls();
}

function analysisFailed(project, error) {
  if (state.project !== project) return;
  state.phase = "error";
  syncGpuWorker(null);
  field("face-progress").hidden = true;
  field("face-status").textContent = "Gaze and smile analysis could not finish.";
  notice(error.message);
  syncControls();
}

function syncGpuWorker(url,id="gpu-worker-panel") {
  const panel=field(id);
  const address=typeof url==="string" && /^http:\/\/127\.0\.0\.1:[0-9]{1,5}\/[a-zA-Z0-9_-]+\/$/.test(url) ? url : null;
  if (!address) {
    panel.replaceChildren();
    panel.hidden=true;
    return;
  }
  if (panel.firstElementChild?.getAttribute("src")!==address) {
    const frame=document.createElement("iframe");
    frame.title="Local GPU analysis worker";
    frame.src=address;
    frame.referrerPolicy="no-referrer";
    panel.replaceChildren(frame);
  }
  panel.hidden=false;
}

async function updateAnalysis(start = false, force = false) {
  const project = state.project;
  if (!project?.available) return;
  try {
    const status = await request(`/api/analysis?id=${project.id}`, start && state.faceEnabled ? {force} : undefined);
    if (state.project !== project) return;
    state.phase = status.phase;
    if (start && state.faceEnabled && ["running","ready"].includes(status.phase)) {
      state.pendingArms=null;
      clinic.automaticArms();
      clinic.automaticScene();
    }
    syncGpuWorker(status.phase==="running" ? status.gpuWorker : null);
    const description = field("face-status");
    const progress = field("face-progress");
    progress.hidden = status.phase !== "running";

    if (status.phase === "ready") {
      const track = await request(`/api/track?id=${project.id}`);
      if (state.project !== project) return;
      state.track = track;
      state.run = status.summary;
      if (state.pendingArms) state.run.limbs=state.pendingArms;
      if (state.pendingScene) state.run.sceneRun=state.pendingScene;
      const {processed, backend, renderer, elapsedSeconds, gpuFallback} = status.summary;
      const device = gpuFallback ? "CPU fallback" : backend;
      description.textContent = `Gaze and smile · ${processed.toLocaleString()} frames · ${device} · ${Number.isFinite(elapsedSeconds)?elapsedSeconds+" s":"Saved"}`
        + (status.summary.reverseMissing ? " · " + status.summary.reverseMissing + " reverse frames unavailable" : "")
        + (gpuFallback ? " · See Frame evidence for GPU details" : "");
      description.title = gpuFallback || renderer || "";
      renderResults();
    } else if (status.phase === "running" || status.phase === "waiting") {
      const retry = status.phase === "waiting";
      if (retry) {
        description.textContent = "Waiting for the previous clip to finish.";
      } else {
        const pass = status.percent >= 90 ? "Image evidence" : status.passes === 2 && status.percent >= 49 ? "Reverse" : "Forward";
        description.textContent = pass + " pass · " + timecode(status.positionMs) + (status.percent == null ? "" : " · " + status.percent + "%");
        if (status.percent === null) progress.removeAttribute("value");
        else progress.value = status.percent;
      }
      state.timer = setTimeout(() => updateAnalysis(retry, retry && force), 700);
    } else if (status.phase === "error") {
      analysisFailed(project, new Error(status.message));
    } else if (!state.faceEnabled) {
      description.textContent = "Run Setup-Face-Analysis.cmd and reopen Gaze Review.";
    }

    syncControls();
  } catch (error) {
    analysisFailed(project, error);
  }
}

const controls = {
  assist:"assist",
  stabilize:"stabilize", estimator:"estimator", recover:"recover", fit:"fit-eyes",
  sideTurns:"side-turns", mesh:"mesh", fusion:"fusion", confirmReturns:"confirm-returns",
};
const prop = key => typeof defaults[key]==="boolean" ? "checked" : "value";
function readControls() {
  return Object.fromEntries(Object.entries(controls).map(([key,id])=>[key,field(id)[prop(key)]]));
}
function restoreDefaults() {
  for (const [key,id] of Object.entries(controls)) field(id)[prop(key)] = defaults[key];
}

function showProject(project) {
  clearTimeout(state.timer);
  syncGpuWorker(null);
  video.pause();
  state.project = project;
  resetAnnotations();
  field("export-feedback").hidden = true;
  clinic.reset();
  restoreDefaults();
  field("camera-intervals").value="";
  field("camera-error").textContent="";
  field("camera-settings").open=false;
  state.cameraIntervals=[];
  state.references={};
  clearFrameScores(true);
  field("score-target").value="away";
  updateReferenceMode();
  clearComparison(true);
  state.run = null;
  state.durationMs = 0;
  state.track = null;
  state.phase = "idle";
  reference.value = project.review?.gazeReference ?? "camera";
  rolling.value = (project.review?.rollingMs ?? 15000) / 1000;
  field("filename").textContent = project.name;
  field("filename").title = project.name;
  field("clip-length").textContent = "";
  field("empty-video").hidden = false;
  field("empty-video").textContent = project.available ? "Opening video…" : "Open the original video to reconnect it.";
  field("face-status").textContent = project.available ? "Preparing gaze and smile analysis…" : "Original recording required.";
  field("face-progress").hidden = true;
  notice();

  if (project.available) video.src = `/video?id=${project.id}`;
  else {
    video.removeAttribute("src");
    video.load();
  }

  history.replaceState(null, "", `/?project=${project.id}`);
  field("recent").value = project.id;
  renderResults();
  refreshPlayhead();
}

async function openProject(endpoint, data) {
  if (processing()) return;
  state.busy = true;
  syncControls();
  notice();
  try {
    const project = await request(endpoint, data);
    if (project) {
      showProject(project);
      await loadRecent();
      updateAnalysis(true);
      return project;
    }
  } catch (error) {
    notice(error.message);
    field("recent").value = state.project?.id || "";
  } finally {
    state.busy = false;
    syncControls();
  }
}

async function saveSettings() {
  if (state.busy || !state.durationMs || !rolling.reportValidity()) return;
  const project = state.project;
  const previous = project.review;
  const review = {...(previous || {
    durationMs: state.durationMs, startMs: 0, endMs: state.durationMs, intervals: [],
  }), gazeReference: reference.value, rollingMs: Math.round(Number(rolling.value) * 1000)};
  state.busy = true;
  notice();
  renderResults();
  try {
    const saved = await request(`/api/review?id=${project.id}`, {revision: project.revision, review});
    project.review = saved.review;
    project.revision = saved.revision;
  } catch (error) {
    reference.value = previous?.gazeReference ?? "camera";
    rolling.value = (previous?.rollingMs ?? 15000) / 1000;
    notice(error.message);
  } finally {
    state.busy = false;
    renderResults();
  }
}

function exportCsv(filename, headings, rows) {
  [headings, rows] = reviewColumns(headings, rows);
  // Treat error strings from external runtimes as text in spreadsheets.
  const safeValue = value => typeof value === "string" && /^[-=+@]/.test(value) ? "'" + value : value;
  const line = values => values.map(value => `"${String(safeValue(value) ?? "").replaceAll('"', '""')}"`).join(",");
  const blob = new Blob(["\ufeff", [headings, ...rows].map(line).join("\r\n"), "\r\n"], {type: "text/csv;charset=utf-8"});
  downloadFile(filename,blob);
}

function downloadFile(filename,blob) {
  const url = URL.createObjectURL(blob);
  const download = document.createElement("a");
  download.href = url;
  download.download = filename;
  download.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// The same departure labels can be checked at either edge of a tracking gap.
// Onsets are a separate annotation set, never fed to the detector.
function referenceKind() {
  if (field("score-target").value === "intervals") return "intervals";
  return ["away","boundary"].includes(field("score-target").value) ? "away" : "toward";
}

function clearFrameScores(reset=false) {
  if (reset) field("label-data").value="";
  state.frameLabels=null;
  field("label-results").hidden=true;
  field("label-counts").replaceChildren();
  field("label-review").replaceChildren();
  field("label-status").textContent="";
}

function showFrameScores() {
  const result=state.result;
  field("label-results").hidden=!result;
  field("label-status").textContent="";
  if (!result) return;
  const {keep}=exclusionMask(state.cameraIntervals,state.durationMs,1000);
  const {confusion,binary,excluded}=scoreFrames(result,state.frameLabels,keep);
  field("label-status").textContent="Toward vs away · " + binary.correct +
    " agree · " + binary.wrong + " disagree · " + binary.unscored + " unscored. Closed and uncertain labels are separate. " +
    excluded + " excluded around calibration windows (±1 s).";
  const counts=field("label-counts");
  counts.replaceChildren();
  for (const name of ["toward","away","closed","uncertain"]) {
    const c=confusion[name];
    const row=counts.insertRow();
    for (const v of [name,c.toward,c.away,c.uncertain]) row.insertCell().textContent=v;
  }
  const misses=state.frameLabels.filter(({timeMs,label})=>{
    if (!keep(timeMs) || !["toward","away"].includes(label)) return false;
    const actual=prediction(result.frames,timeMs);
    return actual!=="uncertain" && actual!==label;
  });
  const panel=field("label-review");
  panel.replaceChildren();
  if (misses.length) {
    panel.append("Gaze disagreements" + (misses.length>10 ? " (first 10)" : "") + " ");
    for (const m of misses.slice(0,10)) panel.append(seekButton(m.timeMs));
  }
}
field("label-form").onsubmit=event=>{
  event.preventDefault();
  clearFrameScores();
  try {
    state.frameLabels=parseFrameLabels(field("label-data").value,state.durationMs,true);
    showFrameScores();
  } catch (error) {
    field("label-status").textContent=error.message;
  }
};
field("label-data").oninput=()=>clearFrameScores();
field("clear-labels").onclick=()=>clearFrameScores(true);

function clearComparison(resetInput = false) {
  if (resetInput) {
    field("reference-times").value = "";
    delete state.references[referenceKind()];
  }
  state.scores = null;
  field("score-rows").replaceChildren();
  field("match-rows").replaceChildren();
  field("comparison").hidden = field("export-comparison").disabled = true;
  field("compare-status").textContent = "";
}

function renderIntervalMatches(score) {
  const rows = field("match-rows");
  rows.replaceChildren();
  const percent = x => (100 * x).toFixed(1) + "%";
  for (const item of score.rows) {
    const row = rows.insertRow();
    row.dataset.status = item.status;
    for (const [start, end] of [[item.expectedMs,item.expectedEndMs], [item.detectedMs,item.detectedEndMs]]) {
      const cell = row.insertCell();
      if (start == null) cell.textContent = "—";
      else cell.append(seekButton(start), document.createElement("br"), seekButton(end));
    }
    row.insertCell().textContent = item.errorMs == null ? "—" : item.errorMs + " / " + item.endErrorMs;
    row.insertCell().textContent = item.iou == null ? "—" : percent(item.iou);
    row.insertCell().textContent = item.status;
  }
  field("compare-status").textContent = "Both ends within ±" + score.toleranceMs +
    " ms and positive overlap required. " + (score.tp ?
      "Mean absolute start and end errors " + Math.round(score.maeMs) + " and " +
      Math.round(score.endMaeMs) + " ms. Mean overlap (IoU) " + percent(score.meanIou) + " across matches. " :
      "No matches. ") + "The end marks where the away span stops. Overlap includes inferred gaps." +
    (state.cameraIntervals.length ? " Excluded near calibration windows — " + score.excludedReferences +
      " labels and " + score.excludedEvents + " detections." : "");
}

function renderMatches() {
  if (!state.scores) return;
  const score = state.scores.find(s => s.toleranceMs === Number(field("tolerance").value));
  if (score.target === "intervals") return renderIntervalMatches(score);
  const times = score.rows.map(r=>r.expectedMs).filter(Number.isFinite);
  if (!times.length) {
    field("match-rows").replaceChildren();
    field("compare-status").textContent="All reference times fall inside the excluded calibration windows and timing margins.";
    return;
  }
  const {keep} = exclusionMask(state.cameraIntervals, state.durationMs, score.toleranceMs);
  const starts=(state.result.lookEvents??state.result.intervals).filter(s=>s.startMs>0 && keep(s.startMs));
  const observed=starts.filter(s=>s.startObserved);
  const away=referenceKind()==="away";
  const other=away ? starts : state.result.events.filter(e=>keep(e.startMs));
  const check=compareEvents(other,times,score.toleranceMs);
  const direct=away ? compareEvents(observed,times,score.toleranceMs) : null;
  field("match-other").textContent=away ? "Toward start" : "Departure";
  const byReference = new Map(check.rows.filter(r=>r.status==="Matched").map(r=>[r.expectedMs,r.detectedMs]));
  const rows = field("match-rows");
  rows.replaceChildren();
  for (const item of score.rows) {
    const row = rows.insertRow();
    row.dataset.status = item.status;
    for (const ms of [item.expectedMs, item.detectedMs]) {
      row.insertCell().append(ms == null ? "—" : seekButton(ms));
    }
    row.insertCell().textContent = item.errorMs ?? "—";
    row.insertCell().textContent = item.status;
    const start = byReference.get(item.expectedMs);
    row.insertCell().append(start == null ? "—" : seekButton(start));
  }
  field("compare-status").textContent = "One-to-one matching at ±" + score.toleranceMs / 1000 +
    " s. " + (score.tp ? "Mean absolute timing error " + Math.round(score.maeMs) + " ms." : "No matches.") +
    " Timing check only — " + check.tp + " of " + times.length + (away ?
      " marks fall near " + starts.length + " toward starts including resumptions. " + direct.tp +
      " marks match the " + observed.length + " observed starts." : " marks fall near a departure.") +
    (score.target==="boundary" ? " Using the last toward boundary. The departure may occur later in an uncertain gap." : "") +
    (state.cameraIntervals.length ? " Both lists exclude camera windows plus the selected tolerance on either side." : "");
}

function compare() {
  clearComparison();
  if (!state.result) return;
  try {
    const text = field("reference-times").value;
    const target = field("score-target").value;
    const ranges = target === "intervals";
    const times = ranges ? parseIntervals(text, state.durationMs) : parseTimes(text, state.durationMs);
    state.references[referenceKind()] = text;
    const events=target==="away" ? state.result.events :
      target==="boundary" ? lastTowardBoundaries(state.result.events) :
      (state.result.lookEvents??state.result.intervals).filter(s=>s.startMs>0 && (target==="toward" || s.startObserved));
    const limits = ranges ? intervalTolerances : tolerances;
    state.scores = limits.map(ms=>{
      if (ranges) return {...compareIntervals(state.result.events,times,ms,state.cameraIntervals,state.durationMs),target};
      const {keep}=exclusionMask(state.cameraIntervals,state.durationMs,ms);
      return {...compareEvents(events.filter(e=>keep(e.startMs)),times.filter(keep),ms),target};
    });
    for (const score of state.scores) {
      const row = field("score-rows").insertRow();
      for (const value of [score.toleranceMs / 1000, score.tp, score.fp, score.fn,
        rateText(score.precision), rateText(score.recall), rateText(score.f1)]) {
        row.insertCell().textContent = value;
      }
    }
    field("comparison").hidden = false;
    field("export-comparison").disabled = state.trackingArms || state.trackingScene || state.scores.every(score=>score.rows.length===0);
    renderMatches();
  } catch (error) {
    field("compare-status").textContent = error.message;
  }
}

field("compare-form").onsubmit = event => { event.preventDefault(); compare(); };
field("clear-comparison").onclick = () => clearComparison(true);
let pointToleranceMs = defaultPointToleranceMs;
field("tolerance").onchange = () => {
  if (referenceKind() !== "intervals") pointToleranceMs = Number(field("tolerance").value);
  renderMatches();
};
field("reference-times").oninput = () => {
  state.references[referenceKind()]=field("reference-times").value;
  clearComparison();
};
function updateReferenceMode() {
  const target = referenceKind(), ranges = target === "intervals";
  field("reference-label").textContent = ranges ? "Reference away intervals (start-end)" :
    target === "away" ? "Reference disengagements" : "Reference look starts";
  field("reference-times").placeholder = ranges ? "One interval per line, e.g. 2.1-3.4" :
    "Seconds or mm:ss, separated by spaces or commas";
  field("point-head").hidden = ranges;
  field("interval-head").hidden = !ranges;
  const tolerance = field("tolerance");
  const limits = ranges ? intervalTolerances : tolerances;
  tolerance.replaceChildren(...limits.map(ms => new Option("±" + ms / 1000 + " s", String(ms))));
  tolerance.value = String(ranges ? defaultIntervalToleranceMs : pointToleranceMs);
}
field("load-intervals").onclick = () => field("interval-file").click();
field("interval-file").onchange = async event => {
  const file = event.target.files[0], project = state.project;
  event.target.value = "";
  if (!file) return;
  try {
    const text = await file.text();
    if (state.project !== project) return;
    parseIntervals(text, state.durationMs);
    state.references.intervals = text;
    field("score-target").value = "intervals";
    field("score-target").onchange();
  } catch (error) {
    if (state.project !== project) return;
    clearComparison();
    field("compare-status").textContent = "Could not load intervals. " + error.message;
  }
};
field("score-target").onchange = () => {
  updateReferenceMode();
  field("reference-times").value=state.references[referenceKind()] ?? "";
  clearComparison();
  if (field("reference-times").value) compare();
};
field("camera-intervals").oninput=()=>{
  field("camera-error").textContent="Edited intervals are pending. Select Apply to update this review.";
};
field("camera-apply").onclick = () => {
  try {
    const intervals=parseCameraIntervals(field("camera-intervals").value,state.durationMs);
    state.cameraIntervals=intervals;
    field("camera-error").textContent="";
    renderResults();
  } catch (error) {
    field("camera-error").textContent=error.message+" Previous settings retained.";
  }
};
field("camera-clear").onclick = () => {
  state.cameraIntervals=[];
  field("camera-intervals").value="";
  field("camera-error").textContent="";
  renderResults();
};
field("restore-defaults").onclick=()=>{restoreDefaults(); renderResults();};
for (const id of Object.values(controls)) field(id).onchange=renderResults;
field("orbit").oninput = field("scene-panel").ontoggle = field("diagnostics").ontoggle = () => drawOverlay();

field("export-comparison").onclick = () => exportCsv("gaze-comparison.csv",
  ...comparisonCsv(state.scores, reference.value, Boolean(state.result.baseline), field("recover").value!=="none",
    state.result.pitchTieActive, Boolean(state.result.fusion), Boolean(state.result.meshHeads),
    Boolean(state.result.fittedHeads), state.result.returnCheck, state.result, state.cameraIntervals));
field("export-gaps").onclick = () => exportCsv("gaze-transitions.csv",
  ["gap_start_ms", "gap_end_ms", "status", "counted", "reference", "gap_policy", "side_turns_active"],
  [...state.result.recovered.map(g => [g.startMs, g.endMs, "supported", state.result.gapPolicy!=="none", reference.value, state.result.gapPolicy, Boolean(state.result.turns)]),
   ...state.result.candidates.map(g => [g.startMs, g.endMs, "endpoints_only", state.result.gapPolicy==="all", reference.value, state.result.gapPolicy, Boolean(state.result.turns)])]
    .sort((a,b) => a[0] - b[0]));
field("export-frames").onclick = () => exportCsv("gaze-frames.csv",
  ...frameCsv(state.track, state.result, reference.value));
field("export-run").onclick = () => exportCsv("gaze-performance.csv", ...runCsv(state.run));

function resetAnnotations() {
  field("clinic-status").hidden=true;
  field("clinic-prepare").hidden=!video.error;
  annotation.epoch++;
  annotation.visual = annotation.sheet = annotation.preview = null;
  annotation.error = field("annotation-file").value = "";
  field("annotation-list").open = false;
  field("annotation-rows").replaceChildren();
}

function syncAnnotations() {
  const status=field("annotation-status"), current=clinic.current();
  const input=annotation.visual;
  const profile=state.run?.limbs?.profileReview;
  const button=field("profile-trial");
  button.hidden=!profile?.candidates || !!(profile?.skipped || profile?.error || state.armFailure) || state.phase!=="ready";
  button.disabled=!!(state.trackingArms || state.trackingScene || state.busy || publishing || state.profileTrial);
  const ready=annotationReadiness(state,input,reference.value==="camera",current,!!video.error);
  field("clinic-prepare").hidden=!state.project?.available || !video.error;
  field("annotation-load").disabled=!ready.load || publishing;
  field("annotation-camera").hidden=!ready.chooseCamera;
  field("annotation-camera").disabled=publishing;
  field("annotation-language").disabled=state.busy;
  field("annotation-clear").hidden=!input && !annotation.error;
  field("annotation-clear").disabled=state.busy || publishing;
  field("annotation-export").disabled=!ready.matched || publishing;
  field("clinic-queue").disabled=!ready.matched || publishing || !!state.profileTrial;
  field("clinic-withdraw").disabled=!state.project || publishing;
  field("clinic-prepare").disabled=!state.project || publishing;
  field("annotation-sheet").disabled=state.busy || !annotation.sheet;
  field("annotation-list").hidden=!ready.matched;
  status.dataset.error=String(!!annotation.error || !!ready.error);
  if (!ready.matched) {
    annotation.preview=null;
    status.textContent=annotation.error || (input ? input.records.length+" AI observations loaded. " : "")+ready.message;
    return;
  }
  const lang=field("annotation-language").value;
  if (annotation.preview?.review!==current || annotation.preview.language!==lang) {
    const data=compareAnnotations(ready.matched,current,state.result.events,lang);
    annotation.preview={...data,review:current};
    const t=copy[lang];
    const head=field("annotation-head"), body=field("annotation-rows");
    head.replaceChildren();
    for (const name of [...t.headers.slice(1,5),t.start,t.end]) {
      const th=document.createElement("th");
      th.textContent=name;
      head.append(th);
    }
    body.replaceChildren();
    for (const e of data.records) {
      const row=body.insertRow();
      for (const value of [e.id,t[e.source],t[e.key],t[e.status]]) row.insertCell().textContent=value;
      for (const ms of [e.startMs,e.endMs]) {
        const td=row.insertCell();
        if (ms!=null) td.append(seekButton(ms));
      }
    }
  }
  const {ai,program}=annotation.preview;
  status.textContent=ai.length+" AI observations · "+program.length+" program findings. "+
    (annotation.sheet ? "The response sheet matches the last saved review MP4." :
      "Ready for the clinician queue. MP4 export is optional.");
}

async function publishClip(action, batch=false) {
  syncAnnotations();
  if (!state.project || publishing || (action==="queue" && field("clinic-queue").disabled)) {
    if (batch) throw Error("The project is not ready to queue.");
    return;
  }
  const project=state.project, line=field("clinic-status");
  const body={action};
  if (action==="queue") {
    if (batch) body.missingOnly=true;
    const {records,lanes,projectId,durationMs}=annotation.preview;
    const {alias,aiRevision,sourceDurationMs}=annotation.visual;
    Object.assign(body,{projectId,durationMs:Math.max(durationMs,sourceDurationMs),alias,aiRevision,detector:version,
      frames:state.track.samples.map(s=>s[0]),
      records:records.map(({measured,note,...r})=>({...r,startMs:Math.round(r.startMs),
        endMs:r.endMs==null?null:Math.round(r.endMs)})),
      coverage:Object.fromEntries(lanes.map(l=>[l.key,[l.aiScored,l.programScored]]))});
  }
  line.hidden=false;
  line.textContent=action==="withdraw"?"Withdrawing…":"Preparing clean playback on this computer…";
  publishing=true;
  syncControls();
  try {
    const result=await request("/api/clinician?id="+project.id,body);
    if (state.project!==project) return;
    if (action==="prepare") {
      video.src="/video?id="+project.id+"&playback=1";
      field("clinic-prepare").hidden=true;
      line.textContent="Playing a compatible copy. Analysis still uses the original.";
    } else line.textContent=action==="queue"
      ? result.alias+" is in the clinician queue. Prior decisions are preserved."
      : "Removed from the queue. Decisions are preserved.";
  } catch (error) {
    if (state.project===project) line.textContent=error.message;
    if (batch) throw error;
  } finally {
    publishing=false;
    syncControls();
  }
}
function processing() {
  return state.busy || publishing || state.trackingArms || state.trackingScene || state.profileTrial ||
    state.phase==="running" || state.phase==="waiting";
}

async function queueDemo(visual, fromFolder, progress) {
  const id=visual.projectId;
  progress("Opening original…");
  const route=fromFolder?"/api/batch/link":"/api/project";
  const project=await openProject(route+"?id="+id,fromFolder?{}:undefined);
  if (!project?.available || project.id!==id)
    throw Error(field("notice").textContent||"Check the original recording.");
  if (!state.faceEnabled) throw Error("Run Setup-Face-Analysis.cmd and restart Gaze Review.");
  // showProject restores defaults. Don't save a target override into the project's review.
  reference.value="camera";
  annotation.visual=visual;
  let prepared=false, last="", metadataStart=null;
  for (;;) {
    if (state.project!==project) throw Error("The open project changed.");
    if (state.phase==="error"&&!state.trackingArms&&!state.trackingScene)
      throw Error(field("notice").textContent||"Analysis stopped.");
    if (video.error) {
      if (prepared) throw Error("The browser could not play the prepared copy.");
      progress("Preparing compatible playback…");
      await publishClip("prepare",true);
      prepared=true;
    }
    if (state.phase==="ready"&&!processing()&&state.track) {
      if (state.durationMs) break;
      metadataStart??=performance.now();
      if (performance.now()-metadataStart>45000) throw Error("Could not load the video duration.");
    }
    const step=state.trackingArms?field("arm-job").textContent:
      state.trackingScene?field("scene-status").textContent:
      state.phase==="ready"?"Loading playback…":field("face-status").textContent;
    if (step!==last) {last=step;progress(step||"Processing…");}
    await new Promise(resolve=>setTimeout(resolve,350));
  }
  if (state.armFailure||!state.run?.limbs) throw Error(field("arm-job").textContent||"Check arm tracking.");
  const scene=await request("/api/scene?id="+id);
  if (scene.phase==="error"||field("scene-status").dataset.error==="true")
    throw Error(scene.message||field("scene-status").textContent||"Scene analysis failed.");
  const noScene=scene.phase==="unavailable"&&!state.run.sceneRun;
  if (!noScene && scene.phase!=="ready"&&!state.run.sceneRun) throw Error("Scene results are incomplete.");
  // Wait for the expression worker and revalidate both sources for this exact project.
  await renderResults();
  syncAnnotations();
  if (state.project!==project || annotation.preview?.projectId!==id || field("clinic-queue").disabled)
    throw Error(field("annotation-status").textContent||"Could not match the two annotation sources.");
  progress("Preparing playback and adding findings…");
  await publishClip("queue",true);
  return {noScene};
}

const batchQueue=installBatchQueue({field,request,processClip:queueDemo,isBusy:processing});
window.addEventListener("beforeunload",e=>{
  if (publishing) {e.preventDefault();e.returnValue="";}
});

for (const action of ["queue","withdraw","prepare"])
  field("clinic-"+action).onclick=()=>publishClip(action);
field("annotation-load").onclick=()=>field("annotation-file").click();
field("annotation-camera").onclick=()=>{
  if (state.busy || publishing || reference.disabled) return;
  reference.value="camera";
  saveSettings();
};
field("annotation-language").onchange=syncAnnotations;
field("annotation-clear").onclick=()=>{ batchQueue.remember(null); resetAnnotations(); syncAnnotations(); };
field("annotation-file").onchange=async event=>{
  const file=event.target.files[0];
  if (!file) return;
  resetAnnotations();
  syncAnnotations();
  const epoch=annotation.epoch;
  try {
    const data=await readAnnotations(file);
    if (epoch!==annotation.epoch) return;
    annotation.visual=parseVisual(data,state.project.id);
    batchQueue.remember(data);
  } catch (error) {
    if (epoch!==annotation.epoch) return;
    annotation.error=error instanceof SyntaxError ? "Choose a valid visual annotations JSON file." : error.message;
  }
  syncAnnotations();
};
field("annotation-sheet").onclick=async ()=>{
  const sheet=annotation.sheet;
  if (!sheet || state.busy) return;
  try {
    const response=await fetch("/api/response-sheet?id="+sheet.projectId, {
      method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify(sheet.data),
    });
    if (!response.ok) throw new Error((await response.json()).error);
    downloadFile("review-"+sheet.projectId.slice(0,8)+".xlsx", await response.blob());
  } catch(error) {
    notice("Could not save the response sheet. "+error.message);
  }
};
field("annotation-export").onclick=()=>{
  syncAnnotations();
  if (!field("annotation-export").disabled) saveVideo(annotation.preview);
};
field("export-mp4").onclick=()=>saveVideo();

async function saveVideo(comparison=null) {
  if (state.busy || state.trackingArms || state.trackingScene || !state.result || state.phase !== "ready") return;
  const status = field("export-status");
  const progress = field("export-progress");
  const cancel = field("export-cancel");
  const controller = new AbortController();
  const {project, track, result} = state;
  video.pause();
  state.busy = true;
  syncControls();
  field("export-feedback").hidden = false;
  status.dataset.error = "false";
  status.textContent = "Choose where to save the video with overlay and audio…";
  cancel.onclick = () => controller.abort();
  try {
    let details = "";
    const saved = await exportMP4(request, project.id, track, result,
      controller.signal, (count, total) => {
        progress.hidden = false;
        progress.max = total;
        progress.value = count;
        cancel.hidden = count === total;
        status.textContent = count === total ? "Finishing MP4…" :
          "Exporting video with overlay · " + Math.floor(100 * count / total) + "%";
      }, comparison ? {comparison} : field("export-tracking").checked ? plotOptions() : null, response => {
        if (response.encoder) details = " · " + response.encoder +
          (response.reusedFrames ? " · cached frames" : "") +
          (response.nvencFallback ? " · NVENC unavailable" : "");
      });
    if (saved && comparison) annotation.sheet={projectId:project.id, data:reviewSheet(comparison)};
    status.textContent = saved ? "Saved " + saved + details : "Export cancelled.";
  } catch (error) {
    status.dataset.error = "true";
    status.textContent = error.message;
  } finally {
    cancel.onclick = null;
    progress.hidden = cancel.hidden = true;
    state.busy = false;
    syncControls();
  }
}

field("open").onclick = () => openProject("/api/select", {});
field("path-form").onsubmit = event => {
  event.preventDefault();
  openProject("/api/open", {path: field("source-path").value});
};
field("recent").onchange = event => {
  if (event.target.value) openProject(`/api/project?id=${event.target.value}`);
};
field("settings-form").onsubmit = event => {
  event.preventDefault();
  saveSettings();
};
reference.onchange = rolling.onchange = saveSettings;

video.addEventListener("loadedmetadata", () => {
  const duration = Math.round(video.duration * 1000);
  if (!Number.isFinite(duration) || duration < 1) {
    notice("The browser could not read the recording duration.");
    return;
  }
  state.durationMs = duration;
  field("seek").max = String(duration);
  field("clip-length").textContent = timecode(duration);
  field("empty-video").hidden = true;
  renderResults();
  refreshPlayhead();
});
video.addEventListener("error", () => {
  if (!state.project?.available) return;
  state.durationMs = 0;
  field("empty-video").hidden = false;
  field("empty-video").textContent = "This video could not play in the browser.";
  field("clinic-prepare").hidden=false;
  notice("Check that the source is available. An H.264 MP4 is a good playback format to try.");
  renderResults();
});
for (const name of ["timeupdate", "play", "pause", "seeked"]) {
  video.addEventListener(name, () => {
    refreshPlayhead();
    if (name === "seeked" || !video.requestVideoFrameCallback) drawOverlay();
  });
}
if (video.requestVideoFrameCallback) {
  const onFrame = (_now, metadata) => {
    if (state.track) {
      moveLanePlayhead(metadata.mediaTime * 1000);
      drawOverlay(metadata.mediaTime);
    }
    video.requestVideoFrameCallback(onFrame);
  };
  video.requestVideoFrameCallback(onFrame);
}

field("play").onclick = () => video.paused ? video.play().catch(error => notice(error.message)) : video.pause();
field("back").onclick = () => jump(currentMs() - 100);
field("forward").onclick = () => jump(currentMs() + 100);
field("seek").oninput = event => jump(Number(event.target.value));
field("mute").onclick = () => {
  video.muted = !video.muted;
  field("mute").textContent = video.muted ? "Unmute" : "Mute";
  field("mute").setAttribute("aria-pressed", String(video.muted));
};
for (const id of ["show-overlay", "show-tracking", "show-arms", "eye-dots", "mouth-dots",
  "head-vector", "gaze-vector", "vector-scale", "marker-size", "marker-opacity"]) {
  field(id).oninput = () => drawOverlay();
}
field("cancel-analysis").onclick = async () => {
  if (!state.project) return;
  try {
    const {cancelled} = await request("/api/cancel?id=" + state.project.id, {});
    notice(cancelled ? "Stopping analysis..." : "No analysis is running.");
  } catch(error) { notice(error.message); }
};
field("rerun").onclick = () => {
  field("export-feedback").hidden = true;
  state.track = state.run = null;
  state.phase = "running";
  clearTimeout(state.timer);
  notice();
  renderResults();
  updateAnalysis(true, true);
};
field("analyze").onclick = () => {
  field("analyze").hidden = true;
  notice();
  updateAnalysis(true, true);
};

field("export-events").onclick = () => exportCsv("gaze-disengagements.csv",
  ["timecode", "start_ms", "away_through_ms", "scorable_away_s", "gaze_reference", "preceding_gap_ms", "inferred_ms", "recovered", "last_toward_ms", "movement_ms", "gap_evidence", "pitch_tie_active","fusion_active","mesh_active","eye_fit_active","verify_returns",...methodColumns],
  state.result.events.map(event => [timecode(event.startMs), event.startMs, event.endMs,
    seconds(event.endMs - event.startMs - (event.inferredMs ?? 0)), reference.value, event.gapMs ?? 0,
    event.inferredMs ?? 0, Boolean(event.recovered),
    event.startMs - (event.gapMs ?? 0), event.motionMs, event.gapEvidence, state.result.pitchTieActive, Boolean(state.result.fusion),Boolean(state.result.meshHeads),Boolean(state.result.fittedHeads),state.result.returnCheck,...methodValues(state.result)]));
field("export-intervals").onclick = () => exportCsv("gaze-intervals.csv",
  ["start", "end", "start_ms", "end_ms", "duration_s", "onset_observed", "end_reason", "gaze_reference", "episode", "recovered", ...methodColumns],
  state.result.intervals.map(look => [timecode(look.startMs), timecode(look.endMs), look.startMs, look.endMs,
    seconds(look.endMs - look.startMs), look.startObserved, look.endReason, reference.value, look.episode, Boolean(look.recovered), ...methodValues(state.result)]));
field("export-summary").onclick = () => {
  const result = state.result;
  const summary = summarize(result.intervals, 0, result.durationMs);
  exportCsv("gaze-summary.csv",
    ["clip_duration_s", "scorable_s", "unscored_s", "gaze_s", "longest_observed_look_s",
      "observed_look_starts", "estimated_disengagements", "disengagements_per_minute_of_gaze", "gaze_reference",
      "look_intervals", "inferred_profile_s", "endpoint_only_gaps",
      "mediapipe", "backend", "episodes", "recovered_events", "recovery_enabled", "pitch_tie_active","fusion_active","mesh_active","eye_fit_active","verify_returns",...methodColumns],
    [[seconds(result.durationMs), seconds(result.observableMs), seconds(result.durationMs - result.observableMs),
      seconds(summary.gazeMs), seconds(summary.longestMs), summary.starts, result.events.length, summary.rate,
      reference.value, result.intervals.length, seconds(result.inferredMs), result.candidates.length,
      state.run.mediaPipeVersion, state.run.backend, result.episodes, result.events.filter(e => e.recovered).length, field("recover").value!=="none", result.pitchTieActive, Boolean(result.fusion),Boolean(result.meshHeads),Boolean(result.fittedHeads),result.returnCheck,...methodValues(result)]]);
};
field("export-rate").onclick = () => exportCsv("gaze-rolling-rate.csv",
  ["window_start_ms", "window_end_ms", "gaze_s", "estimated_disengagements", "disengagements_per_minute_of_gaze", "gaze_reference", ...methodColumns],
  state.ratePoints.map(point => [point.startMs, point.endMs, seconds(point.gazeMs), point.interruptions, point.rate, reference.value, ...methodValues(state.result)]));

lanes.onclick = event => {
  if (state.result) jump(reviewTimeAtPointer(state.result, lanes.getBoundingClientRect(), event.clientX, event.clientY));
};
new ResizeObserver(() => {
  if (state.result) drawReviewLanes(lanes, state.result);
}).observe(lanes);

timeline.onclick = event => {
  if (state.durationMs) jump(timeAtPointer(timeline, event.clientX, state.durationMs));
};
timeline.onpointermove = event => {
  if (!state.ratePoints.length) return;
  const ms = timeAtPointer(timeline, event.clientX, state.durationMs);
  const point = state.ratePoints.reduce((nearest, item) =>
    Math.abs(item.endMs - ms) < Math.abs(nearest.endMs - ms) ? item : nearest);
  const detail = point.rate === null ? "No scorable gaze time" : `${rateText(point.rate)} per min of gaze`;
  field("chart-detail").textContent = `${timecode(point.startMs)}–${timecode(point.endMs)} · ${point.interruptions} disengagements · ${seconds(point.gazeMs)} s gaze · ${detail}`;
};
const canvasSizes = new ResizeObserver(() => { drawChart(); drawOverlay(); });
canvasSizes.observe(timeline);
canvasSizes.observe(field("stage"));

document.addEventListener("keydown", event => {
  if (field("batch").open || !state.durationMs || event.repeat || event.ctrlKey || event.metaKey || event.altKey ||
      ["INPUT", "SELECT", "BUTTON", "TEXTAREA"].includes(event.target.tagName)) return;
  if (event.code === "Space") {
    event.preventDefault();
    field("play").click();
  }
});

async function initialize() {
  await loadRecent();
  const initial = new URLSearchParams(location.search).get("project");
  if (initial) await openProject(`/api/project?id=${encodeURIComponent(initial)}`);
}
restoreDefaults();
initialize().catch(error => notice(error.message));
