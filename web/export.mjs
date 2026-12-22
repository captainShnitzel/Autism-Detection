import {departureMarker, drawEyeOverlay, laneLayout, paintReviewLanes, reviewColors} from "./charts.mjs";
import {clipSummary, reviewLabels} from "./overlay.mjs";
import {comparisonRenderer} from "./comparison.mjs";

const backgrounds = {
  candidate:"#8b3154", directed:"#07584e", reach:"#10695d", gesture:"#635325", neutral:"#37465c",
  toward:"#0b514b", away:"#8b410d", uncertain:"#37465c", mouth:"#165789", smiling:"#604194", absent:"#273447",
};

function png(canvas) {
  const url = canvas.toDataURL("image/png");
  if (!url.startsWith("data:image/png;base64,")) throw new Error("Could not render the overlay.");
  return url.slice(url.indexOf(",") + 1);
}

const font = (size, weight = 600) => weight + " " + size + 'px "Segoe UI", Arial, sans-serif';

function panel(canvas, width, height, unit) {
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "rgba(13,27,46,.91)";
  ctx.beginPath();
  ctx.roundRect(0, 0, width, height, unit * .014);
  ctx.fill();
  ctx.textBaseline = "middle";
  return ctx;
}

function drawSummary(canvas, result, unit, margin, top) {
  const rows = clipSummary(result);
  const pad = unit * .018, line = unit * .034;
  const width = Math.round(unit * .43);
  const ctx = panel(canvas, width, Math.ceil(line * (rows.length + .85)), unit);
  for (const [i, [kind, label, value]] of rows.entries()) {
    const y = line * (i + (i ? 1.08 : .82));
    const marker = kind === "disengagement";
    if (marker) departureMarker(ctx, pad + .009*unit, y + .009*unit, .018*unit);
    ctx.textAlign = "left";
    ctx.font = font(unit * .025, i ? 500 : 700);
    ctx.fillStyle = i ? "#e6edf4" : "#fff";
    ctx.fillText(label, pad + (marker ? .028*unit : 0), y, unit * .212);
    ctx.textAlign = "right";
    ctx.font = font(unit * .025, 700);
    ctx.fillStyle = "#fff";
    ctx.fillText(value, width - pad, y, unit * (marker ? .14 : .17));
    if (!i) {
      ctx.fillStyle = "#506178";
      ctx.fillRect(pad, line * 1.42, width - 2*pad, Math.max(1, unit * .001));
    }
  }
  return [margin, top, png(canvas)];
}

function drawKey(ctx, width, y, unit) {
  const items = [["toward", "Toward"], ["away", "Away"], ["mouth", "Lip-corner smile"], ["smiling", "Combined smile"],
    ["candidate", "Partial smile"], ["absent", "No smile"], ["uncertain", "Uncertain"], ["disengagement", "Disengagement"]];
  const size = unit * .022, symbol = size * .78;
  ctx.font = font(size, 500);
  const widths = items.map(([, label]) => Math.ceil(ctx.measureText(label).width) + size * 1.15);
  const total = widths.reduce((sum, w) => sum + w, 0);
  const gap = Math.min(size * 1.6, Math.max(.55 * size, (width - total - .036*unit) / (items.length - 1)));
  const used = total + gap * (items.length - 1);
  const scale = Math.min(1, (width - .036*unit) / used);
  ctx.save();
  ctx.translate((width - used*scale) / 2, y);
  ctx.scale(scale, scale);
  let x = 0;
  items.forEach(([kind, label], i) => {
    if (kind === "disengagement") departureMarker(ctx, x + symbol/2, symbol/2, symbol);
    else {
      ctx.fillStyle = reviewColors[kind];
      ctx.fillRect(x, -symbol/2, symbol, symbol);
    }
    ctx.fillStyle = "#fff";
    ctx.fillText(label, x + size * 1.15, 0);
    x += widths[i] + gap;
  });
  ctx.restore();
}

// Cache the two bands, key and markers once. Only the x position of the
// small playhead patch changes on each source timestamp, including VFR.
function timelineRenderer(canvas, result, width, height, unit, margin, above) {
  const panelWidth = width - 2 * margin, panelHeight = Math.ceil(unit * .128);
  const panelY = above ? margin : height - margin - panelHeight;
  const x = Math.round(unit * .103), y = Math.round(unit * .009);
  const w = panelWidth - x - Math.round(unit * .018), h = Math.round(unit * .078);
  const {top, lane, lower} = laneLayout(h);
  const ctx = panel(canvas, panelWidth, panelHeight, unit);
  ctx.font = font(unit * .024);
  ctx.fillStyle = "#fff";
  ctx.fillText("Gaze", unit * .016, y + top + lane/2, x - unit * .028);
  ctx.fillText("Smile", unit * .016, y + lower + lane/2, x - unit * .028);
  ctx.save();
  ctx.translate(x, y);
  paintReviewLanes(ctx, result, w, h);
  ctx.restore();
  drawKey(ctx, panelWidth, unit * .107, unit);
  const strip = [margin, panelY, png(canvas)];
  const edge = Math.max(1, Math.round(unit * .002));
  canvas.width = 4 * edge;
  canvas.height = h - top + edge;
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "#152537";
  ctx.fillRect(edge, 0, 2 * edge, canvas.height);
  const cursor = png(canvas);
  return {strip, panelHeight, playhead(ms) {
    const fraction = Math.max(0, Math.min(1, ms / result.durationMs));
    return [margin + x + Math.round(w * fraction) - 2*edge, panelY + y + top, cursor];
  }};
}

// Use identical bounds for every combination, even when one label gets shorter.
function drawLabels(canvas, unit, margin, bottom, labels) {
  const pad = Math.floor(unit * .017);
  const gap = Math.max(1, Math.floor(unit * .01));
  const rowHeight = Math.max(1, Math.round(unit * .06));
  canvas.width = Math.ceil(unit * .40);
  canvas.height = labels.length*rowHeight + (labels.length-1)*gap;
  const ctx = canvas.getContext("2d");
  ctx.font = font(unit * .033);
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
  return [margin, bottom - canvas.height, png(canvas)];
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

// Choose one fixed layout for the entire export. A baby lying low in the
// frame can otherwise have both wrists covered by the opaque timeline.
function armsBelow(armJoints, height, unit, margin) {
  if (!armJoints) return false;
  const edge = (margin + Math.ceil(unit*.128) + 8*unit/500) / height;
  let top=0, bottom=0, total=0;
  for (const pair of Object.values(armJoints)) {
    const points=pair.flat().filter(Boolean);
    if (!points.length) continue;
    total++;
    if (points.some(p=>p[1]<edge)) top++;
    if (points.some(p=>p[1]>1-edge)) bottom++;
  }
  return bottom>top && bottom>total*.1;
}

export function overlayRenderer(size, result, track = null, options = null) {
  const [width, height] = size;
  const markers = track && options ? trackingRenderer(size, track, result, options) : null;
  const canvas = document.createElement("canvas");
  const unit = Math.min(width, height);
  const margin = Math.floor(unit * .018);
  const above = armsBelow(options?.armJoints??result.limbs?.joints, height, unit, margin);
  const {strip, playhead, panelHeight} = timelineRenderer(canvas, result, width, height, unit, margin, above);
  const summary = drawSummary(canvas, result, unit, margin, above ? 2*margin+panelHeight : margin);
  const bottom = strip[1] - Math.max(1, Math.round(unit * .012));
  const cache = new Map();
  return ms => {
    const labels = reviewLabels(result, ms);
    const key = labels.map(item => item.kind).join("/");
    if (!cache.has(key)) {
      const badges = drawLabels(canvas, unit, margin, bottom, labels);
      if (above) {
        badges[0] = width - margin - canvas.width;
        badges[1] = summary[1];
      }
      cache.set(key, badges);
    }
    const layer = markers?.(ms, labels[0].kind);
    const row = layer ? [ms, layer] : [ms];
    row.push(summary, cache.get(key), strip, playhead(ms));
    return row;
  };
}

// Only the final four patches are stable. Markers can change every frame.
export function overlayDictionary() {
  const ids = new Map();
  return row => {
    const first = row.length - 4;
    return row.map((entry,i) => {
      if (i < first || i === 0) return entry;
      const [x,y,png] = entry;
      if (ids.has(png)) return [x,y,ids.get(png)];
      if (ids.size >= 64) return entry;
      const id = ids.size;
      ids.set(png,id);
      return [x,y,png,id];
    });
  };
}

export async function exportMP4(request, id, track, result, signal, progress, options = null, completed = null) {
  const url = "/api/export?id=" + id;
  const comparison = options?.comparison;
  const start = comparison ? {comparison:comparison.projectId} : {};
  const {token, size, total, cancelled, patchCache, layout} = await request(url, start);
  if (cancelled) return null;
  let saved;
  try {
    if (total !== track.samples.length) throw new Error("Analysis changed. Reopen the video.");
    const render = comparison ? comparisonRenderer(layout, comparison, png) : overlayRenderer(size, result, track, options);
    const pack = patchCache === 1 ? overlayDictionary() : row => row;
    progress(0, total);
    for (let i = 0; i < total;) {
      if (signal.aborted) return null;
      const frames = [];
      let bytes = 0;
      while (i < total && frames.length < 8 && bytes < 1_000_000) {
        const ms = track.samples[i++][0];
        const row = pack(render(ms, track.samples[i]?.[0] ?? result.durationMs));
        for (const patch of row.slice(1)) bytes += patch[2].length ?? 8;
        frames.push(row);
      }
      if (i === total) progress(total, total);
      const response = await request(url, {token, frames});
      if (response.saved) {
        saved = response.saved;
        completed?.(response);
        return saved;
      }
      progress(i, total);
    }
    throw new Error("The encoder did not confirm the saved video.");
  } finally {
    if (!saved) await request(url, {token, cancel: true}).catch(() => {});
  }
}
