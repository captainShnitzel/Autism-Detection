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
    socket.onmessage = ({data}) => {
      try {
        const [task, width, height, time] = new Uint32Array(data, 0, 4);
        const image = new ImageData(new Uint8ClampedArray(data, 16), width, height);
        if (task === 1) {
          const result = pose.detectForVideo(image, time);
          send({poses: result.landmarks.map(points => points.map(p => [p.x, p.y]))});
          return;
        }
        const result = task === 0 ? primary.detectForVideo(image, time) : retry.detect(image);
        const points = result.faceLandmarks[0];
        send({
          points: points?.map(p => [p.x, p.y]),
          matrix: result.facialTransformationMatrixes[0]?.data,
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
