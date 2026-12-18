// Normalized display coordinates in both the arm and gaze region pickers.
export function coordinates(value) {
  const fields=value.trim().split(/\s*,\s*|\s+/);
  if (fields.some(field=>!field)) return null;
  const box=fields.map(Number);
  if (box.length!==4 || !box.every(v=>Number.isFinite(v) && v>=0 && v<=1) ||
      box[2]-box[0]<.04 || box[3]-box[1]<.04) return null;
  return box;
}

export function regionPicker(canvas,video,enabled,draw,first,second) {
  let anchor=null;
  function point(event) {
    const box=canvas.getBoundingClientRect();
    const unit=x=>Math.max(0,Math.min(1,x));
    return [unit((event.clientX-box.left)/box.width),unit((event.clientY-box.top)/box.height)];
  }
  function move(e) {
    if (!anchor || anchor.id!==e.pointerId || !enabled()) return;
    const [x,y]=point(e), [a,b]=anchor.xy;
    anchor.input.value=[Math.min(a,x),Math.min(b,y),Math.max(a,x),Math.max(b,y)]
      .map(v=>v.toFixed(3)).join(", ");
    draw();
  }
  canvas.onpointerdown=e=>{
    if (!enabled() || anchor) return;
    video.pause();
    canvas.setPointerCapture(e.pointerId);
    anchor={id:e.pointerId,xy:point(e),input:first.radio.checked?first.input:second.input};
  };
  canvas.onpointermove=move;
  canvas.onpointerup=e=>{
    if (anchor?.id!==e.pointerId) return;
    move(e);
    if (anchor.input===first.input && coordinates(first.input.value)) second.radio.checked=true;
    anchor=null;
  };
  function reset() {anchor=null;}
  canvas.onpointercancel=canvas.onlostpointercapture=reset;
  return reset;
}

export function regionFrame(canvas,video) {
  const w=canvas.width=720, h=canvas.height=Math.round(w*video.videoHeight/video.videoWidth);
  const ctx=canvas.getContext("2d");
  ctx.drawImage(video,0,0,w,h);
  const rect=(xy,color,dashed=false)=>{
    if (!xy) return;
    const [x,y,right,bottom]=xy;
    ctx.strokeStyle=color;
    ctx.lineWidth=dashed ? 2 : 3;
    ctx.setLineDash(dashed ? [7,5] : []);
    ctx.strokeRect(x*w,y*h,(right-x)*w,(bottom-y)*h);
  };
  return {w,h,ctx,rect};
}
