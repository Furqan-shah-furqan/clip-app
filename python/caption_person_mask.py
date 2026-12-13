"""Write the MediaPipe landscape person mask as a video aligned to the source."""

import subprocess
import sys

import numpy as np
from ai_edge_litert.interpreter import Interpreter


def write_masks(ffmpeg, source, model, output):
    interpreter = Interpreter(model_path=model, num_threads=1)
    interpreter.allocate_tensors()
    input_details = interpreter.get_input_details()[0]
    output_index = interpreter.get_output_details()[0]["index"]
    _, height, width, channels = input_details["shape"]
    frame_size = int(height * width * channels)
    size = f"{width}x{height}"

    with subprocess.Popen(
        [ffmpeg, "-v", "error", "-threads", "1", "-i", source,
         "-map", "0:v:0", "-an", "-filter_threads", "1",
         "-vf", f"fps=12,scale={width}:{height}", "-pix_fmt", "rgb24",
         "-c:v", "rawvideo", "-threads", "1", "-f", "rawvideo", "pipe:1"],
        stdout=subprocess.PIPE,
    ) as decoder, subprocess.Popen(
        [ffmpeg, "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "gray",
         "-video_size", size, "-framerate", "12", "-i", "pipe:0",
         "-c:v", "ffv1", "-threads", "1", output],
        stdin=subprocess.PIPE,
    ) as encoder:
        try:
            frame_count = 0
            while frame := decoder.stdout.read(frame_size):
                if len(frame) != frame_size:
                    raise RuntimeError("Incomplete video frame during person segmentation")
                image = np.frombuffer(frame, dtype=np.uint8).reshape(1, height, width, channels)
                interpreter.set_tensor(input_details["index"], image.astype(np.float32) / 255)
                interpreter.invoke()
                probability = interpreter.get_tensor(output_index)
                mask = np.rint(np.clip(probability, 0, 1) * 255).astype(np.uint8)
                encoder.stdin.write(mask.tobytes())
                frame_count += 1
            encoder.stdin.close()
            if decoder.wait() or encoder.wait() or not frame_count:
                raise RuntimeError("Could not produce the caption person mask")
        finally:
            for child in (decoder, encoder):
                if child.poll() is None:
                    child.kill()


if __name__ == "__main__":
    write_masks(*sys.argv[1:])
