// CoIoT (CoAP over UDP) for Gen1 devices.
//
// Gen1 devices multicast status ("cit/s", code 30) to 224.0.1.187:5683 and answer
// unicast requests for "cit/s" (status) and "cit/d" (description). Receiving the
// multicast needs port 5683; if another program holds it, for example Home
// Assistant on the same machine, the socket binds a random port and devices
// are polled with unicast requests instead.

import { type Socket, createSocket } from "node:dgram";
import { networkInterfaces } from "node:os";
import { type JsonObject, isObject } from "../json.js";

export const COIOT_PORT = 5683;
const COIOT_GROUP = "224.0.1.187";
const OPTION_END = 0xff;
const OPTION_DEVICE_ID = 3332;
const CODE_PERIODIC = 30;
const CODE_CONTENT = 69;

export interface CoapMessage {
  ip: string;
  periodic: boolean;
  /** Device MAC from the CoIoT device id option, upper-case */
  mac: string | null;
  payload: JsonObject;
}

const readExtended = (value: number, data: Buffer, offset: number): [number, number] => {
  if (value < 13) return [value, offset];
  if (value === 13) return [data[offset] + 13, offset + 1];
  if (value === 14) return [data.readUInt16BE(offset) + 269, offset + 2];
  throw new Error("invalid option");
};

export const parseCoap = (data: Buffer, ip: string): CoapMessage | null => {
  if (data.length < 4) return null;
  const code = data[1];
  if (code !== CODE_PERIODIC && code !== CODE_CONTENT) return null;
  const tokenLength = data[0] & 0x0f;

  let offset = 4 + tokenLength;
  let option = 0;
  let mac: string | null = null;
  try {
    while (offset < data.length && data[offset] !== OPTION_END) {
      const header = data[offset++];
      let delta: number;
      let length: number;
      [delta, offset] = readExtended(header >> 4, data, offset);
      [length, offset] = readExtended(header & 0x0f, data, offset);
      option += delta;
      if (offset + length > data.length) return null;
      if (option === OPTION_DEVICE_ID) {
        // "SHDM-2#485519D9BF63#2"
        mac =
          data
            .toString("utf8", offset, offset + length)
            .split("#")[1]
            ?.toUpperCase() ?? null;
      }
      offset += length;
    }
  } catch {
    return null;
  }
  if (data[offset] !== OPTION_END) return null;

  let payload: unknown;
  try {
    payload = JSON.parse(data.toString("utf8", offset + 1));
  } catch {
    return null;
  }
  if (!isObject(payload)) return null;
  return { ip, periodic: code === CODE_PERIODIC, mac, payload };
};

export class CoapSocket {
  private socket: Socket | null = null;
  private multicast = false;

  constructor(
    private readonly onMessage: (msg: CoapMessage) => void,
    private readonly log: (msg: string) => void,
  ) {}

  /** True when multicast status pushes are received; otherwise devices must be polled. */
  get receivesPushes(): boolean {
    return this.multicast;
  }

  async start(): Promise<void> {
    try {
      this.socket = await this.bind(COIOT_PORT);
      this.multicast = this.joinGroup(this.socket);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      this.log(
        code === "EADDRINUSE"
          ? `CoIoT port ${COIOT_PORT} is in use by another program, polling Gen1 devices instead`
          : `Can't listen for CoIoT on port ${COIOT_PORT} (${(e as Error).message}), polling Gen1 devices instead`,
      );
      this.socket = await this.bind(0);
      this.multicast = false;
    }
  }

  /** Ask a device for its status ("s") or description ("d"). The answer arrives as a message. */
  request(ip: string, path: "s" | "d"): void {
    // Non-confirmable GET, message id 10, Uri-Path "cit" / path, payload marker
    const msg = Buffer.concat([
      Buffer.from([0x50, 0x01, 0x00, 0x0a, 0xb3]),
      Buffer.from("cit"),
      Buffer.from([0x01]),
      Buffer.from(path),
      Buffer.from([0xff, 0x00]),
    ]);
    this.socket?.send(msg, COIOT_PORT, ip);
  }

  close(): void {
    this.socket?.close();
    this.socket = null;
  }

  private bind(port: number): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const socket = createSocket({ type: "udp4", reuseAddr: true });
      const onError = (err: Error) => {
        socket.close();
        reject(err);
      };
      socket.once("error", onError);
      socket.bind(port, () => {
        socket.off("error", onError);
        socket.on("error", (err) => this.log(`CoIoT socket error: ${err.message}`));
        socket.on("message", (data, rinfo) => {
          const msg = parseCoap(data, rinfo.address);
          if (msg) this.onMessage(msg);
        });
        resolve(socket);
      });
    });
  }

  private joinGroup(socket: Socket): boolean {
    let joined = false;
    for (const addrs of Object.values(networkInterfaces())) {
      for (const a of addrs ?? []) {
        if (a.family !== "IPv4" || a.internal) continue;
        try {
          socket.addMembership(COIOT_GROUP, a.address);
          joined = true;
        } catch {
          // Interface without multicast
        }
      }
    }
    return joined;
  }
}
