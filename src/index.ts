// Shelly plugin for Homfy
// Supports Gen2 devices via auto-detected components.
//
// Configs are stored in ~/.homfy/config/shelly/<object-id>.json
// New devices are auto-discovered via mDNS and saved automatically.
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

import { Bonjour } from "bonjour-service";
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

const rpc = async (
  host: string,
  method: string,
  params: Record<string, unknown> = {},
): Promise<void> => {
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
    ws.send(
      JSON.stringify({ jsonrpc: "2.0", id: rpcId++, src: "homfy", method: "Shelly.GetStatus" }),
    );
    ws.send(
      JSON.stringify({ jsonrpc: "2.0", id: rpcId++, src: "homfy", method: "Shelly.GetDeviceInfo" }),
    );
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

const probeShelly = async (host: string): Promise<ProbeResult | null> => {
  try {
    const res = await fetch(`http://${host}/shelly`, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return null;
    const data = (await res.json()) as Record<string, any>;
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
  let discoveryInterval =
    typeof savedConfig?.discoveryInterval === "number" ? savedConfig.discoveryInterval : 60000;
  let trackFirmware =
    typeof savedConfig?.trackFirmware === "boolean" ? savedConfig.trackFirmware : false;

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

  const saveConfig = () => {
    const existing = plugin.config.load<Record<string, unknown>>(plugin.pluginId) ?? {};
    plugin.config.save(plugin.pluginId, { ...existing, discoveryInterval, trackFirmware });
  };

  const wsConnections: WsConnection[] = [];
  const registeredObjects = new Set<string>();

  // ── Register an object ──────────────────────────────────

  const setupObject = (id: string, deviceConfig: ShellyDeviceConfig, displayName: string) => {
    if (registeredObjects.has(id)) return;
    registeredObjects.add(id);

    const { host, components } = deviceConfig;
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
    const define = (
      comp: ShellyComponentConfig,
      key: string,
      def: Parameters<typeof obj.defineProperty>[1],
    ) => {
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
        define(comp, "energy", { type: "float", writable: false });
      }
      define(comp, "temperature", { type: "float", writable: false });

      obj.onSet(p(comp, "on"), async (value) => {
        try {
          await rpc(host, "Switch.Set", { id: comp.id, on: value });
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
          await rpc(host, "Cover.GoToPosition", { id: comp.id, pos: value });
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
          await rpc(host, "Light.Set", { id: comp.id, on: value });
          obj.set(p(comp, "on"), value as boolean);
          plugin.log.info(`${id} ${prefix(comp)} → ${value ? "ON" : "OFF"}`);
        } catch (e) {
          plugin.log.error(`Failed to set ${id} light: ${(e as Error).message}`);
        }
      });

      obj.onSet(p(comp, "brightness"), async (value) => {
        try {
          await rpc(host, "Light.Set", { id: comp.id, brightness: value });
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
      allPropertyNames.push(
        "firmware.installedVersion",
        "firmware.latestVersion",
        "firmware.updateAvailable",
      );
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

    const connect = () => {
      const ws = connectWs(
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
                if (data.aenergy && "total" in data.aenergy)
                  obj.set(p(comp, "energy"), data.aenergy.total);
              }
              if (data.temperature && "tC" in data.temperature)
                obj.set(p(comp, "temperature"), data.temperature.tC);
              break;
            }
            case "input": {
              if ("state" in data) obj.set(p(comp, "state"), data.state);
              break;
            }
            case "cover": {
              if ("state" in data) obj.set(p(comp, "state"), data.state);
              if ("current_pos" in data && data.current_pos !== null)
                obj.set(p(comp, "position"), data.current_pos);
              if (comp.metering) {
                if ("apower" in data) obj.set(p(comp, "power"), data.apower);
                if ("voltage" in data) obj.set(p(comp, "voltage"), data.voltage);
                if ("current" in data) obj.set(p(comp, "current"), data.current);
              }
              if (data.temperature && "tC" in data.temperature)
                obj.set(p(comp, "temperature"), data.temperature.tC);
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
          plugin.log.warn(`WS ${id} (${host}) disconnected, reconnecting in 5s`);
          resetProperties();
          setTimeout(connect, 5000);
        },
      );
      wsConnections.push(ws);
    };

    connect();

    const summary = [...byType.entries()].map(([t, cs]) => `${cs.length} ${t}`).join(", ");
    plugin.log.info(`Registered ${id} at ${host} [${summary}]`);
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

  // ── mDNS discovery ──────────────────────────────────────

  let discoveryTimer: ReturnType<typeof setInterval> | null = null;

  const runDiscovery = async () => {
    try {
      const bonjour = new Bonjour();
      const found = new Map<string, string>();

      const browser = bonjour.find({ type: "shelly" }, (service) => {
        const host = service.referer?.address ?? service.addresses?.[0];
        if (host) found.set(host, service.name);
      });

      setTimeout(async () => {
        browser.stop();
        bonjour.destroy();

        for (const [host] of found) {
          const info = await probeShelly(host);
          if (!info) continue;

          const id = info.id.toLowerCase().replace(/[^a-z0-9-]/g, "-");
          if (registeredObjects.has(id)) continue;

          const deviceConfig: ShellyDeviceConfig = {
            host,
            model: info.model,
            mac: info.mac,
            components: info.components,
          };

          plugin.config.save(id, deviceConfig);
          setupObject(id, deviceConfig, info.name);

          const summary = info.components.map((c) => c.type).join(", ");
          plugin.log.info(`Discovered: ${info.name} (${id}) at ${host} [${summary}]`);
        }
      }, 5000);
    } catch (e) {
      plugin.log.error(`Discovery failed: ${(e as Error).message}`);
    }
  };

  // ── Start ────────────────────────────────────────────────

  const knownCount = loadKnownObjects();
  plugin.log.info(`Shelly plugin started — ${knownCount} known object(s)`);
  runDiscovery();
  discoveryTimer = setInterval(runDiscovery, discoveryInterval);

  // Wire up config change handlers after discovery timer is created
  configObject.onSet("config.discoveryInterval", (value) => {
    discoveryInterval = value as number;
    saveConfig();
    configObject.set("config.discoveryInterval", value);
    if (discoveryTimer) clearInterval(discoveryTimer);
    discoveryTimer = setInterval(runDiscovery, discoveryInterval);
    plugin.log.info(`Discovery interval changed to ${discoveryInterval}ms`);
  });

  configObject.onSet("config.trackFirmware", (value) => {
    trackFirmware = value as boolean;
    saveConfig();
    configObject.set("config.trackFirmware", value);
    plugin.log.info(
      `Firmware tracking ${trackFirmware ? "enabled" : "disabled"} (takes effect on next reload)`,
    );
  });

  plugin.on("stop", async () => {
    for (const ws of wsConnections) ws.close();
    if (discoveryTimer) clearInterval(discoveryTimer);
    plugin.log.info("Shelly plugin stopped");
  });
}
