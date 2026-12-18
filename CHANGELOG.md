# Changelog

## [Unreleased]

### Added

- Mark switch `energy` as a total, so Homfy history reports energy used per bucket. Requires a Homfy release with the `statistics` property hint.
- Find devices with an HTTP scan of every local IPv4 subnet (capped at /24), since recent Gen2 firmware on Wi-Fi often ignores mDNS queries. The scan runs on first load, retrying on later starts until it finds a device, and on demand with the `scanNetwork` action (`homfy run shelly.scanNetwork`, or `homfyShelly.scanNetwork` for installs named `homfy-shelly`).
- Discover devices from `_http._tcp` announcements as well as `_shelly._tcp`.
- Support Gen1 devices: relays, lights (dimmers, RGBW2, bulbs), rollers, inputs with `push` and `longPush` events, energy meters, sensors (H&T, Flood, Door/Window, Motion, Gas, Smoke), TRV and the Gen1 device block. Gen1 status comes from CoIoT, pushed when the plugin holds UDP port 5683 and polled otherwise.
- Support more Gen2+ components, following Home Assistant's Shelly integration: CCT, RGB, RGBW and RGBCCT lights, energy meters (EM, EM data, EM1, EM1 data, PM1), circuit breakers, thermostats, temperature, humidity, battery, illuminance, voltmeter, smoke, flood, presence, occupancy and motion sensors, analog and counter inputs, virtual components and scripts.
- Support battery-powered Gen2+ devices through an outbound WebSocket server on `config.outboundPort` (7332). Devices with an unset outbound WebSocket are pointed at Homfy, and devices that send updates elsewhere too when `config.claimSleepingDevices` is on.
- `online` property on every device.
- `returnedEnergy`, `powerFactor`, `frequency` and `errors` on metering switches and covers, `slatPosition` and `open()`, `close()` and `stop()` actions on covers, and `triplePush` events on inputs.
- Passwords for protected devices, from `password` (and `username` for Gen1) in the plugin or device config file.
- Rename devices from Homfy, and show names changed in the Shelly app once the device reports the change. Requires a Homfy release with display-name support.

### Changed

- Listen for mDNS announcements all the time instead of browsing for 5 seconds each `discoveryInterval`, which now sets how often queries are re-sent.
- Update the stored address and reconnect when a known device turns up at a new IP, keeping its Homfy name.
- Keep components learned from a device in `<id>.model.json` instead of the device config file, so they don't show up as config properties. Existing files are converted on load.
- Analog and counter inputs expose their readings instead of `state` and button events.
- Battery devices keep their last values while asleep instead of being reconnected every 5 seconds.
- Reconnect to unreachable devices with a backoff of up to a minute, logging once instead of on every attempt.

### Fixed

- Stop reconnecting devices after the plugin stops, and stop collecting a WebSocket handle on every reconnect.
- Keep showing the name set on the device after Homfy restarts, instead of its id. Devices added earlier are asked for their name on the next start and show it after the following restart.

## [0.1.1] - 2026-03-23

- Initial release
