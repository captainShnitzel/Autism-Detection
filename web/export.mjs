import {drawEyeOverlay, gazeBadge} from "./charts.mjs";
import {gazeAt} from "./gaze.mjs";

const backgrounds = {toward: "#0b514b", away: "#8b410d", uncertain: "#273447"};

function png(canvas) {
  const url = canvas.toDataURL("image/png");
  if (!url.startsWith("data:image/png;base64,")) throw new Error("Could not render the overlay.");
  return url.slice(url.indexOf(",") + 1);
}

// Wrap the exact player label inside the recording, including on portrait clips.
function drawBadge(canvas, width, height, badge) {
  const size = Math.min(width, height) / 40;
  const pad = Math.ceil(size * .65);
  const font = '600 ' + size + 'px "Segoe UI", Arial, "DejaVu Sans", sans-serif';
  const ctx = canvas.getContext("2d");
  ctx.font = font;
  const lines = [];
  let line = "";
  for (const phrase of badge.text.split(" · ")) {
    const next = line ? line + " · " + phrase : phrase;
    if (line && ctx.measureText(next).width > width - 4 * pad) {
      lines.push(line);
      line = phrase;
    } else line = next;
  }
  lines.push(line);
  const leading = size * 1.35;
  canvas.width = width < height ? width - 2 * pad :
    Math.ceil(Math.max(...lines.map(s => ctx.measureText(s).width))) + 2 * pad;
  canvas.height = Math.ceil(leading * lines.length + pad);
  ctx.fillStyle = backgrounds[badge.kind];
  ctx.beginPath();
  ctx.roundRect(0, 0, canvas.width, canvas.height, size * .4);
  ctx.fill();
  ctx.font = font;
  ctx.textBaseline = "middle";
  ctx.fillStyle = "white";
  lines.forEach((text, i) => ctx.fillText(text, pad, pad / 2 + (i + .5) * leading));
  return [pad, height - pad - canvas.height, png(canvas)];
}

// Render from analysis timestamps. Only the cropped graphics travel back to the local encoder.
export function overlayRenderer([w, h], track, result, options) {
  const layer = document.createElement("canvas");
  const crop = document.createElement("canvas");
  const badge = document.createElement("canvas");
  layer.width = w;
  layer.height = h;
  const context = layer.getContext("2d", {willReadFrequently: true});
  const scale = Math.min(w, h) / 500;
  context.scale(scale, scale);
  const video = {videoWidth: w, videoHeight: h};
  return ms => {
    let left = w, top = h, right = 0, bottom = 0;
    const surface = {
      context, width: w / scale, height: h / scale,
      // Ten logical pixels cover the largest arrow cap, stroke or marker.
      include(x, y) {
        left = Math.min(left, Math.floor((x - 10) * scale));
        top = Math.min(top, Math.floor((y - 10) * scale));
        right = Math.max(right, Math.ceil((x + 10) * scale));
        bottom = Math.max(bottom, Math.ceil((y + 10) * scale));
      },
    };
    context.clearRect(0, 0, surface.width, surface.height);
    const span = gazeAt(result.spans, ms);
    const pose = drawEyeOverlay(layer, video, track, ms / 1000, span.kind,
      {...options, surface, frames: result.frames});
    const row = [ms];
    left = Math.max(0, left);
    top = Math.max(0, top);
    right = Math.min(w, right);
    bottom = Math.min(h, bottom);
    if (right > left && bottom > top) {
      crop.width = right - left;
      crop.height = bottom - top;
      crop.getContext("2d").drawImage(layer, -left, -top);
      row.push([left, top, png(crop)]);
    }
    const label = gazeBadge(span, result.frames[pose?.index], pose, track);
    row.push(drawBadge(badge, w, h, label));
    return row;
  };
}

export async function exportMP4(request, id, track, result, options, signal, progress) {
  const url = "/api/export?id=" + id;
  const {token, size, total, cancelled} = await request(url, {});
  if (cancelled) return null;
  let saved;
  try {
    if (total !== track.samples.length) throw new Error("Analysis changed. Reopen the video.");
    const render = overlayRenderer(size, track, result, options);
    progress(0, total);
    for (let i = 0; i < total;) {
      if (signal.aborted) return null;
      const frames = [];
      let bytes = 0;
      while (i < total && frames.length < 8 && bytes < 1_000_000) {
        const row = render(track.samples[i++][0]);
        for (const patch of row.slice(1)) bytes += patch[2].length;
        frames.push(row);
      }
      if (i === total) progress(total, total);
      const response = await request(url, {token, frames});
      if (response.saved) {
        saved = response.saved;
        return saved;
      }
      progress(i, total);
    }
    throw new Error("The encoder did not confirm the saved video.");
  } finally {
    if (!saved) await request(url, {token, cancel: true}).catch(() => {});
  }
}
