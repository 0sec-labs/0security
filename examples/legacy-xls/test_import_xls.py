# /// script
# requires-python = ">=3.10"
# dependencies = ["xlrd==2.0.2"]
# ///
import csv
import io
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import import_xls

FIXTURE = Path(__file__).with_name("tickets.xls")


class ImportTest(unittest.TestCase):
    def test_first_sheet(self):
        result = import_xls.convert(FIXTURE).decode()
        self.assertEqual(list(csv.reader(io.StringIO(result))), [
            ["q", "expected"], ["Billing, twice", "billing"], ['Lost my "password"\nagain', "access"],
        ])

    def test_typed_cells_and_uncalculated_formula(self):
        result = import_xls.convert(FIXTURE, "Types").decode()
        self.assertEqual(result.splitlines()[1], "café,3.5,true,2026-01-03T00:00:00,")

    def test_limits(self):
        for key, value, pattern in (
            ("MAX_BYTES", 10, "workbook exceeds"),
            ("MAX_COLUMNS", 1, "sheet exceeds"),
            ("MAX_ROWS", 1, "sheet exceeds"),
            ("MAX_FIELD", 5, "oversized cell"),
        ):
            with self.subTest(key=key), patch.object(import_xls, key, value):
                with self.assertRaisesRegex(ValueError, pattern):
                    import_xls.convert(FIXTURE)

    def test_unknown_sheet(self):
        with self.assertRaisesRegex(ValueError, "unknown sheet"):
            import_xls.convert(FIXTURE, "missing")

    def test_cli_rejects_invalid_files_and_preserves_existing_outputs(self):
        with tempfile.TemporaryDirectory() as folder:
            output = Path(folder) / "results.csv"
            invalid = Path(folder) / "invalid.xls"
            invalid.write_bytes(b"not a workbook")
            def invoke(source):
                return subprocess.run([sys.executable, import_xls.__file__, source, output],
                                      text=True, capture_output=True, check=False)
            result = invoke(invalid)
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("Save as .xlsx or .csv", result.stderr)
            self.assertFalse(output.exists())
            self.assertEqual(invoke(FIXTURE).returncode, 0)
            output.write_bytes(b"keep")
            self.assertNotEqual(invoke(FIXTURE).returncode, 0)
            self.assertEqual(output.read_bytes(), b"keep")


if __name__ == "__main__":
    unittest.main()
