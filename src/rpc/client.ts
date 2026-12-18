// JSON-RPC over WebSocket for Gen2+ devices (ws://<host>/rpc).
//
// Authentication follows the Shelly digest scheme (SHA-256, user "admin"): a call
// rejected with code 401 carries the challenge, and the call is retried with an
// `auth` object computed from it. Later calls reuse the challenge.

import { createHash, randomBytes } from "node:crypto";
import { type JsonObject, isObject } from "../json.js";

const sha256 = (s: string): string => createHash("sha256").update(s).digest("hex");
const HA2 = sha256("dummy_method:dummy_uri");
const UNAUTHORIZED = 401;

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

interface Pending {
  resolve(value: unknown): void;
  reject(err: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

interface AuthState {
  realm: string;
  nonce: string;
  nc: number;
  ha1: string;
}

export interface RpcClientOptions {
  password?: string;
  /** Notifications pushed by the device: NotifyStatus, NotifyFullStatus, NotifyEvent */
  onNotify(method: string, params: JsonObject): void;
  /** Called once when an open connection closes, unless close() was called */
  onClose(): void;
}

export class RpcClient {
  private ws: WebSocket | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private auth: AuthState | null = null;
  private closedByUs = false;

  constructor(
    readonly host: string,
    private readonly options: RpcClientOptions,
  ) {}

  get connected(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  /** Open the connection. Rejects if it fails or doesn't open within `timeoutMs`. */
  connect(timeoutMs = 10_000): Promise<void> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://${this.host}/rpc`);
      this.ws = ws;
      let opened = false;
      const timer = setTimeout(() => {
        if (opened) return;
        reject(new Error(`Timed out connecting to ${this.host}`));
        ws.close();
      }, timeoutMs);

      ws.addEventListener("open", () => {
        opened = true;
        clearTimeout(timer);
        resolve();
      });
      ws.addEventListener("message", (event: MessageEvent) => this.onMessage(String(event.data)));
      ws.addEventListener("error", () => {
        if (opened) return;
        clearTimeout(timer);
        reject(new Error(`Can't connect to ${this.host}`));
      });
      ws.addEventListener("close", () => {
        clearTimeout(timer);
        this.failPending(new Error(`Connection to ${this.host} closed`));
        if (opened && !this.closedByUs) this.options.onClose();
      });
    });
  }

  close(): void {
    this.closedByUs = true;
    this.failPending(new Error("Connection closed"));
    this.ws?.close();
    this.ws = null;
  }

  async call(method: string, params?: JsonObject, timeoutMs = 10_000): Promise<unknown> {
    try {
      return await this.send(method, params, timeoutMs);
    } catch (e) {
      if (!(e instanceof RpcError) || e.code !== UNAUTHORIZED) throw e;
      this.updateAuth(e.message);
      return await this.send(method, params, timeoutMs);
    }
  }

  private send(method: string, params: JsonObject | undefined, timeoutMs: number): Promise<unknown> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error(`Not connected to ${this.host}`));
    const id = this.nextId++;
    const frame: JsonObject = { jsonrpc: "2.0", id, src: "homfy", method };
    if (params) frame.params = params;
    if (this.auth) frame.auth = this.authFrame(this.auth);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out on ${this.host}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify(frame));
    });
  }

  private onMessage(data: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    if (!isObject(msg)) return;

    if (typeof msg.id === "number" && this.pending.has(msg.id)) {
      const pending = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (isObject(msg.error)) {
        const code = typeof msg.error.code === "number" ? msg.error.code : 0;
        pending.reject(new RpcError(code, String(msg.error.message ?? "RPC error")));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    if (typeof msg.method === "string" && isObject(msg.params)) this.options.onNotify(msg.method, msg.params);
  }

  private updateAuth(challengeJson: string): void {
    if (!this.options.password) throw new RpcError(UNAUTHORIZED, `${this.host} requires a password`);
    let challenge: unknown;
    try {
      challenge = JSON.parse(challengeJson);
    } catch {
      throw new RpcError(UNAUTHORIZED, `${this.host} sent an unreadable auth challenge`);
    }
    if (!isObject(challenge) || (typeof challenge.nonce !== "number" && typeof challenge.nonce !== "string")) {
      throw new RpcError(UNAUTHORIZED, `${this.host} sent an unreadable auth challenge`);
    }
    if (challenge.algorithm !== undefined && challenge.algorithm !== "SHA-256") {
      throw new RpcError(UNAUTHORIZED, `${this.host} uses unsupported auth algorithm ${String(challenge.algorithm)}`);
    }
    const realm = String(challenge.realm ?? "");
    this.auth = {
      realm,
      nonce: String(challenge.nonce),
      nc: Number(challenge.nc ?? 1) || 1,
      ha1: sha256(`admin:${realm}:${this.options.password}`),
    };
  }

  private authFrame(auth: AuthState): JsonObject {
    const cnonce = randomBytes(16).toString("base64");
    const nc = auth.nc++;
    return {
      realm: auth.realm,
      username: "admin",
      nonce: Number.isNaN(Number(auth.nonce)) ? auth.nonce : Number(auth.nonce),
      cnonce,
      response: sha256(`${auth.ha1}:${auth.nonce}:${nc}:${cnonce}:auth:${HA2}`),
      algorithm: "SHA-256",
      nc,
    };
  }

  private failPending(err: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pending.clear();
  }
}
