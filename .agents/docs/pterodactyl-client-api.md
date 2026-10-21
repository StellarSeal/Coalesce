# Pterodactyl Client API — Technical Brief

Source: research delegate 20261021_14 (completed 2026-10-21, verified against `panel@1.0-develop` + `wings@develop` source). Needed for: Increment 2.

**Scope note:** `api.pterodactyl.panel` and `pterodactyl.panel` do not resolve (DNS dead) — official docs live at `docs.pterodactyl.io` (v2 = Pterodactyl 2.0 open beta; v1 = 1.x stable).

## 1. Authentication

- Client API keys are prefixed **`ptlc_`** (application keys `ptla_`). Created in panel UI: Account → API Credentials, scoped to a permission set (`control.start`, `control.console`, `websocket.connect`, `files.read`, …). Full list: `GET /api/client/permissions`.
- Headers on every request: `Authorization: Bearer ptlc_…` + `Accept: application/json`.
- Base path: **`/api/client`** (application API is `/api/application` — separate key namespace). Application keys are rejected by the client API and vice versa; a client key acts as its owning user (subuser permissions apply).
- 2FA-enforcing panels may reject API keys from users without 2FA (`RequireTwoFactorAuthentication` middleware on the whole API group).

## 2. REST endpoints (base `/api/client`)

| Method | Path | Purpose / params |
|---|---|---|
| GET | `/` | List servers the key's user can access. Paginated (`?page=N`) |
| GET | `/permissions` | All possible key permissions |
| GET | `/servers/{uuid}` | Server details (limits, node, egg, relationships) |
| GET | `/servers/{uuid}/resources` | Live CPU/mem/disk/network + state |
| POST | `/servers/{uuid}/power` | Body `{"signal":"start"\|"stop"\|"restart"\|"kill"}` — **`signal`** in current source (older 1.x docs say `action`; check your version) |
| POST | `/servers/{uuid}/command` | Body `{"command":"…"}`; server must be running (502 otherwise) |
| GET | `/servers/{uuid}/files/list` | `?directory=/path` |
| GET | `/servers/{uuid}/files/contents` | `?file=/path` (file body returned) |
| **POST** | `/servers/{uuid}/files/write` | **VERIFIED: POST, not PUT.** `?file=/path`, raw file content as request body |
| GET | `/servers/{uuid}/files/download` | `?file=/path` → returns signed wings URL |
| GET | `/servers/{uuid}/files/upload` | Returns `{"object":"signed_url","attributes":{"url":…}}` (wings `/upload/file?token=…`, 15-min JWT); then multipart POST with `files` field |
| POST | `/servers/{uuid}/files/compress` | Body `{"root":"/","files":[…]}` → archive |
| POST | `/servers/{uuid}/files/decompress` | Body `{"root":"/","file":"…"}` |
| POST | `/servers/{uuid}/files/copy` | `{"root":"/","source":"…"}` |
| PUT | `/servers/{uuid}/files/rename` | `{"root":"/","files":[{"from":…,"to":…}]}` |
| POST | `/servers/{uuid}/files/delete` | `{"root":"/","files":[…]}` |
| POST | `/servers/{uuid}/files/create-folder` | `{"root":"/","name":"…"}` |
| POST | `/servers/{uuid}/files/chmod` / `/files/pull` | chmod; pull = fetch remote URL to server |
| GET/POST | `/servers/{uuid}/backups…` | List, create, get, download (signed URL), lock, restore, delete |
| — | `/schedules…`, `/network/allocations…`, `/users…`, `/databases…`, `/startup` (PUT `/startup/variable`), `/settings/rename`, `/settings/reinstall`, PUT `/settings/docker-image`, `/activity`, `/account/*` | Schedules, allocations, subusers, DBs, startup vars, settings |

## 3. Console WebSocket (wings protocol)

1. **Token acquisition:** `GET /api/client/servers/{uuid}/websocket` (route name `api:client:server.ws` — **not** `/ws`; `/ws` is the wings-side path). Requires `websocket.connect` permission. Response:
   ```json
   {"data": {"token": "<JWT>", "socket": "wss://<node>/api/servers/<uuid>/ws"}}
   ```
   JWT carries `server_uuid`, `permissions[]`, `user_uuid`; **expires in 10 minutes**.
2. **Connect** to `data.socket`. Wings enforces `Origin` = panel location (or configured allowed origins). Must **auth within 30 s** or connection is closed; max **30 authenticated sockets per server**; suspended server → close code `4409`.
3. **Auth event:** send `{"event":"auth","args":["<JWT>"]}` → wings replies `{"event":"auth success"}`, then immediately pushes `{"event":"status","args":["<state>"]}` (and `stats` if offline). Re-auth with a fresh token is allowed without reconnect.
4. **Server → client events:** `console output` (args: `[line]`), `status`, `stats` (args: JSON of memory/cpu/disk/network), `install started`/`install output`/`install completed` (permission-gated), `backup completed`, `backup restore completed`, `transfer logs`/`transfer status`, `daemon message`, `deleted`, `daemon error`, `jwt error`, `throttled`.
5. **Client → server events:** `auth`, `set state` (args: `start|stop|restart|kill` — power, permission-checked), `send command` (args: `[command]`, needs `control.console`, server must be running), `send logs` (replay last N lines, N = wings `WebsocketLogCount`), `send stats`.
6. **Keepalive / renewal:** wings polls JWT expiry every 30 s; emits `token expiring` ≤60 s before expiry and `token expired` after — client must re-fetch from panel and re-send `auth`. No app-level ping frames required. Inbound rate limit: 10 msgs / 200 ms burst (else `throttled` event, messages dropped); read limit 4 KB compressed / 32 KB parsed.

## 4. Rate limits & pagination

- Client API: **256 requests/min** per user UUID (falls back to IP for unauthenticated), period 1 min, overridable via `APP_API_CLIENT_RATELIMIT`. Exceed → HTTP 429. Application API identical (`256/min`).
- Pagination: Laravel-style — `?page=N` on list endpoints; response `meta.pagination: {total, count, per_page, current_page, total_pages, links:{previous,next}}`.

## 5. Sources

- Routes (all REST methods/paths): https://github.com/pterodactyl/panel/blob/1.0-develop/routes/api-client.php
- Power/command/upload bodies: https://github.com/pterodactyl/panel/blob/1.0-develop/app/Http/Controllers/Api/Client/Servers/{PowerController,CommandController,FileUploadController}.php
- WS token issuance (10-min JWT, response shape): https://github.com/pterodactyl/panel/blob/1.0-develop/app/Http/Controllers/Api/Client/Servers/WebsocketController.php
- WS endpoint limits/auth timeout: https://github.com/pterodactyl/wings/blob/develop/router/router_server_ws.go
- Event names + inbound handlers: https://github.com/pterodactyl/wings/blob/develop/router/websocket/{message.go,websocket.go,listeners.go} and https://github.com/pterodactyl/wings/blob/develop/server/events.go
- JWT claims/denylist: https://github.com/pterodactyl/wings/blob/develop/router/tokens/websocket.go
- Rate limits: https://github.com/pterodactyl/panel/blob/1.0-develop/app/Providers/RouteServiceProvider.php + https://github.com/pterodactyl/panel/blob/1.0-develop/config/http.php
- Auth/docs (Bearer, key types, pagination): https://docs.pterodactyl.io/v2/api (1.x: https://docs.pterodactyl.io/v1/api)
- Dead: `api.pterodactyl.panel/`, `pterodactyl.panel/documentation/api` (DNS NXDOMAIN, 2026-10-21)

## Corrections vs. our scaffold (`apps/daemon/src/api/pterodactyl.ts`)

- `writeFile` uses POST — ✅ already correct in scaffold.
- Power body key: current source uses **`signal`**, scaffold sends `action` — **fix in Increment 2**.
- Console WS token endpoint is **`/servers/{uuid}/websocket`**, not `/ws` — use when implementing `console-ws.ts`.
- `listServers` should pass `?page=N` pagination; response is `{data: [...], meta: {pagination: …}}`.
