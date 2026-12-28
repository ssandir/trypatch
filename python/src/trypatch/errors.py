class TrypatchConfigError(Exception):
    """The options can't work. Raised when the function is decorated, or on its first call when its return type is only
    defined after it."""


class TrypatchCannotDetermineError(Exception):
    """The AI had too little information to work out a correct return value."""


class TrypatchUncertainResultError(Exception):
    """The AI found a possible return value, but wasn't confident enough to return it."""


class TrypatchNoApplicableOutcomeError(Exception):
    """None of the configured outcomes fit the failure."""
