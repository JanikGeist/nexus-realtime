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
import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import { ForwardedIdentityGuard } from "../authz/forwarded-identity.guard";
import { CurrentIdentity } from "../authz/identity.decorator";
import type { Identity } from "../authz/identity";
import { ConnectionRegistry, type Connection } from "./connection.registry";
import { ReplayBuffer } from "./replay.buffer";
import { RealtimeService } from "./realtime.service";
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

    const connection: Connection = {
      id: connectionId,
      userId: identity.userId,
      username: identity.username || identity.userId,
      subscriptions: new Map(),
      write: (id, event, data) => {
        if (closed) return false;
        // A frame with no id would reset the client's Last-Event-ID cursor to
        // empty, so unsequenced frames (presence, revoked) deliberately omit
        // the id line rather than send a zero.
        const idLine = id > 0 ? `id: ${id}\n` : "";
        res.write(
          `${idLine}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`,
        );
        return true;
      },
      close: () => teardown(),
    };

    const teardown = (): void => {
      if (closed) return;
      closed = true;
      clearInterval(keepalive);
      clearInterval(reauthorize);
      this.realtime.disconnect(connectionId);
      res.end();
    };

    const keepalive = setInterval(() => {
      res.write(": keepalive\n\n");
    }, KEEPALIVE_MS);

    const reauthorize = setInterval(() => {
      void this.realtime.reauthorize(connection).catch((err: unknown) => {
        this.logger.warn(`Reauthorization failed: ${String(err)}`);
      });
    }, REAUTHORIZE_MS);

    this.connections.add(connection);
    req.on("close", teardown);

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
    const header = req.headers["last-event-id"];
    const raw = typeof header === "string" ? header : "";
    const afterId = Number.parseInt(raw, 10);
    if (!Number.isFinite(afterId) || afterId <= 0) return;

    const missed = this.replay.since(afterId, topics);
    if (missed === null) {
      connection.write(0, "missed", { complete: false, topics });
      return;
    }

    for (const entry of missed) {
      connection.write(entry.id, entry.event.type, {
        topic: entry.topic,
        ...entry.event,
      });
    }
  }

  @Post("subscribe")
  async subscribe(
    @CurrentIdentity() identity: Identity,
    @Body() dto: SubscribeDto,
  ): Promise<{ subscribed: string[]; denied: string[] }> {
    const connection = this.requireConnection(dto.connectionId, identity);

    const subscribed: string[] = [];
    const denied: string[] = [];
    for (const topic of dto.topics) {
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
