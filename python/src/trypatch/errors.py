class TrypatchConfigError(Exception):
    """The options can't work. Raised when an option is created or the function is decorated, or on the first call when the
    return type is only defined after the function."""


class TrypatchFatalError(Exception):
    """Raise it in a result tool or a callback when the caller should get this error instead of the original one."""


class TrypatchTimeoutError(Exception):
    """The investigation or a tool ran past its `timeout_ms`."""


class TrypatchLimitedError(Exception):
    """A limiter had no free slot. Raise it in your own limiter to skip an investigation."""


class TrypatchCannotDetermineError(Exception):
    """The AI had too little information to work out a correct return value."""


class TrypatchUncertainResultError(Exception):
    """The AI found a possible return value, but wasn't confident enough to return it."""


class TrypatchNoApplicableOutcomeError(Exception):
    """None of the configured outcomes fit the failure."""
