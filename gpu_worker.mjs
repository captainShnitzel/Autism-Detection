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
        const [task, width, height, time] = new Uint32Array(data, 0, 4);
        const start = performance.now();
        if (task === 1 || task === 3) {
          if (time !== primaryTime || primaryFrame?.width !== width || primaryFrame?.height !== height) {
            throw Error("Retry has no matching primary frame");
          }
        }
        if (task === 1) {
          const result = pose.detectForVideo(primaryFrame, time);
          send({poses: result.landmarks.map(points => points.map(p => [p.x, p.y, p.visibility])),
            world: result.worldLandmarks.map(points => points.map(p => [p.x, p.y, p.z])),
            ms: performance.now() - start});
          return;
        }
        const image = task === 3 ? primaryFrame : new ImageData(new Uint8ClampedArray(data, 16), width, height);
        if (task === 0) {
          primaryFrame = image;
          primaryTime = time;
        }
        const result = task === 0 ? primary.detectForVideo(image, time)
          : task === 3 ? full.detect(image) : retry.detect(image);
        const points = result.faceLandmarks[0];
        const matrix = result.facialTransformationMatrixes[0]?.data;
        const ids = points ? points.map((_,i)=>i) : [];
        send({
          count: points?.length ?? 0,
          points: points ? ids.map(i => [i, points[i].x, points[i].y, points[i].z]) : [],
          matrix: matrix && Array.from(matrix),
          blendshapes: result.faceBlendshapes?.[0]?.categories
            ?.filter(c => expressionChannels.has(c.categoryName)).map(c => [c.categoryName, c.score]),
          ms: performance.now() - start,
        });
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
