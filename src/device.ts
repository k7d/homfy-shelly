// Homfy object for one Shelly device, independent of the protocol.
//
// Properties, events and actions are defined from a DeviceModel. A later model
// (for example after the device reports new components) only adds names; names
// that disappear stay defined, without values, until the plugin restarts.

import type { ObjectHandle, PluginAPI, PropertyValue } from "homfy";
import type { DeviceModel, ResolvedProp } from "./model.js";

export interface FirmwareInfo {
  installed?: string | null;
  latest?: string | null;
  updateAvailable?: boolean | null;
}

/** How a device's own name is written and remembered. */
export interface DeviceNames {
  /** Write a new name to the device; throws when it can't. */
  write(name: string): Promise<void>;
  /** Remember the name for the next start. */
  save(name: string): void;
}

export class HomfyDevice {
  private readonly obj: ObjectHandle;
  private readonly defined = new Set<string>();
  private readonly definedEvents = new Set<string>();
  private readonly definedActions = new Set<string>();
  private readonly lastValues = new Map<string, PropertyValue>();
  private propsByName = new Map<string, ResolvedProp>();
  private propsByKey = new Map<string, ResolvedProp[]>();
  private actionsByName = new Map<string, () => Promise<void>>();
  private model: DeviceModel = { props: [], events: new Map(), actions: [] };

  constructor(
    private readonly plugin: PluginAPI,
    readonly id: string,
    private displayName: string,
    private readonly trackFirmware: boolean,
    private readonly names: DeviceNames,
  ) {
    this.obj = plugin.registerObject(id, { name: displayName });
    this.obj.onDisplayNameSet(async (name) => {
      await names.write(name);
      this.setDisplayName(name);
    });
    this.defineOnce("online", { type: "boolean", writable: false });
    if (trackFirmware) {
      this.defineOnce("firmware.installedVersion", { type: "string", writable: false });
      this.defineOnce("firmware.latestVersion", { type: "string", writable: false });
      this.defineOnce("firmware.updateAvailable", { type: "boolean", writable: false });
    }
  }

  get eventNames(): Map<string, string> {
    return this.model.events;
  }

  /** Define everything in `model` that isn't defined yet and route values, writes and actions through it. */
  apply(model: DeviceModel): void {
    this.model = model;
    this.propsByName = new Map(model.props.map((p) => [p.fullName, p]));
    this.propsByKey = new Map();
    for (const p of model.props) {
      const list = this.propsByKey.get(p.key) ?? [];
      list.push(p);
      this.propsByKey.set(p.key, list);
    }
    this.actionsByName = new Map(model.actions.map((a) => [a.fullName, a.run]));

    for (const p of model.props) {
      const { fullName, spec } = p;
      if (this.defined.has(fullName)) continue;
      this.defineOnce(fullName, {
        type: spec.type,
        writable: spec.writable ?? false,
        ...(spec.statistics ? { statistics: spec.statistics } : {}),
      });
      if (spec.writable) this.obj.onSet(fullName, (value) => this.write(fullName, value));
    }
    for (const name of model.events.values()) {
      if (this.definedEvents.has(name)) continue;
      this.definedEvents.add(name);
      this.obj.defineEvent(name);
    }
    for (const action of model.actions) {
      if (this.definedActions.has(action.fullName)) continue;
      this.definedActions.add(action.fullName);
      this.obj.defineAction(action.fullName, () => this.runAction(action.fullName));
    }
  }

  /** Update the properties that read from `key`. */
  update(key: string, status: unknown): void {
    for (const p of this.propsByKey.get(key) ?? []) {
      let value: PropertyValue | undefined;
      try {
        value = p.spec.read(status);
      } catch {
        value = null;
      }
      if (value !== undefined) this.setValue(p.fullName, value);
    }
  }

  updateAll(statusByKey: ReadonlyMap<string, unknown> | Record<string, unknown>): void {
    const entries = statusByKey instanceof Map ? statusByKey.entries() : Object.entries(statusByKey);
    for (const [key, status] of entries) this.update(key, status);
  }

  emit(key: string, localEvent: string): boolean {
    const name = this.model.events.get(`${key}|${localEvent}`);
    if (!name) return false;
    this.obj.emitEvent(name);
    return true;
  }

  /** Show and remember the name the device reports, for example after a rename in the Shelly app. */
  setDisplayName(name: string): void {
    if (name === this.displayName) return;
    this.displayName = name;
    this.obj.setDisplayName(name);
    this.names.save(name);
  }

  setOnline(online: boolean): void {
    this.setValue("online", online);
  }

  setFirmware(info: FirmwareInfo): void {
    if (!this.trackFirmware) return;
    if (info.installed !== undefined) this.setValue("firmware.installedVersion", info.installed);
    if (info.latest !== undefined) this.setValue("firmware.latestVersion", info.latest);
    if (info.updateAvailable !== undefined) this.setValue("firmware.updateAvailable", info.updateAvailable);
  }

  /** Clear every device value, for example when an always-on device disconnects. */
  resetValues(): void {
    for (const name of this.propsByName.keys()) this.setValue(name, null);
    this.setFirmware({ installed: null, latest: null, updateAvailable: null });
  }

  private defineOnce(name: string, def: Parameters<ObjectHandle["defineProperty"]>[1]): void {
    if (this.defined.has(name)) return;
    this.defined.add(name);
    this.obj.defineProperty(name, def);
  }

  private setValue(name: string, value: PropertyValue): void {
    if (!this.defined.has(name)) return;
    if (this.lastValues.has(name) && this.lastValues.get(name) === value) return;
    this.lastValues.set(name, value);
    this.obj.set(name, value);
  }

  private async write(name: string, value: PropertyValue): Promise<void> {
    const p = this.propsByName.get(name);
    if (!p?.spec.write) {
      this.plugin.log.warn(`${this.id}: ${name} can't be set right now`);
      return;
    }
    try {
      await p.spec.write(value);
      this.setValue(name, value);
      this.plugin.log.info(`${this.id} ${name} → ${String(value)}`);
    } catch (e) {
      this.plugin.log.error(`Failed to set ${this.id} ${name}: ${(e as Error).message}`);
    }
  }

  private async runAction(name: string): Promise<void> {
    const run = this.actionsByName.get(name);
    if (!run) throw new Error(`${this.id}: ${name} isn't available right now`);
    await run();
    this.plugin.log.info(`${this.id} ${name}()`);
  }
}
