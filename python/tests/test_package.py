import re
from importlib.metadata import distribution
from pathlib import Path

PYTHON_FOLDER = Path(__file__).parents[1]


def test_the_package_has_the_license_of_the_repository() -> None:
    # A copy, because Git on Windows can turn a symlink into a text file with only the path.
    assert (PYTHON_FOLDER / "LICENSE").read_text() == (PYTHON_FOLDER.parent / "LICENSE").read_text()


def test_the_license_file_names_the_libraries_the_build_tool_added() -> None:
    package = distribution("trypatch")
    native_files = [file.name for file in package.files or [] if re.search(r"\.(so|dylib|dll)\b", file.name)]
    # A hash or a version follows the name, such as in `libgcc_s-0cd532bd.so.1`.
    added_libraries = {re.split(r"[-.]", name)[0] for name in native_files} - {"_core"}
    # Missing in a local build, which has no added libraries.
    licenses = package.read_text("licenses/THIRD_PARTY_LICENSES.txt") or ""

    assert [library for library in added_libraries if library not in licenses] == []
