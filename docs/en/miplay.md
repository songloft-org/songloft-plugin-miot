# Xiaomi MiPlay

Select the receiver in your Xiaomi phone’s Control Center to cast to a speaker or group managed by MIoT. One phone can cast at a time. MiPlay is off by default and works independently of DLNA.

## Enable MiPlay

1. Use a Songloft host with the [APIs for SDK 2.32.0](https://github.com/songloft-org/songloft-plugin-miot/issues/173#issuecomment-8062521712). The host needs FFmpeg with MPEG-TS/AAC input and the `libmp3lame` encoder. MIoT is the only plugin required.
2. The phone and server must exchange mDNS multicast traffic on UDP 5353. The phone needs access to the MiPlay control port (TCP 8899 by default), and speakers need the Songloft LAN HTTP port. Containers must see the selected interface and address.
3. Open Settings → Devices → Xiaomi MiPlay. Select a managed speaker or a group of up to eight managed speakers. Enter the display name and the LAN IPv4 of the server interface without a scheme, port or path.
4. Optionally enter the phone’s IPv4 address. Leaving this blank allows phones on the LAN to cast. The receiver remains discoverable even with a phone restriction. Use only on trusted networks.
5. Check the environment, then enable MiPlay. The check verifies the interface, host URL and ability to open a transcode session. It releases the slot immediately. Decoding, encoding and speaker playback are exercised during a cast.
6. Once the receiver is waiting for a cast, choose its name in Control Center. A successful start enables autostart. Stopping MiPlay releases the listener and disables autostart while retaining the other settings.

If the port is busy, stop MiPlay, enter an available port number (1–65535) in **MiPlay port** and enable MiPlay again. The receiver saves the new port only after a successful start and advertises it to phones over mDNS. Older configurations and a blank port field use 8899. The mDNS and speaker HTTP ports stay the same.

Leave **Server IPv4 for speakers** blank when speakers can reach the server directly. If they use port forwarding from another subnet, enter the router's IPv4 on the speakers' network. Do not enter the speaker's own address. Only the MiPlay stream URL sent to speakers uses this address. It retains the Songloft HTTP port and base path. Phone discovery and control still use the server interface address.

The plugin leaves the router configuration unchanged. Use the same TCP port on both sides. Port forwarding makes the entire HTTP service on that port reachable, so limit access to the target speakers.

## Status and troubleshooting

| Observation | Meaning and checks |
| --- | --- |
| Host upgrade required | The host lacks the required APIs. Other MIoT features remain available, including disabling saved MiPlay autostart. |
| Environment check failed | Follow the reported error and check the multicast interface, Songloft LAN URL, FFmpeg path and shared transcode capacity. |
| Waiting for a cast, invisible on the phone | Check the selected interface and multicast reachability from the phone. |
| Connected, no media frames | Check that the server can connect back to the negotiated WFD port on the phone. |
| Media frames increase but MP3 stays at zero | Check host transcode errors. FFmpeg input analysis can delay output for short, low-bitrate streams. |
| Waiting for speakers | The play command was accepted. Check that the speakers can reach the HTTP port and base path at the configured address or the default server address. The environment check cannot test reachability from the speakers. |
| Speakers streaming | The count measures HTTP GET readers. It does not establish that sound is audible. |

Starting a playlist or another cast revokes the old session’s control. Removing a managed device or replacing group members disables the receiver until the target is confirmed again. Renaming a group keeps the receiver running.

## Volume and the phone’s hardware keys

The initial volume comes from the primary speaker. Volume changes from the phone apply to all members, including zero. Once all members confirm the change, the receiver sends the new level to the phone. The MiPlay panel uses that level for the next key press.

If the keys adjust the speakers in the MiPlay panel but change the phone’s volume on the home screen, check for audio playing in other apps. Some HyperOS versions route the keys back to the phone when another audio source is active. Pause the other sources, keep the casting app playing and try the keys again. The receiver can only act on MiPlay commands sent by the phone.

## Migrating from the previous test plugin

The receiver reuses the name, address, phone restriction, target and enabled flag in `miplay_receiver_config`. If you stopped MiPlay before upgrading, enable it again. The plugin leaves the previous receiver files untouched and no longer runs that program.

The device UUID is stored separately under `miplay_device_id`. The old file `jsplugins_data/miot/miplay-device-id` is outside plugin storage. To keep its identity, while the plugin is stopped and before the new key exists, save the old UUID as a quoted JSON string in `jsplugins_data/miot/data/miplay_device_id`. Otherwise the first start generates a new UUID and the phone may see a new device.

## APIs and permissions

- `net` and `net:listen` support discovery, the control listener on the selected interface and connections back to the phone. Host transcoding requires `transcode`. The receiver does not launch processes.
- One `songloft.transcode.openStream` session per cast converts MPEG-TS/AAC to `mp3-192k`. The play command waits for the first MP3 output. Each reader has its own write queue so that one slow speaker cannot block others. The group shares one stream without a guarantee of synchronized playback.
- `req.createStream()` uses the host HTTP port and base path. The only new unauthenticated endpoint is `/api/v1/jsplugin/miot/miplay/live/<random-id>.mp3`, limited to LAN HEAD and GET requests. Each cast creates a new ID that expires on stop. Keep live URLs and access logs private.
- `GET /miplay/config`, `PUT /miplay/config` and `POST /miplay/check` still require authentication.
