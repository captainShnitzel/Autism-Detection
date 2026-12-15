import {timecode} from "./metrics.mjs";

const left = 43;
const right = 12;
const spanColors = {toward: "#338b80", away: "#d18438", uncertain: "#c2cad4"};

function canvasContext(canvas) {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  const ratio = Math.min(2, window.devicePixelRatio || 1);
  if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
  }
  const context = canvas.getContext("2d");
  context.setTransform(ratio, 0, 0, ratio, 0, 0);
  context.clearRect(0, 0, width, height);
  return {context, width, height};
}

export function drawTimeline(canvas, result, points, playheadMs, durationMs) {
  const {context, width, height} = canvasContext(canvas);
  if (!durationMs || width <= left + right) return;
  const top = 10;
  const bottom = height - 43;
  const plotWidth = width - left - right;
  const largest = points.reduce((max, point) => Math.max(max, point.rate ?? 0), 0);
  const limit = Math.max(2, 2 * Math.ceil(largest / 2));
  const xAt = ms => left + plotWidth * ms / durationMs;
  const yAt = rate => bottom - (bottom - top) * rate / limit;

  context.font = "11px system-ui";
  context.textBaseline = "middle";
  context.textAlign = "right";
  for (const mark of [0, limit / 2, limit]) {
    const y = yAt(mark);
    context.strokeStyle = "#d9e2e9";
    context.beginPath();
    context.moveTo(left, y);
    context.lineTo(width - right, y);
    context.stroke();
    context.fillStyle = "#526176";
    context.fillText(String(mark), left - 6, y);
  }

  context.strokeStyle = "#14796e";
  context.lineWidth = 1.8;
  context.beginPath();
  let connected = false;
  for (const point of points) {
    if (point.rate === null) {
      connected = false;
      continue;
    }
    const x = xAt(point.endMs);
    const y = yAt(point.rate);
    if (connected) context.lineTo(x, y);
    else context.moveTo(x, y);
    connected = true;
  }
  context.stroke();
  context.fillStyle = "#14796e";
  for (const point of points) {
    if (point.rate !== null) context.fillRect(xAt(point.endMs) - 1, yAt(point.rate) - 1, 2, 2);
  }

  const stripY = bottom + 9;
  context.fillStyle = "#e6edf3";
  context.fillRect(left, stripY, plotWidth, 9);
  for (const span of result?.spans || []) {
    context.fillStyle = spanColors[span.kind];
    context.fillRect(xAt(span.startMs), stripY, xAt(span.endMs) - xAt(span.startMs), 9);
  }
  context.fillStyle = "#9e4c14";
  for (const event of result?.events || []) {
    const x = xAt(event.startMs);
    context.beginPath();
    context.moveTo(x - 4, stripY - 6);
    context.lineTo(x + 4, stripY - 6);
    context.lineTo(x, stripY + 3);
    context.fill();
  }
  context.lineWidth = 1.6;
  context.strokeStyle = "#6b429c";
  for (const gap of result?.recovered || []) {
    const x = xAt(gap.endMs);
    const y = stripY - 12;
    context.beginPath();
    context.moveTo(x, y - 4);
    context.lineTo(x + 4, y);
    context.lineTo(x, y + 4);
    context.lineTo(x - 4, y);
    context.closePath();
    context.stroke();
  }
  context.lineWidth = 1;
  context.strokeStyle = "#233a50";
  const playX = xAt(Math.min(durationMs, playheadMs));
  context.beginPath();
  context.moveTo(playX, top);
  context.lineTo(playX, stripY + 10);
  context.stroke();
  context.fillStyle = "#526176";
  for (const fraction of [0, .25, .5, .75, 1]) {
    if (width < 340 && (fraction === .25 || fraction === .75)) continue;
    const ms = fraction * durationMs;
    context.textAlign = fraction === 0 ? "left" : fraction === 1 ? "right" : "center";
    const label = timecode(ms);
    context.fillText(durationMs < 10000 ? label.slice(0, -2) : label.split(".")[0], xAt(ms), stripY + 20);
  }
}

export function timeAtPointer(canvas, clientX, durationMs) {
  const box = canvas.getBoundingClientRect();
  const fraction = (clientX - box.left - left) / (box.width - left - right);
  return Math.max(0, Math.min(durationMs, Math.round(durationMs * fraction)));
}

export function drawEyeOverlay(
  canvas,
  video,
  track,
  mediaTime,
  gazeKind,
  {radius = 2.2, opacity = 1, visible = true} = {},
) {

  const {context, width, height} = canvasContext(canvas);

  if (!track || !video.videoWidth || !width || !height) {
    return;
  }

  const ms = Math.round(mediaTime * 1000);

  let low = 0;
  let high = track.samples.length;

  while (low < high) {
    const middle = (low + high) >> 1;

    if (track.samples[middle][0] <= ms) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }

  const sample = track.samples[low - 1];

  if (!sample || ms - sample[0] > 120) return;

  const observation = track.observations?.[low - 1];

  const head = observation?.timestamp_ms === sample[0]
    ? observation.head
    : null;

  const center = track.headCenters?.[low - 1];

  const pose = {
    index: low - 1,
    head,
    located: Boolean(center)
  };

  if (!visible) return pose;

  const scale = Math.min(
    width / video.videoWidth,
    height / video.videoHeight
  );

  const contentWidth = scale * video.videoWidth;
  const contentHeight = scale * video.videoHeight;

  const offsetX = (width - contentWidth) / 2;
  const offsetY = (height - contentHeight) / 2;

  context.save();
  context.globalAlpha = opacity;

  // Draw a hollow circle when only the head is located.
  if (sample.length < 3 && center) {

    context.strokeStyle = "#fff0a0";
    context.beginPath();

    context.arc(
      offsetX + center[0] * contentWidth,
      offsetY + center[1] * contentHeight,
      radius * 2,
      0,
      Math.PI * 2
    );

    context.stroke();
  }

  // Draw facial landmarks when available.
  if (sample.length >= 3) {

    for (let index = 0; index < track.indices.length; index++) {

      const x =
        offsetX + sample[index * 2 + 1] * contentWidth;

      const y =
        offsetY + sample[index * 2 + 2] * contentHeight;

      context.fillStyle = track.indices[index] >= 468
        ? "#fff0a0"
        : gazeKind === "away"
          ? "#ffc47f"
          : gazeKind === "uncertain"
            ? "#cdd7e2"
            : "#62e9d0";

      context.beginPath();
      context.arc(x, y, radius, 0, Math.PI * 2);
      context.fill();
    }
  }

  context.restore();

  return pose;
}
