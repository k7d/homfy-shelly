# 🔺 Homfy Shelly

Shelly plugin for [Homfy home automation server](https://github.com/k7d/homfy).

## Discovery

Gen2+ devices are found automatically and saved to `<home>/config/homfy-shelly/`:

- **mDNS**: the plugin listens for `_shelly._tcp` and `_http._tcp` announcements all the time, re-sending queries every `config.discoveryInterval` ms. Recent Gen2 firmware on Wi-Fi often announces only at boot or on settings changes and ignores queries.
- **HTTP scan**: probes `http://<ip>/shelly` on every local IPv4 subnet, capped at /24. Runs once on first load and whenever you run it:

  ```sh
  homfy run homfyShelly.scanNetwork
  ```

Both also update the address of a known device that moved to a new IP.
