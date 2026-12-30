"""Writes the website's pages for Python to `docs-md/`: the README, the guides in `docs/`, and a page for each name `trypatch`
exports. With `--check` it writes nothing. Either way it fails when something public has no docstring or a link leads nowhere.

Docstrings and guides link to a page by its name: `` `McpServer` `` in a docstring, and
``[`memory`][AiInvestigation.memory]`` in a guide."""

import json
import re
import shutil
import sys
from pathlib import Path

import griffe

PYTHON_FOLDER = Path(__file__).parents[1]
OUTPUT_FOLDER = PYTHON_FOLDER / "docs-md"
WEBSITE_URL = "https://trypatch.dev/docs/python/"

# In the order of the website's menu, as files in `docs/`.
GUIDES = [
    "recovery",
    "tools",
    "mcp-servers",
    "sync-and-async",
    "redaction",
    "cancellation",
    "limiter",
    "memory",
    "monitoring",
    "schemas",
    "providers",
]

GROUPS = {
    "Decorator": ["trypatch"],
    "Options": [
        "AiInvestigation",
        "InvestigationBehavior",
        "CustomError",
        "InvestigationLimiter",
        "InvestigationMemory",
        "InvestigationMemoryStore",
        "RedactConfig",
        "RedactPattern",
        "CustomInvestigation",
        "DeployContext",
    ],
    "Providers": ["InvestigationProvider", "Claude", "OpenAi", "OpenAiCompatible"],
    "Tools": ["tool", "Tool"],
    "MCP": ["McpServer"],
    "Errors": [
        "TrypatchCannotDetermineError",
        "TrypatchConfigError",
        "TrypatchFatalError",
        "TrypatchLimitedError",
        "TrypatchNoApplicableOutcomeError",
        "TrypatchTimeoutError",
        "TrypatchUncertainResultError",
    ],
    "Types": ["FailedCall", "ResolvedOutcome", "OutcomeSource"],
}

# Only for trypatch itself, although other modules of the package use them.
INTERNAL_MEMBERS = {
    "InvestigationLimiter": {"wait_at_most"},
    "Tool": {"name", "description", "function", "parameters_type", "timeout_ms", "parse"},
}


class DocsBuilder:
    def __init__(self) -> None:
        package = griffe.load("trypatch", search_paths=[PYTHON_FOLDER / "src"], allow_inspection=False)
        self._exports = {str(name): _resolve(package[str(name)]) for name in package.exports or ()}
        self._guide_texts = {name: (PYTHON_FOLDER / "docs" / f"{name}.md").read_text() for name in GUIDES}
        self.problems = self._find_problems_with_lists()

    def _find_problems_with_lists(self) -> list[str]:
        grouped_names = {name for names in GROUPS.values() for name in names}
        guide_files = {path.stem for path in (PYTHON_FOLDER / "docs").glob("*.md")}
        return [
            *(f"{name} is exported, but not in GROUPS" for name in sorted(self._exports.keys() - grouped_names)),
            *(f"{name} is in GROUPS, but not exported" for name in sorted(grouped_names - self._exports.keys())),
            *(f"docs/{name}.md isn't in GUIDES" for name in sorted(guide_files - set(GUIDES))),
        ]

    def build(self) -> dict[str, str]:
        """The text of each file, by its path."""
        files = {"index.md": self._build_overview()}
        for name in GUIDES:
            files[self._get_guide_path(name)] = self._build_guide(name)
        for name, described in self._exports.items():
            files[_get_reference_path(name, described)] = self._build_reference_page(name, described)
        files["sidebar.json"] = json.dumps(self._build_sidebar(), indent=4) + "\n"
        return files

    def _build_sidebar(self) -> list[dict[str, object]]:
        """In the format TypeDoc writes for JavaScript."""
        groups = {
            group: [(name, _get_reference_path(name, self._exports[name])) for name in names if name in self._exports]
            for group, names in GROUPS.items()
        }
        groups["Documents"] = [(self._get_guide_title(name), self._get_guide_path(name)) for name in GUIDES]
        return [
            {"text": group, "collapsed": True, "items": [{"text": text, "link": f"/{path}"} for text, path in pages]}
            for group, pages in groups.items()
        ]

    def _build_overview(self) -> str:
        readme = (PYTHON_FOLDER / "README.md").read_text()
        guides_by_address = {self._get_guide_path(name).removesuffix(".md") + ".html": name for name in GUIDES}

        def link_guide(found: re.Match[str]) -> str:
            guide, anchor = guides_by_address.get(found[1]), found[2] or ""
            if guide is None or not self._has_heading(guide, anchor):
                self.problems.append(f"README.md links to {found[1]}{anchor}, which isn't in a guide")
                return found[0]
            return f"(./{self._get_guide_path(guide)}{anchor})"

        # PyPI needs whole addresses, while VitePress only checks relative ones.
        return re.sub(rf"\({re.escape(WEBSITE_URL)}([^)#]+)(#[^)]+)?\)", link_guide, readme)

    def _get_guide_title(self, name: str) -> str:
        return self._guide_texts[name].splitlines()[0].removeprefix("# ")

    def _get_guide_path(self, name: str) -> str:
        # As TypeDoc names them, so the website finds the same guide for the other language.
        return f"documents/{self._get_guide_title(name).replace(' ', '-')}.md"

    def _has_heading(self, guide: str, anchor: str) -> bool:
        headings = re.findall(r"^##+ (.+)$", self._guide_texts[guide], flags=re.MULTILINE)
        # As VitePress writes them.
        anchors = {"#" + re.sub(r"[\W_]+", "-", heading).strip("-").lower() for heading in headings}
        return not anchor or anchor in anchors

    def _build_guide(self, name: str) -> str:
        file = f"docs/{name}.md"

        def link_guide(found: re.Match[str]) -> str:
            guide, anchor = found[1], found[2] or ""
            if guide not in GUIDES:
                self.problems.append(f"{file} links to {guide}.md, which doesn't exist")
                return found[0]
            if not self._has_heading(guide, anchor):
                self.problems.append(f"{file} links to {guide}.md{anchor}, which has no such heading")
            return f"(../{self._get_guide_path(guide)}{anchor})"

        def check_own_heading(found: re.Match[str]) -> str:
            if not self._has_heading(name, found[1]):
                self.problems.append(f"{file} links to {found[1]}, but has no such heading")
            return found[0]

        def link_reference(found: re.Match[str]) -> str:
            label, name, member = found.groups()
            if not self._is_documented(name, member):
                self.problems.append(f"{file} links to {name}{member or ''}, which isn't in the reference")
                return found[0]
            return f"[{label}]({self._get_link_target(name, member)})"

        text = re.sub(
            r"^<<< \.\./examples/(\S+)#(\S+)$", self._include_example, self._guide_texts[name], flags=re.MULTILINE
        )
        text = re.sub(r"\]\((#[^)]+)\)", check_own_heading, text)
        text = re.sub(r"\(\./([\w-]+)\.md(#[^)]+)?\)", link_guide, text)
        return re.sub(r"\[([^\]]+)\]\[(\w+)(\.\w+)?\]", link_reference, text)

    def _include_example(self, found: re.Match[str]) -> str:
        file, region = found.groups()
        example = (PYTHON_FOLDER / "examples" / file).read_text()
        code = re.search(
            rf"^( *)# region {region}\n(.*?)^ *# endregion {region}$", example, flags=re.MULTILINE | re.DOTALL
        )
        if code is None:
            self.problems.append(f"examples/{file} has no region {region}")
            return found[0]
        return _format_code(re.sub(rf"^{code[1]}", "", code[2], flags=re.MULTILINE).strip())

    def _build_reference_page(self, name: str, described: griffe.Object) -> str:
        parts = [f"# {name}"]
        if isinstance(described, griffe.TypeAlias):
            parts.append(_format_code(f"type {name} = {described.value}"))
        elif isinstance(described, griffe.Function):
            signatures = described.overloads or [described]
            parts.append(_format_code("\n\n".join(_format_signature(name, signature) for signature in signatures)))
        elif isinstance(described, griffe.Class) and "__init__" in described.members:
            parts.append(_format_code(_format_signature(name, described)))
        parts.append(self._read_docstring(name, described, on_page=name))
        if isinstance(described, griffe.Class):
            parts += self._describe_members(name, described)
        return "\n\n".join(parts) + "\n"

    def _describe_members(self, class_name: str, described: griffe.Class) -> list[str]:
        defaults = {parameter.name: parameter.default for parameter in described.parameters}
        sections: list[str] = []
        for name, member in _get_public_members(class_name, described).items():
            if isinstance(member, griffe.Function):
                code = _format_signature(name, member)
            elif isinstance(member, griffe.Attribute):
                default = defaults.get(name)
                code = f"{name}: {member.annotation}" + ("" if default is None else f" = {default}")
            else:
                self.problems.append(f"{class_name}.{name} is neither an attribute nor a method")
                continue
            docstring = self._read_docstring(f"{class_name}.{name}", member, on_page=class_name)
            # VitePress would write the underscores in the id as dashes.
            heading = f"## {name} {{#{name}}}"
            links = self._link_types_in_code(code, docstring, on_page=class_name)
            sections += [heading, _format_code(code), docstring, *links]
        return sections

    def _read_docstring(self, name: str, described: griffe.Object, *, on_page: str) -> str:
        if described.docstring is None:
            self.problems.append(f"{name} has no docstring")
            return ""

        def link(found: re.Match[str]) -> str:
            name, member = found.groups()
            if name == on_page or not self._is_documented(name, member):
                return found[0]
            return f"[{found[0]}]({self._get_link_target(name, member)})"

        return re.sub(r"`(\w+)(\.\w+)?`", link, described.docstring.value)

    def _link_types_in_code(self, code: str, docstring: str, *, on_page: str) -> list[str]:
        """Code blocks can't have links, so they go below."""
        links = [
            f"[`{name}`]({self._get_link_target(name, None)})"
            for name in dict.fromkeys(re.findall(r"\w+", code))
            if name in self._exports and name != on_page
        ]
        new_links = [link for link in links if link not in docstring]
        return [f"See {', '.join(new_links)}."] if new_links else []

    def _is_documented(self, name: str, member: str | None) -> bool:
        described = self._exports.get(name)
        if described is None or member is None:
            return described is not None
        return isinstance(described, griffe.Class) and member[1:] in _get_public_members(name, described)

    def _get_link_target(self, name: str, member: str | None) -> str:
        anchor = "" if member is None else f"#{member[1:]}"
        return f"../{_get_reference_path(name, self._exports[name])}{anchor}"


def _resolve(described: griffe.Object | griffe.Alias) -> griffe.Object:
    return described.final_target if isinstance(described, griffe.Alias) else described


def _get_reference_path(name: str, described: griffe.Object) -> str:
    # Apart, because `tool.md` and `Tool.md` are the same file on macOS and Windows.
    folder = {griffe.Kind.CLASS: "classes", griffe.Kind.FUNCTION: "functions"}.get(described.kind, "type-aliases")
    return f"{folder}/{name}.md"


def _get_public_members(class_name: str, described: griffe.Class) -> dict[str, griffe.Object]:
    # Its own members first, and then the ones all providers have.
    members = {**described.members, **described.inherited_members}
    return {
        name: _resolve(member)
        for name, member in members.items()
        if not name.startswith("_") and name not in INTERNAL_MEMBERS.get(class_name, ())
    }


def _format_signature(name: str, described: griffe.Function | griffe.Class) -> str:
    parameters: list[str] = []
    for parameter in described.parameters:
        if parameter.name == "self":
            continue
        if parameter.kind is griffe.ParameterKind.keyword_only and "*" not in parameters:
            parameters.append("*")
        default = "" if parameter.default is None else f" = {parameter.default}"
        parameters.append(f"{parameter.name}: {parameter.annotation}{default}")
    keyword = "class" if isinstance(described, griffe.Class) else "def"
    returned = "" if isinstance(described, griffe.Class) else f" -> {described.returns}"
    if "*" not in parameters:
        return f"{keyword} {name}({', '.join(parameters)}){returned}"
    lines = "".join(f"    {parameter},\n" for parameter in parameters)
    return f"{keyword} {name}(\n{lines}){returned}"


def _format_code(code: str) -> str:
    return f"```python\n{code}\n```"


def main() -> None:
    docs_builder = DocsBuilder()
    files = docs_builder.build()
    if docs_builder.problems:
        sys.exit("\n".join(docs_builder.problems))
    if "--check" in sys.argv:
        return
    shutil.rmtree(OUTPUT_FOLDER, ignore_errors=True)
    for path, text in files.items():
        file = OUTPUT_FOLDER / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(text)


if __name__ == "__main__":
    main()
