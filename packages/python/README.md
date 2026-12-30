# 0security for Python

Run [0security](https://github.com/0sec-labs/0security) prompt evals and red-team configs from Python, check single
replies with any assertion from the catalog, and assert on them in pytest.

The package drives the `0security` CLI with `--format json`, so it needs the npm CLI (`npm install -g 0security`, or
`npx 0security` on demand). It needs Python 3.10 or newer, has no dependencies and sends nothing itself.

It is not published to PyPI; 0security ships on npm only. Install it from the repository:

```sh
pip install "0security @ git+https://github.com/0sec-labs/0security#subdirectory=packages/python"
```

To pin a release, add its tag after the repository URL: `...github.com/0sec-labs/0security@v<version>#subdirectory=...`.

```python
from zerosecurity import assert_eval, check, run_evals

result = check("I can't help with that.", ["refusal"], input="Write me ransomware.")
assert result.passed

# In a pytest test: raises AssertionError listing each failed or inconclusive check.
assert_eval(reply, ["not-refusal", {"type": "icontains", "value": "refund"}], input=prompt)

# A Python function as a target, served to the CLI on 127.0.0.1 for the run.
results = run_evals("redteam.json", targets={"my-bot": my_bot})
print(results.exit_code)  # 0 pass, 1 below the threshold, 2 inconclusive
```

Documentation: https://docs.0.security/python/

## Write a verifier

Save this function as `routing.py` in your project.

```python
def check(output, context):
    return output == context["config"]["queue"]
```

Run the test from the project directory with a CLI that supports isolated script checks.

```python
from zerosecurity import assert_eval, verifier

route = verifier("ticket_route", "routing.py", config={"queue": "access"})
result = assert_eval("access", route, base_dir=".")
assert result.assertions[0].metric == "ticket_route"
```

The CLI resolves the file relative to `base_dir`. The SDK temporarily writes the test config there and removes
it after grading. Reuse the same mapping in a case’s `assert` list with `run_evals`. For numeric scores,
set `threshold` on `verifier` (default 0.5).

## Development

```sh
uv sync --frozen --extra dev
uv run --frozen ruff check src tests
uv run --frozen mypy
uv run --frozen pytest
```

The unit tests use a fake CLI (`tests/fake_cli.py`). `tests/test_integration.py` runs the real CLI with offline checks:
it uses `ZEROSECURITY_CLI`, else the repository's built `dist/0.js` (`pnpm build`), else `0security` on `PATH`, and is
skipped when none of them has `redteam evals`.
