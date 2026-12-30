import json
from pathlib import Path

REPOSITORY_FOLDER = Path(__file__).parents[2]


def test_the_e2e_tests_cover_the_shared_cases_and_no_others() -> None:
    # They cost money, so CI doesn't run them. This makes a pull request fail when a case is only added in one language.
    cases = json.loads((REPOSITORY_FOLDER / "spec" / "e2eCases.json").read_text(encoding="utf-8"))
    test_files = {file.name for file in (REPOSITORY_FOLDER / "python" / "e2e").glob("test_*.py")}

    assert test_files == {f"test_{case['name'].replace('-', '_')}.py" for case in cases}
