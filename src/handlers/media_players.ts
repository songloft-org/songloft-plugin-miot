import { jsonResponse } from '@songloft/plugin-sdk';
import type { HTTPRequest, HTTPResponse, Router } from '@songloft/plugin-sdk';
import type { AccountManager } from '../account/manager';
import type { ConfigManager } from '../config/manager';
import type { GroupCoordinator } from '../group/coordinator';
import type { PlaylistManagerMap } from '../player/manager';
import type { MinaService } from '../service/service';
import type { DeviceTargetRef } from '../types';
import { chatBody } from './chat';
import { DEVICE_STATUS_TTL, getDeviceStatusCache, resolvePlayerStatus, updateDeviceStatusCache } from './playlist';

interface Target {
  id: string;
  name: string;
  type: 'speaker' | 'group';
  members: DeviceTargetRef[];
}

const key = (ref: DeviceTargetRef) => JSON.stringify([ref.account_id, ref.device_id]);

export function registerMediaPlayerHandlers(
  router: Router,
  accounts: AccountManager,
  config: ConfigManager,
  players: PlaylistManagerMap,
  mina: MinaService,
  groups: GroupCoordinator,
  invalidate: (accountId: string, deviceId: string) => void,
): void {
  async function targets(): Promise<Target[]> {
    const devices = new Map<string, { name: string; ref: DeviceTargetRef }>();
    for (const account of await accounts.getAccounts()) {
      for (const device of await accounts.getManagedDevices(account.id)) {
        const ref = { account_id: account.id, device_id: device.device_id };
        devices.set(key(ref), { name: device.alias || device.device_name || 'MIoT', ref });
      }
    }
    const grouped = new Set<string>();
    const result: Target[] = [];
    for (const group of await config.getDeviceGroups()) {
      if (group.members.length < 2) continue;
      group.members.forEach(member => grouped.add(key(member)));
      if (group.members.every(member => devices.has(key(member)))) {
        result.push({ id: 'group:' + group.id, name: group.name, type: 'group', members: group.members });
      }
    }
    for (const [id, device] of devices) {
      if (!grouped.has(id)) result.push({ id: 'speaker:' + id, name: device.name, type: 'speaker', members: [device.ref] });
    }
    return result;
  }

  function available(target: Target): boolean {
    return target.members.every(({ account_id, device_id }) => {
      const lastSample = getDeviceStatusCache(account_id, device_id)?.observedAt ?? 0;
      return Date.now() - lastSample < 2 * DEVICE_STATUS_TTL;
    });
  }

  router.get('/_host/media-players/list', async () => {
    const devices = await Promise.all((await targets()).map(async target => {
      const { id, name, type, members } = target;
      const primary = members[0];
      try {
        const statuses = await Promise.all(members.map(ref =>
          resolvePlayerStatus(players, mina, ref.account_id, ref.device_id)));
        const status = statuses[0];
        const manager = players.get(primary.account_id, primary.device_id);
        const song = status.state === 'stopped' || status.state === 'idle' ? null : manager?.getCurrentSong();
        const playbackState = status.state === 'playing' || status.state === 'paused' ? status.state : 'idle';
        const volume = status.volume >= 0 && status.volume <= 100 ? status.volume / 100 : null;
        const capabilities = ['set_volume'];
        if (manager?.getCurrentSong()) capabilities.push('play', 'pause', 'stop');
        if ((manager?.getSongs().length ?? 0) > 1) capabilities.push('next', 'previous');
        return {
          id, name, type, available: available(target), capabilities,
          playback_state: playbackState,
          media: song ? {
            title: song.title, artist: song.artist, album: song.album ?? '',
            cover_url: song.id > 0 ? '/api/v1/songs/' + song.id + '/cover' : (song.cover_url || null),
          } : null,
          position: song && status.position >= 0 ? status.position : null,
          duration: song && status.duration > 0 ? status.duration : null,
          position_updated_at: song && status.position >= 0 ? new Date().toISOString() : null,
          playback_rate: song ? (status.speed ?? 1) : null,
          volume,
        };
      } catch {
        return { id, name, type, available: false, playback_state: 'idle', capabilities: [] };
      }
    }));
    return jsonResponse({ devices });
  });

  router.post('/_host/media-players/action', async (req: HTTPRequest): Promise<HTTPResponse> => {
    const body = chatBody(req);
    const target = (await targets()).find(candidate => candidate.id === body.id);
    if (!target) return jsonResponse({ error: 'unknown device' }, 404);
    if (!available(target)) return jsonResponse({ error: 'device unavailable' }, 503);
    const { account_id, device_id } = target.members[0];
    try {
      if (body.action === 'set_volume') {
        if (typeof body.volume !== 'number' || body.volume < 0 || body.volume > 1) {
          return jsonResponse({ error: 'invalid volume' }, 409);
        }
        const volume = Math.round(body.volume * 100);
        if (!await mina.setVolume(account_id, device_id, volume)) {
          return jsonResponse({ error: 'volume rejected' }, 503);
        }
        updateDeviceStatusCache(account_id, device_id, { volume, lockVolume: true });
        await groups.fanOutSetVolume(account_id, device_id, volume);
        return { statusCode: 204, body: '' };
      }

      const manager = players.get(account_id, device_id);
      if (!manager?.getCurrentSong() || JSON.stringify(manager.getTargets()) !== JSON.stringify(target.members)) {
        return jsonResponse({ error: 'playback target changed' }, 409);
      }
      for (const member of target.members) invalidate(member.account_id, member.device_id);
      let accepted: boolean;
      switch (body.action) {
        case 'play': {
          const state = manager.getStatus().state;
          if (state === 'stopped') return jsonResponse({ error: 'no playback to resume' }, 409);
          accepted = state === 'playing' || await manager.resumePlayback();
          break;
        }
        case 'pause': {
          const state = manager.getStatus().state;
          if (state === 'stopped') return jsonResponse({ error: 'no playback to pause' }, 409);
          accepted = await manager.pause(undefined, true);
          break;
        }
        case 'stop':
          accepted = await manager.stop(true, undefined, true);
          break;
        case 'next':
          manager.setAnnounceOnSongChange(false);
          accepted = await manager.next();
          break;
        case 'previous':
          manager.setAnnounceOnSongChange(false);
          accepted = await manager.previous();
          break;
        default:
          return jsonResponse({ error: 'unsupported action' }, 409);
      }
      if (!accepted) return jsonResponse({ error: 'device did not accept action' }, 503);
      for (const member of target.members) {
        const status = manager.getStatus();
        updateDeviceStatusCache(member.account_id, member.device_id, { state: status.state, position: status.position });
      }
      return { statusCode: 204, body: '' };
    } catch {
      return jsonResponse({ error: 'device unavailable' }, 503);
    }
  });
}
