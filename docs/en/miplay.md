# Xiaomi MiPlay

Select the receiver in your Xiaomi phone’s Control Center to cast to a speaker or group managed by MIoT. One phone can cast at a time. MiPlay is off by default and works independently of DLNA.

## Enable MiPlay

1. Use a Songloft host with the [APIs for SDK 2.32.0](https://github.com/songloft-org/songloft-plugin-miot/issues/173#issuecomment-8062521712). The host needs FFmpeg with MPEG-TS/AAC input and the `libmp3lame` encoder. MIoT is the only plugin required.
2. The phone and server must exchange mDNS multicast traffic on UDP 5353. The phone needs TCP 8899 on the server, and speakers need the Songloft LAN HTTP port. Containers must see the selected interface and address. Stop any old receiver using port 8899.
3. Open Settings → Devices → Xiaomi MiPlay. Select a managed speaker or a group of up to eight managed speakers. Enter the display name and the LAN IPv4 of the server interface without a scheme, port or path.
4. Optionally enter the phone’s IPv4 address. Leaving this blank allows phones on the LAN to cast. The receiver remains discoverable even with a phone restriction. Use only on trusted networks.
5. Check the environment, then enable MiPlay. The check verifies the interface, host URL and ability to open a transcode session. It releases the slot immediately. Decoding, encoding and speaker playback are exercised during a cast.
6. Once the receiver is waiting for a cast, choose its name in Control Center. A successful start enables autostart. Stopping MiPlay releases the listener and disables autostart while retaining the other settings.

## Status and troubleshooting

| Observation | Meaning and checks |
| --- | --- |
| Host upgrade required | The host lacks the required APIs. Other MIoT features remain available, including disabling saved MiPlay autostart. |
| Environment check failed | Follow the reported error and check the multicast interface, Songloft LAN URL, FFmpeg path and shared transcode capacity. |
| Waiting for a cast, invisible on the phone | Check the selected interface and multicast reachability from the phone. |
| Connected, no media frames | Check that the server can connect back to the negotiated WFD port on the phone. |
| Media frames increase but MP3 stays at zero | Check host transcode errors. FFmpeg input analysis can delay output for short, low-bitrate streams. |
| Waiting for speakers | The play command was accepted. Check that the speakers can reach the Songloft port and base path on the chosen IPv4. |
| Speakers streaming | The count measures HTTP GET readers. It does not establish that sound is audible. |

The initial volume comes from the primary speaker. Volume changes from the phone apply to all members, including zero. Starting a playlist or another cast revokes the old session’s control. Removing a managed device or replacing group members disables the receiver until the target is confirmed again. Renaming a group keeps the receiver running.

## Migrating from the previous test plugin

The receiver reuses the name, address, phone restriction, target and enabled flag in `miplay_receiver_config`. If you stopped MiPlay before upgrading, enable it again. The plugin leaves the previous receiver files untouched and no longer runs that program.

The device UUID is stored separately under `miplay_device_id`. The old file `jsplugins_data/miot/miplay-device-id` is outside plugin storage. To keep its identity, while the plugin is stopped and before the new key exists, save the old UUID as a quoted JSON string in `jsplugins_data/miot/data/miplay_device_id`. Otherwise the first start generates a new UUID and the phone may see a new device.

## APIs and permissions

- `net` and `net:listen` support discovery, the control listener on the selected interface and connections back to the phone. Host transcoding requires `transcode`. The receiver does not launch processes.
- One `songloft.transcode.openStream` session per cast converts MPEG-TS/AAC to `mp3-192k`. The play command waits for the first MP3 output. Each reader has its own write queue so that one slow speaker cannot block others. The group shares one stream without a guarantee of synchronized playback.
- `req.createStream()` uses the host HTTP port and base path. The only new unauthenticated endpoint is `/api/v1/jsplugin/miot/miplay/live/<random-id>.mp3`, limited to LAN HEAD and GET requests. Each cast creates a new ID that expires on stop. Keep live URLs and access logs private.
- `GET /miplay/config`, `PUT /miplay/config` and `POST /miplay/check` still require authentication.
