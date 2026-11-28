# Cardscan prototype

Cardscan reads a fixed-layout contact card from a webcam or uploaded file. It aligns the capture to a blank reference, reads the handwriting and checkboxes, and lets you correct the result before adding one row to Excel.

## Run locally

With [uv](https://docs.astral.sh/uv/) installed, run this from the project folder.

```sh
uv run --locked python app.py
```

Open [http://127.0.0.1:8765](http://127.0.0.1:8765) in your browser. Select **Scan sample** to try the bundled card. The first scan with handwriting downloads the [PaddleOCR PP-OCRv6 model](https://huggingface.co/PaddlePaddle/PP-OCRv6_medium_rec_onnx) once (about 81 MB). Scans run locally after the model is cached. The browser sends your images only to the local app.

## Map a blank card

1. In **Templates**, select **Import blank template** and choose a PNG, JPEG, WebP, or single-page PDF. Use a straight, tightly cropped image with the printed labels visible.
2. Select each field and draw a rectangle around its writable area. Keep printed labels outside the rectangle. Add a separate **Checkbox** field for each square and draw around that square. Field names become Excel column headers.
3. Save the template. The same layout can now be scanned repeatedly. To revise a saved field map, use **Edit a copy**. Each saved template has its own workbook.

## Scan and save

- Select **Enable camera** and grant browser camera access. Use the **Webcam** menu to choose a device. The choice is saved in this browser, and changing devices switches the live feed immediately.
- For hands-free capture, use a dark, evenly lit tray and select **Set empty tray** with the tray clear. Do this again after switching webcams. The app scans when a card settles and rearms after it sees the empty tray again. **Capture card** also works as a manual trigger.
- **Upload card** accepts the same formats as template import. Keep all four corners visible. A capture that fails the template comparison goes back to the capture screen for another attempt.
- Compare the extracted data with the source crops, resolve any uncertain checkboxes, and select **Save to Excel**. Pressing Enter in a text field also saves. If the local model is unavailable, you can transcribe the visible crops manually.
- **Records** shows the latest confirmed rows for the current template. **Export Excel** downloads the whole workbook. The app keeps saved templates, model files, and workbooks in the ignored `.cardscan/` directory. Completed-card images are held in memory during review.

The template comparison and checkboxes use OpenCV. PaddleOCR reads one line of handwriting per mapped text field. Recognition is sensitive to lighting, focus, and handwriting, so verify email addresses and other exact values in the review screen.
