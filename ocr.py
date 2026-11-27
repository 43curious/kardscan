"""Local, single-line PaddleOCR inference for mapped handwriting fields."""

import hashlib
import math
import shutil
from pathlib import Path
from urllib.request import urlopen

import cv2
import numpy as np
import onnxruntime as ort
import yaml

MODEL_URL = (
    "https://huggingface.co/PaddlePaddle/PP-OCRv6_medium_rec_onnx/"
    "resolve/50c7eacafc52fa7bcf4194e8cd08e46f8558504b/"
)
FILES = {
    "inference.onnx": "9c09abf0957f7968c7586464b7397b84ad2387a0497a351af40e9acc71b673ba",
    "inference.yml": "991b700facf5b50a7de193468207d5f4255b538dde0d312ae3b7c7a9b6873129",
}


class Recognizer:
    def __init__(self, directory: Path):
        directory.mkdir(parents=True, exist_ok=True)
        for name, digest in FILES.items():
            path = directory / name
            if path.is_file() and self.digest(path) == digest:
                continue
            temporary = path.with_suffix(".download")
            try:
                with urlopen(MODEL_URL + name, timeout=45) as source, temporary.open("wb") as target:
                    shutil.copyfileobj(source, target)
                if self.digest(temporary) != digest:
                    raise ValueError("The OCR model download failed its checksum.")
                temporary.replace(path)
            finally:
                temporary.unlink(missing_ok=True)

        config = yaml.safe_load((directory / "inference.yml").read_text(encoding="utf-8"))
        self.characters = [""] + [
            str(character) for character in config["PostProcess"]["character_dict"]
        ] + [" "]
        options = ort.SessionOptions()
        options.intra_op_num_threads = 3
        self.session = ort.InferenceSession(
            str(directory / "inference.onnx"), options, providers=["CPUExecutionProvider"],
        )
        self.input_name = self.session.get_inputs()[0].name

    @staticmethod
    def digest(path: Path) -> str:
        with path.open("rb") as source:
            return hashlib.file_digest(source, "sha256").hexdigest()

    def read(self, crop: np.ndarray) -> tuple[str, float]:
        height, width = crop.shape[:2]
        resized_width = min(3200, math.ceil(48 * width / height))
        resized = cv2.resize(crop, (resized_width, 48))
        pixels = np.zeros((1, 3, 48, max(320, resized_width)), dtype=np.float32)
        pixels[0, :, :, :resized_width] = resized.transpose((2, 0, 1)) / 127.5 - 1
        (output,) = self.session.run(None, {self.input_name: pixels})
        probabilities = output[0]

        # CTC uses index zero for blanks and collapses adjacent repeats.
        classes = probabilities.argmax(axis=1)
        selected = (classes != 0) & (classes != np.r_[-1, classes[:-1]])
        text = "".join(self.characters[index] for index in classes[selected])
        scores = probabilities.max(axis=1)[selected]
        return text.strip(), round(float(scores.mean()), 3) if len(scores) else 0.0
