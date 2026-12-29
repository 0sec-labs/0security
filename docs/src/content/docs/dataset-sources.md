---
title: Dataset sources
description: Read a workbook, import a legacy spreadsheet or connect a remote file.
tableOfContents:
  maxHeadingLevel: 2
---

## Excel workbooks

Use a local `.xlsx` file. Put column names in the first nonempty row. The first sheet is the default. Append `#` and a sheet name or number to choose another.

```yaml
evals:
  cases:
    - { id: faq, dataset: "cases.xlsx#Regression" }
    - { id: smoke, dataset: "cases.xlsx#2" }
```

Recalculate formulas and save before importing. The reader uses cached values. Convert encrypted or legacy workbooks to CSV. Remote sources require text.


<span id="convert-legacy-excel-datasets"></span>

## Convert legacy Excel files

For a binary `.xls` file, use the [optional offline importer](https://github.com/0sec-labs/0security/tree/main/examples/legacy-xls) from a repository checkout. Pass the name of one sheet or omit `--sheet` to read the first sheet.

```sh
uv run examples/legacy-xls/import_xls.py old.xls cases.csv --sheet Regression
```

Set `dataset: cases.csv`. The importer reads cached values without recalculating formulas or fetching links. After caching its Python dependency, use `uv run --offline`. CSV and `.xlsx` work directly without Python.

<span id="remote-datasets-opt-in"></span>

## Remote datasets

Set `evals.datasets.allowRemote: true` and use the exact source as the case's `dataset`. Only the config can add sources.

:::caution[Review remote data]
Rows can change prompts, checks and judge instructions. Review the file, then pin its SHA-256 using the hash from the first run. For Hugging Face files, pin the commit too. See [Data flow](/data-flow/).
:::

```yaml
evals:
  datasets:
    allowRemote: true
    sha256:
      "hf://datasets/acme/qa@4f2c1ab/data/test.csv": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"
      "hf://datasets/acme/qa?split=train&config=default": "<64 hex, shown in the note of a first unpinned run>"
```

- Use public HTTPS text files without credentials (default port, 1 MB, 15 seconds).
- For Google Sheets, supply a publicly readable CSV export via `https://docs.google.com/spreadsheets/d/<id>/edit#gid=0`.
- For Hugging Face, use `hf://datasets/<org>/<name>[@rev]/<path>` or `hf://datasets/<org>/<name>?split=test&config=default&limit=200`. Splits use the default branch and allow up to 1,000 rows. Pin the resulting JSONL.

Pinned cache hits avoid downloads.

## SharePoint

Use `sharepoint://<tenant>.sharepoint.com/sites/<site>/<library>/<file>`. Encode spaces as `%20`. Enable remote datasets and grant the app `Sites.Selected` or `Sites.Read.All` with admin consent.

<details>
<summary>SharePoint credentials and example</summary>

The first available method wins. Tokens stay on the SharePoint origin. A cached file matching its pin needs no token.

1. Set `SHAREPOINT_ACCESS_TOKEN` to an existing token for the tenant.
2. For certificate authentication, set `SHAREPOINT_TENANT_ID`, `SHAREPOINT_CLIENT_ID` and `SHAREPOINT_CERT_PATH`. The PEM must contain the certificate and unencrypted private key. SharePoint app-only access doesn't support client secrets.
3. For workload identity, set `AZURE_FEDERATED_TOKEN_FILE`, `AZURE_CLIENT_ID` and `AZURE_TENANT_ID`.

Set `AZURE_AUTHORITY_HOST` for sovereign clouds.

```yaml
evals:
  datasets:
    allowRemote: true
    sha256:
      "sharepoint://contoso.sharepoint.com/sites/evals/Shared%20Documents/qa.csv": "<64 hex>"
  cases:
    - id: qa
      dataset: sharepoint://contoso.sharepoint.com/sites/evals/Shared%20Documents/qa.csv
      assert:
        - {type: contains, value: "{{expected}}"}
```

</details>
