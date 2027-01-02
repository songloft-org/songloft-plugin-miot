# Connect a speaker and switch outputs

Update the server and Lynx to 2.14.0 or later, then install a recent MIoT plugin with playback device support. The speaker does not need DLNA. The plugin handles account access and device control, so you can use the player without signing in to the device account again.

## First use

1. Enable the plugin. Open **Settings → Devices** in the plugin, sign in and manage the speakers you want to use.
2. Set **Server address** to a URL the speaker can reach, such as `http://192.168.1.20:58091`. Include the base path when deployed under a subpath. Play a library track from the plugin to confirm that the speaker can fetch it.
3. To play on several speakers at once, create a device group. Each group appears once. All members must be managed and have a recent status sample before you can select the group.

## Play from Lynx

Open **Playback devices** on Home, in the mini player or in the full player. Select a speaker before starting a library track, radio station or playlist. Selecting an idle speaker during playback attempts to move the queue and position. Live streams start at the live edge.

If the destination is busy, **Control this session** follows its existing playback. To replace it, first start playback on your current output, then choose **Replace with current playback**. The plugin advances the queue. The client shows the track, progress, volume, queue and actions reported by the speaker. You can jump to a particular occurrence of a repeated track.

Choose **This device** to bring transferable playback back to the client. **Leave playing on device** disconnects control. Use **Stop** to stop the speaker. A lost connection never starts audio locally on its own.

## Troubleshooting

- **Remote control only**. Check the server, client and plugin versions and the server address. A loopback address only works on the server itself. If another casting protocol owns the speaker, end that session first.
- **Offline**. Wait for a device sample, then refresh. Check login status, connectivity and every group member. A successful volume command does not extend the device's online status.
- **Playback changed**. A voice command, timer or another client may have replaced the queue. Select the current session again.
- **Content cannot move**. Temporary queues support up to 2,000 tracks. Save longer lists as server playlists. Device-only files and external tracks without library IDs cannot be sent through this interface. After accepting a command the speaker still has to fetch the stream. If you hear nothing, check the server's stream requests and the speaker's supported formats.

Developers can read the [provider registration guide](https://github.com/songloft-org/plugin-toolchain/blob/main/docs/en/media-players.md) and [host API](https://github.com/songloft-org/songloft/blob/main/docs/en/media-players.md).
