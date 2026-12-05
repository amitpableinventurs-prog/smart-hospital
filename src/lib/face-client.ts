"use client";

/**
 * Browser side of face attendance: face-api (open source, MIT) finds a face in the camera
 * picture and turns it into 128 numbers. Only those numbers are sent to the server; the
 * camera picture never leaves the device. The library and its models (~7 MB, served from
 * /face-models) load on first use only, on the kiosk and enrolment screens.
 */

type FaceApi = typeof import("@vladmandic/face-api");

export interface FaceSample {
  descriptor: number[];
  score: number;
  /** Face width as a share of the picture width: small means the person is too far away. */
  size: number;
  box: { x: number; y: number; width: number; height: number };
}

let loading: Promise<FaceApi> | null = null;

export function loadFaceApi(): Promise<FaceApi> {
  loading ??= (async () => {
    const faceapi = await import("@vladmandic/face-api");
    await Promise.all([
      faceapi.nets.tinyFaceDetector.loadFromUri("/face-models"),
      faceapi.nets.faceLandmark68Net.loadFromUri("/face-models"),
      faceapi.nets.faceRecognitionNet.loadFromUri("/face-models"),
    ]);
    (window as unknown as Record<string, unknown>).__faceapiTMPDEBUG = faceapi;
    return faceapi;
  })().catch((err) => {
    loading = null;
    throw new Error(`Could not load face recognition: ${(err as Error).message}`);
  });
  return loading;
}

/** One face in the video frame (the largest), or null when there is none. */
export async function readFace(video: HTMLVideoElement): Promise<FaceSample | null> {
  if (!video.videoWidth || video.readyState < 2) return null;
  const faceapi = await loadFaceApi();
  const r = await faceapi
    .detectSingleFace(video, new faceapi.TinyFaceDetectorOptions({ inputSize: 320, scoreThreshold: 0.5 }))
    .withFaceLandmarks()
    .withFaceDescriptor();
  if (!r) return null;
  const box = r.detection.box;
  return {
    descriptor: Array.from(r.descriptor),
    score: r.detection.score,
    size: box.width / video.videoWidth,
    box: { x: box.x, y: box.y, width: box.width, height: box.height },
  };
}

/** Front camera into a video element. Needs HTTPS (or localhost) — browsers block cameras on plain HTTP. */
export async function startCamera(video: HTMLVideoElement): Promise<MediaStream> {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new Error(window.isSecureContext ? "This browser has no camera access." : "The camera only works over HTTPS. Open this page with https://, or on the computer itself as localhost.");
  }
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 } }, audio: false });
  } catch (err) {
    const name = (err as DOMException).name;
    throw new Error(name === "NotAllowedError" ? "Camera permission was refused. Allow the camera for this site in the browser settings." : name === "NotFoundError" ? "No camera was found on this device." : `The camera could not be started (${name || "error"}).`);
  }
  video.srcObject = stream;
  video.muted = true;
  video.playsInline = true;
  await video.play().catch(() => undefined);
  return stream;
}

export function stopCamera(stream: MediaStream | null) {
  stream?.getTracks().forEach((t) => t.stop());
}

export function descriptorDistance(a: number[], b: number[]) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += (a[i] - b[i]) ** 2;
  return Math.sqrt(sum);
}
