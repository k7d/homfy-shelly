// Shelly plugin for Homfy
// Supports Gen1 devices (HTTP + CoIoT) and Gen2, Gen3 and Gen4 devices (RPC over WebSocket).
//
// Configs are stored in <home>/config/<plugin id>/<object-id>.json.
// New devices are discovered and saved automatically:
//   mDNS      — always listening for _shelly._tcp and _http._tcp announcements,
//               re-querying every config.discoveryInterval ms. Recent Gen2
//               firmware on Wi-Fi often only announces at boot or on config
//               changes and ignores queries, so mDNS alone misses devices.
//   HTTP scan — probes http://<ip>/shelly on every local IPv4 subnet (capped
//               at /24). Runs on first load and on demand via the scanNetwork
//               action. Also updates hosts of known devices whose IP changed.
//   CoIoT     — Gen1 status pushes from unknown devices, when the CoIoT port is free.
//
// Updates:
//   Gen2+ always-on devices keep a WebSocket connection with push updates.
//   Gen2+ battery devices push updates to the plugin's outbound WebSocket server
//   (config.outboundPort). The plugin points a device at it when the device's
//   outbound WebSocket is unset, or always with config.claimSleepingDevices.
//   Gen1 devices push CoIoT multicast when the plugin holds UDP port 5683, and
//   are polled with unicast CoIoT requests otherwise.
//
// Every device object has an `online` property, and firmware.* properties when
// config.trackFirmware is on. Component properties are described in rpc/model.ts
// and block/model.ts.
//
// Devices with a password: put "password" (and for Gen1 "username") in the plugin
// config file to use for all devices, or in a device's config file.
//
// Plugin config is exposed as properties on the plugin object, named after the plugin
// id: shelly, or homfyShelly for installs from before Homfy dropped the prefix.
//   homfy get shelly.config                               — view all config
//   homfy set shelly.config.discoveryInterval 120000      — mDNS query interval
//   homfy set shelly.config.trackFirmware true            — firmware properties
//   homfy set shelly.config.claimSleepingDevices true     — take over battery devices
//   homfy run shelly.scanNetwork                          — scan local subnets for devices

import { Bonjour, type Browser, type Service } from "bonjour-service";
import type { PluginAPI } from "homfy";
import { type CoapMessage, CoapSocket } from "./block/coap.js";
import { type BlockDeviceConfig, BlockDevice, blockDeviceName, normalizeBlockConfig } from "./block/device.js";
import {
  SCAN_CONCURRENCY,
  SCAN_TIMEOUT_MS,
  fetchShellyInfo,
  localAddressFor,
  runPool,
  scanTargets,
  serviceHost,
  toObjectId,
} from "./discovery.js";
import { type JsonObject, asString, field, isObject } from "./json.js";
import { RpcDevice, type RpcDeviceConfig, normalizeRpcConfig, rpcDeviceName } from "./rpc/device.js";
import { OUTBOUND_PATH, type OutboundFrame, OutboundServer } from "./rpc/server.js";

type ManagedDevice = RpcDevice | BlockDevice;
type DiscoverySource = "mDNS" | "scan" | "CoIoT" | "outbound";
type DiscoveryOutcome = { id: string; result: "added" | "moved" | "known" };

interface Identity {
  id: string;
  name: string;
  gen: number;
  model: string;
  mac: string;
}

const DEFAULT_OUTBOUND_PORT = 7332;
const MODEL_FILE_SUFFIX = ".model";
const MODEL_KEYS = new Set([
  "components",
  "blocks",
  "channelNames",
  "mode",
  "wakeupPeriod",
  "sleepPeriod",
  "coiotPeriod",
]);
const LEGACY_KEYS = ["outputs", "outputNames", "inputs", "inputNames"];
const modelFile = (id: string) => `${id}${MODEL_FILE_SUFFIX}`;

export default function (plugin: PluginAPI) {
  // ── Config object ───────────────────────────────────────

  const savedConfig = plugin.config.load<JsonObject>(plugin.pluginId);
  let discoveryInterval = typeof savedConfig?.discoveryInterval === "number" ? savedConfig.discoveryInterval : 60000;
  let trackFirmware = typeof savedConfig?.trackFirmware === "boolean" ? savedConfig.trackFirmware : false;
  let claimSleepingDevices = savedConfig?.claimSleepingDevices === true;
  let outboundPort = typeof savedConfig?.outboundPort === "number" ? savedConfig.outboundPort : DEFAULT_OUTBOUND_PORT;
  const password = asString(savedConfig?.password) ?? undefined;
  const username = asString(savedConfig?.username) ?? undefined;

  const configObject = plugin.registerObject(plugin.pluginId, { name: plugin.pluginId });
  configObject.defineProperty("config.discoveryInterval", {
    type: "integer",
    writable: true,
    value: discoveryInterval,
  });
  configObject.defineProperty("config.trackFirmware", { type: "boolean", writable: true, value: trackFirmware });
  configObject.defineProperty("config.claimSleepingDevices", {
    type: "boolean",
    writable: true,
    value: claimSleepingDevices,
  });
  configObject.defineProperty("config.outboundPort", { type: "integer", writable: true, value: outboundPort });

  const updatePluginConfig = (patch: JsonObject) => {
    const existing = plugin.config.load<JsonObject>(plugin.pluginId) ?? {};
    plugin.config.save(plugin.pluginId, { ...existing, ...patch });
  };

  // The device file holds what a person may want to see or edit (host, model, password...).
  // Components learned from the device go to <id>.model.json, because Homfy lists every
  // key of the device file as a config property.
  const saveDeviceConfig = (id: string, deviceConfig: RpcDeviceConfig | BlockDeviceConfig) => {
    const main: JsonObject = { ...plugin.config.load<JsonObject>(id) };
    const deviceName = plugin.config.load<JsonObject>(modelFile(id))?.deviceName;
    const learned: JsonObject = deviceName === undefined ? {} : { deviceName };
    for (const [key, value] of Object.entries(deviceConfig)) {
      if (value === undefined) continue;
      if (MODEL_KEYS.has(key)) learned[key] = value;
      else main[key] = value;
    }
    // Keys moved to the model file, and formats from earlier plugin versions
    for (const key of [...MODEL_KEYS, ...LEGACY_KEYS]) delete main[key];
    plugin.config.save(id, main);
    plugin.config.save(modelFile(id), learned);
  };

  const loadDeviceConfig = (id: string): JsonObject | null => {
    const main = plugin.config.load<JsonObject>(id);
    if (!isObject(main)) return null;
    const learned = plugin.config.load<JsonObject>(modelFile(id));
    return { ...main, ...(isObject(learned) ? learned : {}) };
  };

  /**
   * Remember the name the device reports, used as the object's display name after a restart.
   * Not under `name`, which Homfy uses for the object name in every config file.
   */
  const saveDeviceName = (id: string, deviceName: string) => {
    const learned = plugin.config.load<JsonObject>(modelFile(id)) ?? {};
    if (learned.deviceName !== deviceName) plugin.config.save(modelFile(id), { ...learned, deviceName });
  };

  const devices = new Map<string, ManagedDevice>();
  let stopped = false;

  // ── Transports ──────────────────────────────────────────

  const coap = new CoapSocket(
    (msg) => onCoapMessage(msg),
    (msg) => plugin.log.warn(msg),
  );

  const outbound = new OutboundServer(outboundPort, (frame) => onOutboundFrame(frame));

  const outboundUrl = async (host: string): Promise<string | null> => {
    if (!outbound.listening) return null;
    const local = await localAddressFor(host);
    return local ? `ws://${local}:${outbound.port}${OUTBOUND_PATH}` : null;
  };

  const onCoapMessage = (msg: CoapMessage) => {
    for (const device of devices.values()) {
      if (device instanceof BlockDevice && device.matches(msg)) {
        device.handleCoap(msg);
        return;
      }
    }
    // A Gen1 device we don't know yet announced itself
    if (msg.periodic) void discoverHost(msg.ip, "CoIoT");
  };

  const onOutboundFrame = (frame: OutboundFrame) => {
    const device = devices.get(toObjectId(frame.src));
    if (device instanceof RpcDevice) {
      device.handleOutbound(frame);
      return;
    }
    if (!device) void discoverHost(frame.remoteAddress, "outbound");
  };

  // ── Devices ─────────────────────────────────────────────

  const createDevice = (id: string, raw: JsonObject, displayName: string): ManagedDevice | null => {
    if (devices.has(id) || typeof raw.host !== "string") return null;
    const gen = typeof raw.gen === "number" ? raw.gen : Array.isArray(raw.blocks) ? 1 : 2;
    const save = (config: RpcDeviceConfig | BlockDeviceConfig) => saveDeviceConfig(id, config);
    const saveName = (name: string) => saveDeviceName(id, name);
    const device =
      gen === 1
        ? new BlockDevice(id, normalizeBlockConfig(raw), displayName, {
            plugin,
            trackFirmware,
            username,
            password,
            coap,
            save,
            saveName,
          })
        : new RpcDevice(id, normalizeRpcConfig(raw), displayName, {
            plugin,
            trackFirmware,
            password,
            save,
            saveName,
            outboundUrl,
            claimSleepingDevices: () => claimSleepingDevices,
          });
    devices.set(id, device);
    return device;
  };

  const loadKnownObjects = (): ManagedDevice[] => {
    const loaded: ManagedDevice[] = [];
    for (const id of plugin.config.list()) {
      if (id === plugin.pluginId || id.includes(".")) continue;
      const raw = loadDeviceConfig(id);
      if (!raw) continue;
      const device = createDevice(id, raw, asString(raw.deviceName) || id);
      if (!device) continue;
      loaded.push(device);
      // Move components out of device files written by earlier plugin versions
      const main = plugin.config.load<JsonObject>(id) ?? {};
      if ([...MODEL_KEYS, ...LEGACY_KEYS].some((key) => key in main)) saveDeviceConfig(id, device.config);
    }
    return loaded;
  };

  // ── Add or update a discovered device ───────────────────

  // Hosts that answered as non-Shelly, skipped by mDNS until the next scan
  const unsupportedHosts = new Set<string>();
  const pendingHosts = new Map<string, Promise<DiscoveryOutcome | null>>();

  const identify = async (host: string, info: JsonObject): Promise<Identity | null> => {
    const gen = typeof info.gen === "number" ? info.gen : 1;
    const mac = String(info.mac);
    if (gen >= 2) {
      const id = asString(info.id);
      if (!id) return null;
      return { id, name: rpcDeviceName(info) ?? id, gen, model: asString(info.model) ?? "", mac };
    }
    // Gen1 /shelly has no id: use the hostname from /settings
    const headers: Record<string, string> = {};
    if (password)
      headers.Authorization = `Basic ${Buffer.from(`${username ?? "admin"}:${password}`).toString("base64")}`;
    const res = await fetch(`http://${host}/settings`, { headers, signal: AbortSignal.timeout(5000) });
    if (res.status === 401) {
      plugin.log.warn(`Gen1 Shelly at ${host} requires a password; add "password" to the plugin config`);
      return null;
    }
    if (!res.ok) return null;
    const settings = (await res.json()) as unknown;
    const hostname = asString(field(settings, "device", "hostname"));
    if (!hostname) return null;
    return {
      id: hostname,
      name: blockDeviceName(settings) ?? hostname,
      gen,
      model: asString(info.type) ?? "",
      mac,
    };
  };

  const addDiscoveredHost = async (
    host: string,
    source: DiscoverySource,
    known?: JsonObject,
  ): Promise<DiscoveryOutcome | null> => {
    const info = known ?? (await fetchShellyInfo(host, 3000));
    const identity = info ? await identify(host, info) : null;
    if (stopped) return null;
    if (!identity) {
      unsupportedHosts.add(host);
      return null;
    }
    unsupportedHosts.delete(host);

    const id = toObjectId(identity.id);
    saveDeviceName(id, identity.name);
    const existing = devices.get(id);
    if (existing) {
      if (existing.config.host === host) {
        existing.seen();
        return { id, result: "known" };
      }
      const oldHost = existing.config.host;
      existing.setHost(host);
      saveDeviceConfig(id, existing.config);
      plugin.log.info(`${id} moved from ${oldHost} to ${host} (${source})`);
      return { id, result: "moved" };
    }

    const raw: JsonObject =
      identity.gen === 1
        ? { host, gen: 1, model: identity.model, mac: identity.mac, blocks: [] }
        : { host, gen: identity.gen, model: identity.model, mac: identity.mac, components: [] };
    plugin.config.save(id, {
      ...plugin.config.load<JsonObject>(id),
      host,
      gen: identity.gen,
      model: identity.model,
      mac: identity.mac,
    });
    const device = createDevice(id, raw, identity.name);
    device?.start();
    plugin.log.info(
      `Discovered (${source}): ${identity.name} (${id}) at ${host} [Gen${identity.gen} ${identity.model}]`,
    );
    return { id, result: "added" };
  };

  /** Probe a host once at a time, sharing the result with concurrent callers. */
  const discoverHost = (host: string, source: DiscoverySource, info?: JsonObject) => {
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
    // _http._tcp is shared with every web server; Shellies use their id or hostname as the instance name
    if (service.type === "http" && !/^shelly/i.test(service.name)) return;

    const known = devices.get(toObjectId(service.name));
    if (known?.config.host === host) {
      known.seen();
      return;
    }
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
      `Scan finished in ${(durationMs / 1000).toFixed(1)}s: ${found.size} Shelly device(s), ` +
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

  const start = async () => {
    await coap.start().catch((e: unknown) => plugin.log.error(`CoIoT failed to start: ${(e as Error).message}`));
    await outbound.start().catch((e: unknown) => {
      plugin.log.warn(
        `Outbound WebSocket server can't listen on port ${outboundPort} (${(e as Error).message}); ` +
          "battery-powered Gen2+ devices will only update when found awake",
      );
    });
    if (stopped) return;

    const loaded = loadKnownObjects();
    for (const device of loaded) {
      device.start();
      plugin.log.info(`Registered ${device.id} at ${device.config.host} [${device.summary}]`);
    }
    plugin.log.info(`Shelly plugin started — ${loaded.length} known device(s)`);
    // Ask devices saved before their names were stored for their name; asleep ones retry on the next start
    for (const device of loaded) {
      if (!asString(loadDeviceConfig(device.id)?.deviceName)) void discoverHost(device.config.host, "scan");
    }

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
  };

  void start();

  configObject.onSet("config.discoveryInterval", (value) => {
    discoveryInterval = value as number;
    updatePluginConfig({ discoveryInterval });
    configObject.set("config.discoveryInterval", value);
    if (discoveryTimer) clearInterval(discoveryTimer);
    discoveryTimer = setInterval(refreshMdns, discoveryInterval);
    plugin.log.info(`Discovery interval changed to ${discoveryInterval}ms`);
  });

  configObject.onSet("config.trackFirmware", (value) => {
    trackFirmware = value as boolean;
    updatePluginConfig({ trackFirmware });
    configObject.set("config.trackFirmware", value);
    plugin.log.info(`Firmware tracking ${trackFirmware ? "enabled" : "disabled"} (takes effect on next reload)`);
  });

  configObject.onSet("config.claimSleepingDevices", (value) => {
    claimSleepingDevices = value === true;
    updatePluginConfig({ claimSleepingDevices });
    configObject.set("config.claimSleepingDevices", claimSleepingDevices);
    plugin.log.info(
      claimSleepingDevices
        ? "Battery devices will send updates to Homfy the next time they're reachable"
        : "Battery devices that send updates elsewhere are left alone",
    );
  });

  configObject.onSet("config.outboundPort", (value) => {
    outboundPort = value as number;
    updatePluginConfig({ outboundPort });
    configObject.set("config.outboundPort", value);
    plugin.log.info(`Outbound WebSocket port changed to ${outboundPort} (takes effect on next reload)`);
  });

  plugin.on("stop", async () => {
    stopped = true;
    if (discoveryTimer) clearInterval(discoveryTimer);
    stopMdns();
    for (const device of devices.values()) device.close();
    coap.close();
    outbound.close();
    plugin.log.info("Shelly plugin stopped");
  });
}
