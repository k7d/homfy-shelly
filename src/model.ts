// Device models shared by Gen1 (block) and Gen2+ (RPC) devices.
//
// Protocol code describes each device component (a switch, an input, a meter...)
// as a ComponentSpec with local property, event and action names. resolveModel
// turns them into Homfy names:
//   Single component of a group:  <property>          e.g. on, power
//   Multiple, or alwaysPrefix:    <label>.<property>  e.g. output0.on, kitchen.power
// When two flat names collide, the later (lower priority) component is prefixed.

import type { PropertyStatistics, PropertyType, PropertyValue } from "homfy";
import { isValidName, toCamelCase } from "homfy";

export interface PropSpec {
  /** Local name inside the component, e.g. "on" or "phaseA.power" */
  readonly name: string;
  readonly type: PropertyType;
  readonly writable?: boolean;
  readonly statistics?: PropertyStatistics;
  /** Value from the component status. `undefined` leaves the property unchanged. */
  read(status: unknown): PropertyValue | undefined;
  write?(value: PropertyValue): Promise<void>;
}

export interface ActionSpec {
  readonly name: string;
  run(): Promise<void>;
}

export interface ComponentSpec {
  /** Status key the properties read from: "switch:0" for RPC, the block index for Gen1 */
  readonly key: string;
  /** Components of the same group share flat or prefixed naming */
  readonly group: string;
  /** Prefix used when the component's names are prefixed */
  readonly label: string;
  readonly alwaysPrefix?: boolean;
  readonly props: PropSpec[];
  /** Local event names, e.g. "push" */
  readonly events: string[];
  readonly actions: ActionSpec[];
}

export interface ResolvedProp {
  readonly fullName: string;
  readonly key: string;
  readonly spec: PropSpec;
}

export interface ResolvedAction {
  readonly fullName: string;
  run(): Promise<void>;
}

export interface DeviceModel {
  readonly props: ResolvedProp[];
  /** `${key}|${localEvent}` → full event name */
  readonly events: Map<string, string>;
  readonly actions: ResolvedAction[];
}

/** Camel-cased component name, or `fallback` when the name is empty or unusable. */
export const componentLabel = (name: unknown, fallback: string): string => {
  if (typeof name !== "string" || !name.trim()) return fallback;
  const label = toCamelCase(name);
  return isValidName(label) ? label : fallback;
};

const localNames = (c: ComponentSpec): string[] => [
  ...c.props.map((p) => p.name),
  ...c.events,
  ...c.actions.map((a) => a.name),
];

/** Resolve components, given in priority order, into a model with unique Homfy names. */
export const resolveModel = (components: ComponentSpec[]): DeviceModel => {
  const groupCounts = new Map<string, number>();
  for (const c of components) groupCounts.set(c.group, (groupCounts.get(c.group) ?? 0) + 1);

  const prefixed = new Set<ComponentSpec>(
    components.filter((c) => c.alwaysPrefix || (groupCounts.get(c.group) ?? 0) > 1),
  );
  const labels = new Map<ComponentSpec, string>(components.map((c) => [c, c.label]));
  const fullName = (c: ComponentSpec, local: string) => (prefixed.has(c) ? `${labels.get(c)}.${local}` : local);

  // Prefix lower-priority components until every name is unique
  for (let pass = 0; pass < components.length * 2 + 2; pass++) {
    const owners = new Map<string, ComponentSpec>();
    let changed = false;
    for (const c of components) {
      for (const local of localNames(c)) {
        const name = fullName(c, local);
        const owner = owners.get(name);
        if (!owner || owner === c) {
          owners.set(name, c);
          continue;
        }
        if (!prefixed.has(c)) prefixed.add(c);
        else labels.set(c, `${labels.get(c)}${c.key.replace(/[^a-zA-Z0-9]/g, "")}`);
        changed = true;
        break;
      }
    }
    if (!changed) break;
  }

  const props: ResolvedProp[] = [];
  const events = new Map<string, string>();
  const actions: ResolvedAction[] = [];
  for (const c of components) {
    for (const spec of c.props) props.push({ fullName: fullName(c, spec.name), key: c.key, spec });
    for (const event of c.events) events.set(`${c.key}|${event}`, fullName(c, event));
    for (const action of c.actions) actions.push({ fullName: fullName(c, action.name), run: action.run });
  }
  return { props, events, actions };
};

/** Firmware version from a Gen1 `fw` or Gen2 `fw_id` string, e.g. "20230913-114008/v1.14.0-gcb84623" → "1.14.0". */
export const firmwareVersion = (fw: unknown): string | null => {
  if (typeof fw !== "string" || !fw) return null;
  const m = /\/v?([0-9][^-@]*)/.exec(fw);
  return m ? m[1] : fw;
};

/** Firmware build date from a firmware id, e.g. 20230913. */
export const firmwareDate = (fw: unknown): number => {
  const m = typeof fw === "string" ? /^(\d{8})/.exec(fw) : null;
  return m ? parseInt(m[1], 10) : 0;
};
