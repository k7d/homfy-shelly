# Changelog

## [Unreleased]

### Added

- Mark switch `energy` as a total, so Homfy history reports energy used per bucket. Requires a Homfy release with the `statistics` property hint.
- Find devices with an HTTP scan of every local IPv4 subnet (capped at /24), since recent Gen2 firmware on Wi-Fi often ignores mDNS queries. The scan runs on first load, retrying on later starts until it finds a device, and on demand with the `scanNetwork` action (`homfy run homfyShelly.scanNetwork`).
- Discover devices from `_http._tcp` announcements as well as `_shelly._tcp`.

### Changed

- Listen for mDNS announcements all the time instead of browsing for 5 seconds each `discoveryInterval`, which now sets how often queries are re-sent.
- Update the stored address and reconnect when a known device turns up at a new IP, keeping its Homfy name.

### Fixed

- Stop reconnecting devices after the plugin stops, and stop collecting a WebSocket handle on every reconnect.

## [0.1.1] - 2026-03-23

- Initial release
