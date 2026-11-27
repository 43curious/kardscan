"""Run Cardscan's local browser interface and document processing endpoints."""

import os
import re
from pathlib import Path
from threading import Lock
from uuid import uuid4

import cv2
import numpy as np
from flask import Flask, jsonify, request, send_file
from itsdangerous import BadSignature, URLSafeSerializer
from openpyxl.cell.cell import ILLEGAL_CHARACTERS_RE
from werkzeug.exceptions import RequestEntityTooLarge

from ocr import Recognizer
from storage import METADATA, Storage
from vision import (
    FIELD_TYPES, checkbox_value, crop_zone, handwriting_crop, image_from_url,
    image_url, ink, match_card, new_ink, printed_mask, read_image,
)

ROOT = Path(__file__).resolve().parent
DATA = Path(os.environ.get("CARDSCAN_DATA_DIR", ROOT / ".cardscan")).resolve()
app = Flask(__name__, static_url_path="/assets")
app.config["MAX_CONTENT_LENGTH"] = 24 * 1024 * 1024
app.config["TRUSTED_HOSTS"] = ["127.0.0.1", "localhost", "[::1]"]

EMAIL = re.compile(r"[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+")
OCR_LOCK = Lock()
recognizer: Recognizer | None = None
scan_tokens = URLSafeSerializer(os.urandom(32), salt="cardscan-capture")


def demo_field(kind: str, label: str, rectangle: tuple[int, int, int, int]) -> dict:
    x, y, width, height = rectangle
    return {
        "id": f"demo-{label.lower().replace(' ', '-')}",
        "label": label,
        "type": kind,
        "rect": [x / 1050, y / 650, width / 1050, height / 650],
    }


DEMO = {
    "id": "demo",
    "name": "Contact card example",
    "image": image_url(read_image((ROOT / "samples" / "blank.png").read_bytes()), png=True),
    "fields": [
        demo_field("name", "Full name", (66, 204, 913, 59)),
        demo_field("email", "Email", (66, 302, 913, 59)),
        demo_field("phone", "Phone", (66, 400, 913, 59)),
        demo_field("checkbox", "Newsletter", (66, 559, 32, 32)),
        demo_field("checkbox", "Product updates", (407, 559, 32, 32)),
        demo_field("checkbox", "Events", (753, 559, 32, 32)),
    ],
}
storage = Storage(DATA / "templates", DEMO)


@app.errorhandler(ValueError)
def handle_value_error(error):
    return jsonify(error=str(error)), 400


@app.errorhandler(FileNotFoundError)
def handle_missing(_error):
    return jsonify(error="This template could not be found. Pick a template and try again."), 404


@app.errorhandler(RequestEntityTooLarge)
def handle_large_upload(_error):
    return jsonify(error="Choose a file under 24 MB."), 413


def uploaded_image() -> tuple[np.ndarray, str]:
    if "document" not in request.files:
        raise ValueError("Choose an image or PDF first.")
    upload = request.files["document"]
    label = clean_text(Path(upload.filename or "Capture").name, 160)
    return read_image(upload.read()), label


def clean_text(value: str, limit: int) -> str:
    if not isinstance(value, str):
        raise ValueError("Enter text in text fields.")
    return ILLEGAL_CHARACTERS_RE.sub("", value).strip()[:limit]


@app.get("/")
def index():
    return app.send_static_file("index.html")


@app.get("/api/templates")
def list_templates():
    return jsonify([*storage.templates(), {
        "id": DEMO["id"], "name": DEMO["name"], "fields": len(DEMO["fields"]),
    }])


@app.get("/api/templates/<template_id>")
def get_template(template_id):
    return jsonify(storage.template(template_id))


@app.post("/api/template-preview")
def template_preview():
    image, name = uploaded_image()
    return jsonify(image=image_url(image, png=True), name=Path(name).stem)


@app.post("/api/templates")
def add_template():
    payload = request.get_json()
    name = clean_text(payload.get("name", ""), 100)
    if not name:
        raise ValueError("Give your template a name.")
    image = image_from_url(payload.get("image", ""))
    regions = payload.get("fields", [])
    if not isinstance(regions, list) or not 1 <= len(regions) <= 30:
        raise ValueError("Map between 1 and 30 fields.")
    labels = {label.casefold() for label in METADATA}
    fields = []
    for region in regions:
        label = clean_text(region.get("label", ""), 90)
        kind = region.get("type")
        rect = region.get("rect")
        if not label or label.casefold() in labels or kind not in FIELD_TYPES:
            raise ValueError("Give each field a different, nonempty name and a valid type.")
        if not isinstance(rect, list) or len(rect) != 4 or any(type(value) not in (int, float) for value in rect):
            raise ValueError(f"Draw a region for {label}.")
        x, y, w, h = rect
        if not (0 <= x < 1 and 0 <= y < 1 and .008 <= w and .008 <= h and x + w <= 1.000001 and y + h <= 1.000001):
            raise ValueError(f"Draw a larger region fully inside the template for {label}.")
        field = {"id": uuid4().hex, "label": label, "type": kind, "rect": rect}
        if min(crop_zone(image, field).shape[:2]) < 12:
            raise ValueError(f"The region for {label} needs to be at least 12 pixels across.")
        labels.add(label.casefold())
        fields.append(field)
    if np.count_nonzero(ink(image) & (printed_mask(image, fields) > 0)) < 200:
        raise ValueError("Leave some printed labels or artwork outside the mapped regions so scans can be matched.")
    return jsonify(storage.add_template({"name": name, "image": image_url(image, png=True), "fields": fields})), 201


@app.get("/samples/<filename>")
def sample(filename):
    if filename not in {"blank.png", "completed.png"}:
        raise FileNotFoundError
    return send_file(ROOT / "samples" / filename)


def recognize(crop: np.ndarray) -> tuple[str, float]:
    global recognizer
    with OCR_LOCK:
        if recognizer is None:
            recognizer = Recognizer(DATA / "models")
    return recognizer.read(crop)


@app.post("/api/templates/<template_id>/scan")
def scan(template_id):
    template = storage.template(template_id)
    if request.form.get("sample") == "yes" and template_id == "demo":
        uploaded = read_image((ROOT / "samples" / "completed.png").read_bytes())
        source = "Example card"
    else:
        uploaded, source = uploaded_image()

    blank = image_from_url(template["image"])
    aligned, score = match_card(uploaded, blank, template["fields"])
    result = []
    ocr_unavailable = False
    for field in template["fields"]:
        crop = crop_zone(aligned, field)
        additions, darkness = new_ink(crop, crop_zone(blank, field))
        status = ""
        confidence = None
        if field["type"] == "checkbox":
            value, status = checkbox_value(additions)
        else:
            line = handwriting_crop(additions, darkness)
            value = ""
            if line is None:
                status = "Blank"
            else:
                if not ocr_unavailable:
                    try:
                        value, confidence = recognize(line)
                    except Exception:
                        app.logger.exception("Local OCR failed")
                        ocr_unavailable = True
                status = "Read" if value and confidence >= .84 else "Review"
                if field["type"] == "email" and not EMAIL.fullmatch(value):
                    status = "Review email"
                if field["type"] == "phone" and len(re.findall(r"\d", value)) < 6:
                    status = "Review phone"

        result.append({
            "id": field["id"],
            "value": value,
            "status": status,
            "confidence": confidence,
            "crop": image_url(crop),
        })
    return jsonify(
        token=scan_tokens.dumps([template_id, uuid4().hex, source]),
        source=source, match=round(score, 3), image=image_url(aligned), fields=result,
        warning="Local OCR was unavailable. Enter the values from the field images." if ocr_unavailable else None,
    )


@app.get("/api/templates/<template_id>/records")
def records(template_id):
    return jsonify(storage.records(storage.template(template_id)))


@app.post("/api/templates/<template_id>/records")
def save_record(template_id):
    template = storage.template(template_id)
    payload = request.get_json()
    try:
        captured_template, scan_id, source = scan_tokens.loads(payload.get("token", ""))
    except (BadSignature, TypeError, ValueError) as error:
        raise ValueError("Capture the card again before saving.") from error
    if captured_template != template_id:
        raise ValueError("The card was captured with a different template.")
    supplied = payload.get("values", {})
    values = []
    for field in template["fields"]:
        value = supplied.get(field["id"])
        if field["type"] == "checkbox":
            if type(value) is not bool:
                raise ValueError(f'Choose a checkbox state for “{field["label"]}”.')
        else:
            value = clean_text(value, 500)
        values.append(value)

    return jsonify(count=storage.save(template, values, source, scan_id))


@app.get("/api/templates/<template_id>/export")
def download(template_id):
    template = storage.template(template_id)
    filename = re.sub(r"[^\w -]+", "", template["name"]).strip().replace(" ", "-") or "contacts"
    return send_file(storage.export(template), as_attachment=True, download_name=f"{filename}.xlsx")


if __name__ == "__main__":
    app.run(host="127.0.0.1", port=int(os.getenv("CARDSCAN_PORT", "8765")))
