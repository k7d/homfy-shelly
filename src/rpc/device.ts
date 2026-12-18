// Runtime for one Gen2+ (RPC) device.
//
// Always-on devices keep a WebSocket client connection and reconnect with backoff.
// Battery devices sleep, so a client connection only works right after they wake:
// they report through the plugin's outbound WebSocket server instead, and keep
// their last values while asleep.

import type { PluginAPI } from "homfy";
import { HomfyDevice } from "../device.js";
import { type JsonObject, asNumber, asString, field, isObject, mergeInto } from "../json.js";
import { firmwareDate, resolveModel } from "../model.js";
import { RpcClient } from "./client.js";
import {
  RPC_INPUT_EVENTS,
  type RpcComponentInfo,
  addStatusComponents,
  buildRpcComponents,
  describeComponents,
  fromLegacy,
  isLegacyComponents,
} from "./model.js";
import type { OutboundFrame } from "./server.js";

/** Device config file contents for Gen2+ devices. */
export interface RpcDeviceConfig {
  host: string;
  gen?: number;
  model?: string;
  mac?: string;
  components: RpcComponentInfo[];
  /** Seconds between wake-ups for battery devices, 0 for always-on devices */
  wakeupPeriod?: number;
  password?: string;
}

export interface RpcDeviceContext {
  plugin: PluginAPI;
  trackFirmware: boolean;
  /** Password for devices without their own */
  password?: string;
  /** Persist the device config */
  save(config: RpcDeviceConfig): void;
  /** Remember the device's name */
  saveName(name: string): void;
  /** URL of the outbound WebSocket server as seen from `host`, or null if it isn't running */
  outboundUrl(host: string): Promise<string | null>;
  /** Replace an outbound WebSocket that points to another server */
  claimSleepingDevices(): boolean;
}

const MIN_RECONNECT_MS = 5_000;
const MAX_RECONNECT_MS = 60_000;
const DYNAMIC_COMPONENTS_MIN_FIRMWARE = 20240213;

/** Accept configs written by earlier plugin versions. */
export const normalizeRpcConfig = (raw: JsonObject): RpcDeviceConfig => {
  let components: RpcComponentInfo[] = [];
  if (isLegacyComponents(raw.components)) components = fromLegacy(raw.components);
  else if (Array.isArray(raw.components)) components = raw.components.filter(isObject) as unknown as RpcComponentInfo[];
  else if (typeof raw.outputs === "number" || typeof raw.inputs === "number") {
    // Format from before components were stored
    const legacy = [];
    for (let i = 0; i < (Number(raw.outputs) || 0); i++)
      legacy.push({ type: "switch", id: i, name: null, metering: true });
    for (let i = 0; i < (Number(raw.inputs) || 0); i++) legacy.push({ type: "input", id: i, name: null });
    components = fromLegacy(legacy);
  }
  return {
    host: String(raw.host),
    gen: typeof raw.gen === "number" ? raw.gen : 2,
    model: typeof raw.model === "string" ? raw.model : undefined,
    mac: typeof raw.mac === "string" ? raw.mac : undefined,
    components,
    wakeupPeriod: typeof raw.wakeupPeriod === "number" ? raw.wakeupPeriod : 0,
    password: typeof raw.password === "string" ? raw.password : undefined,
  };
};

/** The name a Gen2+ device shows, from Shelly.GetDeviceInfo or /shelly. */
export const rpcDeviceName = (info: unknown): string | null =>
  asString(field(info, "name")) || asString(field(info, "app")) || asString(field(info, "id")) || null;

export class RpcDevice {
  private readonly homfy: HomfyDevice;
  private client: RpcClient | null = null;
  private connecting = false;
  private stopped = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private offlineTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectDelay = MIN_RECONNECT_MS;
  private status: Record<string, JsonObject> = {};
  private installedFirmware: string | null = null;
  private loggedFailure = false;
  private loggedForeignServer = false;

  constructor(
    readonly id: string,
    readonly config: RpcDeviceConfig,
    displayName: string,
    private readonly ctx: RpcDeviceContext,
  ) {
    this.homfy = new HomfyDevice(ctx.plugin, id, displayName, ctx.trackFirmware, {
      write: async (name) => {
        await this.call("Sys.SetConfig", { config: { device: { name } } });
      },
      save: ctx.saveName,
    });
  }

  get sleeping(): boolean {
    return (this.config.wakeupPeriod ?? 0) > 0;
  }

  get summary(): string {
    const counts = new Map<string, number>();
    for (const c of this.config.components) {
      const type = c.key.split(":")[0];
      counts.set(type, (counts.get(type) ?? 0) + 1);
    }
    const parts = [...counts].map(([t, n]) => `${n} ${t}`);
    if (this.sleeping) parts.push("battery");
    return parts.join(", ");
  }

  start(): void {
    this.applyModel();
    if (!this.sleeping) void this.connect();
  }

  /** The device was announced or found by a scan, so it's awake right now. */
  seen(): void {
    if (this.stopped || this.connecting || this.client?.connected) return;
    this.reconnectDelay = MIN_RECONNECT_MS;
    void this.connect();
  }

  setHost(host: string): void {
    if (host === this.config.host) return;
    this.config.host = host;
    this.dropClient();
    this.reconnectDelay = MIN_RECONNECT_MS;
    void this.connect();
  }

  /** A frame pushed to the outbound WebSocket server. */
  handleOutbound(frame: OutboundFrame): void {
    if (this.stopped) return;
    const remote = frame.remoteAddress;
    if (/^\d+\.\d+\.\d+\.\d+$/.test(remote) && !remote.startsWith("127.") && remote !== this.config.host) {
      this.ctx.plugin.log.info(`${this.id} moved from ${this.config.host} to ${frame.remoteAddress} (outbound)`);
      this.config.host = frame.remoteAddress;
      this.ctx.save(this.config);
    }
    this.onNotify(frame.method, frame.params);
  }

  close(): void {
    this.stopped = true;
    for (const timer of [this.reconnectTimer, this.refreshTimer, this.offlineTimer]) if (timer) clearTimeout(timer);
    this.dropClient();
  }

  // ── Connection ────────────────────────────────────────────

  private call = (method: string, params?: JsonObject): Promise<unknown> => {
    if (!this.client?.connected) {
      return Promise.reject(new Error(this.sleeping ? "device is asleep" : "device is offline"));
    }
    return this.client.call(method, params);
  };

  private async connect(): Promise<void> {
    if (this.stopped || this.connecting || this.client?.connected) return;
    this.connecting = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;

    const host = this.config.host;
    const client = new RpcClient(host, {
      password: this.config.password ?? this.ctx.password,
      onNotify: (method, params) => {
        if (this.client === client) this.onNotify(method, params);
      },
      onClose: () => this.onClientClosed(client),
    });

    try {
      await client.connect();
      if (this.stopped || host !== this.config.host) {
        client.close();
        return;
      }
      this.client = client;
      await this.initialize(client);
      this.reconnectDelay = MIN_RECONNECT_MS;
      if (this.loggedFailure) this.ctx.plugin.log.info(`${this.id} (${host}) connected`);
      this.loggedFailure = false;
      if (this.sleeping) {
        // Battery devices report through the outbound server; don't keep them awake
        this.dropClient();
      }
    } catch (e) {
      client.close();
      if (this.client === client) this.client = null;
      this.onConnectFailed((e as Error).message);
    } finally {
      this.connecting = false;
    }
  }

  private onConnectFailed(message: string): void {
    if (this.stopped) return;
    if (this.sleeping) {
      if (!this.loggedFailure) this.ctx.plugin.log.warn(`${this.id} (${this.config.host}): ${message}`);
      this.loggedFailure = true;
      return;
    }
    if (!this.loggedFailure) {
      this.ctx.plugin.log.warn(`${this.id} (${this.config.host}): ${message}, retrying in the background`);
      this.homfy.resetValues();
      this.homfy.setOnline(false);
    }
    this.loggedFailure = true;
    this.scheduleReconnect();
  }

  private onClientClosed(client: RpcClient): void {
    if (this.client !== client) return;
    this.client = null;
    if (this.stopped || this.sleeping) return;
    this.ctx.plugin.log.warn(`${this.id} (${this.config.host}) disconnected, reconnecting`);
    this.homfy.resetValues();
    this.homfy.setOnline(false);
    this.loggedFailure = true;
    this.reconnectDelay = MIN_RECONNECT_MS;
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, MAX_RECONNECT_MS);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
  }

  private dropClient(): void {
    const client = this.client;
    this.client = null;
    client?.close();
  }

  // ── Initialization ────────────────────────────────────────

  private async initialize(client: RpcClient): Promise<void> {
    const info = await client.call("Shelly.GetDeviceInfo");
    const mac = asString(field(info, "mac"));
    if (this.config.mac && mac && mac.toLowerCase() !== this.config.mac.toLowerCase()) {
      throw new Error(`found ${String(field(info, "id"))} instead`);
    }
    const name = rpcDeviceName(info);
    if (name) this.homfy.setDisplayName(name);
    const config = await client.call("Shelly.GetConfig");
    const status = await client.call("Shelly.GetStatus");
    if (!isObject(config) || !isObject(status)) throw new Error("unexpected status response");

    const wakeupPeriod = asNumber(field(status, "sys", "wakeup_period")) ?? 0;
    if (!wakeupPeriod && firmwareDate(field(info, "fw_id")) >= DYNAMIC_COMPONENTS_MIN_FIRMWARE) {
      await this.mergeDynamicComponents(client, config, status);
    }

    const components = describeComponents(config, status);
    const model = asString(field(info, "model")) ?? this.config.model;
    const changed =
      JSON.stringify(components) !== JSON.stringify(this.config.components) ||
      wakeupPeriod !== (this.config.wakeupPeriod ?? 0) ||
      model !== this.config.model ||
      (mac && mac !== this.config.mac);
    if (changed) {
      this.config.components = components;
      this.config.wakeupPeriod = wakeupPeriod;
      this.config.model = model ?? undefined;
      if (mac) this.config.mac = mac;
      this.ctx.save(this.config);
      this.applyModel();
    }

    this.installedFirmware = asString(field(info, "ver")) ?? null;
    this.status = {};
    for (const [key, value] of Object.entries(status)) if (isObject(value)) this.status[key] = value;
    this.homfy.updateAll(this.status);
    this.updateFirmware();
    this.markSeen();

    if (wakeupPeriod > 0) await this.setupOutbound(client, config);
  }

  private async mergeDynamicComponents(client: RpcClient, config: JsonObject, status: JsonObject): Promise<void> {
    const items: unknown[] = [];
    try {
      for (let page = 0; page < 20; page++) {
        const result = await client.call("Shelly.GetComponents", { dynamic_only: true, offset: items.length });
        const list = field(result, "components");
        if (!Array.isArray(list) || list.length === 0) break;
        items.push(...list);
        const total = asNumber(field(result, "total")) ?? 0;
        if (items.length >= total) break;
      }
    } catch {
      return; // Virtual components are optional
    }
    for (const item of items) {
      if (!isObject(item) || typeof item.key !== "string") continue;
      config[item.key] = { ...(isObject(item.config) ? item.config : {}), ...(isObject(item.attrs) ? item.attrs : {}) };
      if (isObject(item.status)) status[item.key] = item.status;
    }
  }

  private async setupOutbound(client: RpcClient, config: JsonObject): Promise<void> {
    const url = await this.ctx.outboundUrl(this.config.host);
    if (!url) return;
    const enabled = field(config, "ws", "enable") === true;
    const server = asString(field(config, "ws", "server")) ?? "";
    if (enabled && server === url) return;
    if (enabled && server && !this.ctx.claimSleepingDevices()) {
      if (!this.loggedForeignServer) {
        this.ctx.plugin.log.info(
          `${this.id} sends updates to ${server}. Set config.claimSleepingDevices to send them to Homfy instead.`,
        );
      }
      this.loggedForeignServer = true;
      return;
    }
    try {
      const result = await client.call("Ws.SetConfig", { config: { enable: true, server: url, ssl_ca: "*" } });
      this.ctx.plugin.log.info(`${this.id} now sends updates to ${url}`);
      if (field(result, "restart_required") === true) await client.call("Shelly.Reboot", { delay_ms: 3500 });
    } catch (e) {
      this.ctx.plugin.log.warn(`${this.id}: failed to set the outbound WebSocket: ${(e as Error).message}`);
    }
  }

  private applyModel(): void {
    this.homfy.apply(resolveModel(buildRpcComponents(this.config.components, this.call)));
  }

  // ── Updates ───────────────────────────────────────────────

  private onNotify(method: string, params: JsonObject): void {
    this.markSeen();
    if (method === "NotifyFullStatus") {
      this.learnFromFullStatus(params);
      this.status = {};
      for (const [key, value] of Object.entries(params)) if (isObject(value)) this.status[key] = value;
      this.homfy.updateAll(this.status);
      this.updateFirmware();
      return;
    }
    if (method === "NotifyStatus") {
      for (const [key, value] of Object.entries(params)) {
        if (!isObject(value)) continue;
        const current = this.status[key] ?? (this.status[key] = {});
        mergeInto(current, value);
        this.homfy.update(key, current);
        if (key === "sys") this.updateFirmware();
      }
      return;
    }
    if (method === "NotifyEvent") {
      const events = field(params, "events");
      if (!Array.isArray(events)) return;
      for (const evt of events) {
        const component = asString(field(evt, "component"));
        const event = asString(field(evt, "event"));
        if (!component || !event) continue;
        const name = RPC_INPUT_EVENTS[event];
        if (name) this.homfy.emit(component, name);
        if (event === "config_changed") this.scheduleRefresh();
      }
    }
  }

  /** Battery devices may push a full status before the plugin ever read their config. */
  private learnFromFullStatus(params: JsonObject): void {
    const wakeupPeriod = asNumber(field(params, "sys", "wakeup_period"));
    const components = addStatusComponents(this.config.components, params);
    const sleepChanged = typeof wakeupPeriod === "number" && wakeupPeriod !== (this.config.wakeupPeriod ?? 0);
    if (!components && !sleepChanged) return;
    if (components) this.config.components = components;
    if (sleepChanged) this.config.wakeupPeriod = wakeupPeriod;
    this.ctx.save(this.config);
    this.applyModel();
  }

  /** Re-read components after a config change, for example a renamed channel. */
  private scheduleRefresh(): void {
    if (this.sleeping || this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      const client = this.client;
      if (!client?.connected) return;
      this.initialize(client).catch((e: unknown) =>
        this.ctx.plugin.log.warn(`${this.id}: failed to refresh components: ${(e as Error).message}`),
      );
    }, 2000);
  }

  private markSeen(): void {
    this.homfy.setOnline(true);
    if (!this.sleeping) return;
    if (this.offlineTimer) clearTimeout(this.offlineTimer);
    const period = (this.config.wakeupPeriod ?? 0) * 1000;
    this.offlineTimer = setTimeout(() => this.homfy.setOnline(false), period * 2.5 + 60_000);
  }

  private updateFirmware(): void {
    const sys = this.status.sys;
    const stable = asString(field(sys, "available_updates", "stable", "version"));
    const checked = isObject(field(sys, "available_updates"));
    this.homfy.setFirmware({
      installed: this.installedFirmware,
      ...(checked ? { latest: stable ?? this.installedFirmware, updateAvailable: stable != null } : {}),
    });
  }
}
