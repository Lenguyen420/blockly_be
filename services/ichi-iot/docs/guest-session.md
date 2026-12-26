# Ichi IoT Guest Session

## Identity and resource ownership

The existing Ichi REST and Socket.IO APIs validate scoped user JWTs through the configured issuer, audience and JWKS. Their authenticated subject becomes `ownerId`. Device operations already scope queries to that owner. Datastream, telemetry, command and Device Token operations verify the parent device, and Socket.IO verifies ownership before the snapshot and during delivery. MQTT authenticates each board using its Device Token and device-scoped ACL. Execution is confirmed through the existing command ACK protocol.

Guest Session adds the same authenticated owner context with a reserved `guest:<uuid>` namespace. Ichi alone creates this ID and signs an HS256 access JWT with a dedicated issuer, audience, token type and key. REST uses the signed credential and checks the current server-side session on the primary database. Legacy Bearer verification remains available for existing Ichi clients and excludes the reserved Guest ID namespace. The Compiler and Main API credentials cannot authenticate Ichi Guest routes.

## Local and production configuration

- Set `ICHI_GUEST_SIGNING_KEY` or `ICHI_GUEST_SIGNING_KEY_FILE` to a dedicated secret of at least 32 cryptographically random bytes encoded as base64url. Keep it stable across Ichi instances. Leave it unset for legacy-only operation.
- Set `ICHI_CORS_ORIGINS` to the exact Frontend origin, including its scheme and port. Use the same host spelling throughout local development, such as `http://127.0.0.1:3000`.
- Set the Frontend server variable `ICHI_IOT_BACKEND_URL` to the Ichi server origin. Next.js forwards `/api/ichi-iot/*` to `/api/v1/iot/*`. The browser remains on its Frontend origin. Frontend build and start must use the same setting. Use HTTPS for the upstream connection when it crosses an untrusted network.
- Use `NODE_ENV=production` and HTTPS at the browser-facing origin in production. Access and refresh cookies are host-only and use `HttpOnly`, `SameSite=Strict`, `Secure` and the `__Host-` prefix in production. Set `NODE_ENV=development` for a local HTTP service, including a local container whose image defaults to production. This omits `Secure` and the prefix. Cookie-authenticated writes require a configured exact `Origin` and the `X-Ichi-Guest: 1` request header. The Frontend also sends its current `X-Ichi-Guest-Owner` so a tab using a previous owner is rejected with 409 after a browser session switch. This header is compared to the verified cookie identity.
- `ICHI_GUEST_TRUST_PROXY_HOPS` defaults to 0. Set it only for a fixed network path with a trusted proxy that replaces inbound forwarding headers. At the public ingress, rate limit by source IP and scrub request cookies, authorization headers and payloads from logs. Use the existing Dynamic Security configuration to provision real Device Tokens.

The access token lasts five minutes by default. Refresh uses a rotating 32-byte random secret stored as a hash in MongoDB. The session has a fixed lifetime of 30 days by default. Revocation invalidates access and refresh cookies at the server. Active Guest sockets check the session before sending data or snapshots and during subscribed-device ownership checks. Guests can generate a 90-day, single-use recovery code. Redeeming it consumes the code, issues a new session for the same resource owner and invalidates the previous browser session. Recovery does not rotate the board's Device Token. Only hashes of refresh and recovery secrets are persisted.

## HTTP API

Paths are relative to `/api/v1/iot`. Browser calls use the same-origin Frontend path `/api/ichi-iot`. Guest responses use `Cache-Control: no-store`. Existing Device Token endpoints return provisioning material once.

| Method and path | Result |
| --- | --- |
| `POST /guest/session` | Resume an active session, refresh using its cookie, or create a new Guest ID and cookies when no refresh cookie is present. Returns `{data:{guestId,accessExpiresAt}}`. The expiry is Unix milliseconds. |
| `POST /guest/session/refresh` | Resume or rotate an existing session. Returns 401 when the session is missing, expired or revoked. |
| `DELETE /guest/session` | Revoke the current session and clear both cookies. Returns 204. |
| `POST /guest/recovery-code` | Replace any previous recovery code. Returns `{data:{code,expiresAt}}` once. |
| `POST /guest/recover` | Accepts `{code}` and returns the session metadata and new cookies. Invalid or used codes return 401. |
| `GET /devices/{id}/token` | Read provisioning status and broker readiness for an owned device. The response contains only `state` and `brokerReady`. |
| `GET /devices/pending-deletions` | List the current Guest's interrupted device deletions as `{deviceId,name}`. Repeat `DELETE /devices/{id}` to finish cleanup. |
| `GET /dashboards` | List the authenticated Guest's Dashboards. |
| `POST /dashboards` | Create a Dashboard with `id`, `name`, `deviceId`, `widgets` and `layouts`. Use UUIDs for Dashboard and widget IDs. |
| `GET /dashboards/{id}` | Read an owned Dashboard. |
| `PUT /dashboards/{id}` | Replace an owned Dashboard. Its body ID must match the path. |
| `DELETE /dashboards/{id}` | Delete an owned Dashboard. |
| `GET /project-links/{projectId}` | Read the current Guest's project link. Returns `{data:null}` when no usable link exists. |
| `PUT /project-links/{projectId}` | Save or replace `{deviceId,virtualPin,dashboardId}` for a project UUID. The Device, Datastream and Dashboard must belong to this Guest. |
| `DELETE /project-links/{projectId}` | Remove the current Guest's link and return 204. |
| `POST /project-links/{projectId}/quick-setup` | Provision a template and return the project link. Accepts `{name,template,source}` with `source` set to `{boardType}` or `{deviceId}`. Templates are `led`, `smart-home`, `weather`, `irrigation`, `robot`, `ichi-led-gpio25`, `ichi-dht20`, and `custom`. Custom also requires `custom` with the Datastream fields and `widget`. An existing usable link is returned unchanged. Retry the same endpoint to recover incomplete cleanup. |

Guest cookies also authorize existing device, Device Token, Datastream, status, state, telemetry and command operations. Foreign identifiers return 404. New Dashboard device bindings must belong to the same Guest. A saved Dashboard can still be edited after one of its devices or Datastreams is deleted. New or rebound widgets require an existing Datastream with a compatible data type and direction. The Frontend keeps existing widget layouts and marks unavailable or incompatible bindings in realtime. The Frontend reads history through authenticated REST and follows state, telemetry, presence and command results through Socket.IO. It sends the access cookie with the same-origin WebSocket upgrade, using the `/iot` namespace and the existing backend Engine.IO path `/api/v1/iot/socket.io`. The refresh endpoint renews access up to five seconds before expiry. A fresh room snapshot and REST history fill gaps after reconnect. An ingress serving that path should support WebSocket upgrades. Existing `handshake.auth.token` consumers use the legacy Bearer verifier.

## Rate and storage limits

Project links are stored by Guest and project UUID, with at most 1,000 links per Guest. A project clone or import has a new UUID. Linking a project does not add the link or any IoT credential to its workspace or export.

Defaults allow 20 new sessions per IP per hour, 240 authenticated REST requests per Guest per minute, 5 devices and 10 Dashboards per Guest. Device quota uses unique MongoDB slots, and Dashboard quota uses an atomic update against the Guest record. Deleted Guest devices release their slot after cleanup and their deletion records expire after one day. Each Dashboard request is limited to 32 KiB and 60 widgets. Datastream pins are limited to V0–V255 per device. The default telemetry budget is 10,000 measurement rows per Guest per UTC day across its devices. Existing command and telemetry retention, payload limits and MQTT limits also apply. HTTP request limits return 429 and device or Dashboard quotas return 409. Tests can run through `npm run test:guest` or `npm run test:all` in the Ichi service.

Session expiry and revocation close browser access. Previously provisioned devices retain MQTT access and quota-limited ingestion until explicitly revoked or deleted. The Guest owner and its devices and Dashboards remain available for recovery; the session lifecycle does not garbage-collect abandoned Guest owners. Keep Device Tokens and recovery codes out of project data, browser storage, URLs, logs and analytics.
