import {drawEyeOverlay} from "./charts.mjs";
import {reviewLabels} from "./overlay.mjs";

const backgrounds = {
  toward:"#0b514b", away:"#8b410d", uncertain:"#37465c", smiling:"#604194", absent:"#273447",
};

function png(canvas) {
  const url = canvas.toDataURL("image/png");
  if (!url.startsWith("data:image/png;base64,")) throw new Error("Could not render the overlay.");
  return url.slice(url.indexOf(",") + 1);
}

// Use identical bounds for every combination, even when one label gets shorter.
function drawLabels(canvas, width, height, labels) {
  const unit = Math.min(width, height);
  const margin = Math.floor(unit * .018);
  const pad = Math.floor(unit * .017);
  const gap = Math.max(1, Math.floor(unit * .01));
  const rowHeight = Math.max(1, Math.round(unit * .06));
  canvas.width = Math.ceil(unit * .40);
  canvas.height = 2*rowHeight + gap;
  const ctx = canvas.getContext("2d");
  ctx.font = '600 ' + unit * .033 + 'px "Segoe UI", Arial, sans-serif';
  ctx.textBaseline = "middle";
  labels.forEach(({kind, text}, i) => {
    const y = i * (rowHeight + gap);
    ctx.fillStyle = backgrounds[kind];
    ctx.beginPath();
    ctx.roundRect(0, y, canvas.width, rowHeight, unit * .012);
    ctx.fill();
    ctx.fillStyle = "#fff";
    ctx.fillText(text, pad, y + rowHeight / 2, canvas.width - 2*pad);
  });
  return [margin, height - margin - canvas.height, png(canvas)];
}

// Render from analysis timestamps. Only the cropped graphics travel back to the local encoder.
function trackingRenderer([w, h], track, result, options) {
  const layer = document.createElement("canvas");
  const crop = document.createElement("canvas");
  layer.width = w;
  layer.height = h;
  const context = layer.getContext("2d", {willReadFrequently: true});
  const scale = Math.min(w, h) / 500;
  context.scale(scale, scale);
  const video = {videoWidth: w, videoHeight: h};
  return (ms, kind) => {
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
    drawEyeOverlay(layer, video, track, ms / 1000, kind, {...options, surface, frames:result.frames});
    left = Math.max(0, left);
    top = Math.max(0, top);
    right = Math.min(w, right);
    bottom = Math.min(h, bottom);
    if (right > left && bottom > top) {
      crop.width = right - left;
      crop.height = bottom - top;
      crop.getContext("2d").drawImage(layer, -left, -top);
      return [left, top, png(crop)];
    }
    return null;
  };
}

export function overlayRenderer(size, result, track = null, options = null) {
  const [width, height] = size;
  const markers = track && options ? trackingRenderer(size, track, result, options) : null;
  const canvas = document.createElement("canvas");
  const cache = new Map();
  return ms => {
    const labels = reviewLabels(result, ms);
    const key = labels.map(item => item.kind).join("/");
    if (!cache.has(key)) cache.set(key, drawLabels(canvas, width, height, labels));
    const layer = markers?.(ms, labels[0].kind);
    return layer ? [ms, layer, cache.get(key)] : [ms, cache.get(key)];
  };
}

export async function exportMP4(request, id, track, result, signal, progress, options = null) {
  const url = "/api/export?id=" + id;
  const {token, size, total, cancelled} = await request(url, {});
  if (cancelled) return null;
  let saved;
  try {
    if (total !== track.samples.length) throw new Error("Analysis changed. Reopen the video.");
    const render = overlayRenderer(size, result, track, options);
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
