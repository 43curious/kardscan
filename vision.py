"""Align a completed card to its blank template and inspect mapped regions."""

import base64
from contextlib import closing
from io import BytesIO
from threading import Lock

import cv2
import numpy as np
import pypdfium2 as pdfium
from PIL import Image, ImageOps, UnidentifiedImageError

MAX_SIDE = 1800
FIELD_TYPES = {"name", "email", "phone", "text", "checkbox"}
PDF_LOCK = Lock()


def read_image(data: bytes) -> np.ndarray:
    try:
        if data.startswith(b"%PDF-"):
            with PDF_LOCK, pdfium.PdfDocument(data) as pdf:
                if len(pdf) != 1:
                    raise ValueError("Choose a single-page PDF.")
                with closing(pdf[0]) as page:
                    with closing(page.render(scale=MAX_SIDE / max(page.get_size()))) as bitmap:
                        image = bitmap.to_pil().convert("RGB")
        else:
            with Image.open(BytesIO(data), formats=["JPEG", "PNG", "WEBP"]) as source:
                image = ImageOps.exif_transpose(source).convert("RGBA")
                white = Image.new("RGBA", image.size, "white")
                image = Image.alpha_composite(white, image).convert("RGB")
        image.thumbnail((MAX_SIDE, MAX_SIDE), Image.Resampling.LANCZOS)
        if min(image.size) < 100:
            raise ValueError("The image is too small. Use a sharper, larger capture.")
        return cv2.cvtColor(np.array(image), cv2.COLOR_RGB2BGR)
    except (UnidentifiedImageError, OSError, Image.DecompressionBombError, pdfium.PdfiumError) as error:
        raise ValueError("Choose a readable PNG, JPEG, WebP, or single-page PDF.") from error


def image_url(image: np.ndarray, *, png: bool = False) -> str:
    extension = ".png" if png else ".jpg"
    mime = "image/png" if png else "image/jpeg"
    options = [] if png else [cv2.IMWRITE_JPEG_QUALITY, 89]
    _, buffer = cv2.imencode(extension, image, options)
    return f"data:{mime};base64,{base64.b64encode(buffer).decode('ascii')}"


def image_from_url(url: str) -> np.ndarray:
    header, separator, encoded = url.partition(",")
    if not separator or header != "data:image/png;base64":
        raise ValueError("Import a blank template image first.")
    return read_image(base64.b64decode(encoded, validate=True))


def field_rect(field: dict, image: np.ndarray) -> tuple[int, int, int, int]:
    height, width = image.shape[:2]
    x, y, w, h = field["rect"]
    return round(x * width), round(y * height), round((x + w) * width), round((y + h) * height)


def crop_zone(image: np.ndarray, field: dict) -> np.ndarray:
    left, top, right, bottom = field_rect(field, image)
    return image[top:bottom, left:right]


def ink(image: np.ndarray) -> np.ndarray:
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    local_paper = cv2.GaussianBlur(gray, (0, 0), 13)
    return (gray < 225) & ((local_paper.astype(np.int16) - gray) > 14)


def printed_mask(template: np.ndarray, fields: list[dict]) -> np.ndarray:
    mask = np.full(template.shape[:2], 255, dtype=np.uint8)
    height, width = mask.shape
    for field in fields:
        x1, y1, x2, y2 = field_rect(field, template)
        mask[max(0, y1 - 2):y2 + 2, max(0, x1 - 2):x2 + 2] = 0
    margin = max(3, round(min(height, width) * .012))
    mask[:margin] = mask[-margin:] = 0
    mask[:, :margin] = mask[:, -margin:] = 0
    return mask


def corners(width: int, height: int) -> np.ndarray:
    return np.float32([[0, 0], [width - 1, 0], [width - 1, height - 1], [0, height - 1]])


def warp(image: np.ndarray, transform: np.ndarray, size: tuple[int, int]) -> np.ndarray:
    return cv2.warpPerspective(image, transform, size, borderValue=(255, 255, 255))


def feature_alignment(image: np.ndarray, template: np.ndarray, mask: np.ndarray) -> np.ndarray | None:
    detector = cv2.SIFT_create(nfeatures=1800, contrastThreshold=.025)
    reference_points, reference = detector.detectAndCompute(cv2.cvtColor(template, cv2.COLOR_BGR2GRAY), mask)
    scan_points, scan = detector.detectAndCompute(cv2.cvtColor(image, cv2.COLOR_BGR2GRAY), None)
    if reference is None or scan is None or min(len(reference), len(scan)) < 9:
        return None
    pairs = cv2.BFMatcher().knnMatch(reference, scan, k=2)
    good = [a for a, b in pairs if a.distance < .78 * b.distance]
    if len(good) < 9:
        return None
    reference_coords = np.float32([reference_points[match.queryIdx].pt for match in good])
    scan_coords = np.float32([scan_points[match.trainIdx].pt for match in good])
    transform, matches = cv2.findHomography(reference_coords, scan_coords, cv2.RANSAC, 4)
    if transform is None or matches is None:
        return None

    height, width = template.shape[:2]
    inliers = reference_coords[matches.ravel().astype(bool)]
    if len(inliers) < max(9, .32 * len(good)):
        return None
    if cv2.contourArea(cv2.convexHull(inliers)) < .065 * width * height:
        return None
    projected = cv2.perspectiveTransform(corners(width, height)[None], transform)[0]
    scan_height, scan_width = image.shape[:2]
    if not np.isfinite(projected).all() or not cv2.isContourConvex(projected):
        return None
    if cv2.contourArea(projected, oriented=True) < .055 * scan_width * scan_height:
        return None
    if (projected < (-scan_width * .07, -scan_height * .07)).any():
        return None
    if (projected > (scan_width * 1.07, scan_height * 1.07)).any():
        return None
    try:
        inverse = np.linalg.inv(transform)
    except np.linalg.LinAlgError:
        return None
    return warp(image, inverse, (width, height))


def outline_alignments(image: np.ndarray, width: int, height: int):
    gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
    threshold, white = cv2.threshold(cv2.GaussianBlur(gray, (5, 5), 0), 0, 255, cv2.THRESH_BINARY + cv2.THRESH_OTSU)
    if threshold < 45 or threshold > 220:
        return
    contours, _ = cv2.findContours(white, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    card_area = gray.size
    for contour in sorted(contours, key=cv2.contourArea, reverse=True)[:4]:
        if not .08 * card_area < cv2.contourArea(contour) < .96 * card_area:
            continue
        polygon = cv2.approxPolyDP(contour, .024 * cv2.arcLength(contour, True), True)
        if len(polygon) != 4 or not cv2.isContourConvex(polygon):
            continue
        points = polygon[:, 0].astype(np.float32)
        center = points.mean(axis=0)
        angles = np.arctan2(points[:, 1] - center[1], points[:, 0] - center[0])
        points = points[np.argsort(angles)]
        for rotation in range(4):
            ordered = np.roll(points, rotation, axis=0)
            sides = np.linalg.norm(np.roll(ordered, -1, axis=0) - ordered, axis=1)
            aspect = (sides[0] + sides[2]) / (sides[1] + sides[3])
            if .60 < aspect / (width / height) < 1.67:
                transform = cv2.getPerspectiveTransform(ordered, corners(width, height))
                yield warp(image, transform, (width, height))


def match_card(image: np.ndarray, template: np.ndarray, fields: list[dict]) -> tuple[np.ndarray, float]:
    height, width = template.shape[:2]
    mask = printed_mask(template, fields)
    score_size = (round(width * min(1, 950 / max(width, height))),
                  round(height * min(1, 950 / max(width, height))))
    score_mask = cv2.resize(mask, score_size, interpolation=cv2.INTER_NEAREST) > 0
    reference = ink(cv2.resize(template, score_size)) & score_mask
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))
    near_reference = cv2.dilate(reference.astype(np.uint8), kernel).astype(bool)
    reference_count = np.count_nonzero(reference)

    def score(candidate: np.ndarray) -> float:
        actual = ink(cv2.resize(candidate, score_size)) & score_mask
        actual_count = np.count_nonzero(actual)
        if actual_count < 50 or reference_count < 80:
            return 0.0
        near_actual = cv2.dilate(actual.astype(np.uint8), kernel).astype(bool)
        precision = np.count_nonzero(actual & near_reference) / actual_count
        recall = np.count_nonzero(reference & near_actual) / reference_count
        return 2 * precision * recall / max(precision + recall, .0001)

    candidates = []
    scan_height, scan_width = image.shape[:2]
    aspect_difference = abs((scan_width / scan_height) / (width / height) - 1)
    if aspect_difference < .12:
        resized = cv2.resize(image, (width, height))
        candidates.extend([resized, cv2.rotate(resized, cv2.ROTATE_180)])
        best_direct = max(candidates, key=score)
        direct_score = score(best_direct)
        if direct_score >= .94:
            return best_direct, direct_score

    aligned = feature_alignment(image, template, mask)
    if aligned is not None:
        candidates.append(aligned)
    candidates.extend(outline_alignments(image, width, height))
    if candidates:
        best = max(candidates, key=score)
        match = score(best)
        if match >= .68:
            return best, match
    raise ValueError(
        "This capture does not match the blank template. Use the same card layout "
        "and keep all four corners in view with even lighting."
    )


def new_ink(crop: np.ndarray, blank: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    gray = cv2.cvtColor(crop, cv2.COLOR_BGR2GRAY)
    blank_gray = cv2.cvtColor(blank, cv2.COLOR_BGR2GRAY)
    # Compare darkness relative to the local paper color to tolerate soft shadows.
    size = max(5, (min(gray.shape) // 2) | 1)
    kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (size, size))
    actual_darkness = cv2.subtract(cv2.morphologyEx(gray, cv2.MORPH_CLOSE, kernel), gray)
    blank_darkness = cv2.subtract(cv2.morphologyEx(blank_gray, cv2.MORPH_CLOSE, kernel), blank_gray)
    near_print = cv2.dilate((blank_darkness > 19).astype(np.uint8), np.ones((3, 3), np.uint8))
    additions = (actual_darkness > 23) & (near_print == 0)
    return additions, actual_darkness


def checkbox_value(additions: np.ndarray) -> tuple[bool | None, str]:
    height, width = additions.shape
    inset = max(1, round(min(height, width) * .11))
    middle = additions[inset:-inset, inset:-inset]
    ratio = np.count_nonzero(middle) / max(middle.size, 1)
    if ratio >= .045:
        return True, "Marked"
    if ratio <= .012:
        return False, "Empty"
    return None, "Check mark"


def handwriting_crop(additions: np.ndarray, darkness: np.ndarray) -> np.ndarray | None:
    count, labels, stats, _ = cv2.connectedComponentsWithStats(additions.astype(np.uint8))
    areas = stats[:, cv2.CC_STAT_AREA]
    keep = areas >= max(3, round(additions.size * .00016))
    keep[0] = False
    if count <= 1 or not keep.any():
        return None
    points = cv2.findNonZero(keep[labels].astype(np.uint8))
    if points is None or len(points) < max(14, .0025 * additions.size):
        return None
    x, y, width, height = cv2.boundingRect(points)
    padding = max(3, round(height * .16))
    xmin, ymin = max(0, x - padding), max(0, y - padding)
    xmax, ymax = x + width + padding, y + height + padding
    support = cv2.dilate(keep[labels].astype(np.uint8), np.ones((5, 5), np.uint8))
    clean = np.where(support, 255 - darkness, 255).astype(np.uint8)
    return cv2.cvtColor(clean[ymin:ymax, xmin:xmax], cv2.COLOR_GRAY2BGR)
