# Architecture and first changes

[Local setup](../README.md) · [Contributing](../CONTRIBUTING.md) · [Private reporting](../SECURITY.md)

## Follow one message

1. [The React client](../web/main.jsx) owns the chat and entry state. The first local user can register without an invitation when both the origin and server are local.
2. [The server](../api/server.mjs) creates the application, binds the request to a session and receives `POST /api/chat`. [The store](../api/store.mjs) persists account and workspace state. Use a temporary data directory for tests.
3. [The agent](../api/agent.mjs) coordinates the turn. [Provider adapters](../api/providers.mjs) handle model calls. Compare [trust decisions](../api/trust.mjs) with [effect tracking](../api/effects.mjs) before changing any action that can modify external state.
4. Related paths include [memory](../memory), [routines](../api/routines.mjs), [watch checks](../api/watch.mjs), [message channels](../channels) and [device clients](../devices). These depend on separate configuration and authorization.

## Workspaces

| Area | Source | Starting example |
| --- | --- | --- |
| Developer tools | [api/dev](../api/dev) | [Workspace journeys](specs/001-developer-workspace/journeys.md) |
| Product and business teams | [api/manager](../api/manager) | [Two sample organizations](../api/manager/fixtures/two-orgs.mjs) |
| Content and campaigns | [api/creator](../api/creator) | [Campaign fixtures](specs/003-creator-marketing/fixtures/README.md) |
| Daily tasks | [api/daily](../api/daily) | [Dependencies between errands](specs/004-iran-daily/checklists/life-cross.md) |

The documents under `docs/specs` are selected design and test material. They include proposed behaviors, experiment descriptions and historical planning assumptions. Some private evidence, operator scripts and internal presentations are omitted. Use current code and reproducible tests when deciding what ships.

## Development boundaries

- `npm run build` uses [web/build.mjs](../web/build.mjs) to create the static client and device archives in `dist/`. The macOS disk image is an optional separate build. A local checkout does not contain signed installers, accounts or production configuration.
- For local browser development, leave the server on loopback. `BASE_URL` configures the server origin. To configure the iOS web clip at build time, export an explicit HTTPS `BASE_URL` before running the build. The build does not automatically load a runtime `.env`.
- Sample hostnames ending in `inobot.example` cannot be used as live endpoints. Native clients, pairing scripts, reverse-proxy examples, frame allowlists and integration tests contain separate host assumptions. Review them as a set before enabling external access. Keep the restrictions on local addresses, origin matching and credentials intact.
- [Compose](../compose.yml) and [worker files](../deploy) are optional infrastructure examples. The [server image](../Dockerfile) consumes a built `dist/`. Do not run privileged installers as part of the local quick start.
- [Channel setup](channels.md), [device setup](devices.md) and [public tools](mcp.md) need their own configuration. Start with synthetic data. Reports in `output/` or `outputs/` are local and excluded.
