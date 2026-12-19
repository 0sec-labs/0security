# Convert a legacy Excel dataset

From this directory, run the optional Python importer with [uv](https://docs.astral.sh/uv/).

```sh
uv run import_xls.py tickets.xls tickets.csv --sheet Tickets
uv run test_import_xls.py
```

Use `dataset: tickets.csv` in an evaluation config beside the output. The first nonempty row supplies the column headers. Omit `--sheet` for the first sheet. Choose a new output path each time. The command refuses to overwrite existing files.

The importer needs Python 3.10+ and `xlrd==2.0.2`. The first run may download that dependency. Once cached, use `uv run --offline import_xls.py tickets.xls tickets.csv`. The workbook is read locally. No spreadsheet program, formula evaluator or link fetcher runs. Only stored formula results are read, so they can be stale or blank. Text cells remain literal in the CSV. Avoid opening untrusted CSV text in programs that interpret it as formulas.

Input and output are each capped at 1 MB. A sheet may span 1,000 rows plus a header, 50 columns and 4,000 UTF-16 units per field. Dates become ISO timestamps. Formatting and macros are discarded. Use `.xlsx` or CSV directly for encrypted, malformed or unsupported legacy files after exporting them from a trusted source.

The locally generated `tickets.xls` fixture uses synthetic values and a single arithmetic formula with an empty cached result. The tests check that its result stays blank.
