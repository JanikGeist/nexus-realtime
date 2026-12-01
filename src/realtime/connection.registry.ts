import { Injectable } from "@nestjs/common";
import type { Topic } from "./events";

/** One open SSE response and everything it is listening to. */
export interface Connection {
  id: string;
  userId: string;
  username: string;
  /** Topic to its unsubscribe handle from the event bus. */
  subscriptions: Map<Topic, () => void>;
  /** Writes one frame. Returns false once the socket is gone. */
  write: (id: number, event: string, data: unknown) => boolean;
  /** Ends the response, so the client reconnects. */
  close: () => void;
  /** True once the response has ended, for whatever reason. */
  isClosed: () => boolean;
}

/**
 * Every open stream in this process, by connection id.
 *
 * Separate from PresenceRegistry on purpose: presence is per topic and is what
 * other people see, while a connection is per browser tab and spans every topic
 * that tab subscribed to. Conflating the two is what made the vacations version
 * able to serve only one trip.
 */
@Injectable()
export class ConnectionRegistry {
  private readonly connections = new Map<string, Connection>();
  private closing = false;

  /**
   * Registers a stream. Returns false once shutdown has begun: a request that
   * was still in the guards when closeAll() ran would otherwise register a
   * stream nobody ends, and the HTTP server would wait for it until SIGKILL.
   */
  add(connection: Connection): boolean {
    if (this.closing) return false;
    this.connections.set(connection.id, connection);
    return true;
  }

  get(connectionId: string): Connection | undefined {
    return this.connections.get(connectionId);
  }

  /** Unsubscribes everything this connection held and forgets it. */
  remove(connectionId: string): Topic[] {
    const connection = this.connections.get(connectionId);
    if (!connection) return [];

    const topics = [...connection.subscriptions.keys()];
    for (const unsubscribe of connection.subscriptions.values()) unsubscribe();
    connection.subscriptions.clear();
    this.connections.delete(connectionId);
    return topics;
  }

  /**
   * Ends every open stream. Runs on shutdown: an open SSE response would keep
   * the HTTP server from closing until Docker's SIGKILL, and the clients just
   * reconnect (with Last-Event-ID) to the next instance.
   */
  closeAll(): void {
    this.closing = true;
    for (const connection of [...this.connections.values()]) connection.close();
  }

  /** Every connection this user has open, across tabs, oldest first. */
  forUser(userId: string): Connection[] {
    return [...this.connections.values()].filter((c) => c.userId === userId);
  }

  count(): number {
    return this.connections.size;
  }
}
