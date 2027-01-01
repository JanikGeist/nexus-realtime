import {
  Body,
  Controller,
  Get,
  GoneException,
  HttpCode,
  Logger,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common";
import { ProblemException, problemType } from "@nexusofconstructs/http";
import {
  CurrentIdentity,
  ForwardedIdentityGuard,
  type Identity,
} from "@nexusofconstructs/authz";
import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import { ConnectionRegistry, type Connection } from "./connection.registry";
import { ReplayBuffer } from "./replay.buffer";
import { MAX_TOPICS_PER_STREAM, RealtimeService } from "./realtime.service";
import { SubscribeDto } from "./dto/subscribe.dto";
import { toPresenceView, UpdatePresenceDto } from "./dto/presence.dto";

/** Comment frames that keep the connection, and any proxy on it, warm. */
const KEEPALIVE_MS = 20_000;

/**
 * How often an open stream re-checks that its subscriber still belongs on every
 * topic it holds. See RealtimeService.reauthorize for why this is a slow timer
 * and not part of the heartbeat.
 */
const REAUTHORIZE_MS = 300_000;

/** Told to the client so the heartbeat interval lives in one place: here. */
const HEARTBEAT_HINT_MS = 20_000;

/**
 * Open streams per user (TKT-128). One more closes that user's oldest: a tab
 * that is still open reconnects on its own, while a laptop waking from sleep
 * with stale streams can't lock its user out.
 */
const MAX_STREAMS_PER_USER = 10;

/**
 * Unsent bytes a stream may queue (TKT-128). A client that stops reading would
 * otherwise make Node buffer every frame for it; past this the stream is cut,
 * and the client resumes with Last-Event-ID once it reads again.
 */
const MAX_BUFFERED_BYTES = 1024 * 1024;

/**
 * The platform's live channel: one stream per browser tab, carrying every topic
 * that tab subscribed to.
 *
 * SSE rather than a WebSocket because a plain GET passes the existing Traefik +
 * oauth2-proxy cookie gate with no upgrade handling, and re-passes it on every
 * reconnect — which is what keeps role changes propagating and revocation
 * working without a second auth path. The reverse direction is the two POSTs
 * below, whose traffic is a heartbeat and the occasional view change.
 */
@Controller("")
@UseGuards(ForwardedIdentityGuard)
export class RealtimeController {
  private readonly logger = new Logger(RealtimeController.name);

  constructor(
    private readonly realtime: RealtimeService,
    private readonly connections: ConnectionRegistry,
    private readonly replay: ReplayBuffer,
  ) {}

  @Get("stream")
  async stream(
    @CurrentIdentity() identity: Identity,
    @Req() req: Request,
    @Res() res: Response,
    @Query("topics") topicsParam?: string,
  ): Promise<void> {
    res.setHeader("Content-Type", "text/event-stream");
    // no-transform also tells any compressing proxy to keep its hands off — a
    // buffered event stream is a broken one.
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();

    const connectionId = randomUUID();
    let closed = false;

    /** Writes unless the client has stopped reading; then cuts the stream. */
    const send = (frame: string): boolean => {
      if (closed) return false;
      if (res.writableLength > MAX_BUFFERED_BYTES) {
        this.logger.warn(
          `Closing a stream of ${identity.userId}: ${res.writableLength} bytes unread`,
        );
        // destroy, not end: end would wait to flush what the client won't read.
        teardown(true);
        return false;
      }
      res.write(frame);
      return true;
    };

    const connection: Connection = {
      id: connectionId,
      userId: identity.userId,
      username: identity.username || identity.userId,
      subscriptions: new Map(),
      // A frame with no id would reset the client's Last-Event-ID cursor to
      // empty, so unsequenced frames (presence, revoked) deliberately omit the
      // id line rather than send a zero.
      // "<" goes out as its JSON escape: clients parse the same value, and the
      // frame can't be read as markup whatever a topic or message contains.
      write: (id, event, data) =>
        send(
          `${id > 0 ? `id: ${id}\n` : ""}event: ${event}\ndata: ${JSON.stringify(data).replace(/</g, "\\u003c")}\n\n`,
        ),
      close: () => teardown(),
      isClosed: () => closed,
    };

    const teardown = (destroy = false): void => {
      if (closed) return;
      closed = true;
      clearInterval(keepalive);
      clearInterval(reauthorize);
      this.realtime.disconnect(connectionId);
      if (destroy) res.destroy();
      else res.end();
    };

    const keepalive = setInterval(() => {
      send(": keepalive\n\n");
    }, KEEPALIVE_MS);

    const reauthorize = setInterval(() => {
      void this.realtime.reauthorize(connection).catch((err: unknown) => {
        this.logger.warn(`Reauthorization failed: ${String(err)}`);
      });
    }, REAUTHORIZE_MS);

    if (!this.connections.add(connection)) {
      // Shutting down: end it now, the client reconnects to the next instance.
      teardown();
      return;
    }
    req.on("close", () => teardown());
    const streams = this.connections.forUser(identity.userId);
    for (const old of streams.slice(0, -MAX_STREAMS_PER_USER)) old.close();

    res.write(`retry: 3000\n\n`);
    // The client cannot subscribe or heartbeat until it knows its connection id,
    // so this frame is what makes every POST below addressable.
    connection.write(0, "ready", {
      connectionId,
      heartbeatMs: HEARTBEAT_HINT_MS,
      userId: identity.userId,
    });

    // Topics can ride along on the initial GET, so a reconnecting client is
    // subscribed again in one round trip rather than three.
    const requested = (topicsParam ?? "")
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean)
      .slice(0, 50);

    const subscribed: string[] = [];
    for (const topic of requested) {
      // Gone while an earlier topic was being checked: nothing left to attach.
      if (connection.isClosed()) return;
      if (await this.realtime.subscribe(connection, topic))
        subscribed.push(topic);
    }

    if (subscribed.length > 0) {
      connection.write(0, "subscribed", { topics: subscribed });
      this.replayMissed(req, connection, subscribed);
    }
  }

  /**
   * Fills the gap a reconnect left, or says it cannot.
   *
   * `missed` with `complete: false` is not a failure — it is the buffer being
   * honest that it no longer holds everything since the client's cursor, and the
   * client's cue to re-fetch from the tenant's own history instead of quietly
   * rendering a transcript with a hole in it.
   */
  private replayMissed(
    req: Request,
    connection: Connection,
    topics: string[],
  ): void {
    // A browser sends the header only when its own EventSource reconnects; a
    // client that has to open a new one (after a failed connection, which closes
    // the old for good) passes the cursor it kept as `lastEventId` instead.
    const header = req.headers["last-event-id"];
    const query = req.query["lastEventId"];
    const raw =
      typeof header === "string" && header !== ""
        ? header
        : typeof query === "string"
          ? query
          : "";
    const afterId = Number.parseInt(raw, 10);
    if (!Number.isFinite(afterId) || afterId <= 0) return;

    const missed = this.replay.since(afterId, topics);
    if (missed === null) {
      connection.write(0, "missed", { complete: false, topics });
      return;
    }

    for (const entry of missed) {
      // Topic last, as on live delivery (RealtimeService.subscribe).
      connection.write(entry.id, entry.event.type, {
        ...entry.event,
        topic: entry.topic,
      });
    }
  }

  @Post("subscribe")
  async subscribe(
    @CurrentIdentity() identity: Identity,
    @Body() dto: SubscribeDto,
  ): Promise<{ subscribed: string[]; denied: string[] }> {
    const connection = this.requireConnection(dto.connectionId, identity);
    const added = new Set(
      dto.topics.filter((t) => !connection.subscriptions.has(t)),
    );
    if (connection.subscriptions.size + added.size > MAX_TOPICS_PER_STREAM) {
      throw new ProblemException({
        status: 400,
        type: problemType("topic-limit"),
        title: "Too many topics",
        detail: `At most ${MAX_TOPICS_PER_STREAM} topics per stream; unsubscribe some first`,
      });
    }

    const subscribed: string[] = [];
    const denied: string[] = [];
    for (const topic of dto.topics) {
      // The stream ended while an earlier topic was checked: stop asking
      // nexus-sharing about topics that can no longer be attached.
      if (connection.isClosed()) {
        denied.push(topic);
        continue;
      }
      if (await this.realtime.subscribe(connection, topic))
        subscribed.push(topic);
      else denied.push(topic);
    }

    // A denied topic is reported rather than thrown: a client subscribing to
    // ten rooms should not lose nine of them because one was revoked.
    return { subscribed, denied };
  }

  @Post("unsubscribe")
  @HttpCode(204)
  unsubscribe(
    @CurrentIdentity() identity: Identity,
    @Body() dto: SubscribeDto,
  ): void {
    const connection = this.requireConnection(dto.connectionId, identity);
    for (const topic of dto.topics)
      this.realtime.unsubscribe(connection, topic);
  }

  /**
   * Heartbeat and view report for one open stream.
   *
   * Deliberately does not re-check membership: the connection id is an
   * unguessable value this process minted after an authorization check, and is
   * only usable by the identity that opened it — so the check would be a
   * membership round-trip per viewer per 20 seconds, to re-answer a question the
   * stream itself re-asks on its own timer.
   */
  @Post("presence")
  @HttpCode(204)
  presence(
    @CurrentIdentity() identity: Identity,
    @Body() dto: UpdatePresenceDto,
  ): void {
    this.requireConnection(dto.connectionId, identity);

    const result = this.realtime.touch(
      dto.topic,
      dto.connectionId,
      identity.userId,
      toPresenceView(dto.view),
    );

    if (result === "unknown") {
      // 410 rather than 404: this names a connection that is gone, and the
      // client's move is to reopen the stream, not to retry the beat.
      throw new GoneException("Unknown connection — reopen the event stream");
    }
  }

  /**
   * The connection, if this identity owns it.
   *
   * A 410 for someone else's connection id as well as an unknown one: both mean
   * "this id is not yours to use", and distinguishing them would confirm that a
   * given id exists.
   */
  private requireConnection(
    connectionId: string,
    identity: Identity,
  ): Connection {
    const connection = this.connections.get(connectionId);
    if (!connection || connection.userId !== identity.userId) {
      throw new GoneException("Unknown connection — reopen the event stream");
    }
    return connection;
  }
}
