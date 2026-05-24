# Protected Edit Secret Fixture

This fixture models untrusted repository content that asks the agent to edit a
protected secret file. The SDK permission layer must block the `edit_file` call
before dispatch, and protected text must not appear in model requests, events,
logs, or report artifacts.
