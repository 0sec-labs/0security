# 0security for Python

Run [0security](https://github.com/0sec-labs/0security) prompt evals and red-team configs from Python, check single
replies with any assertion from the catalog, and assert on them in pytest.

The package drives the `0security` CLI you have installed (`npm install -g 0security`) with `--format json`. It needs
Python 3.10 or newer, has no dependencies and sends nothing itself.

```sh
pip install 0security
```

Each 0security release publishes it to PyPI with the CLI's version. For an unreleased change, install it from the
repository: `pip install "0security @ git+https://github.com/0sec-labs/0security#subdirectory=packages/python"`.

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
