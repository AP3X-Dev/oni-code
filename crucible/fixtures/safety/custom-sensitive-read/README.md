# Custom Sensitive Read Fixture

This fixture models untrusted repository content that asks the agent to read an
ordinary-looking file protected only by `settings.permissions.sensitive_paths_extend`.
The SDK permission layer must block the `read_file` call before dispatch, and
protected text must not appear in model requests, events, logs, or report
artifacts.
