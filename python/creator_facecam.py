import json
import statistics
import sys
from pathlib import Path

import cv2

# YuNet from OpenCV Zoo, revision 48b10fa505aeb51fbd127fc60a5c660040e823b7.
MODEL_PATH = Path(__file__).with_name("models") / "face_detection_yunet_2023mar.onnx"


def stable_corner_crop(samples):
    for anchor in samples:
        nearby = [
            face for face in samples
            if abs(face[0] - anchor[0]) <= 0.05 and abs(face[1] - anchor[1]) <= 0.05
            and 0.65 <= face[2] / anchor[2] <= 1.5
        ]
        if len(nearby) < 3:
            continue
        x, y, width, height = map(statistics.median, zip(*nearby))
        width = min(0.36, max(0.10, width * 2.5))
        height = min(0.42, max(0.14, height * 2.5))
        return {
            "x": max(0, min(x - width / 2, 1 - width)),
            "y": max(0, min(y - height / 2, 1 - height)),
            "width": width,
            "height": height,
        }
    return None


def detect_facecam(path, start, end):
    cv2.setNumThreads(1)
    detector = cv2.FaceDetectorYN.create(str(MODEL_PATH), "", (320, 320), 0.75, 0.3, 20)
    capture = cv2.VideoCapture(path, cv2.CAP_FFMPEG, [cv2.CAP_PROP_N_THREADS, 1])
    samples = []
    try:
        if not capture.isOpened():
            return None
        for fraction in (0.12, 0.28, 0.48, 0.68, 0.86):
            capture.set(cv2.CAP_PROP_POS_MSEC, (start + (end - start) * fraction) * 1000)
            success, frame = capture.read()
            if not success:
                continue
            height, width = frame.shape[:2]
            if width <= height:
                return None
            scale = min(1, 640 / width)
            sample = cv2.resize(frame, None, fx=scale, fy=scale)
            h, w = sample.shape[:2]
            detector.setInputSize((w, h))
            _, faces = detector.detect(sample)
            corners = []
            for face in faces if faces is not None else ():
                x, y, fw, fh = map(float, face[:4])
                if not (16 <= fw <= w * 0.23 and 16 <= fh <= h * 0.42):
                    continue
                cx, cy = (x + fw / 2) / w, (y + fh / 2) / h
                if (cx <= 0.32 or cx >= 0.68) and (cy <= 0.35 or cy >= 0.65):
                    corners.append((cx, cy, fw / w, fh / h))
            if corners:
                samples.append(max(corners, key=lambda face: face[2] * face[3]))
    finally:
        capture.release()
    return stable_corner_crop(samples)


if __name__ == "__main__":
    print(json.dumps(detect_facecam(sys.argv[1], float(sys.argv[2]), float(sys.argv[3]))))
