import {
  ConnectionRegistry,
  type Connection,
} from "../../src/realtime/connection.registry";

function connection(id: string): Connection & { closed: boolean } {
  const c = {
    id,
    userId: "user-1",
    username: "user-1",
    subscriptions: new Map(),
    write: () => true,
    closed: false,
    close: () => {
      c.closed = true;
    },
    isClosed: () => c.closed,
  };
  return c;
}

describe("ConnectionRegistry", () => {
  it("closeAll ends every open stream", () => {
    const registry = new ConnectionRegistry();
    const a = connection("a");
    const b = connection("b");
    registry.add(a);
    registry.add(b);

    registry.closeAll();

    expect(a.closed).toBe(true);
    expect(b.closed).toBe(true);
  });

  it("refuses streams once shutdown has begun", () => {
    const registry = new ConnectionRegistry();
    registry.closeAll();

    expect(registry.add(connection("late"))).toBe(false);
    expect(registry.count()).toBe(0);
  });
});
