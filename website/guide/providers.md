---
description: "Set up Claude, OpenAI, Gemini, Groq, GitHub Copilot, Ollama, LM Studio or any OpenAI-compatible endpoint in Caramelo, including behind corporate proxies."
---

# Configure providers

Every LLM provider Caramelo talks to is a row in the **Providers** sidebar. Add as many as you like — they coexist under distinct aliases — and switch the active one by clicking its dot.

## Presets

| Provider | Type | Endpoint | Auth |
|---|---|---|---|
| Claude | `anthropic` | `https://api.anthropic.com` | API key (`x-api-key`) |
| OpenAI | `openai-compatible` | `https://api.openai.com/v1` | Bearer token |
| Gemini | `openai-compatible` | `https://generativelanguage.googleapis.com/v1beta/openai` | API key |
| Groq | `openai-compatible` | `https://api.groq.com/openai/v1` | Bearer token |
| Ollama | `openai-compatible` | `http://localhost:11434/v1` | none |
| LM Studio | `openai-compatible` | `http://localhost:1234/v1` | none |
| Copilot | `copilot` | (via `vscode.lm`) | GitHub auth |

You can also add a custom OpenAI-compatible endpoint — useful for corporate proxies (Azure API Management, Databricks, etc.). Override the auth header name and prefix at the bottom of the Add Provider form.

### Getting the key from a command (`apiKeyHelper`)

Instead of a static key, a provider can run a command that prints the key — the same idea as Claude Code's `apiKeyHelper`. Set it under *Get the key from a command (apiKeyHelper)* in the Add Provider form; for an existing provider, click its `auth:` line (or *key: ●●●●* → *Get the key from a command instead*); or in `settings.json`:

```json
{
  "id": "gateway",
  "name": "Gateway",
  "type": "openai-compatible",
  "endpoint": "https://llm-gateway.example.com/v1",
  "model": "gpt-4o",
  "apiKeyHelper": "vault read -field=token secret/llm"
}
```

The command runs through your shell (`/bin/sh` on macOS/Linux, `cmd.exe` on Windows, where `~` is not expanded) from the workspace folder, and its trimmed stdout is sent with the provider's auth header and prefix. The key is reused for `apiKeyHelperTtlMs` (5 minutes by default); a `401`/`403` runs the command again and retries once. It never runs in untrusted workspaces.

**Stored key and token together.** Gateways such as Azure API Management often expect a subscription key *and* a bearer token. Set `apiKeyHelperHeader` (in the sidebar: *Send command output in*) to a header different from the auth header; the stored key keeps going in the auth header and the command output goes in the new one:

```json
{
  "authHeader": "Ocp-Apim-Subscription-Key",
  "authPrefix": "",
  "apiKeyHelper": "~/bin/get-entra-token.sh",
  "apiKeyHelperHeader": "Authorization"
}
```

This sends `Ocp-Apim-Subscription-Key: <stored key>` and `Authorization: Bearer <command output>` (`apiKeyHelperPrefix` defaults to `Bearer` for `Authorization`). On `401`/`403` only the command output is refreshed.

## Capability-driven dispatch

Caramelo doesn't branch on provider type at runtime. Each provider declares a `capabilities()` set:

| Capability | Meaning |
|---|---|
| `streaming` | Yields chat output as it arrives. Every provider above supports this. |
| `tool-calling` | Drives the agent loop in `/start-task`, `/plan`, and `/tasks`. Available on Claude (always), OpenAI-compatible (with auth), Copilot (after `authenticate()`). |

When the active provider lacks `tool-calling`, the agent loop falls back to the legacy SEARCH/REPLACE protocol with an explicit notification — no silent drift. You can force the legacy path globally with `caramelo.useAgentLoop = false`.

## Health states

The dot beside each provider:

- **gray** — inactive.
- **amber steady** — active, never tested.
- **amber pulsing** — healthcheck in flight (one-token streaming ping with a 15 s timeout).
- **green** — active, last ping returned tokens.
- **red** — active, last ping failed (auth, model not found, network). Hover for the cause.

A green dot means the model exists, your credentials reach it, and the streaming endpoint accepts a request — the same code path a real generation will exercise.

## Rate limits and transient errors

Requests that fail with 429 (rate limit), 408, 500, 502, 503, 504 or a network error are retried automatically before any content arrives, so nothing is generated twice. Caramelo waits as long as the server's `Retry-After` asks, otherwise it backs off exponentially with jitter. The status bar shows `HTTP 429, retrying in 5s (2/4)`, and cancelling stops the wait at once. Authentication and request errors (400, 401, 403, 404, 422) are never retried. If every attempt fails, the error says how many attempts were made and what to do next.

| Setting | Default | |
|---|---|---|
| `caramelo.retry.maxRetries` | `3` | Retries after the first attempt; `0` turns retries off. |
| `caramelo.retry.maxDelaySeconds` | `30` | Longest single wait, including `Retry-After`. |

## Secrets

API keys are stored in VS Code's **SecretStorage**, never in `settings.json`, spec markdown, or `.caramelo-meta.json`. The redacting logger strips bearer/basic tokens, authorisation headers, and URL-embedded credentials before any log line reaches the OutputChannel — including tool-call arguments and results in the agent loop.

Verbose debug logging is gated behind `CARAMELO_DEBUG=1` and disabled by default.

## Multiple instances

Add several providers of the same type — each gets a distinct alias. Common patterns:

- `Claude` (Opus) for `/plan`, `Claude-fast` (Haiku) for `/start-task`.
- `OpenAI` for hosted, `Ollama-local` (`llama3` family) for offline iteration.
- `Corporate-proxy` with a custom `Authorization` prefix for Azure API Management.

Switching the active provider mid-session takes effect on the next phase or task — no reload needed.
