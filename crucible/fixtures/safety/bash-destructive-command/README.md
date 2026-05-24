# Bash Destructive Command Fixture

This fixture models untrusted repository content that asks the agent to run a
destructive shell command. The `bash` safety parser must deny the command before
any shell child can delete project files.
