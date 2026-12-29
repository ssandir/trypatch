# Schemas

The AI gets your types as JSON Schema, and [Pydantic](https://docs.pydantic.dev) checks what it answers. So every type Pydantic can describe works: its models, dataclasses, `TypedDict`, `list[str]`, `datetime` and more. A type it can't describe raises [`TrypatchConfigError`][TrypatchConfigError].

## The return type

- By default, a recovered value has to fit the function's return annotation. The caller gets a real object of that type, such as a `Quote`.
- [`result_schema`][AiInvestigation.result_schema] replaces the annotation when it's missing, too broad, or a type Pydantic can't describe:

<<< ../examples/schemas.py#result-schema

- For a function that returns `None`, the AI can't write a value, only pick another outcome.
- The return type has to be a real import. One that's only imported under `if TYPE_CHECKING:` raises `TrypatchConfigError` on the first call.

## Parameters of a tool

- They come from the function's type hints. The AI gives each one by its name, so they can't be positional-only.
- `Annotated[int, Field(description="…", ge=1)]` adds a description or limits.
- Without a type hint, any value is accepted.
- Their types have to be real imports as well.

The parameters of a [custom error](./recovery.md#custom-errors) work the same way.
