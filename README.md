# nexus-realtime

The platform's live-update hub, with chat as its first tenant.
NestJS + Prisma (MySQL), served behind Traefik at `/api/realtime` and
`/api/chat`.

Part of [Nexus of Constructs](https://nexusofconstructs.de), a set of
independent services behind one sign-in. Infrastructure (Traefik, Keycloak,
MySQL, RabbitMQ, networks) comes from
[nexus-infra](https://github.com/JanikGeist/nexus-infra), the shared libraries
from [nexus-packages](https://github.com/JanikGeist/nexus-packages).

Two things live here, and the separation is the point:

- **`src/realtime/`** — a generic hub. Topics, subscriptions, presence, typing,
  replay, and one SSE stream per browser tab. It knows nothing about chat.
- **`src/chat/`** — rooms, messages, and read receipts, built as an ordinary
  consumer of that hub.

Any service can publish to a topic (`POST /internal/publish`) and any resource
type can claim one by registering a resolver. Chat is the proof that the shape
works, not the reason it exists.

## Why SSE rather than WebSockets

The platform has exactly one auth gate: Traefik `forwardAuth` → oauth2-proxy →
`X-Auth-Request-*` headers. SSE crosses that gate on every connect _and every
reconnect_. A WebSocket crosses it once, at the handshake, and is an opaque byte
stream afterwards.

That difference decides three things:

- **Role changes keep propagating.** oauth2-proxy re-issues the token every
  `COOKIE_REFRESH` (4m); a reconnecting stream picks the new roles up. A socket
  held open for six hours never would.
- **Revocation stays cheap.** An open stream re-checks its topics every 5
  minutes and drops the ones the viewer has lost, because a stream can outlive a
  revoked membership by hours.
- **`Last-Event-ID` is free.** The browser resends the cursor after a dropped
  connection and the gap is replayed. Over a WebSocket that is a hand-rolled
  sequence protocol.

Upstream traffic — a 20s heartbeat and the occasional view change — goes over
two ordinary POSTs. If a tenant ever needs high-frequency upstream (a shared
cursor, live drawing), add a WebSocket gateway beside the hub; the topic and
event contract does not care what carries it.

## Topics

A topic is `<resourceType>:<resourceId>` — `room:<uuid>`, `trip:<uuid>`.

The `resourceType` half decides who may subscribe. Each type registers a
`TopicResolver` with `TopicAuthorizer`; a type nobody has claimed is
unsubscribable by anyone, which is the safe default rather than an oversight.

## Membership

Chat has two authorities, by room kind:

| Kind     | Membership lives in                | Why                                                      |
| -------- | ---------------------------------- | -------------------------------------------------------- |
| `DM`     | this service                       | A fixed pair has no invites, no roles, nothing to revoke |
| `GROUP`  | nexus-sharing, `room`              | Members with `permGrant` can invite others               |
| `LINKED` | nexus-sharing, the source resource | The room's roster _is_ the trip's roster                 |

A `LINKED` room stores `sourceType`/`sourceId` and copies nothing. Removing
someone from the trip removes them from its chat, with no sync step and no
window in which the two disagree. The owning service calls
`POST /internal/rooms` when the resource is created; the call is a re-assertion
keyed on `(sourceType, sourceId)`, so calling it again (a trip rename) re-sets
title and owner and publishes `room.renamed`. `DELETE /internal/rooms` closes the
room when the resource is deleted and publishes `room.deleted`. There is
deliberately no add-member counterpart, and users can't rename a linked room.

Every member of a linked room may post, whatever their share's `permWrite` says.
`RoomMembershipService.access` and both roster paths must agree on that, since
the client enables the composer from the roster.

Display names come from whichever service already has them: nexus-sharing
carries `granteeUsername` on every share, so group and linked rooms need no
lookup. A DM's pair and a room's creator hold no share, so those are resolved
through nexus-user's `/internal/users/{id}` and cached for the process's
lifetime.

The local `RoomMember` table holds **no permissions**. Read cursors, mute
settings and join times only: state that can be rebuilt from nothing, and
therefore state that cannot drift from the roster.

## API

```
GET    /stream?topics=a,b      SSE. ready → subscribed → events. Honours Last-Event-ID.
POST   /subscribe              { connectionId, topics[] } → { subscribed[], denied[] }
POST   /unsubscribe            { connectionId, topics[] }
POST   /presence               { connectionId, topic, view } — heartbeat and typing
POST   /internal/publish       { topic, type, data? }   [service token]
POST   /internal/rooms         { sourceType, sourceId, title?, createdBy } [service token]
DELETE /internal/rooms         { sourceType, sourceId } → 204           [service token]

GET    /rooms                  your rooms, with unread, memberCount and up to 5 members
                               { items, nextCursor }; ?cursor=&limit= (default 50, max 200)
POST   /rooms                  open a group room
POST   /rooms/dm               { userId } — idempotent
GET    /rooms/:id  ·  PATCH /rooms/:id  ·  GET /rooms/:id/members
DELETE /rooms/:id/members/:userId
GET    /rooms/:id/messages     ?before=<seq>|?after=<seq>&limit=
POST   /rooms/:id/messages     { body, replyToId? }
PATCH  /rooms/:id/messages/:messageId   ·   DELETE the same
POST   /rooms/:id/read         { messageId }
```

Traefik strips `/api/realtime` and `/api/chat`, so both prefixes reach this
service and controllers mount at the root.

Events carry **ids and the actor, never rows** — subscribers re-fetch, which
keeps each reader's own shaping correct without serialising a different body per
subscriber. Presence and read receipts are the exceptions, because neither has a
row worth fetching.

## Limits

One user can't exhaust the hub (TKT-128):

- **10 streams per user.** An 11th closes that user's oldest stream; a tab that
  is still open reconnects by itself.
- **200 topics per stream.** A subscribe past that is a 400 Problem with
  `type` `https://nexusofconstructs.de/problems/topic-limit`.
- **1 MiB unsent per stream.** A client that stops reading has its stream
  destroyed and resumes with `Last-Event-ID` once it reads again.

## Scaling

Presence, subscriptions and the replay buffer are per-process, and this runs as
a single container. `EventBus` is an abstract class with one in-memory
implementation, bound in `RealtimeModule` — that binding is the line a
Redis-backed deployment changes, and the fan-out is the piece that has to cross
the process boundary first.

## Run locally

Start [nexus-infra](https://github.com/JanikGeist/nexus-infra) first (see its
README): it creates the Docker networks, MySQL with this service's database,
RabbitMQ and Keycloak. Then:

```bash
cp .env.example .env    # passwords from the nexus-infra .env
make -C ../nexus-infra keycloak-service-secret SERVICE=nexus-realtime   # → OIDC_CLIENT_SECRET in .env
docker compose build    # needs ~/.npm-token, see below
docker compose run --rm --no-deps nexus-realtime npx prisma migrate deploy   # the container doesn't migrate on start
docker compose up -d
curl http://nexus.localhost/api/realtime/health
```

The `@janikgeist/*` packages are installed from GitHub Packages, which needs a
token even for reading: a classic personal access token with only
`read:packages`, in `~/.npm-token` for the Docker build and in
`NODE_AUTH_TOKEN` for `npm ci`.

## Tests

```bash
npm ci
npm run lint:check && npm run typecheck && npm run format:check && npm test
```

The same checks run in CI on every pull request. These tests need no database or
broker.

```bash
npm run test:integration
```

The integration suites in `test/integration` need Docker: they start MySQL and
RabbitMQ (the production images) with
[`@janikgeist/nexus-testing`](https://github.com/JanikGeist/nexus-packages/tree/main/packages/testing)
and run the real app against them. nexus-sharing (membership, with its rules)
and nexus-user (usernames) are stand-ins. They check who may do what in a group
room, a DM and a trip's room on every route: an outsider, a member without the
right to invite, someone else's stream id, a browser on `/internal` and a
service publishing where it has no business are all refused and change nothing
(a new route without an entry in `ownership.int-spec.ts` fails). Open streams
carry a room's events to its members only, and a revoked share ends a live
subscription within seconds. They also check that the migrations apply as a
production service user and match `schema.prisma`, and the consumers (share
revocations, user cleanup) and chat notifications. CI runs them in their own
job.

`npm run start:dev` runs the service outside Docker, `npm run prisma:migrate:dev`
creates a migration.

## Configuration

Environment variables (see `.env.example`):

| Variable                            | Purpose                                                                              |
| ----------------------------------- | ------------------------------------------------------------------------------------ |
| `PORT`                              | HTTP port (default `3000`)                                                           |
| `DATABASE_URL`                      | MySQL connection string for the `nexus_realtime` schema                              |
| `OIDC_ISSUER`                       | Keycloak realm issuer the access tokens carry                                        |
| `OIDC_JWKS_URL`                     | Where the realm's signing keys are fetched (in-network)                              |
| `OIDC_CLIENT_SECRET`                | This service's Keycloak client secret, for its calls to nexus-sharing and nexus-user |
| `ALLOWED_CALLERS`                   | Services allowed to publish and to open rooms; empty denies all                      |
| `SHARING_URL`, `SHARING_TIMEOUT_MS` | nexus-sharing, the membership source for group and linked rooms                      |
| `USER_URL`, `USER_TIMEOUT_MS`       | nexus-user, for display names and avatars                                            |
| `AMQP_URL`                          | RabbitMQ connection as broker user `realtime`                                        |

## License

[Apache License 2.0](LICENSE), see also [NOTICE](NOTICE). Provided as is,
without support. Contributions are not accepted
([CONTRIBUTING.md](CONTRIBUTING.md)); security issues go through
[SECURITY.md](SECURITY.md).
