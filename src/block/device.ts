// Runtime for one Gen1 (block) device.
//
// Description and control use HTTP (/shelly, /settings, /cit/d, /relay/0?turn=on...).
// Status arrives as CoIoT messages: multicast pushes when the plugin holds the CoIoT
// port, and answers to unicast "cit/s" polls otherwise. Button presses are detected
// from changes of the inputEventCnt counter.

import type { PluginAPI } from "homfy";
import { HomfyDevice } from "../device.js";
import { type JsonObject, asNumber, asString, field, isObject } from "../json.js";
import { firmwareDate, firmwareVersion, resolveModel } from "../model.js";
import type { CoapMessage, CoapSocket } from "./coap.js";
import {
  BLOCK_INPUT_EVENTS,
  type BlockInfo,
  blockStatus,
  buildBlockComponents,
  describeBlocks,
  describeChannelNames,
} from "./model.js";

/** Device config file contents for Gen1 devices. */
export interface BlockDeviceConfig {
  host: string;
  gen: 1;
  model?: string;
  mac?: string;
  blocks: BlockInfo[];
  channelNames?: Record<string, string>;
  /** Light mode of RGBW2 devices */
  mode?: string | null;
  /** Seconds between wake-ups for battery devices, 0 for always-on devices */
  sleepPeriod?: number;
  /** Seconds between CoIoT status messages */
  coiotPeriod?: number;
  username?: string;
  password?: string;
}

export interface BlockDeviceContext {
  plugin: PluginAPI;
  trackFirmware: boolean;
  username?: string;
  password?: string;
  coap: CoapSocket;
  save(config: BlockDeviceConfig): void;
  /** Remember the device's name */
  saveName(name: string): void;
}

const HTTP_CIT_D_MIN_FIRMWARE = 20210302;
const DEFAULT_COIOT_PERIOD = 15;
const MISSED_POLLS_OFFLINE = 3;
const MIN_RETRY_MS = 10_000;
const MAX_RETRY_MS = 120_000;

export const normalizeBlockConfig = (raw: JsonObject): BlockDeviceConfig => ({
  host: String(raw.host),
  gen: 1,
  model: typeof raw.model === "string" ? raw.model : undefined,
  mac: typeof raw.mac === "string" ? raw.mac : undefined,
  blocks: Array.isArray(raw.blocks) ? (raw.blocks.filter(isObject) as unknown as BlockInfo[]) : [],
  channelNames: isObject(raw.channelNames) ? (raw.channelNames as Record<string, string>) : {},
  mode: typeof raw.mode === "string" ? raw.mode : null,
  sleepPeriod: typeof raw.sleepPeriod === "number" ? raw.sleepPeriod : 0,
  coiotPeriod: typeof raw.coiotPeriod === "number" ? raw.coiotPeriod : DEFAULT_COIOT_PERIOD,
  username: typeof raw.username === "string" ? raw.username : undefined,
  password: typeof raw.password === "string" ? raw.password : undefined,
});

/** Seconds between wake-ups from Gen1 /settings, 0 for always-on devices. */
const sleepPeriodFromSettings = (settings: unknown): number => {
  const period = asNumber(field(settings, "sleep_mode", "period"));
  if (typeof period !== "number" || period <= 0) return 0;
  const unit = field(settings, "sleep_mode", "unit");
  return period * (unit === "h" ? 3600 : 60);
};

/** The name a Gen1 device shows, from /settings. */
export const blockDeviceName = (settings: unknown): string | null =>
  asString(field(settings, "name")) || asString(field(settings, "device", "hostname")) || null;

export class BlockDevice {
  private readonly homfy: HomfyDevice;
  private stopped = false;
  private initialized = false;
  private initializing: Promise<void> | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private offlineTimer: ReturnType<typeof setTimeout> | null = null;
  private retryDelay = MIN_RETRY_MS;
  private lastMessage = 0;
  private missedPolls = 0;
  private online = false;
  private loggedFailure = false;
  private readonly values = new Map<number, unknown>();
  private readonly eventCounts = new Map<string, number>();
  private cfgChanged: number | null = null;
  private citDWaiter: ((payload: JsonObject) => void) | null = null;

  constructor(
    readonly id: string,
    readonly config: BlockDeviceConfig,
    displayName: string,
    private readonly ctx: BlockDeviceContext,
  ) {
    this.homfy = new HomfyDevice(ctx.plugin, id, displayName, ctx.trackFirmware, {
      write: async (name) => {
        await this.http("settings", { name });
      },
      save: ctx.saveName,
    });
  }

  get sleeping(): boolean {
    return (this.config.sleepPeriod ?? 0) > 0;
  }

  get summary(): string {
    const counts = new Map<string, number>();
    for (const b of this.config.blocks) {
      const type = b.description.split("_")[0];
      if (type !== "device") counts.set(type, (counts.get(type) ?? 0) + 1);
    }
    const parts = [...counts].map(([t, n]) => `${n} ${t}`);
    parts.unshift("Gen1");
    if (this.sleeping) parts.push("battery");
    return parts.join(", ");
  }

  start(): void {
    this.applyModel();
    if (this.sleeping) {
      if (!this.ctx.coap.receivesPushes) {
        this.ctx.plugin.log.warn(
          `${this.id} sleeps and CoIoT pushes can't be received, so it updates only when found awake`,
        );
      }
      return;
    }
    void this.initialize();
    this.startPolling();
  }

  seen(): void {
    if (this.stopped) return;
    if (!this.initialized || !this.online) {
      this.retryDelay = MIN_RETRY_MS;
      void this.initialize();
    }
    if (this.sleeping) this.ctx.coap.request(this.config.host, "s");
  }

  setHost(host: string): void {
    if (host === this.config.host) return;
    this.config.host = host;
    this.retryDelay = MIN_RETRY_MS;
    void this.initialize();
  }

  /** Whether a CoIoT message belongs to this device. */
  matches(msg: CoapMessage): boolean {
    if (msg.mac && this.config.mac) return msg.mac === this.config.mac.toUpperCase();
    return msg.ip === this.config.host;
  }

  handleCoap(msg: CoapMessage): void {
    if (this.stopped) return;
    if (msg.ip !== this.config.host && msg.mac && this.config.mac) {
      this.ctx.plugin.log.info(`${this.id} moved from ${this.config.host} to ${msg.ip} (CoIoT)`);
      this.config.host = msg.ip;
      this.ctx.save(this.config);
    }
    if (Array.isArray(msg.payload.blk)) {
      this.citDWaiter?.(msg.payload);
      return;
    }
    const triples = msg.payload.G;
    if (!Array.isArray(triples)) return;

    this.lastMessage = Date.now();
    this.missedPolls = 0;
    this.markOnline();
    if (!this.initialized) void this.initialize();

    for (const triple of triples) {
      if (Array.isArray(triple) && typeof triple[1] === "number") this.values.set(triple[1], triple[2]);
    }
    for (const block of this.config.blocks) {
      const key = String(block.index);
      const status = blockStatus(block, this.values);
      this.homfy.update(key, status);
      this.detectEvent(key, status);
      if (block.description === "device") this.detectConfigChange(status);
    }
  }

  close(): void {
    this.stopped = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    for (const timer of [this.retryTimer, this.refreshTimer, this.offlineTimer]) if (timer) clearTimeout(timer);
  }

  // ── HTTP ──────────────────────────────────────────────────

  private http = async (path: string, params: Record<string, string | number> = {}): Promise<unknown> => {
    const query = new URLSearchParams(
      Object.entries(params).map(([k, v]): [string, string] => [k, String(v)]),
    ).toString();
    const headers: Record<string, string> = {};
    const password = this.config.password ?? this.ctx.password;
    if (password) {
      const username = this.config.username ?? this.ctx.username ?? "admin";
      headers.Authorization = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
    }
    const res = await fetch(`http://${this.config.host}/${path}${query ? `?${query}` : ""}`, {
      headers,
      signal: AbortSignal.timeout(5000),
    });
    if (res.status === 401) throw new Error(password ? "wrong password" : "requires a password");
    if (!res.ok) throw new Error(`HTTP ${res.status} for /${path}`);
    return (await res.json()) as unknown;
  };

  /** HTTP for writes: the device answers with its new state, so poll right after. */
  private control = async (path: string, params: Record<string, string | number>): Promise<unknown> => {
    const result = await this.http(path, params);
    setTimeout(() => this.ctx.coap.request(this.config.host, "s"), 300);
    return result;
  };

  // ── Initialization ────────────────────────────────────────

  private initialize(): Promise<void> {
    this.initializing ??= this.runInitialize().finally(() => {
      this.initializing = null;
    });
    return this.initializing;
  }

  private async runInitialize(): Promise<void> {
    if (this.stopped) return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    try {
      const shelly = await this.http("shelly");
      const mac = asString(field(shelly, "mac"));
      if (this.config.mac && mac && mac.toUpperCase() !== this.config.mac.toUpperCase()) {
        throw new Error(`found another device (${mac}) instead`);
      }
      const settings = await this.http("settings");
      const name = blockDeviceName(settings);
      if (name) this.homfy.setDisplayName(name);
      const fw = field(shelly, "fw");
      const blocks = describeBlocks(await this.fetchCitD(fw));
      if (blocks.length === 0) throw new Error("no CoIoT description (cit/d)");

      const next: Partial<BlockDeviceConfig> = {
        model: asString(field(shelly, "type")) ?? this.config.model,
        mac: mac ?? this.config.mac,
        blocks,
        channelNames: describeChannelNames(settings),
        mode: asString(field(settings, "mode")) ?? null,
        sleepPeriod: sleepPeriodFromSettings(settings),
        coiotPeriod: asNumber(field(settings, "coiot", "update_period")) || DEFAULT_COIOT_PERIOD,
      };
      const changed = (Object.keys(next) as (keyof BlockDeviceConfig)[]).some(
        (k) => JSON.stringify(next[k]) !== JSON.stringify(this.config[k]),
      );
      if (changed) {
        Object.assign(this.config, next);
        this.ctx.save(this.config);
        this.applyModel();
        if (!this.sleeping) this.startPolling();
      }
      this.initialized = true;
      this.retryDelay = MIN_RETRY_MS;
      if (this.loggedFailure) this.ctx.plugin.log.info(`${this.id} (${this.config.host}) connected`);
      this.loggedFailure = false;

      await this.updateFirmware(fw);
      this.ctx.coap.request(this.config.host, "s");
    } catch (e) {
      if (!this.loggedFailure) {
        this.ctx.plugin.log.warn(
          `${this.id} (${this.config.host}): ${(e as Error).message}, retrying in the background`,
        );
      }
      this.loggedFailure = true;
      if (!this.sleeping && !this.stopped) {
        const delay = this.retryDelay;
        this.retryDelay = Math.min(this.retryDelay * 2, MAX_RETRY_MS);
        this.retryTimer = setTimeout(() => void this.initialize(), delay);
      }
    }
  }

  /** cit/d over HTTP on newer firmware, otherwise over CoAP. */
  private async fetchCitD(fw: unknown): Promise<unknown> {
    if (firmwareDate(fw) >= HTTP_CIT_D_MIN_FIRMWARE) {
      try {
        return await this.http("cit/d");
      } catch {
        // Fall back to CoAP
      }
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      const payload = await new Promise<JsonObject | null>((resolve) => {
        const timer = setTimeout(() => {
          this.citDWaiter = null;
          resolve(null);
        }, 3000);
        this.citDWaiter = (p) => {
          clearTimeout(timer);
          this.citDWaiter = null;
          resolve(p);
        };
        this.ctx.coap.request(this.config.host, "d");
      });
      if (payload) return payload;
    }
    throw new Error("cit/d timed out");
  }

  private async updateFirmware(fw: unknown): Promise<void> {
    if (!this.ctx.trackFirmware) return;
    const installed = firmwareVersion(fw);
    try {
      const status = await this.http("status");
      const update = field(status, "update");
      const latest = firmwareVersion(field(update, "new_version")) ?? installed;
      this.homfy.setFirmware({ installed, latest, updateAvailable: field(update, "has_update") === true });
    } catch {
      this.homfy.setFirmware({ installed });
    }
  }

  private applyModel(): void {
    const components = buildBlockComponents(this.config.blocks, {
      model: this.config.model ?? "",
      mode: this.config.mode,
      channelNames: this.config.channelNames ?? {},
      http: this.control,
    });
    this.homfy.apply(resolveModel(components));
  }

  // ── Status ────────────────────────────────────────────────

  private startPolling(): void {
    if (this.pollTimer) clearInterval(this.pollTimer);
    const periodMs = (this.config.coiotPeriod || DEFAULT_COIOT_PERIOD) * 1000;
    this.pollTimer = setInterval(() => this.poll(periodMs), periodMs);
  }

  private poll(periodMs: number): void {
    if (this.stopped || !this.initialized) return;
    // Multicast pushes arrive every period; only poll when they stop
    if (this.ctx.coap.receivesPushes && Date.now() - this.lastMessage < periodMs * 2) return;
    if (Date.now() - this.lastMessage > periodMs) this.missedPolls++;
    if (this.missedPolls >= MISSED_POLLS_OFFLINE && this.online) {
      this.online = false;
      this.ctx.plugin.log.warn(`${this.id} (${this.config.host}) stopped responding`);
      this.homfy.resetValues();
      this.homfy.setOnline(false);
      this.initialized = false;
      this.retryDelay = MIN_RETRY_MS;
      void this.initialize();
      return;
    }
    this.ctx.coap.request(this.config.host, "s");
  }

  private markOnline(): void {
    if (!this.online) this.homfy.setOnline(true);
    this.online = true;
    if (!this.sleeping) return;
    if (this.offlineTimer) clearTimeout(this.offlineTimer);
    const period = (this.config.sleepPeriod ?? 0) * 1000;
    this.offlineTimer = setTimeout(
      () => {
        this.online = false;
        this.homfy.setOnline(false);
      },
      period * 2.5 + 60_000,
    );
  }

  private detectEvent(key: string, status: JsonObject): void {
    const count = asNumber(status.inputEventCnt);
    if (typeof count !== "number") return;
    const previous = this.eventCounts.get(key);
    this.eventCounts.set(key, count);
    if (previous === undefined || previous === count) return;
    const name = BLOCK_INPUT_EVENTS[String(status.inputEvent ?? "")];
    if (name) this.homfy.emit(key, name);
  }

  /** Re-read the description when the device reports a config change. */
  private detectConfigChange(status: JsonObject): void {
    const count = asNumber(status.cfgChanged);
    if (typeof count !== "number") return;
    const previous = this.cfgChanged;
    this.cfgChanged = count;
    if (previous === null || previous === count || this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.initialize();
    }, 2000);
  }
}
