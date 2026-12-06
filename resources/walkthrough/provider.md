# Choose an AI provider

Caramelo works with any LLM.

- **GitHub Copilot**: nothing to configure. If Copilot is installed, Caramelo uses it automatically.
- **Claude, OpenAI, Gemini, Groq**: paste an API key. It is stored in VS Code's SecretStorage, never in settings.
- **Ollama or LM Studio**: runs locally, so your code never leaves your machine.
- **Corporate gateway**: custom auth headers, or an `apiKeyHelper` command that prints a short-lived token.

Providers that support tool calling (Claude, OpenAI, Copilot, …) let the agent read your code while it writes specs and implements tasks.
