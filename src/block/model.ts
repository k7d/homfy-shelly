// Gen1 (block) devices and the Homfy properties they expose.
//
// A Gen1 device describes itself with "cit/d": blocks (relay_0, light_0, input_1,
// emeter_0, sensor_0, device...) and the sensors in each block. Status ("cit/s")
// is a list of [channel, sensorId, value] triples. Based on the block entity
// descriptions of Home Assistant's Shelly integration.

import type { PropertyValue } from "homfy";
import {
  type JsonObject,
  asBoolean,
  asInteger,
  asNumber,
  asString,
  field,
  hexToRgb,
  isObject,
  rgbToHex,
} from "../json.js";
import { type ActionSpec, type ComponentSpec, type PropSpec, componentLabel } from "../model.js";

export interface BlockSensorInfo {
  /** Sensor id used in status triples */
  I: number;
  /** Description, e.g. "output", "power", "inputEventCnt" */
  D: string;
  /** Type: S (status), P (power), E (energy), T (temperature), EV/EVC (input events)... */
  T: string;
  /** Unit, e.g. "W", "Wmin", "C" */
  U?: string;
  /** Range, with an optional value meaning "unavailable", e.g. ["0/230", "-1"] */
  R?: unknown;
}

export interface BlockInfo {
  /** Block index from cit/d */
  index: number;
  /** e.g. "relay_0", "device" */
  description: string;
  sensors: BlockSensorInfo[];
}

export type BlockHttp = (path: string, params: Record<string, string | number>) => Promise<unknown>;

/** Gen1 input event code → Homfy event name */
export const BLOCK_INPUT_EVENTS: Record<string, string> = {
  S: "push",
  SS: "doublePush",
  SSS: "triplePush",
  L: "longPush",
  SL: "shortLongPush",
  LS: "longShortPush",
};

const BUTTON_MODELS = new Set(["SHBTN-1", "SHBTN-2"]);
const I3_MODEL = "SHIX3-1";
const RGBW2_MODEL = "SHRGBW2";

const TYPE_ORDER = ["relay", "roller", "light", "input", "emeter", "sensor", "adc", "valve", "device"];
const GROUPS: Record<string, [group: string, label: string]> = {
  relay: ["switch", "output"],
  roller: ["cover", "cover"],
  light: ["light", "light"],
  input: ["input", "input"],
  emeter: ["meter", "meter"],
  sensor: ["sensor", "sensor"],
  adc: ["adc", "adc"],
  valve: ["valve", "valve"],
  device: ["device", "device"],
};
const SETTINGS_LISTS: Record<string, string> = {
  relay: "relays",
  light: "lights",
  roller: "rollers",
  input: "inputs",
  emeter: "emeters",
};

export const blockType = (description: string): string => description.split("_")[0];
export const blockChannel = (description: string): string => description.split("_")[1] ?? "0";

// ── Describe blocks ─────────────────────────────────────────

/** Blocks and their sensors from a cit/d response. */
export const describeBlocks = (citD: unknown): BlockInfo[] => {
  const blk = field(citD, "blk");
  const sen = field(citD, "sen");
  if (!Array.isArray(blk) || !Array.isArray(sen)) return [];
  const blocks: BlockInfo[] = [];
  for (const b of blk) {
    if (!isObject(b) || typeof b.I !== "number" || typeof b.D !== "string") continue;
    const index = b.I;
    const sensors: BlockSensorInfo[] = [];
    for (const s of sen) {
      if (!isObject(s) || typeof s.I !== "number" || typeof s.D !== "string") continue;
      const inBlock = Array.isArray(s.L) ? s.L.includes(index) : s.L === index;
      if (!inBlock) continue;
      const sensor: BlockSensorInfo = { I: s.I, D: s.D, T: String(s.T ?? "") };
      if (typeof s.U === "string") sensor.U = s.U;
      if (s.R !== undefined) sensor.R = s.R;
      sensors.push(sensor);
    }
    blocks.push({ index, description: b.D, sensors });
  }
  return blocks;
};

/** Channel names from /settings, keyed by block description. */
export const describeChannelNames = (settings: unknown): Record<string, string> => {
  const names: Record<string, string> = {};
  for (const [type, list] of Object.entries(SETTINGS_LISTS)) {
    const channels = field(settings, list);
    if (!Array.isArray(channels)) continue;
    channels.forEach((channel, i) => {
      const name = field(channel, "name");
      if (typeof name === "string" && name.trim()) names[`${type}_${i}`] = name;
    });
  }
  return names;
};

/** Sensor for each description in a block, preferring Celsius when a temperature is reported twice. */
const sensorsByDescription = (block: BlockInfo): Map<string, BlockSensorInfo> => {
  const map = new Map<string, BlockSensorInfo>();
  for (const s of block.sensors) {
    const existing = map.get(s.D);
    if (!existing || (s.T === "T" && s.U === "C")) map.set(s.D, s);
  }
  return map;
};

const unavailableValue = (sensor: BlockSensorInfo): string | null =>
  Array.isArray(sensor.R) && typeof sensor.R[1] === "string" && sensor.R[1] !== "" ? sensor.R[1] : null;

/** Block status ({ description: value }) from sensor values keyed by sensor id. */
export const blockStatus = (block: BlockInfo, values: ReadonlyMap<number, unknown>): JsonObject => {
  const status: JsonObject = {};
  for (const [description, sensor] of sensorsByDescription(block)) {
    if (!values.has(sensor.I)) continue;
    const value = values.get(sensor.I);
    const unavailable = unavailableValue(sensor);
    status[description] = unavailable !== null && String(value) === unavailable ? null : value;
  }
  return status;
};

// ── Property helpers ────────────────────────────────────────

const ro = (name: string, type: PropSpec["type"], read: PropSpec["read"], extra: Partial<PropSpec> = {}): PropSpec => ({
  name,
  type,
  read,
  ...extra,
});

const rw = (
  name: string,
  type: PropSpec["type"],
  read: PropSpec["read"],
  write: (value: PropertyValue) => Promise<unknown>,
): PropSpec => ({
  name,
  type,
  writable: true,
  read,
  write: async (value) => {
    await write(value);
  },
});

const num = (d: string) => (s: unknown) => asNumber(field(s, d));
const int = (d: string) => (s: unknown) => asInteger(field(s, d));
const bool = (d: string) => (s: unknown) => asBoolean(field(s, d));
const str = (d: string) => (s: unknown) => asString(field(s, d));

/** Energy in Wh; some devices report watt-minutes. */
const energy = (sensors: Map<string, BlockSensorInfo>, d: string, name = "energy"): PropSpec => {
  const perMinute = sensors.get(d)?.U === "Wmin";
  return ro(
    name,
    "float",
    (s) => {
      const n = asNumber(field(s, d));
      return typeof n === "number" && perMinute ? n / 60 : n;
    },
    { statistics: "total" },
  );
};

// ── Block specs ─────────────────────────────────────────────

export interface BlockModelOptions {
  model: string;
  /** Light mode of RGBW2 devices ("color" or "white") */
  mode?: string | null;
  channelNames: Record<string, string>;
  http: BlockHttp;
}

const inputEvents = (model: string): string[] => {
  if (BUTTON_MODELS.has(model)) return ["push", "doublePush", "triplePush", "longPush"];
  if (model === I3_MODEL) return Object.values(BLOCK_INPUT_EVENTS);
  return ["push", "longPush"];
};

const buildBlock = (block: BlockInfo, opts: BlockModelOptions): Omit<ComponentSpec, "key" | "group" | "label"> => {
  const type = blockType(block.description);
  const channel = blockChannel(block.description);
  const sensors = sensorsByDescription(block);
  const has = (d: string) => sensors.has(d);
  const props: PropSpec[] = [];
  const actions: ActionSpec[] = [];
  const { http } = opts;

  const addPowerAndInput = () => {
    if (has("power")) props.push(ro("power", "float", num("power")));
    if (has("energy")) props.push(energy(sensors, "energy"));
    if (has("overpower")) props.push(ro("overpower", "boolean", bool("overpower")));
    if (has("input")) props.push(ro("input", "boolean", bool("input")));
  };

  switch (type) {
    case "relay":
      if (has("output")) {
        props.push(rw("on", "boolean", bool("output"), (v) => http(`relay/${channel}`, { turn: v ? "on" : "off" })));
      }
      addPowerAndInput();
      break;

    case "light": {
      const path = opts.model === RGBW2_MODEL && opts.mode ? `${opts.mode}/${channel}` : `light/${channel}`;
      const hasMode = has("mode");
      if (has("output")) props.push(rw("on", "boolean", bool("output"), (v) => http(path, { turn: v ? "on" : "off" })));
      const level = has("gain") ? "gain" : has("brightness") ? "brightness" : null;
      if (level) props.push(rw("brightness", "integer", int(level), (v) => http(path, { [level]: Number(v) })));
      if (has("red") && has("green") && has("blue")) {
        props.push(
          rw(
            "color",
            "color",
            (s) => {
              const r = field(s, "red");
              if (r === undefined) return undefined;
              return rgbToHex(r, field(s, "green"), field(s, "blue"));
            },
            (v) => {
              const [red, green, blue] = hexToRgb(String(v));
              return http(path, { red, green, blue, ...(hasMode ? { mode: "color" } : {}) });
            },
          ),
        );
      }
      if (has("white")) props.push(rw("white", "integer", int("white"), (v) => http(path, { white: Number(v) })));
      if (has("colorTemp")) {
        props.push(
          rw("colorTemperature", "integer", int("colorTemp"), (v) =>
            http(path, { temp: Number(v), ...(hasMode ? { mode: "white" } : {}) }),
          ),
        );
      }
      if (hasMode) props.push(ro("mode", "string", str("mode")));
      addPowerAndInput();
      break;
    }

    case "roller":
      if (has("roller")) props.push(ro("state", "string", str("roller")));
      if (has("rollerPos")) {
        props.push(
          rw("position", "integer", int("rollerPos"), (v) =>
            http(`roller/${channel}`, { go: "to_pos", roller_pos: Number(v) }),
          ),
        );
      }
      if (has("rollerPower")) props.push(ro("power", "float", num("rollerPower")));
      if (has("rollerEnergy")) props.push(energy(sensors, "rollerEnergy"));
      if (has("rollerStopReason")) props.push(ro("stopReason", "string", str("rollerStopReason")));
      for (const go of ["open", "close", "stop"]) {
        actions.push({ name: go, run: async () => void (await http(`roller/${channel}`, { go })) });
      }
      break;

    case "input":
      if (has("input")) props.push(ro("state", "boolean", bool("input")));
      break;

    case "emeter":
      if (has("power")) props.push(ro("power", "float", num("power")));
      if (has("voltage")) props.push(ro("voltage", "float", num("voltage")));
      if (has("current")) props.push(ro("current", "float", num("current")));
      if (has("powerFactor")) props.push(ro("powerFactor", "float", num("powerFactor")));
      if (has("energy")) props.push(energy(sensors, "energy"));
      if (has("energyReturned")) props.push(energy(sensors, "energyReturned", "returnedEnergy"));
      break;

    case "sensor": {
      const temperature = has("extTemp") ? "extTemp" : has("temp") ? "temp" : null;
      if (temperature) props.push(ro("temperature", "float", num(temperature)));
      if (has("humidity")) props.push(ro("humidity", "float", num("humidity")));
      if (has("luminosity")) props.push(ro("illuminance", "float", num("luminosity")));
      if (has("motion")) props.push(ro("motion", "boolean", bool("motion")));
      if (has("vibration")) props.push(ro("vibration", "boolean", bool("vibration")));
      if (has("flood")) props.push(ro("flood", "boolean", bool("flood")));
      if (has("smoke")) props.push(ro("smoke", "boolean", bool("smoke")));
      if (has("gas")) props.push(ro("gas", "string", str("gas")));
      if (has("concentration")) props.push(ro("concentration", "integer", int("concentration")));
      if (has("dwIsOpened")) props.push(ro("open", "boolean", bool("dwIsOpened")));
      if (has("tilt")) props.push(ro("tilt", "integer", int("tilt")));
      if (has("extInput")) props.push(ro("externalInput", "boolean", bool("extInput")));
      if (has("sensorOp")) props.push(ro("operation", "string", str("sensorOp")));
      if (has("selfTest")) props.push(ro("selfTest", "string", str("selfTest")));
      break;
    }

    case "adc":
      if (has("adc")) props.push(ro("voltage", "float", num("adc")));
      break;

    case "valve":
      if (has("valve")) props.push(ro("valve", "string", str("valve")));
      break;

    case "device":
      if (has("battery")) props.push(ro("battery", "integer", int("battery")));
      if (has("charger")) props.push(ro("charging", "boolean", bool("charger")));
      if (has("deviceTemp")) props.push(ro("deviceTemperature", "float", num("deviceTemp")));
      if (has("overtemp")) props.push(ro("overheating", "boolean", bool("overtemp")));
      if (has("voltage")) props.push(ro("voltage", "float", num("voltage")));
      if (has("temp")) props.push(ro("temperature", "float", num("temp")));
      if (has("targetTemp")) {
        props.push(
          rw("targetTemperature", "float", num("targetTemp"), (v) => http("thermostat/0", { target_t: Number(v) })),
        );
      }
      if (has("valvePos")) {
        props.push(rw("valvePosition", "integer", int("valvePos"), (v) => http("thermostat/0", { pos: Number(v) })));
      }
      addPowerAndInput();
      break;
  }

  const events = has("inputEvent") && has("inputEventCnt") ? inputEvents(opts.model) : [];
  return { props, events, actions };
};

/** Component specs for `resolveModel`, in priority order. */
export const buildBlockComponents = (blocks: BlockInfo[], opts: BlockModelOptions): ComponentSpec[] => {
  const sorted = blocks.toSorted((a, b) => {
    const ta = TYPE_ORDER.indexOf(blockType(a.description));
    const tb = TYPE_ORDER.indexOf(blockType(b.description));
    return ta !== tb ? ta - tb : a.index - b.index;
  });
  const specs: ComponentSpec[] = [];
  for (const block of sorted) {
    const type = blockType(block.description);
    const [group, defaultLabel] = GROUPS[type] ?? [type, type];
    const built = buildBlock(block, opts);
    if (built.props.length === 0 && built.events.length === 0 && built.actions.length === 0) continue;
    specs.push({
      key: String(block.index),
      group,
      label: componentLabel(opts.channelNames[block.description], `${defaultLabel}${blockChannel(block.description)}`),
      ...built,
    });
  }
  return specs;
};
