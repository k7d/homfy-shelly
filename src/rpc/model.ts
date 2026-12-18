// Gen2+ (RPC) components and the Homfy properties they expose.
// Based on the entity descriptions of Home Assistant's Shelly integration.

import type { PropertyValue } from "homfy";
import {
  type JsonObject,
  asBoolean,
  asInteger,
  asNumber,
  asString,
  asStringOrNull,
  field,
  hexToRgb,
  isObject,
  rgbToHex,
} from "../json.js";
import { type ActionSpec, type ComponentSpec, type PropSpec, componentLabel } from "../model.js";

/** A component as stored in the device config file. */
export interface RpcComponentInfo {
  /** Status key, e.g. "switch:0" */
  key: string;
  name?: string | null;
  /** Fields present in the component status when last seen */
  fields: string[];
  /** Config values that change which properties exist */
  cfg?: JsonObject;
}

/** Component format written by plugin versions before 0.2. */
export interface LegacyComponent {
  type: string;
  id: number;
  name: string | null;
  metering?: boolean;
}

export type RpcCall = (method: string, params?: JsonObject) => Promise<unknown>;

// Priority decides which component keeps a flat name when names collide
const TYPES = [
  "switch",
  "cover",
  "light",
  "cct",
  "rgb",
  "rgbw",
  "rgbcct",
  "cb",
  "input",
  "em",
  "emdata",
  "em1",
  "em1data",
  "pm1",
  "thermostat",
  "temperature",
  "humidity",
  "devicepower",
  "illuminance",
  "voltmeter",
  "smoke",
  "flood",
  "presence",
  "presencezone",
  "occupancy",
  "motion",
  "boolean",
  "number",
  "text",
  "enum",
  "button",
  "script",
] as const;

type RpcType = (typeof TYPES)[number];
const TYPE_SET = new Set<string>(TYPES);

const DEFAULT_LABELS: Record<RpcType, string> = {
  switch: "output",
  cover: "cover",
  light: "light",
  cct: "cct",
  rgb: "rgb",
  rgbw: "rgbw",
  rgbcct: "rgbcct",
  cb: "breaker",
  input: "input",
  em: "meter",
  emdata: "meter",
  em1: "meter",
  em1data: "meter",
  pm1: "meter",
  thermostat: "thermostat",
  temperature: "temperature",
  humidity: "humidity",
  devicepower: "devicePower",
  illuminance: "illuminance",
  voltmeter: "voltmeter",
  smoke: "smoke",
  flood: "flood",
  presence: "presence",
  presencezone: "zone",
  occupancy: "occupancy",
  motion: "motion",
  boolean: "boolean",
  number: "number",
  text: "text",
  enum: "enum",
  button: "button",
  script: "script",
};

const VIRTUAL_TYPES = new Set<string>(["boolean", "number", "text", "enum", "button", "script"]);

const LIGHT_NAMESPACES: Partial<Record<RpcType, string>> = {
  light: "Light",
  cct: "CCT",
  rgb: "RGB",
  rgbw: "RGBW",
  rgbcct: "RGBCCT",
};

/** RPC input event → Homfy event name */
export const RPC_INPUT_EVENTS: Record<string, string> = {
  btn_down: "buttonDown",
  btn_up: "buttonUp",
  single_push: "push",
  double_push: "doublePush",
  triple_push: "triplePush",
  long_push: "longPush",
};

export const componentType = (key: string): string => key.split(":")[0];
const componentId = (key: string): number => parseInt(key.split(":")[1] ?? "0", 10);

// ── Describe components from a live device ──────────────────

const pickCfg = (type: string, cfg: JsonObject): JsonObject | undefined => {
  if (type === "input") return { type: cfg.type, enable: cfg.enable };
  if (VIRTUAL_TYPES.has(type)) {
    const view = field(cfg, "meta", "ui", "view");
    return view === undefined ? undefined : { view };
  }
  return undefined;
};

/** Supported components from `Shelly.GetConfig` and `Shelly.GetStatus` (dynamic components merged in). */
export const describeComponents = (config: JsonObject, status: JsonObject): RpcComponentInfo[] => {
  const result: RpcComponentInfo[] = [];
  for (const [key, componentStatus] of Object.entries(status)) {
    if (!/^[a-z0-9_]+:\d+$/.test(key) || !TYPE_SET.has(componentType(key))) continue;
    const cfg = isObject(config[key]) ? config[key] : {};
    const info: RpcComponentInfo = {
      key,
      name: asStringOrNull(cfg.name),
      fields: isObject(componentStatus) ? Object.keys(componentStatus).filter((f) => f !== "id") : [],
    };
    const picked = pickCfg(componentType(key), cfg);
    if (picked) info.cfg = picked;
    result.push(info);
  }
  return sortComponents(result);
};

/**
 * Add components found in a full status push to the known ones, for battery devices
 * that report before the plugin could read their config. Returns null if nothing is new.
 */
export const addStatusComponents = (known: RpcComponentInfo[], status: JsonObject): RpcComponentInfo[] | null => {
  const keys = new Set(known.map((c) => c.key));
  const added = describeComponents({}, status).filter((c) => !keys.has(c.key));
  return added.length > 0 ? sortComponents([...known, ...added]) : null;
};

const sortComponents = (components: RpcComponentInfo[]): RpcComponentInfo[] =>
  components.toSorted((a, b) => {
    const ta = TYPES.indexOf(componentType(a.key) as RpcType);
    const tb = TYPES.indexOf(componentType(b.key) as RpcType);
    return ta !== tb ? ta - tb : componentId(a.key) - componentId(b.key);
  });

/** Convert components saved by earlier plugin versions. */
export const fromLegacy = (legacy: LegacyComponent[]): RpcComponentInfo[] =>
  sortComponents(
    legacy.map((c) => {
      const metering = c.metering ? ["apower", "voltage", "current", "aenergy"] : [];
      const fields: Record<string, string[]> = {
        switch: ["output", "temperature", ...metering],
        cover: ["state", "current_pos", "temperature", ...metering],
        light: ["output", "brightness"],
        input: ["state"],
      };
      return { key: `${c.type}:${c.id}`, name: c.name, fields: fields[c.type] ?? [] };
    }),
  );

export const isLegacyComponents = (value: unknown): value is LegacyComponent[] =>
  Array.isArray(value) && value.length > 0 && isObject(value[0]) && "type" in value[0] && !("key" in value[0]);

// ── Property helpers ────────────────────────────────────────

const num =
  (...path: string[]) =>
  (s: unknown) =>
    asNumber(field(s, ...path));
const int =
  (...path: string[]) =>
  (s: unknown) =>
    asInteger(field(s, ...path));
const bool =
  (...path: string[]) =>
  (s: unknown) =>
    asBoolean(field(s, ...path));
const str =
  (...path: string[]) =>
  (s: unknown) =>
    asString(field(s, ...path));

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

const errorsProp = (): PropSpec =>
  ro("errors", "string", (s) => {
    const errors = field(s, "errors");
    return Array.isArray(errors) ? errors.map(String).join(",") : "";
  });

/** Power metering and temperature shared by switches, covers, lights and meters. */
const electrical = (fields: Set<string>): PropSpec[] => {
  const props: PropSpec[] = [];
  if (fields.has("apower")) props.push(ro("power", "float", num("apower")));
  if (fields.has("voltage")) props.push(ro("voltage", "float", num("voltage")));
  if (fields.has("current")) props.push(ro("current", "float", num("current")));
  if (fields.has("aenergy")) props.push(ro("energy", "float", num("aenergy", "total"), { statistics: "total" }));
  if (fields.has("ret_aenergy")) {
    props.push(ro("returnedEnergy", "float", num("ret_aenergy", "total"), { statistics: "total" }));
  }
  if (fields.has("pf")) props.push(ro("powerFactor", "float", num("pf")));
  if (fields.has("freq")) props.push(ro("frequency", "float", num("freq")));
  if (fields.has("temperature")) props.push(ro("temperature", "float", num("temperature", "tC")));
  if (fields.has("apower")) props.push(errorsProp());
  return props;
};

const PHASES = ["a", "b", "c"] as const;
const phaseName = (phase: string) => `phase${phase.toUpperCase()}`;

// ── Component specs ─────────────────────────────────────────

interface Built {
  props: PropSpec[];
  events?: string[];
  actions?: ActionSpec[];
}

const buildComponent = (info: RpcComponentInfo, type: RpcType, call: RpcCall): Built | null => {
  const id = componentId(info.key);
  const fields = new Set(info.fields);
  const has = (f: string) => fields.has(f);

  switch (type) {
    case "switch":
      return {
        props: [
          rw("on", "boolean", bool("output"), (v) => call("Switch.Set", { id, on: v === true })),
          ...electrical(fields),
        ],
      };

    case "cover": {
      const props: PropSpec[] = [ro("state", "string", str("state"))];
      if (has("current_pos")) {
        props.push(rw("position", "integer", int("current_pos"), (v) => call("Cover.GoToPosition", { id, pos: v })));
      }
      if (has("slat_pos")) {
        props.push(
          rw("slatPosition", "integer", int("slat_pos"), (v) => call("Cover.GoToPosition", { id, slat_pos: v })),
        );
      }
      return {
        props: [...props, ...electrical(fields)],
        actions: [
          { name: "open", run: async () => void (await call("Cover.Open", { id })) },
          { name: "close", run: async () => void (await call("Cover.Close", { id })) },
          { name: "stop", run: async () => void (await call("Cover.Stop", { id })) },
        ],
      };
    }

    case "light":
    case "cct":
    case "rgb":
    case "rgbw":
    case "rgbcct": {
      const method = `${LIGHT_NAMESPACES[type]}.Set`;
      const set = (params: JsonObject) => call(method, { id, ...params });
      const props: PropSpec[] = [
        rw("on", "boolean", bool("output"), (v) => set({ on: v === true })),
        rw("brightness", "integer", int("brightness"), (v) => set({ brightness: v })),
      ];
      if (has("rgb")) {
        props.push(
          rw(
            "color",
            "color",
            (s) => {
              const rgb = field(s, "rgb");
              return Array.isArray(rgb) ? rgbToHex(rgb[0], rgb[1], rgb[2]) : rgb === undefined ? undefined : null;
            },
            (v) => set({ rgb: hexToRgb(String(v)), ...(type === "rgbcct" ? { mode: "rgb" } : {}) }),
          ),
        );
      }
      if (has("white")) props.push(rw("white", "integer", int("white"), (v) => set({ white: v })));
      if (has("ct")) {
        props.push(
          rw("colorTemperature", "integer", int("ct"), (v) =>
            set({ ct: v, ...(type === "rgbcct" ? { mode: "cct" } : {}) }),
          ),
        );
      }
      if (has("mode")) props.push(ro("mode", "string", str("mode")));
      return { props: [...props, ...electrical(fields)] };
    }

    case "cb":
      return { props: [rw("on", "boolean", bool("output"), (v) => call("CB.Set", { id, output: v === true }))] };

    case "input": {
      const inputType = asStringOrNull(info.cfg?.type);
      if (inputType === "analog") {
        const props = [ro("percent", "float", num("percent"))];
        if (has("xpercent")) props.push(ro("value", "float", num("xpercent")));
        return { props };
      }
      if (inputType === "count") {
        const props = [ro("count", "integer", int("counts", "total")), ro("frequency", "float", num("freq"))];
        props.push(ro("countValue", "float", num("counts", "xtotal")));
        if (has("xfreq")) props.push(ro("frequencyValue", "float", num("xfreq")));
        return { props };
      }
      return { props: [ro("state", "boolean", bool("state"))], events: Object.values(RPC_INPUT_EVENTS) };
    }

    case "em": {
      const props: PropSpec[] = [
        ro("power", "float", num("total_act_power")),
        ro("apparentPower", "float", num("total_aprt_power")),
        ro("current", "float", num("total_current")),
      ];
      if (has("n_current")) props.push(ro("neutralCurrent", "float", num("n_current")));
      for (const phase of PHASES) {
        if (!has(`${phase}_act_power`)) continue;
        const p = phaseName(phase);
        props.push(
          ro(`${p}.power`, "float", num(`${phase}_act_power`)),
          ro(`${p}.apparentPower`, "float", num(`${phase}_aprt_power`)),
          ro(`${p}.voltage`, "float", num(`${phase}_voltage`)),
          ro(`${p}.current`, "float", num(`${phase}_current`)),
          ro(`${p}.powerFactor`, "float", num(`${phase}_pf`)),
        );
        if (has(`${phase}_freq`)) props.push(ro(`${p}.frequency`, "float", num(`${phase}_freq`)));
      }
      return { props };
    }

    case "emdata": {
      const props: PropSpec[] = [
        ro("energy", "float", num("total_act"), { statistics: "total" }),
        ro("returnedEnergy", "float", num("total_act_ret"), { statistics: "total" }),
      ];
      for (const phase of PHASES) {
        if (!has(`${phase}_total_act_energy`)) continue;
        const p = phaseName(phase);
        props.push(
          ro(`${p}.energy`, "float", num(`${phase}_total_act_energy`), { statistics: "total" }),
          ro(`${p}.returnedEnergy`, "float", num(`${phase}_total_act_ret_energy`), { statistics: "total" }),
        );
      }
      return { props };
    }

    case "em1":
      return {
        props: [
          ro("power", "float", num("act_power")),
          ro("apparentPower", "float", num("aprt_power")),
          ro("voltage", "float", num("voltage")),
          ro("current", "float", num("current")),
          ro("powerFactor", "float", num("pf")),
          ...(has("freq") ? [ro("frequency", "float", num("freq"))] : []),
        ],
      };

    case "em1data":
      return {
        props: [
          ro("energy", "float", num("total_act_energy"), { statistics: "total" }),
          ro("returnedEnergy", "float", num("total_act_ret_energy"), { statistics: "total" }),
        ],
      };

    case "pm1":
      return { props: electrical(fields) };

    case "thermostat": {
      const setConfig = (config: JsonObject) => call("Thermostat.SetConfig", { id, config });
      return {
        props: [
          rw("enabled", "boolean", bool("enable"), (v) => setConfig({ enable: v === true })),
          rw("targetTemperature", "float", num("target_C"), (v) => setConfig({ target_C: v })),
          ro("currentTemperature", "float", num("current_C")),
          ro("heating", "boolean", bool("output")),
        ],
      };
    }

    case "temperature":
      return { props: [ro("temperature", "float", num("tC"))] };

    case "humidity":
      return { props: [ro("humidity", "float", num("rh"))] };

    case "devicepower":
      return {
        props: [
          ro("battery", "integer", int("battery", "percent")),
          ro("batteryVoltage", "float", num("battery", "V")),
          ro("externalPower", "boolean", bool("external", "present")),
        ],
      };

    case "illuminance": {
      const props = [ro("illuminance", "float", num("lux"))];
      if (has("illumination")) props.push(ro("illumination", "string", str("illumination")));
      return { props };
    }

    case "voltmeter": {
      const props = [ro("voltage", "float", num("voltage"))];
      if (has("xvoltage")) props.push(ro("value", "float", num("xvoltage")));
      return { props };
    }

    case "smoke":
      return {
        props: [ro("smoke", "boolean", bool("alarm")), ro("muted", "boolean", bool("mute"))],
        actions: [{ name: "muteAlarm", run: async () => void (await call("Smoke.Mute", { id })) }],
      };

    case "flood":
      return {
        props: [ro("flood", "boolean", bool("alarm")), ro("muted", "boolean", bool("mute")), errorsProp()],
      };

    case "presence":
      return {
        props: [
          ro("presence", "boolean", (s) => {
            const n = asNumber(field(s, "num_objects"));
            return typeof n === "number" ? n > 0 : n;
          }),
          ro("objects", "integer", int("num_objects")),
        ],
      };

    case "presencezone":
      return { props: [ro("presence", "boolean", bool("value")), ro("objects", "integer", int("num_objects"))] };

    case "occupancy":
      return { props: [ro("occupancy", "boolean", bool("value"))] };

    case "motion":
      return { props: [ro("motion", "boolean", bool("motion"))] };

    case "boolean":
    case "number":
    case "text":
    case "enum": {
      const readOnly = info.cfg?.view === "label";
      const propType = type === "boolean" ? "boolean" : type === "number" ? "float" : "string";
      const read = type === "boolean" ? bool("value") : type === "number" ? num("value") : str("value");
      const method = `${type.charAt(0).toUpperCase()}${type.slice(1)}.Set`;
      return {
        props: [
          readOnly ? ro("value", propType, read) : rw("value", propType, read, (v) => call(method, { id, value: v })),
        ],
      };
    }

    case "button":
      return {
        props: [],
        actions: [
          { name: "press", run: async () => void (await call("Button.Trigger", { id, event: "single_push" })) },
        ],
      };

    case "script":
      return {
        props: [
          rw("running", "boolean", bool("running"), (v) => call(v === true ? "Script.Start" : "Script.Stop", { id })),
        ],
      };
  }
};

/** Component specs for `resolveModel`, in priority order. */
export const buildRpcComponents = (components: RpcComponentInfo[], call: RpcCall): ComponentSpec[] => {
  const byKey = new Map(components.map((c) => [c.key, c]));
  const specs: ComponentSpec[] = [];
  for (const info of sortComponents(components)) {
    const type = componentType(info.key);
    if (!TYPE_SET.has(type)) continue;
    const rpcType = type as RpcType;
    const built = buildComponent(info, rpcType, call);
    if (!built) continue;

    const id = componentId(info.key);
    // Energy data components share the label of the meter they belong to
    const nameSource =
      rpcType === "emdata" || rpcType === "em1data"
        ? (byKey.get(`${rpcType.replace("data", "")}:${id}`)?.name ?? info.name)
        : info.name;
    specs.push({
      key: info.key,
      group: rpcType,
      label: componentLabel(nameSource, `${DEFAULT_LABELS[rpcType]}${id}`),
      alwaysPrefix: VIRTUAL_TYPES.has(rpcType),
      props: built.props,
      events: built.events ?? [],
      actions: built.actions ?? [],
    });
  }
  return specs;
};
