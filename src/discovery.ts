// Network helpers for finding Shelly devices.

import { createSocket } from "node:dgram";
import { networkInterfaces } from "node:os";
import type { Service } from "bonjour-service";
import { type JsonObject, isObject } from "./json.js";

export const SCAN_CONCURRENCY = 128;
export const SCAN_TIMEOUT_MS = 2000;

const ipToInt = (ip: string): number =>
  ip.split(".").reduce((acc, octet) => ((acc << 8) | (parseInt(octet, 10) & 0xff)) >>> 0, 0);

const intToIp = (n: number): string => [n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff].join(".");

export const isIPv4 = (s: string): boolean => /^\d+\.\d+\.\d+\.\d+$/.test(s);

/** Host addresses on every non-internal IPv4 subnet, capped at /24 around our own address. */
export const scanTargets = (): string[] => {
  const hosts = new Set<string>();
  for (const addrs of Object.values(networkInterfaces())) {
    for (const a of addrs ?? []) {
      if (a.family !== "IPv4" || a.internal || a.address.startsWith("169.254.")) continue;
      const ip = ipToInt(a.address);
      let mask = ipToInt(a.netmask);
      if (mask < 0xffffff00) mask = 0xffffff00;
      const network = (ip & mask) >>> 0;
      const broadcast = (network | (~mask >>> 0)) >>> 0;
      for (let h = network + 1; h < broadcast; h++) {
        if (h !== ip) hosts.add(intToIp(h));
      }
    }
  }
  return [...hosts];
};

/** Run `fn` over `items` with at most `limit` calls in flight. */
export const runPool = async <T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> => {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
};

/** Homfy object id for a Shelly id or Gen1 hostname, e.g. "shellydimmer2-485519d9bf63". */
export const toObjectId = (shellyId: string): string => shellyId.toLowerCase().replace(/[^a-z0-9-]/g, "-");

/** IPv4 address a service was announced from. */
export const serviceHost = (service: Service): string | null => {
  if (service.referer?.family === "IPv4") return service.referer.address;
  return service.addresses?.find(isIPv4) ?? null;
};

/** The unauthenticated `/shelly` identification endpoint. Returns null for anything that isn't a Shelly. */
export const fetchShellyInfo = async (host: string, timeoutMs: number): Promise<JsonObject | null> => {
  try {
    const res = await fetch(`http://${host}/shelly`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const info = (await res.json()) as unknown;
    if (!isObject(info)) return null;
    // Gen2+ report id/mac/gen, Gen1 report type/mac
    if (typeof info.mac !== "string" || (typeof info.id !== "string" && typeof info.type !== "string")) return null;
    return info;
  } catch {
    return null;
  }
};

/** Our IPv4 address on the route to `host`, as the device would see it. */
export const localAddressFor = (host: string): Promise<string | null> =>
  new Promise((resolve) => {
    const socket = createSocket("udp4");
    socket.once("error", () => {
      socket.close();
      resolve(null);
    });
    // Connecting a UDP socket picks the route without sending anything
    socket.connect(9, host, () => {
      const address = socket.address().address;
      socket.close();
      resolve(isIPv4(address) ? address : null);
    });
  });
