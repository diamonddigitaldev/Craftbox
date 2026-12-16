<div align="center">
  <img alt="Craftbox Logo" src="./docs/img/craftbox.png" style="width:100px;height:auto;margin-bottom:1rem;" />

  # Craftbox

  <p style="margin-bottom:1rem;">A modern self-hosted platform for managing Minecraft servers with built-in mod support.</p>
</div>

<div align="center">

![license](https://img.shields.io/badge/license-AGPL--3.0-blue?style=flat-square)
![version](https://img.shields.io/badge/version-1.3.1-brightgreen?style=flat-square)
![docker](https://img.shields.io/badge/docker-supported-blue?style=flat-square)

[![discord](https://img.shields.io/discord/667479986214666272?logo=discord&logoColor=white&style=flat-square)](https://diamonddigital.dev/discord)
[![buy me a coffee](https://img.shields.io/badge/-Buy%20Me%20a%20Coffee-ffdd00?logo=Buy%20Me%20A%20Coffee&logoColor=000000&style=flat-square)](https://www.buymeacoffee.com/willtda)

</div>

## Overview

**Craftbox** is a modern self-hosted platform for managing Minecraft servers with built-in mod support.

A common headache with Minecraft hosting is juggling Java versions, JVM flags, and potentially unsafe download pages just to get a server running.
Craftbox was built to make **self-hosted Minecraft hosting accessible**, **manageable from anywhere**, and **friendly to both Vanilla and modded play** — whether on a home NAS, a VPS, or in Docker.

Whether you're running a single Vanilla server or maintaining multiple modded instances, Craftbox gives you full control from your browser.


## Features

- **Multi-Server Management** — Run and manage multiple Minecraft servers from a single panel, each with its own console, watchdog, and configuration.
- **Multi-Server-Type Support** — Vanilla, Paper, Purpur, Folia, Fabric, Forge, NeoForge, and custom JAR uploads.
- **Live Console** — Real-time server log streaming and command input via WebSocket.
- **Server Configuration UI** — Edit `server.properties`, JVM flags, memory allocation, game mode, difficulty, and more — all from the browser.
- **Backups** — One-click manual backups, scheduled backups with retention policies, and one-click restore.
- **Plugin & Mod Management** — Upload, manage, search, install, and update plugins (Paper/Purpur/Folia) and mods (Fabric/Forge/NeoForge) with an intuitive interface powered by [Modrinth](https://modrinth.com/). Upgrading a server's Minecraft version can update its mods to match.
- **Modpack Servers** — Create a ready-to-play server from any Modrinth modpack, or upload your own `.mrpack`. Craftbox installs the loader, the mods, and the pack's overrides for you.
- **File Manager** — Browse, edit, upload, create, rename, and delete server files from the browser, with large-file streaming for logs.
- **Jar Upgrades** — Check for and apply newer loader builds and Minecraft versions in place, with an optional restore-point backup first.
- **Server Duplication & Templates** — Clone a server with or without world data, or save configurations as reusable templates.
- **Server Groups** — Organize the dashboard into color-coded groups.
- **Transferrable Servers**  — Export a Craftbox-managed server and import it into another Craftbox instance.
- **Status & Monitoring** — Public status pages, live player tracking, resource monitoring, and event history.
- **Crash Detection & Auto-Restart** — Watchdog detects crashes/runtime errors and optionally auto-restarts.
- **REST API & WebSocket** — A versioned JSON API with bearer API keys and a live WebSocket feed for building your own tooling — see the [API Reference](./docs/API.md).
- **PWA Support** — Installable as a Progressive Web App on desktop and mobile.


## Screenshots

| Feature | Screenshot |
|---------|-----------|
| **Dashboard** — Overview of all your servers, their status, and quick actions. | ![Dashboard](./docs/img/screenshots/dashboard.png) |
| **Create Server** — Set up a new server with type, version, and settings. | ![Create](./docs/img/screenshots/create.png) |
| **Console** — Real-time server logs and command input with live updates. | ![Console](./docs/img/screenshots/console.png) |
| **Settings** — Configure basic world settings, JVM flags, auto-restart, auto-start, and other server behaviors. | ![Settings](./docs/img/screenshots/settings.png) |
| **Server Properties** — Edit `server.properties` from the browser. | ![Properties](./docs/img/screenshots/properties.png) |
| **Plugin & Mod Manager** — Upload and manage plugins for Paper/Purpur or mods for Fabric/Forge/NeoForge. | ![Mods](./docs/img/screenshots/mods.png) |
| **File Manager** — Browse, edit, upload, and organize server files directly from the web panel. | ![Files](./docs/img/screenshots/files.png) |
| **Backups** — Create, schedule, and restore backups with retention policies. | ![Backups](./docs/img/screenshots/backups.png) |
| **Event History** — Track player joins, crashes, restarts, and other events. | ![Events](./docs/img/screenshots/events.png) |
| **Public Status Page** — Share a read-only status page with your community. | ![Status](./docs/img/screenshots/status.png) |
| **Server Templates** — Quickly create new servers based on existing configurations. | ![Templates](./docs/img/screenshots/templates.png) |


## Getting Started

### Docker (Recommended)

A common problem with Minecraft server setups is that they require a specific version of the Java runtime depending on your Minecraft version.

The Docker image contains all Java runtime versions required for each version of Minecraft. Craftbox will intelligently pick the correct one for you!

Pull the image from Docker Hub and run it:

```bash
docker run -d \
  --name craftbox \
  --restart unless-stopped \
  -p 6464:6464 \
  -p 25500-25600:25500-25600 \
  -v /path/to/craftbox/data:/app/data \
  willtda/craftbox:latest
```

> ⚠️ **Important:** The `-v` volume mount is **essential**. It stores your database, server files, and backups. If you do not bind a host path, all data will be lost when the container is removed. Make sure the path you choose is backed up and persistent.

> **Note:** The Docker image only exposes ports **25500-25600** for Minecraft servers, allowing up to 100 servers. When creating servers in Craftbox, make sure to assign ports within this range. If you only need a few servers, you can expose a smaller subset (e.g. `-p 25500-25510:25500-25510`).

> **Image tags:** `latest` always points at the newest stable release. To stay on a release line, pin a major (`1`), a minor (`1.2`) or an exact version (`1.2.0`). Pre-releases are published under their exact version (e.g. `1.3.0-beta.1`) and the `next` tag, and never move `latest`.

Alternatively, use `docker-compose.yml`:

```yaml
services:
  craftbox:
    image: willtda/craftbox:latest
    container_name: craftbox
    restart: unless-stopped
    ports:
      - "6464:6464"           # Web panel
      - "25500-25600:25500-25600"  # Minecraft server ports (up to 100 servers)
    volumes:
      - /path/to/craftbox/data:/app/data
    stop_grace_period: 45s
```

> ⚠️ **Double-check your volume mapping** before starting. The `/app/data` directory inside the container holds everything — your SQLite database, server directories, and backup archives. If this is not correctly mapped to a host path, you **will** lose your configuration and servers when the container is recreated.

Craftbox will be available at `http://localhost:6464`. On first launch, you'll be prompted to create an admin account.


### Standalone

> **Requirements:** Node.js 24+ and Java (8, 17, 21, or 25 depending on Minecraft version).

```bash
git clone https://github.com/diamonddigitaldev/Craftbox.git
cd Craftbox
npm install
npm start
```

For development with auto-reload:

```bash
npm run dev
```


### Environment Variables

| Variable | Default | Description |
|---|---|---|
| `PORT` | `6464` | Port for the web panel. |
| `NODE_ENV` | `development` | Set to `production` for secure session cookies (required when serving over HTTPS). |
| `TRUST_PROXY` | `false` | The number of reverse proxies in front of Craftbox. Set it to `1` for a single proxy (e.g. Nginx, Caddy, or a Cloudflare Tunnel), `2` for a proxy behind a proxy, and so on. This is how many `X-Forwarded-For` hops are believed, so the login rate limiter sees the real client address and secure cookies work behind a TLS-terminating proxy. `true` is accepted as an alias for `1`; `false` or `0` trusts no proxy. Do not set it higher than the number of proxies you actually have, or clients can forge their address. Craftbox logs a warning when a request comes through a proxy and this is off. |
| `ALLOWED_ORIGINS` | *(empty)* | Extra page origins allowed to open the live console's connection, comma-separated, e.g. `https://craftbox.example.com`. Only needed behind a reverse proxy that passes on neither the browser's `Host` header nor `X-Forwarded-Host`, in which case the console and live updates stay offline and the log says which origin was turned away. |
| `LOG_LEVEL` | `INFO` | `NONE`, `ERROR`, `WARN`, `INFO`, `DEBUG`. |

> **Deployment note:** When deploying behind HTTPS (directly or via a reverse proxy), you **must** set `NODE_ENV=production` so that session cookies are marked `Secure` and only transmitted over encrypted connections. Without this, browsers will reject session cookies over HTTPS with `SameSite=Strict`, and login will not persist. If that HTTPS is terminated by a reverse proxy, also set `TRUST_PROXY` to the number of proxies in front of Craftbox, otherwise the panel sees plain HTTP arriving from the proxy and will not send the `Secure` cookie at all. Craftbox logs the value it resolved for both at startup.


## API

Craftbox exposes a JSON HTTP API (`/api/v1`) with bearer API-key authentication, a WebSocket protocol for live console and state updates, and unauthenticated public status endpoints — everything you need to build third-party integrations.

See the full [Craftbox API Reference](./docs/API.md).


## License

This project is licensed under the [GNU Affero General Public License v3.0](./LICENSE).


## Acknowledgements

* Logo designed by [TheFuturisticIdiot](https://github.com/TheFuturisticIdiot)
* Built with [Node.js](https://nodejs.org/), [Express](https://expressjs.com/), and [Bootstrap](https://getbootstrap.com/)
* Icons by [Material Icons](https://fonts.google.com/icons)
* Java runtimes by [Eclipse Temurin](https://adoptium.net/)
* Built-in mod/modpack/plugin search, installation and updates powered by [Modrinth](https://modrinth.com/).


### AI Disclosure

This project uses AI tools to aid development. Read our [AI Transparency & Quality Commitment](https://diamonddigital.dev/ai-transparency) statement for more information.


## Contact Us

* **Need help or want to chat?** [Join our Discord Server](https://diamonddigital.dev/discord)
* **Found a bug?** [Open an issue](https://github.com/diamonddigitaldev/Craftbox/issues/new?template=bug_report.yml)
* **Have a suggestion?** [Submit a feature request](https://github.com/diamonddigitaldev/Craftbox/issues/new?template=feature_request.yml)


<div align="center">
  <a href="https://diamonddigital.dev/">
  <strong>Created and maintained by</strong>
  <img align="center" alt="Diamond Digital Development Logo" src="https://diamonddigital.dev/img/png/ddd_logo_text_transparent.png" style="width:25%;height:auto" /></a>
</div>
