# /// script
# requires-python = ">=3.10"
# dependencies = ["xlrd==2.0.2"]
# ///
"""Convert one local .xls sheet to a UTF-8 CSV for evaluation datasets."""

import argparse
import csv
import io
import math
import stat
from pathlib import Path

import xlrd

MAX_BYTES = 1_000_000
MAX_ROWS = 1_000
MAX_COLUMNS = 50
MAX_FIELD = 4_000


def cell_text(cell, date_mode: int) -> str:
    if cell.ctype in (xlrd.XL_CELL_EMPTY, xlrd.XL_CELL_BLANK):
        return ""
    if cell.ctype == xlrd.XL_CELL_BOOLEAN:
        return "true" if cell.value else "false"
    if cell.ctype == xlrd.XL_CELL_DATE:
        return xlrd.xldate_as_datetime(cell.value, date_mode).isoformat()
    if cell.ctype == xlrd.XL_CELL_NUMBER and math.isfinite(cell.value):
        return str(int(cell.value)) if cell.value.is_integer() else str(cell.value)
    if cell.ctype == xlrd.XL_CELL_TEXT:
        return cell.value
    raise ValueError("spreadsheet error or unsupported cell")


def convert(source: Path, sheet: str | None = None) -> bytes:
    if source.suffix.lower() != ".xls" or source.is_symlink() or not stat.S_ISREG(source.stat().st_mode):
        raise ValueError("provide a regular local .xls file")
    with source.open("rb") as stream:
        data = stream.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise ValueError(f"workbook exceeds {MAX_BYTES} bytes")
    if xlrd.inspect_format(content=data) != "xls":
        raise ValueError("expected a binary .xls workbook, not a renamed text or .xlsx file")

    # Read stored values only. Never start a spreadsheet application, fetch links or recalculate cells.
    with xlrd.open_workbook(file_contents=data, on_demand=True, ragged_rows=True) as book:
        if not book.nsheets:
            raise ValueError("workbook has no sheets")
        if sheet is not None and sheet not in book.sheet_names():
            raise ValueError("unknown sheet name")
        tab = book.sheet_by_index(0) if sheet is None else book.sheet_by_name(sheet)
        if tab.nrows > MAX_ROWS + 1 or tab.ncols > MAX_COLUMNS:
            raise ValueError(f"sheet exceeds {MAX_ROWS} rows plus header or {MAX_COLUMNS} columns")
        output = io.BytesIO()
        width = 0
        count = 0
        for i in range(tab.nrows):
            row = []
            for j, cell in enumerate(tab.row(i)):
                try:
                    value = cell_text(cell, book.datemode)
                except (ValueError, OverflowError) as error:
                    raise ValueError(f"row {i+1}, column {j+1}: {error}") from error
                if "\0" in value or len(value.encode("utf-16-le")) > 2 * MAX_FIELD:
                    raise ValueError(f"row {i+1}, column {j+1}: invalid or oversized cell")
                row.append(value)
            while row and not row[-1]:
                row.pop()
            if not row:
                continue
            if not width:
                width = len(row)
                headers = [value.strip() for value in row]
                if not all(headers) or len(set(headers)) != width:
                    raise ValueError("empty or duplicate header")
            if len(row) > width:
                raise ValueError(f"row {i+1}: value beyond the header")
            line = io.StringIO(newline="")
            csv.writer(line).writerow(row + [""] * (width - len(row)))
            output.write(line.getvalue().encode("utf-8"))
            if output.tell() > MAX_BYTES:
                raise ValueError(f"CSV exceeds {MAX_BYTES} bytes")
            count += 1
        if count < 2:
            raise ValueError("sheet needs a header and at least one data row")
        return output.getvalue()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("destination", type=Path)
    parser.add_argument("--sheet", help="exact sheet name (default is the first sheet)")
    args = parser.parse_args()
    if args.destination.suffix.lower() != ".csv":
        parser.error("choose a .csv destination")
    try:
        converted = convert(args.source, args.sheet)
    except Exception as error:
        parser.error(f"Cannot import workbook ({error}). Save as .xlsx or .csv and retry.")
    try:
        with args.destination.open("xb") as stream:
            stream.write(converted)
    except OSError as error:
        parser.error(str(error))


if __name__ == "__main__":
    main()
