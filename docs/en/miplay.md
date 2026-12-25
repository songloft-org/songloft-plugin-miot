# Xiaomi MiPlay

Pick a MiPlay name in your phone's control center to cast audio to a managed speaker or group. One receiver serves one target and one phone at a time. MiPlay is off by default and works with the DLNA receiver disabled.

## Installation

1. In the Linux environment running Songloft, check that `ffmpeg -hide_banner -encoders` lists `libmp3lame`. The phone and the selected interface need mDNS connectivity. Speakers must be able to reach the server directly.
2. Download the **amd64, arm64 or armv7** archive and `SHA256SUMS` from the [separate receiver release](https://github.com/SenyFish/miplay-receiver/releases/tag/v0.2.0). Verify the archive using `sha256sum`. The receiver is distributed separately under CC BY-NC-SA 4.0 for non-commercial use. MIoT never downloads or updates executables automatically.
3. Place the extracted executable at `jsplugins_data/miot/bin/miplay-receiver` under the Songloft data directory. Grant execute permission. For Docker, use the actual data mount, check that the container has the selected LAN address, multicast and FFmpeg, and use an init process to reap exited children (for example, Compose `init: true`). Stop MiPlay before replacing the executable.
4. In **智能音箱 → 设置 → 设备 → 小米妙播**, select **刷新**. Choose a managed speaker or a group whose members are all managed. Enter a display name and the server's LAN IPv4. Leave the phone field blank to accept LAN senders or enter one phone's IPv4.
5. Run **检查环境**, then **启用妙播**. Once the status is **等待投放**, select the name on your phone. Successful startup enables automatic startup with the plugin. **停止妙播** releases the ports, disables automatic startup and keeps the previous settings.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Missing receiver | Check the filename, architecture, data mount and execute permission. MIoT is the only Songloft plugin required. |
| Invalid address | Use the RFC 1918 IPv4 of an interface visible inside the runtime. Omit the scheme, port and path. |
| Port conflict | The phone connects to TCP 8899 and speakers fetch MP3 over TCP 58839. Check for another running receiver. |
| Missing from the phone | Check mDNS over UDP 5353. The phone allowlist restricts control connections. It does not hide the advertisement. |
| Phone connected | Media frames count input and MP3 bytes count encoded output. The plugin sends the playback command once the first MP3 bytes arrive. |
| Waiting for a reader | The control API accepted the request. Check speaker access to TCP 58839. The reader count measures HTTP GET connections and cannot confirm audible playback. |

Use a trusted LAN. Each cast has a fresh stream URL. The first group member supplies the initial volume. Phone volume changes go to all members of the active target. Startup leaves the volume untouched. Playlist playback or another cast revokes the previous session's control. Confirm the target again after group membership or management changes.

## Integration

MIoT uses existing `command` and `net` permissions to launch the receiver and connect to an ephemeral loopback TCP port. The [control protocol](https://github.com/SenyFish/miplay-receiver/blob/v0.2.0/PROTOCOL.md) carries readiness, playback, volume, status and error messages. Accounts, speaker selection and device commands stay in MIoT. Audio flows directly from the receiver to the speakers. The worker exits on control channel EOF.

`GET /miplay/config`, `PUT /miplay/config` and `POST /miplay/check` use the authenticated plugin router. No public routes, host permissions or plugin dependencies are added.
