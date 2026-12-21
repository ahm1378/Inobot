# Inobot | همراه

[![CI](https://github.com/ahm1378/Inobot/actions/workflows/ci.yml/badge.svg)](https://github.com/ahm1378/Inobot/actions/workflows/ci.yml)
[![MIT](https://img.shields.io/badge/license-MIT-167450.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-24-245740.svg)](package.json)

**A self-hosted, Persian-first assistant for work that takes more than one message.** Inobot combines chat, memory, files, background tasks and optional device workspaces. The interface and parts of the codebase use the Persian name **همراه** (Hamrah).

[راهنمای فارسی](README.fa.md) · [Contributing](CONTRIBUTING.md) · [Starter issues](https://github.com/ahm1378/Inobot/issues?q=is%3Aissue%20is%3Aopen%20label%3A%22good%20first%20issue%22) · [Architecture](docs/architecture.md)

![Inobot chat in Persian, with a conversation list and shortcuts to memory and devices](docs/images/chat.png)

## Run it locally

Use Node.js 24, npm, Git and the `zip` command on macOS, Linux or WSL. Run from the repository root.

```sh
git clone https://github.com/ahm1378/Inobot.git
cd Inobot
npm ci --ignore-scripts
npm run dev
```

Open [the chat](http://127.0.0.1:8787/?app=1) and create the first local account. [The root page](http://127.0.0.1:8787/) opens the landing page. Stop with Ctrl+C. Run `npm run dev` again after changing the web client. The build is a single pass.

You can try the interface and run the quick tests without an API key. For live model replies, copy [the configuration example](.env.example) to a **new** `.env`, add your own provider credentials locally and restart. Check model availability and spending limits before enabling paid calls. Do not copy a production data directory into a development checkout.

## What to explore

| Try this | Where to start |
| --- | --- |
| Review a tool action and change the request mid-conversation | [Chat loop](api/agent.mjs) · [effect tracking](api/effects.mjs) |
| Save a preference and check what another session recalls | [Memory](docs/memory.md) · [preferences](docs/preferences.md) |
| Schedule a check and stop it later | [Routines](docs/routines.md) · [watches](docs/watch.md) |
| Inspect an output file or repeat a verified skill | [Artifacts](docs/artifacts.md) · [skills](docs/executable-skills.md) |
| Develop a workspace for a particular workflow | [Developers](api/dev) · [managers](api/manager) · [creators](api/creator) · [daily tasks](api/daily) |
| Explore optional integrations | [Devices](docs/devices.md) · [MCP](docs/mcp.md) · [channels](docs/channels.md) |

## Pick a first contribution

A useful first PR starts with a small behavior you can observe. For example, try changing a delivery deadline, switch the digits in a Persian price from Latin to Arabic or reload chat while a decision is pending. Write a failing test, make one change and show what improved.

```sh
npm run test:quick
npm run build
npx playwright install chromium
npm run check:ui
```

The [contributor guide](CONTRIBUTING.md) describes the full suite, optional prerequisites and how to propose a change. Issues and PRs in Persian or English are welcome.

## Current limits

This is a development release. The default local server binds to loopback. Account history, local keys and other state live in `.data/`. Browser workers, cloud desktops, code execution, third-party accounts and mobile or native installations need separate setup. The deployment files use sample hosts under `inobot.example`. Review the [configuration notes](docs/architecture.md) before using any device helper or deployment script.

The scenario catalog and design documents describe intended behavior. Tests using fixtures or simulated providers do not establish that a real service is connected. Keep credentials and private conversations out of reports. See [SECURITY.md](SECURITY.md).

## License

Original project code is available under the [MIT License](LICENSE). See [third-party notices](THIRD_PARTY_NOTICES.md) for bundled fonts and dependencies.
