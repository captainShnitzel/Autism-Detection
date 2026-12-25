// Loaded by a private, loopback-only analysis worker.
const socket = new WebSocket(location.href.replace("http:", "ws:") + "frames");
socket.binaryType = "arraybuffer";
const send = result => socket.send(JSON.stringify(result));
const status = text => { document.getElementById("status").textContent = text; };
const fail = error => { if (socket.readyState === WebSocket.OPEN) { status(String(error)); send({error: String(error)}); } };
const tasks = [];
const expressionChannels = new Set([
  "mouthSmileLeft", "mouthSmileRight", "cheekSquintLeft", "cheekSquintRight", "eyeBlinkLeft", "eyeBlinkRight",
]);

function sendFace(result, task, time, ms) {
  const points = result.faceLandmarks[0];
  const matrix = result.facialTransformationMatrixes[0]?.data;
  const scores = new Map(result.faceBlendshapes?.[0]?.categories
    ?.filter(c => expressionChannels.has(c.categoryName) && Number.isFinite(c.score))
    .map(c => [c.categoryName, c.score]));
  // Preserve small, sparse and no-face replies in the original JSON format.
  if (points?.length !== 478 || matrix && matrix.length !== 16 ||
      (scores.size > 0 && scores.size !== expressionChannels.size)) {
    send({count:points?.length ?? 0, points:points?.map((p,i)=>[i,p.x,p.y,p.z]) ?? [],
      matrix:matrix && Array.from(matrix), blendshapes:[...scores], ms});
    return;
  }
  // GRF1, little endian. Dense landmark indices are implicit. See gpu_backend.py.
  const nMatrix = matrix?.length ?? 0;
  const nScores = scores.size===expressionChannels.size ? scores.size : 0;
  const data = new ArrayBuffer(32+4*(3*points.length+nMatrix+nScores));
  const view = new DataView(data);
  [0x31465247,task,time,points.length,nMatrix,nScores].forEach((n,i)=>view.setUint32(i*4,n,true));
  view.setFloat64(24,ms,true);
  let at = 32;
  const put = x => {view.setFloat32(at,x,true); at+=4;};
  for (const p of points) { put(p.x); put(p.y); put(p.z); }
  if (matrix) for (const x of matrix) put(x);
  if (nScores) for (const name of expressionChannels) put(scores.get(name));
  socket.send(data);
}

const retain = task => {
  if (socket.readyState !== WebSocket.OPEN) {
    task.close();
    throw Error("Worker session ended during initialization");
  }
  tasks.push(task);
  return task;
};
socket.onclose = () => {
  for (const task of tasks.splice(0)) task.close();
  status("Local GPU worker session ended. You can close this page if it is a separate tab.");
};

socket.onopen = async () => {
  try {
    const canvas = document.createElement("canvas");
    const gl = canvas.getContext("webgl2", {powerPreference: "high-performance"});
    if (!gl) throw Error("WebGL2 unavailable");
    const debug = gl.getExtension("WEBGL_debug_renderer_info");
    const renderer = debug && gl.getParameter(debug.UNMASKED_RENDERER_WEBGL);
    if (!renderer || /swiftshader|llvmpipe|software|basic render|warp/i.test(renderer)) {
      throw Error("Hardware WebGL unavailable");
    }
    const {FilesetResolver, FaceLandmarker, PoseLandmarker} = await import("./vision_bundle.mjs");
    const files = await FilesetResolver.forVisionTasks(new URL("wasm", location.href).href);
    if (globalThis.profileWorker) {
      // The profile detector checks for competing faces and uses eyeSquint.
      // Retain every fit, including the second face used by the identity veto.
      const model = retain(await FaceLandmarker.createFromOptions(files, {
        baseOptions:{modelAssetPath:"face.task",delegate:"GPU"},
        runningMode:"IMAGE", numFaces:2, minFaceDetectionConfidence:0.25,
        minFacePresenceConfidence:0.4, outputFaceBlendshapes:true,
      }));
      const names=["mouthSmileLeft","mouthSmileRight","eyeSquintLeft","eyeSquintRight",
        "eyeBlinkLeft","eyeBlinkRight","jawOpen"];
      let sequence=0;
      socket.onmessage=({data})=>{
        try {
          const input=new DataView(data);
          if (data.byteLength!==8+256*256*4 || input.getUint32(0,true)!==0x31505347 ||
              input.getUint32(4,true)!==++sequence) throw Error("Invalid side-view crop");
          const image=new ImageData(new Uint8ClampedArray(data,8),256,256);
          const result=model.detect(image);
          const count=result.faceLandmarks.length;
          if (count>2) throw Error("Too many profile faces");
          const buffer=new ArrayBuffer(12+4*count*(478*2+names.length));
          const view=new DataView(buffer);
          [0x31505347,sequence,count].forEach((n,i)=>view.setUint32(4*i,n,true));
          let offset=12;
          function write(n) {
            if (!Number.isFinite(n)) throw Error("Missing side-view value");
            view.setFloat32(offset,n,true);
            offset+=4;
          }
          result.faceLandmarks.forEach((points,i)=>{
            if (points.length!==478) throw Error("Incomplete face fit");
            for (const p of points) { write(p.x); write(p.y); }
            const scores=new Map(result.faceBlendshapes[i].categories.map(c=>[c.categoryName,c.score]));
            for (const name of names) write(scores.get(name));
          });
          socket.send(buffer);
        } catch (error) { fail(error); }
      };
      status("Side-view comparison · "+renderer);
      send({renderer});
      return;
    }
    if (globalThis.armWorker) {
      // A separate WebGL context lets face and pose inference overlap.
      // Never reuse the infant tracker for a rotated view or the other person.
      const streams = new Map();
      socket.onclose = () => {
        for (const task of streams.values()) task.close();
        streams.clear();
      };
      socket.onmessage = async ({data}) => {
        try {
          const [code,w,h,t] = new Uint32Array(data,0,4);
          if (code<5 || code>10 || data.byteLength!==16+w*h*4) throw Error("Invalid arm frame");
          const slot=(code-5)%3;
          const start=performance.now();
          if (code>=8) {
            streams.get(slot)?.close();
            streams.delete(slot);
            const task=await PoseLandmarker.createFromOptions(files,{
              baseOptions:{modelAssetPath:"pose.task",delegate:"GPU"}, runningMode:"VIDEO",numPoses:1,
            });
            if (socket.readyState!==WebSocket.OPEN) { task.close(); return; }
            streams.set(slot,task);
          }
          const frame=new ImageData(new Uint8ClampedArray(data,16),w,h);
          const result=streams.get(slot).detectForVideo(frame,t);
          // Some web bundles expose visibility only. Do not invent a
          // second confidence. Missing visibility is always unscorable.
          send({poses:result.landmarks.map(ps=>ps.map(p=>[p.x,p.y,p.visibility,p.presence??null])),
            world:result.worldLandmarks.map(ps=>ps.map(p=>[p.x,p.y,p.z])),
            ms:performance.now()-start});
        } catch (error) { fail(error); }
      };
      status("Arm tracking · "+renderer);
      send({renderer});
      return;
    }
    const face = (runningMode, confidence = 0.5) => FaceLandmarker.createFromOptions(files, {
      baseOptions: {modelAssetPath: "face.task", delegate: "GPU"},
      runningMode, outputFacialTransformationMatrixes: true, outputFaceBlendshapes: true,
      minFaceDetectionConfidence: confidence,
    });
    const primary = retain(await face("VIDEO"));
    const pose = retain(await PoseLandmarker.createFromOptions(files, {
      baseOptions: {modelAssetPath: "pose.task", delegate: "GPU"},
      runningMode: "VIDEO",
    }));
    const retry = retain(await face("IMAGE", 0.25));
    const full = retain(await face("IMAGE"));
    let primaryFrame = null;
    let primaryTime = -1;
    socket.onmessage = ({data}) => {
      try {
        const [request, width, height, time] = new Uint32Array(data, 0, 4);
        const bundle = request === 11;
        const task = bundle ? 0 : request;
        const start = performance.now();
        if (task === 1 || task === 3) {
          if (time !== primaryTime || primaryFrame?.width !== width || primaryFrame?.height !== height) {
            throw Error("Retry has no matching primary frame");
          }
        }
        const trackPose = () => {
          const tick = performance.now();
          const result = pose.detectForVideo(primaryFrame, time);
          return {poses: result.landmarks.map(points => points.map(p => [p.x, p.y, p.visibility])),
            world: result.worldLandmarks.map(points => points.map(p => [p.x, p.y, p.z])),
            ms: performance.now() - tick};
        };
        if (task === 1) {
          send(trackPose());
          return;
        }
        const image = task === 3 ? primaryFrame : new ImageData(new Uint8ClampedArray(data, 16), width, height);
        if (task === 0) {
          primaryFrame = image;
          primaryTime = time;
        }
        const result = task === 0 ? primary.detectForVideo(image, time)
          : task === 3 ? full.detect(image) : retry.detect(image);
        if (bundle && !result.faceLandmarks.length) {
          send({count:0, points:[], time, ms:performance.now()-start, pose:trackPose()});
          return;
        }
        sendFace(result, task, time, performance.now()-start);
        // A recovery attempt always evaluates both views at a given scale.
        // Reflect RGBA pixels locally, preserving the original task order.
        if (task === 4) {
          const mirror = new Uint32Array(width*height);
          const pixels = new Uint32Array(data, 16);
          for (let y=0; y<height; y++) {
            const row=y*width;
            for (let x=0; x<width; x++) mirror[row+x] = pixels[row+width-1-x];
          }
          const flipped = new ImageData(new Uint8ClampedArray(mirror.buffer),width,height);
          const tick = performance.now();
          const other = retry.detect(flipped);
          sendFace(other, task, time, performance.now()-tick);
        }
      } catch (error) {
        fail(error);
      }
    };
    status("Hardware GPU active: " + renderer);
    send({renderer});
  } catch (error) {
    fail(error);
  }
};
