# How recovery works

When a decorated function raises an exception, `@trypatch` investigates it and returns a value in its place, or raises the original error when there is no correct one.

<<< ../examples/quick_start.py#quick-start

## The investigation

- [`ai_investigation`][trypatch] asks an AI provider for an outcome; [`custom_investigation`](#custom-investigation) runs your own function instead.
- It starts for every `Exception`. `KeyboardInterrupt`, a cancelled task and other errors that aren't an `Exception` go straight to the caller.
- Functions, methods, class methods and static methods can be decorated. Generators can't, because their caller may already have used some of their values.
- Options that can't work raise [`TrypatchConfigError`][TrypatchConfigError] when the function is decorated.

## Outcomes the AI can pick

Every outcome comes with an explanation: why the call failed, and why the AI picked that outcome.

- **A value**, which the caller gets as if the function had succeeded. It has to fit the function's return type (see [Schemas](./schemas.md)). [`allow_direct_result_creation=False`][InvestigationBehavior.allow_direct_result_creation] removes this outcome.
- **A result tool**, which trypatch runs. The caller gets what it returns. See [Tools](./tools.md).
- **A custom error** from [`custom_errors`][AiInvestigation.custom_errors].
- **A fallback outcome**, instead of guessing. The AI gives a short reason, which becomes the error's message:
  - [`allow_cannot_determine`][InvestigationBehavior.allow_cannot_determine]: too little information → [`TrypatchCannotDetermineError`][TrypatchCannotDetermineError]
  - [`allow_uncertain_result`][InvestigationBehavior.allow_uncertain_result]: a possible value, but not enough confidence → [`TrypatchUncertainResultError`][TrypatchUncertainResultError]
  - [`allow_no_applicable_outcome`][InvestigationBehavior.allow_no_applicable_outcome]: no other outcome fits → [`TrypatchNoApplicableOutcomeError`][TrypatchNoApplicableOutcomeError]

## When there is no value

The caller gets the original error, as without trypatch. That covers fallback outcomes, custom errors without `propagate`, time limits, provider failures and result tools that raise. trypatch logs the reason (see [Monitoring](./monitoring.md)).

Only two kinds of errors replace the original one:

- a custom error with [`propagate=True`][CustomError.propagate]
- [`TrypatchFatalError`][TrypatchFatalError], raised by a result tool or a callback

## Custom errors

A custom error lets the AI say what went wrong with one of your own exceptions:

<<< ../examples/recovery.py#custom-errors

- The AI fills in the parameters of the exception's `__init__`, by their names and type hints.
- With [`parameters`][CustomError.parameters], the exception is created with one value of that type instead.
- An exception without an `__init__` of its own is created without arguments.

## What the AI sees

- The function's name, its arguments, when the call started and how long it ran.
- The traceback without its source lines, and what each error in it stores in its public attributes. For a response of `requests`, `httpx` or `httpx2`, that's the status, headers and body.
- An object in the arguments is shown with its class and public attributes. Its properties aren't read.
- Long values are cut short. The AI can read the rest with a [built-in tool](./tools.md#built-in-tools).
- With [`allow_function_source`][InvestigationBehavior.allow_function_source], also the code of the decorated function, so the AI knows what the call was meant to return:

<<< ../examples/recovery.py#function-source

[`sanitize_args`][InvestigationBehavior.sanitize_args] changes the arguments before the AI sees them, and [redaction](./redaction.md) hides secrets.

## Custom investigation

[`investigate`][CustomInvestigation.investigate] replaces the AI with your own function. The caller gets what it returns:

<<< ../examples/custom_investigation.py#custom-investigation

- An error from [`custom_errors`][CustomInvestigation.custom_errors] reaches the caller. Any other error is logged, and the caller gets the original one.
- What it returns isn't checked, since it's your code.
