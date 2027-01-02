# Agent Maestro Desktop

![Main Window](assets/screenshots/main_window.png)

## Overview

Agent Maestro Desktop is an open-source local desktop application inspired by [agent-maestro](https://github.com/Joouis/agent-maestro).
It proxies Anthropic API requests and allows you to access Claude Code using a GitHub Copilot token.

Key features:
- Local Claude API proxy with Copilot token authentication
- Claude prompt caching via Copilot's Anthropic Messages API
- Auto-configures proxy settings for Claude Code, VSCode extension, and local CLI
- Multi-model auto-detection and selection (automatically picks the best model after login)
- Intuitive UI with request logs, model switching, and settings panel
- Optional VS Code Codespace auto-bridge: detects locally-open codespaces and tunnels them through the proxy automatically when enabled

> **Platform support:** Windows only. macOS and Linux are not supported at this time.

## Installation

> **Requirements:** Windows 10+, Node.js 18+, npm

### Clone the repository
```bash
git clone https://github.com/StudentWan/agent-maestro-desktop.git
cd agent-maestro-desktop
```

### Install dependencies
```bash
npm install
```

### Start development server
```bash
npm run dev
```

### Build production installer
```bash
npm run make
```

The installer will be generated in the `out/make` directory.

## Configuration & Usage

1. Launch the app, click Login, and enter your GitHub Copilot credentials (requires an active Copilot subscription)
2. After login, the app automatically configures Claude Code and VSCode extension to use the local proxy
3. Use the sidebar UI to switch models, view request logs, and modify settings
4. The proxy port defaults to 23337 and can be customized in the settings page

Codespaces auto-bridge is **off by default**. You can still browse and connect to Codespaces manually; with auto-bridge off, the GitHub list refreshes when you open the tab or click **Refresh**, not on a timer. Turn on **Codespaces > Auto-connect from VS Code** only if you need automatic detection. It scans immediately, then about every 10 seconds while a Codespace is detected or an automatic tunnel is active, and every 30 seconds after a successful empty scan. While enabled, **Refresh** can check immediately. Turning auto-bridge off stops discovery without disconnecting existing tunnels.

To hide Gemini's streamed reasoning summaries in Codex, turn off **Settings > Show Gemini reasoning summaries in Codex** in Agent Maestro. This local setting is on by default. Changes apply to new requests without restarting the proxy or editing Codex configuration. Answers, tool calls, reasoning effort, and existing conversation history are unaffected.

To let Codex Desktop sign in to a ChatGPT account (for example, to enable mobile Remote Control) while keeping model inference routed through the local Agent Maestro proxy, turn on **Settings > Allow ChatGPT login in Codex (Remote Control)**. This local setting is off by default; when enabled, it writes `requires_openai_auth = true` to `[model_providers.agent-maestro]` in local `~/.codex/config.toml` and persists across Agent Maestro restarts. Restart Codex Desktop after changing this setting.

## FAQ

### Continuing Codex chats after switching Copilot accounts

When Copilot rejects saved history with `input item does not belong to this
connection` (including the `input item ID` variant), the proxy retries the
request once without the old item IDs and reasoning state. Chat text, images,
tool arguments/results and their `call_id` relationships are retained. The
original Codex chat history is not edited, and healthy requests keep their
reasoning history.

This recovery applies to HTTP 400/401 responses before streaming starts;
ordinary authentication failures are not retried. Encrypted compaction and
reference-only items are retained because removing them could lose earlier
context. If those items also belong to the old account, automatic recovery may
still fail: their context must be rebuilt from readable history. The proxy does
not silently discard them or replay a stream that has already started.

- **Login failed?** Make sure you have an active Copilot subscription and your token has not expired
- **Claude Code / VSCode not connecting?** Check your `~/.claude/settings.json` — the proxy port and token must match
- **Icons not showing?** Clear your Windows icon cache and ensure icon.ico is generated with electron-icon-builder
- **Installer or startup issues?** Try re-running `npm run make` and follow the install wizard

## Contributing

Contributions are welcome! Here's how:
1. Fork this repository
2. Create a new branch: `git checkout -b feat/my-feature`
3. Commit your code with unit tests
4. Open a PR describing your changes and their impact
5. Wait for community/maintainer review and CI to pass

### Code Standards
- TypeScript + React + Electron — use Prettier and ESLint for auto-formatting
- New features should include tests (Vitest/Jest)
- Icons and assets should use CC0 or original artwork to avoid copyright issues

## License

MIT License

## Screenshots

![Main Window](assets/screenshots/main_window.png)

> To add more UI/feature screenshots, place them in `assets/screenshots/` and reference them with Markdown

---

**This project is actively maintained. Feel free to open issues, submit PRs, or join the community!**
