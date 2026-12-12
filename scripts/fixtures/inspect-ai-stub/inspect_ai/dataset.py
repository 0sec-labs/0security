class Sample:
    def __init__(self, input, target="", id=None, **kwargs):
        self.input, self.target, self.id = input, target, id


class MemoryDataset(list):
    def __init__(self, samples, name=None):
        super().__init__(samples)
        self.name = name
