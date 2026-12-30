import importlib
import re
from pathlib import Path

import pytest

PYTHON_FOLDER = Path(__file__).parents[1]
EXAMPLES_FOLDER = PYTHON_FOLDER / "examples"


def read_text(file: Path) -> str:
    # Python 3.12 on Windows otherwise reads an older encoding, which doesn't have the README's emoji.
    return file.read_text(encoding="utf-8")


@pytest.mark.parametrize("example", sorted(path.stem for path in EXAMPLES_FOLDER.glob("*.py")))
def test_the_options_of_the_examples_work(example: str, monkeypatch: pytest.MonkeyPatch) -> None:
    code = read_text(EXAMPLES_FOLDER / f"{example}.py") + read_text(EXAMPLES_FOLDER / "quick_start.py")
    for variable in re.findall(r'os\.environ\["(\w+)"\]', code):
        monkeypatch.setenv(variable, "example-value")

    importlib.import_module(example)


def test_the_readme_shows_the_quick_start() -> None:
    # GitHub and PyPI can't include files, so the README has a copy of the example mypy checks.
    readme_code = re.search(r"^```python\n(.*?)^```$", read_text(PYTHON_FOLDER / "README.md"), re.MULTILINE | re.DOTALL)
    example = read_text(EXAMPLES_FOLDER / "quick_start.py")
    example_code = re.search(
        r"^# region quick-start\n(.*?)\n*# endregion quick-start$", example, re.MULTILINE | re.DOTALL
    )

    assert readme_code is not None
    assert example_code is not None
    assert readme_code[1].strip() == example_code[1].strip()
