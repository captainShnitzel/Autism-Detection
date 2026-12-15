// Loaded by a private, loopback-only analysis worker.
const socket = new WebSocket(location.href.replace("http:", "ws:") + "frames");
socket.binaryType = "arraybuffer";
const send = result => socket.send(JSON.stringify(result));
const fail = error => send({error: String(error)});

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
    const face = runningMode => FaceLandmarker.createFromOptions(files, {
      baseOptions: {modelAssetPath: "face.task", delegate: "GPU"},
      runningMode, outputFacialTransformationMatrixes: true,
      minFaceDetectionConfidence: runningMode === "IMAGE" ? 0.25 : 0.5,
    });
    const primary = await face("VIDEO");
    const pose = await PoseLandmarker.createFromOptions(files, {
      baseOptions: {modelAssetPath: "pose.task", delegate: "GPU"},
      runningMode: "VIDEO",
    });
    const retry = await face("IMAGE");
    // Match Python's overlay points, eye measurements and subject checks.
    const required = [1, 10, 152, 33, 133, 246, 161, 160, 159, 158, 157, 173,
      7, 163, 144, 145, 153, 154, 155, 362, 263, 398, 384, 385, 386, 387, 388, 466,
      382, 381, 380, 374, 373, 390, 249,
      468, 469, 470, 471, 472, 473, 474, 475, 476, 477];
    let primaryFrame = null;
    let primaryTime = -1;
    socket.onmessage = ({data}) => {
      try {
        const [task, width, height, time] = new Uint32Array(data, 0, 4);
        const start = performance.now();
        if (task === 1) {
          if (time !== primaryTime || primaryFrame?.width !== width || primaryFrame?.height !== height) {
            throw Error("Pose request has no matching primary frame");
          }
          const result = pose.detectForVideo(primaryFrame, time);
          send({poses: result.landmarks.map(points => points.map(p => [p.x, p.y, p.visibility])),
            world: result.worldLandmarks.map(points => points.map(p => [p.x, p.y, p.z])),
            ms: performance.now() - start});
          return;
        }
        const image = new ImageData(new Uint8ClampedArray(data, 16), width, height);
        if (task === 0) {
          primaryFrame = image;
          primaryTime = time;
        }
        const result = task === 0 ? primary.detectForVideo(image, time) : retry.detect(image);
        const points = result.faceLandmarks[0];
        const matrix = result.facialTransformationMatrixes[0]?.data;
        const ids = required;
        send({
          count: points?.length ?? 0,
          points: points ? ids.map(i => [i, points[i].x, points[i].y]) : [],
          matrix: matrix && Array.from(matrix),
          ms: performance.now() - start,
        });
      } catch (error) {
        fail(error);
      }
    };
    send({renderer});
  } catch (error) {
    fail(error);
  }
};
