/**
 * WsNoiseChannel post-connection error handling (#245, #1118).
 *
 * The channel is built over a real WebSocket pair: a real HTTP server and
 * WebSocketServer accept a real `ws` client, and the accepted socket is handed
 * to WsNoiseChannel exactly as WsNoiseTransport does. The socket then receives
 * a real `error` event, so the assertions exercise the channel's own handler
 * rather than listeners attached by the test.
 *
 * WsNoiseChannel is exported by the transport (src/utils/ws-noise-transport.ts),
 * so these tests can construct it directly over that socket.
 */
import { afterEach, describe, expect, it } from "bun:test";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, WebSocket } from "ws";
import { WsNoiseChannel } from "../src/utils/ws-noise-transport.js";

interface ChannelPair {
  channel: WsNoiseChannel;
  serverSocket: WebSocket;
  client: WebSocket;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

const CLOSE_TIMEOUT_MS = 1_000;

/** Run one close call and wait for its callback, but never longer than the
 *  bound: an upgraded socket can keep close's callback from ever firing. */
async function closeWithin(start: (done: () => void) => void): Promise<void> {
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, CLOSE_TIMEOUT_MS);
    timer.unref?.();
    start(finish);
  });
}

async function makeChannel(): Promise<ChannelPair> {
  const httpServer = createServer();
  const wss = new WebSocketServer({ server: httpServer });
  const accepted = new Promise<WebSocket>((resolve, reject) => {
    wss.once("connection", resolve);
    wss.once("error", reject);
    httpServer.once("error", reject);
  });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
  const { port } = httpServer.address() as AddressInfo;

  let client: WebSocket | undefined;
  let serverSocket: WebSocket | undefined;

  // Registered before the handshake so a failed connect cannot leave the
  // listener open.
  cleanups.push(async () => {
    for (const socket of wss.clients) socket.terminate();
    client?.terminate();
    serverSocket?.terminate();
    httpServer.closeAllConnections?.();
    await Promise.all([
      closeWithin((done) => wss.close(done)),
      closeWithin((done) => httpServer.close(done)),
    ]);
  });

  const opened = new WebSocket(`ws://127.0.0.1:${port}`);
  client = opened;
  await new Promise<void>((resolve, reject) => {
    opened.once("open", () => resolve());
    opened.once("error", reject);
  });
  serverSocket = await accepted;

  return {
    channel: new WsNoiseChannel(serverSocket, {} as never, {} as never, "peer-fp"),
    serverSocket,
    client: opened,
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} within ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

describe("WsNoiseChannel error handling", () => {
  it("does not throw on a socket error and reports the channel dead", async () => {
    const { channel, serverSocket } = await makeChannel();
    expect(channel.isAlive()).toBe(true);

    expect(() => serverSocket.emit("error", new Error("connection reset"))).not.toThrow();

    expect(channel.isAlive()).toBe(false);
  });

  it("closes the socket once with 1011 and emits close once", async () => {
    const { channel, serverSocket, client } = await makeChannel();
    let closeEvents = 0;
    channel.onClose(() => {
      closeEvents += 1;
    });

    const closeCalls: Array<number | undefined> = [];
    const originalClose = serverSocket.close;
    serverSocket.close = ((code?: number, reason?: string) => {
      closeCalls.push(code);
      return originalClose.call(serverSocket, code, reason);
    }) as typeof serverSocket.close;

    try {
      const serverClosed = new Promise<number>((resolve) => {
        serverSocket.once("close", (code) => resolve(code));
      });
      const clientClosed = new Promise<number>((resolve) => {
        client.once("close", (code) => resolve(code));
      });

      expect(() => {
        serverSocket.emit("error", new Error("connection reset"));
        serverSocket.emit("error", new Error("connection reset again"));
      }).not.toThrow();
      expect(channel.isAlive()).toBe(false);

      const serverCode = await withTimeout(serverClosed, 2_000, "server socket close");
      const clientCode = await withTimeout(clientClosed, 2_000, "client socket close");

      expect(closeCalls).toEqual([1011]);
      expect(clientCode).toBe(1011);
      expect(serverCode).toBe(1011);
      expect(closeEvents).toBe(1);
    } finally {
      serverSocket.close = originalClose;
    }
  });
});
