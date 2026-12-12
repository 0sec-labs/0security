CORRECT, INCORRECT = "C", "I"


class Score:
    def __init__(self, value, answer=None, explanation=None):
        self.value, self.answer, self.explanation = value, answer, explanation


class Target:
    def __init__(self, text):
        self.text = text


def accuracy():
    return "accuracy"


def scorer(metrics=None):
    return lambda fn: fn
