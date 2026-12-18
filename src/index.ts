// Shelly plugin for Homfy
// Supports Gen2 devices via auto-detected components.
//
// Configs are stored in ~/.homfy/config/shelly/<object-id>.json
// New devices are discovered and saved automatically:
//   mDNS      — always listening for _shelly._tcp and _http._tcp announcements,
//               re-querying every config.discoveryInterval ms. Recent Gen2
//               firmware on Wi-Fi often only announces at boot or on config
//               changes and ignores queries, so mDNS alone misses devices.
//   HTTP scan — probes http://<ip>/shelly on every local IPv4 subnet (capped
//               at /24). Runs on first load and on demand via the scanNetwork
//               action. Also updates hosts of known devices whose IP changed.
// Uses WebSocket for real-time push updates.
//
// Components detected from Shelly.GetStatus:
//   switch  — on, power*, voltage*, current*, temperature, energy*  (* PM models only)
//   input   — state property + singlePush/doublePush/longPush events
//   cover   — state, position, power*, voltage*, current*, temperature
//   light   — on, brightness
//
// Object-level properties (all objects):
//   firmware.installedVersion, firmware.latestVersion, firmware.updateAvailable
//   (only when config.trackFirmware is true)
//
// Naming convention (same for all component types):
//   Single component:  <property>              e.g. on, power
//   Multiple:          <name>.<property>        e.g. output0.on, kitchen.power
//   Component names use camelCased Shelly config name when available,
//   otherwise fall back to output0/input0/cover0/light0.
//
// Plugin config is exposed as properties on an object named "shelly":
//   homfy get shelly.config              — view all config
//   homfy set shelly.config.discoveryInterval 120000  — update config
//   homfy set shelly.config.trackFirmware true        — enable firmware tracking
//   homfy run shelly.scanNetwork                      — scan local subnets for devices

import { networkInterfaces } from "node:os";
import { Bonjour, type Browser, type Service } from "bonjour-service";
import type { PluginAPI } from "homfy";
import { toCamelCase } from "homfy";

// ── Types ───────────────────────────────────────────────────

type ShellyComponentType = "switch" | "input" | "cover" | "light";

interface ShellyComponentConfig {
  type: ShellyComponentType;
  id: number;
  name: string | null;
  metering?: boolean; // switch and cover: whether power metering is available
}

interface ShellyDeviceConfig {
  host: string;
  model?: string;
  mac?: string;
  components: ShellyComponentConfig[];
}

interface ShellyInputEvent {
  component: string; // "input:0"
  id: number;
  event: string; // "single_push", "double_push", "long_push"
  ts: number;
}

// ── Legacy config migration ─────────────────────────────────

interface LegacyDeviceConfig {
  host: string;
  model?: string;
  mac?: string;
  outputs?: number;
  outputNames?: (string | null)[];
  inputs?: number;
  inputNames?: (string | null)[];
}

const migrateConfig = (raw: Record<string, any>): ShellyDeviceConfig => {
  if (raw.components) return raw as ShellyDeviceConfig;

  // Convert old outputs/inputs format to components array
  const legacy = raw as LegacyDeviceConfig;
  const components: ShellyComponentConfig[] = [];

  const outputs = legacy.outputs ?? 0;
  for (let i = 0; i < outputs; i++) {
    components.push({
      type: "switch",
      id: i,
      name: legacy.outputNames?.[i] ?? null,
      metering: true, // assume PM for old configs; re-probe will correct
    });
  }

  const inputs = legacy.inputs ?? 0;
  for (let i = 0; i < inputs; i++) {
    components.push({
      type: "input",
      id: i,
      name: legacy.inputNames?.[i] ?? null,
    });
  }

  return { host: legacy.host, model: legacy.model, mac: legacy.mac, components };
};

// ── HTTP API ────────────────────────────────────────────────

const rpc = async (host: string, method: string, params: Record<string, unknown> = {}): Promise<void> => {
  const res = await fetch(`http://${host}/rpc/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
};

// ── WebSocket connection ────────────────────────────────────

interface WsConnection {
  close(): void;
}

const COMPONENT_RE = /^(switch|input|cover|light):(\d+)$/;

const connectWs = (
  host: string,
  onComponentStatus: (type: string, id: number, data: Record<string, any>) => void,
  onSysStatus: (data: Record<string, any>) => void,
  onDeviceInfo: (data: Record<string, any>) => void,
  onInputEvent: (event: ShellyInputEvent) => void,
  onError: (err: Error) => void,
  onClose: () => void,
): WsConnection => {
  const ws = new WebSocket(`ws://${host}/rpc`);
  let rpcId = 1;
  let alive = true;

  const extractComponents = (obj: Record<string, any>) => {
    for (const [key, data] of Object.entries(obj)) {
      if (key === "sys" && data && typeof data === "object") {
        onSysStatus(data as Record<string, any>);
        continue;
      }
      const m = COMPONENT_RE.exec(key);
      if (m && data && typeof data === "object") {
        onComponentStatus(m[1], parseInt(m[2], 10), data as Record<string, any>);
      }
    }
  };

  ws.addEventListener("open", () => {
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: rpcId++, src: "homfy", method: "Shelly.GetStatus" }));
    ws.send(JSON.stringify({ jsonrpc: "2.0", id: rpcId++, src: "homfy", method: "Shelly.GetDeviceInfo" }));
  });

  ws.addEventListener("message", (event: MessageEvent) => {
    try {
      const msg = JSON.parse(String(event.data)) as Record<string, any>;

      if (msg.result) {
        // Distinguish GetDeviceInfo (has "ver") from GetStatus (has component keys)
        if ("ver" in msg.result) {
          onDeviceInfo(msg.result);
        } else {
          extractComponents(msg.result);
        }
      }
      if (msg.method === "NotifyStatus" && msg.params) extractComponents(msg.params);
      if (msg.method === "NotifyFullStatus" && msg.params) extractComponents(msg.params);
      if (msg.method === "NotifyEvent" && msg.params?.events) {
        for (const evt of msg.params.events as ShellyInputEvent[]) {
          if (evt.component?.startsWith("input:")) onInputEvent(evt);
        }
      }
    } catch (e) {
      onError(e as Error);
    }
  });

  ws.addEventListener("error", () => onError(new Error(`WebSocket error for ${host}`)));
  ws.addEventListener("close", () => {
    if (alive) onClose();
  });

  return {
    close() {
      alive = false;
      ws.close();
    },
  };
};

// ── Probe device via HTTP ───────────────────────────────────

interface ProbeResult {
  id: string;
  name: string;
  model: string;
  mac: string;
  gen: number;
  components: ShellyComponentConfig[];
}

/** Fetch the unauthenticated `/shelly` identification endpoint. Returns null for anything that isn't a Shelly. */
const fetchShellyInfo = async (host: string, timeoutMs: number): Promise<Record<string, any> | null> => {
  try {
    const res = await fetch(`http://${host}/shelly`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const data = (await res.json()) as unknown;
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    const info = data as Record<string, any>;
    // Gen2+ report id/mac/gen, Gen1 report type/mac
    if (typeof info.mac !== "string" || (typeof info.id !== "string" && typeof info.type !== "string")) return null;
    return info;
  } catch {
    return null;
  }
};

const probeShelly = async (host: string, info?: Record<string, any>): Promise<ProbeResult | null> => {
  try {
    const data = info ?? (await fetchShellyInfo(host, 3000));
    if (!data) return null;
    const gen = data.gen ?? 1;
    if (gen < 2) return null;

    // Detect components from Shelly.GetStatus
    let status: Record<string, any> = {};
    try {
      const statusRes = await fetch(`http://${host}/rpc/Shelly.GetStatus`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: 1 }),
        signal: AbortSignal.timeout(3000),
      });
      if (statusRes.ok) status = (await statusRes.json()) as Record<string, any>;
    } catch {
      /* empty status */
    }

    // Fetch config for component names
    let cfg: Record<string, any> = {};
    try {
      const configRes = await fetch(`http://${host}/rpc/Shelly.GetConfig`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: 1 }),
        signal: AbortSignal.timeout(3000),
      });
      if (configRes.ok) cfg = (await configRes.json()) as Record<string, any>;
    } catch {
      /* no config */
    }

    const components: ShellyComponentConfig[] = [];
    for (const key of Object.keys(status)) {
      const m = COMPONENT_RE.exec(key);
      if (!m) continue;

      const type = m[1] as ShellyComponentType;
      const id = parseInt(m[2], 10);
      const compStatus = status[key] as Record<string, any> | undefined;
      const compCfg = cfg[key] as Record<string, any> | undefined;

      const comp: ShellyComponentConfig = {
        type,
        id,
        name: compCfg?.name || null,
      };

      // Detect power metering for switch and cover
      if ((type === "switch" || type === "cover") && compStatus && "apower" in compStatus) {
        comp.metering = true;
      }

      components.push(comp);
    }

    return {
      id: data.id ?? data.hostname ?? `shelly-${host.replace(/\./g, "-")}`,
      name: data.name || data.app || data.id || host,
      model: data.model ?? "unknown",
      mac: data.mac ?? "",
      gen,
      components,
    };
  } catch {
    return null;
  }
};

// ── Subnet scan helpers ─────────────────────────────────────

const SCAN_CONCURRENCY = 128;
const SCAN_TIMEOUT_MS = 2000;

const ipToInt = (ip: string): number =>
  ip.split(".").reduce((acc, octet) => ((acc << 8) | (parseInt(octet, 10) & 0xff)) >>> 0, 0);

const intToIp = (n: number): string => [n >>> 24, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff].join(".");

/** Host addresses on every non-internal IPv4 subnet, capped at /24 around our own address. */
const scanTargets = (): string[] => {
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
const runPool = async <T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> => {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await fn(items[next++]);
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
};

const toObjectId = (shellyId: string): string => shellyId.toLowerCase().replace(/[^a-z0-9-]/g, "-");

/** IPv4 address a service was announced from. */
const serviceHost = (service: Service): string | null => {
  if (service.referer?.family === "IPv4") return service.referer.address;
  return service.addresses?.find((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a)) ?? null;
};

// ── Plugin ──────────────────────────────────────────────────

const INPUT_EVENT_NAMES = ["buttonDown", "buttonUp", "push", "doublePush", "longPush"] as const;
const SHELLY_EVENT_MAP: Record<string, string> = {
  btn_down: "buttonDown",
  btn_up: "buttonUp",
  single_push: "push",
  double_push: "doublePush",
  long_push: "longPush",
};

const DEFAULT_PREFIXES: Record<ShellyComponentType, string> = {
  switch: "output",
  input: "input",
  cover: "cover",
  light: "light",
};

export default function (plugin: PluginAPI) {
  // ── Config object ───────────────────────────────────────
  // Expose plugin config as properties on an object named after the plugin.
  // Persisted in ~/.homfy/config/shelly/shelly.json alongside hardware objects.

  const savedConfig = plugin.config.load<Record<string, unknown>>(plugin.pluginId);
  let discoveryInterval = typeof savedConfig?.discoveryInterval === "number" ? savedConfig.discoveryInterval : 60000;
  let trackFirmware = typeof savedConfig?.trackFirmware === "boolean" ? savedConfig.trackFirmware : false;

  const configObject = plugin.registerObject(plugin.pluginId, { name: plugin.pluginId });
  configObject.defineProperty("config.discoveryInterval", {
    type: "integer",
    writable: true,
    value: discoveryInterval,
  });
  configObject.defineProperty("config.trackFirmware", {
    type: "boolean",
    writable: true,
    value: trackFirmware,
  });

  const updatePluginConfig = (patch: Record<string, unknown>) => {
    const existing = plugin.config.load<Record<string, unknown>>(plugin.pluginId) ?? {};
    plugin.config.save(plugin.pluginId, { ...existing, ...patch });
  };
  const saveConfig = () => updatePluginConfig({ discoveryInterval, trackFirmware });

  // Merge into the stored file so keys written by Homfy (such as the object name) survive
  const saveDeviceConfig = (id: string, deviceConfig: ShellyDeviceConfig) => {
    const existing = plugin.config.load<Record<string, unknown>>(id) ?? {};
    plugin.config.save(id, { ...existing, ...deviceConfig });
  };

  interface Device {
    readonly config: ShellyDeviceConfig;
    /** Point the device at a new address and reconnect. */
    setHost(host: string): void;
    close(): void;
  }

  const devices = new Map<string, Device>();
  let stopped = false;

  // ── Register an object ──────────────────────────────────

  const setupObject = (id: string, deviceConfig: ShellyDeviceConfig, displayName: string) => {
    if (devices.has(id)) return;

    const { components } = deviceConfig;
    const obj = plugin.registerObject(id, { name: displayName });

    // Group components by type for single/multi naming
    const byType = new Map<string, ShellyComponentConfig[]>();
    for (const comp of components) {
      const list = byType.get(comp.type) ?? [];
      list.push(comp);
      byType.set(comp.type, list);
    }

    // Naming: single component of a type → flat, multiple → prefixed
    const prefix = (comp: ShellyComponentConfig): string => {
      return comp.name ? toCamelCase(comp.name) : `${DEFAULT_PREFIXES[comp.type]}${comp.id}`;
    };
    const p = (comp: ShellyComponentConfig, key: string): string => {
      const siblings = byType.get(comp.type)!;
      return siblings.length === 1 ? key : `${prefix(comp)}.${key}`;
    };

    // Track all property names for reset on disconnect
    const allPropertyNames: string[] = [];
    const define = (comp: ShellyComponentConfig, key: string, def: Parameters<typeof obj.defineProperty>[1]) => {
      const name = p(comp, key);
      obj.defineProperty(name, def);
      allPropertyNames.push(name);
    };

    // Build a lookup from "type:id" to component config for WS dispatch
    const compLookup = new Map<string, ShellyComponentConfig>();
    for (const comp of components) compLookup.set(`${comp.type}:${comp.id}`, comp);

    // ── Switch properties ─────────────────────────────────

    for (const comp of byType.get("switch") ?? []) {
      define(comp, "on", { type: "boolean", writable: true });
      if (comp.metering) {
        define(comp, "power", { type: "float", writable: false });
        define(comp, "voltage", { type: "float", writable: false });
        define(comp, "current", { type: "float", writable: false });
        define(comp, "energy", { type: "float", writable: false, statistics: "total" });
      }
      define(comp, "temperature", { type: "float", writable: false });

      obj.onSet(p(comp, "on"), async (value) => {
        try {
          await rpc(deviceConfig.host, "Switch.Set", { id: comp.id, on: value });
          obj.set(p(comp, "on"), value as boolean);
          plugin.log.info(`${id} ${prefix(comp)} → ${value ? "ON" : "OFF"}`);
        } catch (e) {
          plugin.log.error(`Failed to set ${id} switch: ${(e as Error).message}`);
        }
      });
    }

    // ── Input properties + events ─────────────────────────

    const inputs = byType.get("input") ?? [];
    for (const comp of inputs) {
      define(comp, "state", { type: "boolean", writable: false });

      for (const name of INPUT_EVENT_NAMES) {
        obj.defineEvent(p(comp, name));
      }
    }

    // ── Cover properties ──────────────────────────────────

    for (const comp of byType.get("cover") ?? []) {
      define(comp, "state", { type: "string", writable: false });
      define(comp, "position", { type: "integer", writable: true });
      if (comp.metering) {
        define(comp, "power", { type: "float", writable: false });
        define(comp, "voltage", { type: "float", writable: false });
        define(comp, "current", { type: "float", writable: false });
      }
      define(comp, "temperature", { type: "float", writable: false });

      obj.onSet(p(comp, "position"), async (value) => {
        try {
          await rpc(deviceConfig.host, "Cover.GoToPosition", { id: comp.id, pos: value });
          plugin.log.info(`${id} ${prefix(comp)} → position ${value}`);
        } catch (e) {
          plugin.log.error(`Failed to set ${id} cover position: ${(e as Error).message}`);
        }
      });
    }

    // ── Light properties ──────────────────────────────────

    for (const comp of byType.get("light") ?? []) {
      define(comp, "on", { type: "boolean", writable: true });
      define(comp, "brightness", { type: "integer", writable: true });

      obj.onSet(p(comp, "on"), async (value) => {
        try {
          await rpc(deviceConfig.host, "Light.Set", { id: comp.id, on: value });
          obj.set(p(comp, "on"), value as boolean);
          plugin.log.info(`${id} ${prefix(comp)} → ${value ? "ON" : "OFF"}`);
        } catch (e) {
          plugin.log.error(`Failed to set ${id} light: ${(e as Error).message}`);
        }
      });

      obj.onSet(p(comp, "brightness"), async (value) => {
        try {
          await rpc(deviceConfig.host, "Light.Set", { id: comp.id, brightness: value });
          obj.set(p(comp, "brightness"), value as number);
          plugin.log.info(`${id} ${prefix(comp)} → brightness ${value}`);
        } catch (e) {
          plugin.log.error(`Failed to set ${id} brightness: ${(e as Error).message}`);
        }
      });
    }

    // ── Firmware properties ──────────────────────────────────

    if (trackFirmware) {
      obj.defineProperty("firmware.installedVersion", { type: "string", writable: false });
      obj.defineProperty("firmware.latestVersion", { type: "string", writable: false });
      obj.defineProperty("firmware.updateAvailable", { type: "boolean", writable: false });
      allPropertyNames.push("firmware.installedVersion", "firmware.latestVersion", "firmware.updateAvailable");
    }

    // ── Availability ──────────────────────────────────────

    // Firmware state tracked across two RPC responses (GetDeviceInfo + GetStatus sys)
    let fwInstalled: string | null = null;
    let fwChecked = false;
    let fwStableVersion: string | null = null;

    const updateFirmwareProps = () => {
      if (!trackFirmware) return;
      obj.set("firmware.installedVersion", fwInstalled);
      if (fwChecked) {
        obj.set("firmware.latestVersion", fwStableVersion ?? fwInstalled);
        obj.set("firmware.updateAvailable", fwStableVersion !== null);
      }
    };

    const resetProperties = () => {
      for (const name of allPropertyNames) obj.set(name, null);
      fwInstalled = null;
      fwChecked = false;
      fwStableVersion = null;
    };

    // ── WebSocket ─────────────────────────────────────────

    let ws: WsConnection | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const connect = () => {
      reconnectTimer = null;
      if (stopped) return;
      const host = deviceConfig.host;
      ws = connectWs(
        host,
        (type, compId, data) => {
          const comp = compLookup.get(`${type}:${compId}`);
          if (!comp) return;

          switch (type) {
            case "switch": {
              if ("output" in data) obj.set(p(comp, "on"), data.output);
              if (comp.metering) {
                if ("apower" in data) obj.set(p(comp, "power"), data.apower);
                if ("voltage" in data) obj.set(p(comp, "voltage"), data.voltage);
                if ("current" in data) obj.set(p(comp, "current"), data.current);
                if (data.aenergy && "total" in data.aenergy) obj.set(p(comp, "energy"), data.aenergy.total);
              }
              if (data.temperature && "tC" in data.temperature) obj.set(p(comp, "temperature"), data.temperature.tC);
              break;
            }
            case "input": {
              if ("state" in data) obj.set(p(comp, "state"), data.state);
              break;
            }
            case "cover": {
              if ("state" in data) obj.set(p(comp, "state"), data.state);
              if ("current_pos" in data && data.current_pos !== null) obj.set(p(comp, "position"), data.current_pos);
              if (comp.metering) {
                if ("apower" in data) obj.set(p(comp, "power"), data.apower);
                if ("voltage" in data) obj.set(p(comp, "voltage"), data.voltage);
                if ("current" in data) obj.set(p(comp, "current"), data.current);
              }
              if (data.temperature && "tC" in data.temperature) obj.set(p(comp, "temperature"), data.temperature.tC);
              break;
            }
            case "light": {
              if ("output" in data) obj.set(p(comp, "on"), data.output);
              if ("brightness" in data) obj.set(p(comp, "brightness"), data.brightness);
              break;
            }
          }
        },
        (sysData) => {
          const stable = sysData.available_updates?.stable;
          fwChecked = true;
          fwStableVersion = stable?.version ?? null;
          updateFirmwareProps();
        },
        (info) => {
          if (info.ver) {
            fwInstalled = info.ver;
            updateFirmwareProps();
          }
        },
        (inputEvent) => {
          const comp = compLookup.get(`input:${inputEvent.id}`);
          if (!comp) return;
          const name = SHELLY_EVENT_MAP[inputEvent.event];
          if (name) obj.emitEvent(p(comp, name));
        },
        (err) => plugin.log.error(`WS ${id} (${host}): ${err.message}`),
        () => {
          ws = null;
          plugin.log.warn(`WS ${id} (${host}) disconnected, reconnecting in 5s`);
          resetProperties();
          reconnectTimer = setTimeout(connect, 5000);
        },
      );
    };

    const close = () => {
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = null;
      ws?.close();
      ws = null;
    };

    devices.set(id, {
      config: deviceConfig,
      setHost(host) {
        if (host === deviceConfig.host) return;
        close();
        deviceConfig.host = host;
        resetProperties();
        connect();
      },
      close,
    });

    connect();

    const summary = [...byType.entries()].map(([t, cs]) => `${cs.length} ${t}`).join(", ");
    plugin.log.info(`Registered ${id} at ${deviceConfig.host} [${summary}]`);
  };

  // ── Load known objects from disk ────────────────────────

  const loadKnownObjects = () => {
    const ids = plugin.config.list().filter((id) => id !== plugin.pluginId);
    for (const id of ids) {
      const raw = plugin.config.load<Record<string, any>>(id);
      if (!raw) continue;
      const deviceConfig = migrateConfig(raw);
      setupObject(id, deviceConfig, id);
    }
    return ids.length;
  };

  // ── Add or update a discovered device ───────────────────

  type DiscoverySource = "mDNS" | "scan";
  type DiscoveryOutcome = { id: string; result: "added" | "moved" | "known" };

  // Hosts that answered as Gen1 or non-Shelly, skipped by mDNS until the next scan
  const unsupportedHosts = new Set<string>();
  const pendingHosts = new Map<string, Promise<DiscoveryOutcome | null>>();

  const addDiscoveredHost = async (
    host: string,
    source: DiscoverySource,
    info?: Record<string, any>,
  ): Promise<DiscoveryOutcome | null> => {
    const probe = await probeShelly(host, info);
    if (stopped) return null;
    if (!probe) {
      unsupportedHosts.add(host);
      return null;
    }
    unsupportedHosts.delete(host);

    const id = toObjectId(probe.id);
    const existing = devices.get(id);
    if (existing) {
      if (existing.config.host === host) return { id, result: "known" };
      const oldHost = existing.config.host;
      existing.setHost(host);
      saveDeviceConfig(id, existing.config);
      plugin.log.info(`${id} moved from ${oldHost} to ${host} (${source})`);
      return { id, result: "moved" };
    }

    const deviceConfig: ShellyDeviceConfig = {
      host,
      model: probe.model,
      mac: probe.mac,
      components: probe.components,
    };
    saveDeviceConfig(id, deviceConfig);
    setupObject(id, deviceConfig, probe.name);

    const summary = probe.components.map((c) => c.type).join(", ");
    plugin.log.info(`Discovered (${source}): ${probe.name} (${id}) at ${host} [${summary}]`);
    return { id, result: "added" };
  };

  /** Probe a host once at a time, sharing the result with concurrent callers. */
  const discoverHost = (host: string, source: DiscoverySource, info?: Record<string, any>) => {
    const pending = pendingHosts.get(host);
    if (pending) return pending;
    const promise = addDiscoveredHost(host, source, info)
      .catch((e: unknown) => {
        plugin.log.error(`Failed to add Shelly at ${host}: ${(e as Error).message}`);
        return null;
      })
      .finally(() => pendingHosts.delete(host));
    pendingHosts.set(host, promise);
    return promise;
  };

  // ── mDNS discovery ──────────────────────────────────────
  // One long-lived socket catches announcements sent at any time. Browsers are
  // recreated every discoveryInterval, which re-sends the queries and lets
  // re-announcements from known services (for example after an IP change) fire again.

  let bonjour: Bonjour | null = null;
  let browsers: Browser[] = [];
  let discoveryTimer: ReturnType<typeof setInterval> | null = null;

  const onService = (service: Service) => {
    const host = serviceHost(service);
    if (!host || unsupportedHosts.has(host)) return;
    // _http._tcp is shared with every web server; Shellies use their id as the instance name
    if (service.type === "http" && !/^shelly/i.test(service.name)) return;
    if (service.txt?.gen === "1") return;

    const known = devices.get(toObjectId(service.name));
    if (known?.config.host === host) return;
    void discoverHost(host, "mDNS");
  };

  const refreshMdns = () => {
    const mdns = bonjour;
    if (!mdns || stopped) return;
    for (const browser of browsers) browser.stop();
    browsers = ["shelly", "http"].map((type) => {
      const browser = mdns.find({ type });
      browser.on("up", onService);
      browser.on("srv-update", onService);
      return browser;
    });
  };

  const startMdns = () => {
    try {
      bonjour = new Bonjour({}, (err: Error) => plugin.log.warn(`mDNS: ${err.message}`));
      refreshMdns();
    } catch (e) {
      bonjour = null;
      plugin.log.error(`mDNS discovery failed to start: ${(e as Error).message}`);
    }
  };

  const stopMdns = () => {
    for (const browser of browsers) browser.stop();
    browsers = [];
    bonjour?.destroy();
    bonjour = null;
  };

  // ── HTTP subnet scan ────────────────────────────────────

  interface ScanResult {
    scanned: number;
    found: number;
    added: string[];
    moved: string[];
    durationMs: number;
  }

  let scanInFlight: Promise<ScanResult> | null = null;

  const runScan = async (): Promise<ScanResult> => {
    const started = Date.now();
    const targets = scanTargets();
    plugin.log.info(`Scanning ${targets.length} address(es) for Shelly devices...`);

    const found = new Set<string>();
    const added: string[] = [];
    const moved: string[] = [];

    await runPool(targets, SCAN_CONCURRENCY, async (host) => {
      if (stopped) return;
      const info = await fetchShellyInfo(host, SCAN_TIMEOUT_MS);
      if (!info) {
        unsupportedHosts.delete(host);
        return;
      }
      const outcome = await discoverHost(host, "scan", info);
      if (!outcome) return;
      found.add(outcome.id);
      if (outcome.result === "added") added.push(outcome.id);
      if (outcome.result === "moved") moved.push(outcome.id);
    });

    const durationMs = Date.now() - started;
    plugin.log.info(
      `Scan finished in ${(durationMs / 1000).toFixed(1)}s: ${found.size} Gen2+ Shelly device(s), ` +
        `${added.length} new, ${moved.length} moved`,
    );
    return { scanned: targets.length, found: found.size, added, moved, durationMs };
  };

  const scanNetwork = (): Promise<ScanResult> => {
    scanInFlight ??= runScan().finally(() => {
      scanInFlight = null;
    });
    return scanInFlight;
  };

  configObject.defineAction("scanNetwork", () => scanNetwork());

  // ── Start ────────────────────────────────────────────────

  const knownCount = loadKnownObjects();
  plugin.log.info(`Shelly plugin started — ${knownCount} known object(s)`);
  startMdns();
  discoveryTimer = setInterval(refreshMdns, discoveryInterval);

  // Scan once on first load. Retry on the next start if nothing answered,
  // for example before the OS granted local network access.
  if (savedConfig?.initialScanDone !== true) {
    void scanNetwork().then(
      (result) => {
        if (result.found > 0 && !stopped) updatePluginConfig({ initialScanDone: true });
      },
      (e: unknown) => plugin.log.error(`Initial scan failed: ${(e as Error).message}`),
    );
  }

  // Wire up config change handlers after discovery timer is created
  configObject.onSet("config.discoveryInterval", (value) => {
    discoveryInterval = value as number;
    saveConfig();
    configObject.set("config.discoveryInterval", value);
    if (discoveryTimer) clearInterval(discoveryTimer);
    discoveryTimer = setInterval(refreshMdns, discoveryInterval);
    plugin.log.info(`Discovery interval changed to ${discoveryInterval}ms`);
  });

  configObject.onSet("config.trackFirmware", (value) => {
    trackFirmware = value as boolean;
    saveConfig();
    configObject.set("config.trackFirmware", value);
    plugin.log.info(`Firmware tracking ${trackFirmware ? "enabled" : "disabled"} (takes effect on next reload)`);
  });

  plugin.on("stop", async () => {
    stopped = true;
    if (discoveryTimer) clearInterval(discoveryTimer);
    stopMdns();
    for (const device of devices.values()) device.close();
    plugin.log.info("Shelly plugin stopped");
  });
}
