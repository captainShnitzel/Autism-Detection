import {endReasons, rollingRate, summarize, timecode} from "./metrics.mjs";
import {drawEyeOverlay, drawTimeline, timeAtPointer} from "./charts.mjs";
import {detectGaze, gazeAt, references} from "./gaze.mjs";

const field = id => document.getElementById(id);
const video = field("video");
const timeline = field("timeline");
const reference = field("reference");
const rolling = field("rolling");
const metrics = ["gaze-time", "looks", "breaks", "range-rate", "coverage", "gaze-share"];
const exports = ["export-events", "export-intervals", "export-summary", "export-rate"];
const gazeLabels = {toward: "Toward reference", away: "Looking away", uncertain: "Gaze uncertain"};
const state = {
  project: null, busy: false, faceEnabled: false, phase: "idle", timer: null,
  durationMs: 0, track: null, result: null, ratePoints: [],
};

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
  for (const id of ["play", "back", "forward", "seek", "mute"]) field(id).disabled = !state.durationMs;
  for (const id of ["open", "source-path", "recent"]) field(id).disabled = state.busy;
  reference.disabled = rolling.disabled = !state.durationMs || state.busy;
  field("show-overlay").disabled = !state.result;
  field("analyze").hidden = !state.faceEnabled || state.phase !== "error";
  for (const id of exports) field(id).disabled = !state.result || state.busy;
}

function drawOverlay(time = video.currentTime) {

  const visible =
    state.durationMs && field("show-overlay").checked;

  const span = visible && state.result
    ? gazeAt(state.result.spans, Math.round(time * 1000))
    : null;

  const tracking = drawEyeOverlay(
    field("overlay"),
    video,
    visible ? state.track : null,
    time,
    span?.kind,
    {
      radius: Number(field("marker-size").value),
      opacity: Number(field("marker-opacity").value) / 100,
    }
  );

  const label = field("gaze-label");

  label.hidden = !span;

  if (span) {

    label.dataset.kind = span.kind;

    const head = tracking?.head;

    const source = head?.source === "profile_retry"
      ? "profile"
      : "face";

    let pose;

    if (Number.isFinite(head?.yaw_deg)) {
      pose = `${source} · yaw ${Math.round(head.yaw_deg)}°`;
    } else if (tracking?.located) {
      pose = "head located · angle unknown";
    } else {
      pose = "head unavailable";
    }

    const text = `${gazeLabels[span.kind]} · ${pose}`;

    if (label.textContent !== text) {
      label.textContent = text;
    }
  }
}

function drawChart() {
  drawTimeline(timeline, state.result, state.ratePoints, currentMs(), state.durationMs);
}

function refreshPlayhead() {
  field("seek").value = String(currentMs());
  field("clock").textContent = timecode(currentMs());
  field("play").textContent = video.paused ? "Play" : "Pause";
  drawChart();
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

function renderResults() {
  const result = state.track && state.durationMs
        ? detectGaze(state.track.gaze, state.durationMs, reference.value, state.track.observations) : null;
  state.result = result;
  const eventRows = field("event-rows");
  const intervalRows = field("interval-rows");
  eventRows.replaceChildren();
  intervalRows.replaceChildren();

  if (result) {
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
      if (event.gapMs) onset.append(` (after ${event.gapMs} ms gap)`);
      row.insertCell().textContent = `${seconds(event.endMs - event.startMs)} s`;
      row.insertCell().append(seekButton(event.endMs));
    }
    for (const interval of result.intervals) {
      const row = intervalRows.insertRow();
      row.insertCell().append(seekButton(interval.startMs));
      row.insertCell().append(seekButton(interval.endMs));
      row.insertCell().textContent = `${seconds(interval.endMs - interval.startMs)} s`;
      row.insertCell().textContent = endReasons[interval.endReason];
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
  field("face-progress").hidden = true;
  field("face-status").textContent = "Gaze analysis could not finish.";
  notice(error.message);
  syncControls();
}

async function updateAnalysis(start = false) {
  const project = state.project;
  if (!project?.available) return;
  try {
    const status = await request(`/api/analysis?id=${project.id}`, start && state.faceEnabled ? {} : undefined);
    if (state.project !== project) return;
    state.phase = status.phase;
    const description = field("face-status");
    const progress = field("face-progress");
    progress.hidden = status.phase !== "running";

    if (status.phase === "ready") {
      const track = await request(`/api/track?id=${project.id}`);
      if (state.project !== project) return;
      state.track = track;
      const {processed, backend, renderer, elapsedSeconds, gpuFallback} = status.summary;
      const device = gpuFallback ? "CPU fallback" : backend;
      description.textContent = `Analysis complete · ${processed.toLocaleString()} frames · ${device} · ${elapsedSeconds} s`;
      description.title = gpuFallback || renderer || "";
      renderResults();
    } else if (status.phase === "running" || status.phase === "waiting") {
      const retry = status.phase === "waiting";
      if (retry) {
        description.textContent = "Waiting for the previous clip to finish.";
      } else {
        description.textContent = `Analyzing through ${timecode(status.positionMs)}`;
        if (status.percent === null) progress.removeAttribute("value");
        else progress.value = status.percent;
      }
      state.timer = setTimeout(() => updateAnalysis(retry), 700);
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

function showProject(project) {
  clearTimeout(state.timer);
  video.pause();
  state.project = project;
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
  field("face-status").textContent = project.available ? "Preparing analysis…" : "Original recording required.";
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
  if (state.busy) return;
  state.busy = true;
  syncControls();
  notice();
  try {
    const project = await request(endpoint, data);
    if (project) {
      showProject(project);
      await loadRecent();
      updateAnalysis(true);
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
  const line = values => values.map(value => `"${String(value ?? "").replaceAll('"', '""')}"`).join(",");
  const blob = new Blob(["\ufeff", [headings, ...rows].map(line).join("\r\n"), "\r\n"], {type: "text/csv;charset=utf-8"});
  const url = URL.createObjectURL(blob);
  const download = document.createElement("a");
  download.href = url;
  download.download = filename;
  download.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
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
    if (state.track) drawOverlay(metadata.mediaTime);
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
field("show-overlay").onchange = () => drawOverlay();
field("marker-size").oninput = () => drawOverlay();
field("marker-opacity").oninput = () => drawOverlay();
field("analyze").onclick = () => {
  field("analyze").hidden = true;
  notice();
  updateAnalysis(true);
};

field("export-events").onclick = () => exportCsv("gaze-disengagements.csv",
  ["timecode", "start_ms", "away_through_ms", "scorable_away_s", "gaze_reference", "preceding_gap_ms"],
  state.result.events.map(event => [timecode(event.startMs), event.startMs, event.endMs,
    seconds(event.endMs - event.startMs), reference.value, event.gapMs ?? 0]));
field("export-intervals").onclick = () => exportCsv("gaze-intervals.csv",
  ["start", "end", "start_ms", "end_ms", "duration_s", "onset_observed", "end_reason", "gaze_reference"],
  state.result.intervals.map(look => [timecode(look.startMs), timecode(look.endMs), look.startMs, look.endMs,
    seconds(look.endMs - look.startMs), look.startObserved, look.endReason, reference.value]));
field("export-summary").onclick = () => {
  const result = state.result;
  const summary = summarize(result.intervals, 0, result.durationMs);
  exportCsv("gaze-summary.csv",
    ["clip_duration_s", "scorable_s", "uncertain_s", "gaze_s", "longest_observed_look_s",
      "observed_look_starts", "estimated_disengagements", "disengagements_per_minute_of_gaze", "gaze_reference"],
    [[seconds(result.durationMs), seconds(result.observableMs), seconds(result.durationMs - result.observableMs),
      seconds(summary.gazeMs), seconds(summary.longestMs), summary.starts, result.events.length, summary.rate,
      reference.value]]);
};
field("export-rate").onclick = () => exportCsv("gaze-rolling-rate.csv",
  ["window_start_ms", "window_end_ms", "gaze_s", "estimated_disengagements", "disengagements_per_minute_of_gaze", "gaze_reference"],
  state.ratePoints.map(point => [point.startMs, point.endMs, seconds(point.gazeMs), point.interruptions, point.rate, reference.value]));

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
  if (!state.durationMs || event.repeat || event.ctrlKey || event.metaKey || event.altKey ||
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
initialize().catch(error => notice(error.message));
