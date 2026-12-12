"""A minimal stand-in for the inspect_ai package: just enough for examples/inspect to load its task without Inspect.

Used by scripts/inspect-example.test.mjs to check inspect_cases.py and the bundled task's shape. Not Inspect.
"""


class Task:
    def __init__(self, dataset, solver=None, scorer=None, **kwargs):
        self.dataset, self.solver, self.scorer, self.options = dataset, solver, scorer, kwargs


def task(fn):
    return fn
