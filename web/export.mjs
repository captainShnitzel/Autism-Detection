import {reviewLabels} from "./overlay.mjs";

const backgrounds = {
  toward:"#0b514b", away:"#8b410d", uncertain:"#37465c", smiling:"#604194", absent:"#273447",
};

// Render only the two clinical labels. There are at most nine combinations,
// so even a long export only needs a handful of tiny transparent PNGs.
function drawLabels(canvas, width, height, labels) {
  const unit = Math.min(width, height);
  const margin = Math.floor(unit * .022);
  const pad = Math.floor(unit * .018);
  const gap = Math.floor(unit * .012);
  const ctx = canvas.getContext("2d");
  const font = '600 ' + unit * .036 + 'px "Segoe UI", Arial, sans-serif';
  ctx.font = font;
  const maxWidth = Math.floor((width - margin * 2 - gap) / 2);
  const widths = labels.map(({text}) => Math.min(maxWidth, Math.ceil(ctx.measureText(text).width) + 2*pad));
  canvas.width = widths[0] + widths[1] + gap;
  canvas.height = Math.ceil(unit * .073);
  ctx.font = font;
  ctx.textBaseline = "middle";
  let x = 0;
  labels.forEach(({kind, text}, i) => {
    ctx.fillStyle = backgrounds[kind];
    ctx.beginPath();
    ctx.roundRect(x, 0, widths[i], canvas.height, unit * .015);
    ctx.fill();
    ctx.fillStyle = "#fff";
    ctx.fillText(text, x+pad, canvas.height / 2, widths[i]-2*pad);
    x += widths[i] + gap;
  });
  const url = canvas.toDataURL("image/png");
  if (!url.startsWith("data:image/png;base64,")) throw new Error("Could not render the overlay.");
  return [margin, height - margin - canvas.height, url.slice(url.indexOf(",") + 1)];
}

export function overlayRenderer([width, height], result) {
  const canvas = document.createElement("canvas");
  const cache = new Map();
  return ms => {
    const labels = reviewLabels(result, ms);
    const key = labels.map(item => item.kind).join("/");
    if (!cache.has(key)) cache.set(key, drawLabels(canvas, width, height, labels));
    return [ms, cache.get(key)];
  };
}

export async function exportMP4(request, id, track, result, signal, progress) {
  const url = "/api/export?id=" + id;
  const {token, size, total, cancelled} = await request(url, {});
  if (cancelled) return null;
  let saved;
  try {
    if (total !== track.samples.length) throw new Error("Analysis changed. Reopen the video.");
    const render = overlayRenderer(size, result);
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
