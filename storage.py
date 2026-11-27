"""Keep each template and its confirmed Excel rows together on disk."""

import json
import os
import re
from datetime import datetime
from io import BytesIO
from pathlib import Path
from threading import RLock
from uuid import uuid4

from openpyxl import Workbook, load_workbook
from openpyxl.styles import Font, PatternFill
from openpyxl.utils import get_column_letter

TEMPLATE_ID = re.compile(r"demo|[a-f0-9]{32}")
METADATA = ["Captured at", "Source", "Scan ID"]


class Storage:
    def __init__(self, directory: Path, demo: dict):
        self.directory = directory
        self.demo = demo
        self.lock = RLock()

    def template(self, template_id: str) -> dict:
        if template_id == "demo":
            return self.demo
        if not TEMPLATE_ID.fullmatch(template_id):
            raise FileNotFoundError
        return json.loads((self.directory / template_id / "template.json").read_text(encoding="utf-8"))

    def templates(self) -> list[dict]:
        if not self.directory.exists():
            return []
        return [
            {
                "id": template["id"],
                "name": template["name"],
                "fields": len(template["fields"]),
            }
            for path in sorted(self.directory.glob("*/template.json"), key=lambda path: path.stat().st_mtime, reverse=True)
            if (template := self.template(path.parent.name))
        ]

    def add_template(self, template: dict) -> dict:
        template = {**template, "id": uuid4().hex}
        folder = self.directory / template["id"]
        folder.mkdir(parents=True)
        temporary = folder / "template.tmp"
        temporary.write_text(json.dumps(template, ensure_ascii=False), encoding="utf-8")
        temporary.replace(folder / "template.json")
        return template

    def workbook(self, template: dict) -> Workbook:
        path = self.directory / template["id"] / "contacts.xlsx"
        if path.exists():
            return load_workbook(path)

        book = Workbook()
        sheet = book.active
        sheet.title = "Contacts"
        sheet.freeze_panes = "A2"
        headers = [field["label"] for field in template["fields"]] + METADATA
        self.append_row(sheet, headers)
        for index, cell in enumerate(sheet[1], 1):
            cell.fill = PatternFill("solid", fgColor="172329")
            cell.font = Font(bold=True, color="FFFFFF")
            sheet.column_dimensions[get_column_letter(index)].width = max(18, min(38, len(cell.value) + 7))
        sheet.column_dimensions[get_column_letter(len(headers))].hidden = True
        sheet.row_dimensions[1].height = 22
        return book

    @staticmethod
    def append_row(sheet, values: list) -> None:
        sheet.append(values)
        for cell, value in zip(sheet[sheet.max_row], values):
            if isinstance(value, str):
                # Keep phone numbers and formula-like handwritten values as plain text.
                cell.data_type = "s"
                cell.number_format = "@"

    def save(self, template: dict, values: list, source: str, scan_id: str) -> int:
        directory = self.directory / template["id"]
        with self.lock:
            book = self.workbook(template)
            try:
                sheet = book.active
                if any(row[0] == scan_id for row in sheet.iter_rows(
                    min_row=2, min_col=sheet.max_column, values_only=True,
                )):
                    return sheet.max_row - 1
                stamp = datetime.now().astimezone().isoformat(timespec="seconds")
                self.append_row(sheet, [*values, stamp, source, scan_id])
                sheet.auto_filter.ref = sheet.dimensions

                directory.mkdir(parents=True, exist_ok=True)
                temporary = directory / f"{uuid4().hex}.xlsx.tmp"
                try:
                    book.save(temporary)
                    os.replace(temporary, directory / "contacts.xlsx")
                finally:
                    temporary.unlink(missing_ok=True)
                return sheet.max_row - 1
            finally:
                book.close()

    def records(self, template: dict) -> dict:
        with self.lock:
            book = self.workbook(template)
            try:
                sheet = book.active
                count = sheet.max_row - 1
                rows = [
                    list(row[:-1]) for row in sheet.iter_rows(
                        min_row=max(2, sheet.max_row - 99), values_only=True,
                    )
                ][::-1]
                return {"count": count, "rows": rows}
            finally:
                book.close()

    def export(self, template: dict) -> BytesIO:
        with self.lock:
            book = self.workbook(template)
            try:
                output = BytesIO()
                book.save(output)
                output.seek(0)
                return output
            finally:
                book.close()
