// WebSocket server for Gen2+ battery devices.
//
// Battery devices sleep most of the time, so they can't be reached with a client
// connection. When their outbound WebSocket (Ws.SetConfig) points here, they connect
// on every wake-up and push NotifyFullStatus, NotifyStatus and NotifyEvent frames.
// Frames are routed by their `src`, which is the device id.

import { WebSocketServer } from "ws";
import { type JsonObject, isObject } from "../json.js";

export const OUTBOUND_PATH = "/shelly";

export interface OutboundFrame {
  /** Device id from the frame's `src`, e.g. "shellyplusht-80646fc9ef2c" */
  src: string;
  remoteAddress: string;
  method: string;
  params: JsonObject;
}

export class OutboundServer {
  private server: WebSocketServer | null = null;

  constructor(
    readonly port: number,
    private readonly onFrame: (frame: OutboundFrame) => void,
  ) {}

  get listening(): boolean {
    return this.server !== null;
  }

  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const server = new WebSocketServer({ port: this.port });
      server.once("listening", () => {
        this.server = server;
        resolve();
      });
      server.once("error", (err) => reject(err));
      server.on("connection", (socket, request) => {
        const remoteAddress = (request.socket.remoteAddress ?? "").replace(/^::ffff:/, "");
        socket.on("message", (data) => {
          let msg: unknown;
          try {
            msg = JSON.parse(data.toString());
          } catch {
            return;
          }
          if (!isObject(msg) || typeof msg.src !== "string") return;
          if (typeof msg.method === "string" && isObject(msg.params)) {
            this.onFrame({ src: msg.src, remoteAddress, method: msg.method, params: msg.params });
          }
        });
        socket.on("error", () => socket.terminate());
      });
    });
  }

  close(): void {
    if (!this.server) return;
    for (const client of this.server.clients) client.terminate();
    this.server.close();
    this.server = null;
  }
}
