# Changelog

All notable changes to this project are documented here. The format is based on
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project follows
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.7.3] - 2027-01-02

### Fixed

- A message that fails, for example because the database is briefly down, is tried again after a minute instead of at once. Before, an outage of a few seconds could use up all attempts, and the work was left undone (nexus-messaging 1.1.0)

## [1.7.2] - 2027-01-02

### Fixed

- A message that keeps failing is parked after 6 deliveries on RabbitMQ 4.3 and later too (nexus-messaging 1.0.2), instead of being redelivered forever

### Changed

- Updated NestJS to 11.2.16, class-validator to 0.15, Prettier and the test tools
- The integration tests run on MySQL 8.4.13.1 and RabbitMQ 4.4

## [1.7.1] - 2027-01-01

### Changed

- The shared libraries come from npmjs.com as `@nexusofconstructs/*` 1.0.1 (authz, http, messaging, config, testing) instead of `@janikgeist/nexus-*` on GitHub Packages: `npm ci` and the Docker build need no token, so `.npmrc`, the `npm_token` build secret and the Dependabot registry token are gone (TKT-138)
- The shared workflows are pinned to nexus-packages v1.0.1

### Fixed

- `<` in a stream frame is sent as its JSON escape; clients read the same value

## [1.7.0] - 2026-12-03

### Added

- A `notifications:<user>` topic carries a user's notification inbox events (only that user can subscribe), and nexus-notifications may publish into it

### Changed

- Chat endpoints on group and linked rooms keep nexus-sharing's "is a member" answer for 60 seconds instead of asking on every request; a refusal is never kept, and a revoked share or a roster change made in chat clears it at once
- The room list counts unread messages for all rooms in one query and loads every room's member count and facepile in one call to nexus-sharing, instead of one query and one call per room
- Marking a message read no longer loads the message body
- Deleting a user and listing rooms use indexes on the room creator and message sender instead of scanning the tables
- Container memory limit lowered from 256 to 192 MiB, with the V8 heap capped at 144 MiB (`NODE_OPTIONS`), and the connection pool set explicitly (`connection_limit=5`, `pool_timeout=10` in the `DATABASE_URL` of `.env.example`) so it no longer depends on the host's CPU count
- A client that has to open a new stream after a failed connection can resume with a `lastEventId` query parameter, since a new browser `EventSource` forgets its `Last-Event-ID`
- A resume cursor from before the last restart is answered with `missed` (re-fetch) instead of silence, because the replay buffer starts empty after a deploy and event ids now keep growing across restarts

### Fixed

- Subscribing to many topics on a stream that closes meanwhile stops at once and leaves no listener or presence behind

## [1.6.0] - 2026-12-02

### Changed

- Broker messages are handled once: a consumer's database changes and the record that it handled the message commit in one transaction, and at most two are handled at a time
- The outbox no longer stalls on a message the broker refuses (e.g. a command no service consumes): it is retried with a growing delay and parked after 5 attempts while later messages keep flowing; two instances never publish the same message
- Releases are built once in CI and deployed by image digest: the VPS no longer builds, the migration runs before the swap, and a failed smoke test rolls back to the previous release (also by hand with the Rollback workflow)

## [1.5.2] - 2026-12-01

### Fixed

- A stream that opens while the service is shutting down is ended right away, so a restart no longer waits for it until the container is killed

## [1.5.1] - 2026-12-01

### Security

- Updated body-parser, multer and @nestjs/platform-express to fix denial-of-service advisories

## [1.5.0] - 2026-10-18

### Added

- Published under the Apache License 2.0, with NOTICE, SECURITY.md, CONTRIBUTING.md, a README and this changelog
- At most 10 streams per user (an 11th closes the oldest) and 200 topics per stream; a stream with more than 1 MiB unsent is closed

### Changed

- **Breaking:** the chat room list is a `{ items, nextCursor }` page (default 50, at most 200)
- Calls to other services use Keycloak service-account tokens with one audience per target, instead of a shared HMAC secret; the room creator is named in the request body
- NestJS 11 on Express 5
- The container runs as a non-root user with tini, a healthcheck and no capabilities; migrations run once as a one-off container, not on start
- Joins `nexus-edge` and its own backend network instead of the flat `nexus-net`
- CI runs the shared workflows from nexus-packages, with a blocking dependency audit

### Fixed

- Open SSE streams end on shutdown
- A malformed room or message id is a 404
- Exceeding the topic limit is a 400 `topic-limit` problem

### Security

- Every user request is authenticated by verifying the Keycloak access token Traefik passes on (`X-Auth-Request-Access-Token`) against the realm's keys, instead of trusting the forwarded headers

## [1.4.1] - 2026-10-09

### Fixed

- Removed members lose rooms; internal publish limited per caller
- 'can invite' edits the member's share instead of re-granting it

## [1.4.0] - 2026-10-08

### Added

- Make a linked room usable as a trip's chat

### Fixed

- Register a group room's owner with nexus-sharing

## [1.3.0] - 2026-10-08

### Added

- RFC 9457 Problem Details for every error

### Changed

- Lint, format and tsconfig from the shared preset

## [1.2.0] - 2026-10-06

### Added

- Mcp-approvals topic for the live approval banner

## [1.1.0] - 2026-10-01

### Added

- Send chat notifications through the RabbitMQ outbox
- Drop revoked members from open streams immediately
- Clean up a deleted user's data on user.user.deleted

## [1.0.1] - 2026-09-29

### Changed

- Use @janikgeist/nexus-authz

## [1.0.0] - 2026-08-24

### Added

- Initial release
- Platform live-update hub, with chat as its first tenant

[Unreleased]: https://github.com/JanikGeist/nexus-realtime/compare/v1.7.3...HEAD
[1.7.3]: https://github.com/JanikGeist/nexus-realtime/compare/v1.7.2...v1.7.3
[1.7.2]: https://github.com/JanikGeist/nexus-realtime/compare/v1.7.1...v1.7.2
[1.7.1]: https://github.com/JanikGeist/nexus-realtime/compare/v1.7.0...v1.7.1
[1.7.0]: https://github.com/JanikGeist/nexus-realtime/compare/v1.6.0...v1.7.0
[1.6.0]: https://github.com/JanikGeist/nexus-realtime/compare/v1.5.2...v1.6.0
[1.5.2]: https://github.com/JanikGeist/nexus-realtime/compare/v1.5.1...v1.5.2
[1.5.1]: https://github.com/JanikGeist/nexus-realtime/compare/v1.5.0...v1.5.1
[1.5.0]: https://github.com/JanikGeist/nexus-realtime/compare/v1.4.1...v1.5.0
[1.4.1]: https://github.com/JanikGeist/nexus-realtime/compare/v1.4.0...v1.4.1
[1.4.0]: https://github.com/JanikGeist/nexus-realtime/compare/v1.3.0...v1.4.0
[1.3.0]: https://github.com/JanikGeist/nexus-realtime/compare/v1.2.0...v1.3.0
[1.2.0]: https://github.com/JanikGeist/nexus-realtime/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/JanikGeist/nexus-realtime/compare/v1.0.1...v1.1.0
[1.0.1]: https://github.com/JanikGeist/nexus-realtime/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/JanikGeist/nexus-realtime/releases/tag/v1.0.0
