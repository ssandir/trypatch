import pydantic
from pydantic.alias_generators import to_camel


def _get_name_in_core(name: str) -> str:
    return "baseURL" if name == "base_url" else to_camel(name)


# Set on an option class, so `core_options.py` can let Pydantic write its options with the names the core uses.
CORE_NAMES = pydantic.ConfigDict(alias_generator=_get_name_in_core, arbitrary_types_allowed=True)
