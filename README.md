# 🔺 Homfy Shelly

Shelly plugin for [Homfy home automation server](https://github.com/k7d/homfy). Supports Gen1 devices and Gen2, Gen3 and Gen4 devices, including battery-powered ones.

## Discovery

Devices are found automatically and saved to `<home>/config/<plugin>/`, where `<plugin>` is the plugin's name: `shelly` when installed with `homfy install`, `homfy-shelly` for earlier installs.

The plugin object is named after the plugin too: `shelly`, or `homfyShelly` for earlier installs. The examples below use `shelly`.

Discovery runs three ways:

- **mDNS**: the plugin listens for `_shelly._tcp` and `_http._tcp` announcements all the time, re-sending queries every `config.discoveryInterval` ms. Recent Gen2 firmware on Wi-Fi often announces only at boot or on settings changes and ignores queries.
- **HTTP scan**: probes `http://<ip>/shelly` on every local IPv4 subnet, capped at /24. Runs once on first load and whenever you run it:

  ```sh
  homfy run shelly.scanNetwork
  ```

- **CoIoT**: Gen1 devices that push status are added when the plugin can listen on UDP port 5683.

All of them also update the address of a known device that moved to a new IP.

`<id>.json` holds a device's address, model and optional password. Components the plugin learned from the device are kept in `<id>.model.json`.

## Updates

- **Gen2+ devices** keep a WebSocket connection open and push changes as they happen.
- **Gen2+ battery devices** (Plus H&T, Plus Smoke...) sleep, so they push updates to the plugin's own WebSocket server on `config.outboundPort` (7332) each time they wake. When the plugin reaches an awake device whose outbound WebSocket is unset, it points it at Homfy. A device that already sends updates elsewhere, for example to Home Assistant, is left alone unless `config.claimSleepingDevices` is on. Until then, it updates only when the plugin happens to find it awake. To wake a device, press its button.
- **Gen1 devices** push CoIoT multicast when the plugin holds UDP port 5683. If another program holds the port, such as Home Assistant on the same machine, the plugin polls them over CoIoT instead.

## Properties

Every device has `online`, plus `firmware.installedVersion`, `firmware.latestVersion` and `firmware.updateAvailable` when `config.trackFirmware` is on.

A device with one component of a kind uses flat names (`on`, `power`). With several, names are prefixed with the channel name from the device, or a default such as `output0.on` or `input1.state`. Virtual components and scripts are always prefixed.

| Component                     | Properties                                                                                                            | Events and actions                                                                    |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Switch, relay                 | `on`, `power`, `voltage`, `current`, `energy`, `returnedEnergy`, `powerFactor`, `frequency`, `temperature`, `errors`  |                                                                                       |
| Cover, roller                 | `state`, `position`, `slatPosition`, power metering                                                                   | `open()`, `close()`, `stop()`                                                         |
| Light, CCT, RGB, RGBW, RGBCCT | `on`, `brightness`, `color` (hex), `white`, `colorTemperature` (K), `mode`, power metering                            |                                                                                       |
| Input (button or switch)      | `state`                                                                                                               | `push`, `doublePush`, `triplePush`, `longPush`, `buttonDown`, `buttonUp`              |
| Input (analog, counter)       | `percent`, `value`, `count`, `countValue`, `frequency`, `frequencyValue`                                              |                                                                                       |
| Energy meters (EM, EM1, PM1)  | `power`, `apparentPower`, `voltage`, `current`, `powerFactor`, `frequency`, `energy`, `returnedEnergy`, `phaseA.*`... |                                                                                       |
| Sensors                       | `temperature`, `humidity`, `illuminance`, `battery`, `externalPower`, `smoke`, `flood`, `motion`, `presence`...       | `muteAlarm()` on smoke detectors                                                      |
| Thermostat                    | `enabled`, `targetTemperature`, `currentTemperature`, `heating`                                                       |                                                                                       |
| Virtual components, scripts   | `<name>.value`, `<name>.running`                                                                                      | `<name>.press()` on virtual buttons                                                   |
| Gen1 device                   | `battery`, `deviceTemperature`, `overheating`, `targetTemperature` and `valvePosition` (TRV)...                       | Gen1 inputs: `push`, `longPush`, plus `doublePush`, `triplePush`... on buttons and i3 |

Energy is in Wh, power in W, temperature in °C.

## Configuration

Settings are properties of the plugin object, for example `shelly.config.trackFirmware`:

| Property                      | Default | Description                                                                  |
| ----------------------------- | ------- | ---------------------------------------------------------------------------- |
| `config.discoveryInterval`    | 60000   | How often mDNS queries are re-sent, in ms                                    |
| `config.trackFirmware`        | false   | Add firmware properties to each device (on next reload)                      |
| `config.claimSleepingDevices` | false   | Point battery devices at Homfy even when they send updates to another server |
| `config.outboundPort`         | 7332    | Port of the WebSocket server for battery devices (on next reload)            |

For devices protected with a password, add `"password"` (and `"username"` for Gen1, default `admin`) to the plugin's own config file (`shelly.json` or `homfy-shelly.json`), or to a device's own config file.
