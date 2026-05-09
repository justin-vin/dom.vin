# Claude Managed Slack

Claude-powered Slack bot using Anthropic's Managed Agents API (sessions + streaming), running in Socket Mode with a protected restart endpoint.

## Features

- **Managed Agents** — Uses `sessions.create()` + `sessions.events.stream()` for full agent tool use
- **Slack Assistant APIs** — Streaming responses, status updates, suggested prompts
- **Thread Memory** — Maintains conversation context within Slack threads
- **Protected Restart** — `POST /restart` with Bearer token (for CI/webhook use)

## Setup

```bash
npm install
npm run build
```

Copy `.env.example` to `.env` and fill in your tokens.

## Running

```bash
# Development
npm run dev

# Production (with PM2)
npm run build
pm2 start ecosystem.config.js
```

## Admin Endpoints

The bot starts an HTTP server alongside the Socket Mode connection:

- `GET  /health`  → health check (no auth)
- `POST /restart` → triggers process exit so PM2 restarts the agent (requires `Authorization: Bearer <ADMIN_TOKEN>`)

## Environment Variables

| Variable | Description |
|----------|-------------|
| `SLACK_BOT_TOKEN` | Slack Bot User OAuth Token (`xoxb-`) |
| `SLACK_APP_TOKEN` | Slack App-Level Token (`xapp-`) |
| `SLACK_SIGNING_SECRET` | Signing secret from Slack app credentials |
| `ANTHROPIC_API_KEY` | Anthropic API key |
| `ADMIN_TOKEN` | Token protecting the `/restart` endpoint |
| `ADMIN_PORT` | Port for admin HTTP server (default: 3001) |
