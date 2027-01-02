import { MediaPlayerError, registerMediaPlayerProvider } from '@songloft/plugin-sdk';
import type { MediaPlayerAction, MediaPlayerDevice, MediaPlayerQueueSummary, Router } from '@songloft/plugin-sdk';
import type { AccountManager } from '../account/manager';
import type { ConfigManager } from '../config/manager';
import type { GroupCoordinator } from '../group/coordinator';
import type { PlaylistManager, PlaylistManagerMap } from '../player/manager';
import type { MinaService } from '../service/service';
import type { DeviceTargetRef } from '../types';
import { loadMediaSongs, mediaOf } from '../player/media_source';
import { getServerHostStatus } from '../utils/server_host';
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
): Promise<void> {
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

  async function findTarget(id: string): Promise<Target> {
    const target = (await targets()).find(item => item.id === id);
    if (!target) throw new MediaPlayerError(404);
    if (!available(target)) throw new MediaPlayerError(503);
    return target;
  }

  function owns(target: Target, manager: PlaylistManager): boolean {
    const primary = target.members[0];
    const members = manager.getTargets();
    return players.get(primary.account_id, primary.device_id) === manager &&
      members.length === target.members.length && members.every((member, i) => key(member) === key(target.members[i]));
  }

  function activeSession(manager: PlaylistManager): string {
    const state = manager.getStatus().state;
    return state === 'paused' || state === 'playing' ? manager.getQueueIdentity().session_id : '';
  }

  function summary(manager: PlaylistManager): MediaPlayerQueueSummary {
    const status = manager.getStatus();
    return {
      revision: manager.getQueueIdentity().revision,
      total: manager.getSongs().length,
      current_index: status.current_index,
      playlist_id: status.playlist_id > 0 && status.playlist_id < Number.MAX_SAFE_INTEGER ? status.playlist_id : undefined,
    };
  }

  function saveStatus(target: Target, manager: PlaylistManager) {
    const status = manager.getStatus();
    for (const member of target.members) {
      updateDeviceStatusCache(member.account_id, member.device_id, {
        state: status.state, position: status.position, duration: status.duration,
      });
    }
  }

  function cancelVoice(target: Target) {
    for (const member of target.members) invalidate(member.account_id, member.device_id);
  }

  async function canReceive(): Promise<boolean> {
    return getServerHostStatus((await config.getConfig()).server_host) === 'ok';
  }

  async function describe(target: Target, acceptsMedia: boolean): Promise<MediaPlayerDevice> {
    const { id, name, type, members } = target;
    const base: MediaPlayerDevice = {
      id, name, type, available: false, capabilities: [], playback_state: 'idle', media: null,
      supported_sources: acceptsMedia ? ['song', 'playlist', 'queue', 'radio'] : [], queue_mode: 'provider',
      volume: null, position: null, duration: null, position_updated_at: null, playback_rate: null,
    };
    try {
      const [status] = await Promise.all(members.map(ref =>
        resolvePlayerStatus(players, mina, ref.account_id, ref.device_id)));
      const manager = players.get(members[0].account_id, members[0].device_id);
      if (!manager || !owns(target, manager)) return base;
      // An independent casting protocol owns this device until it releases
      // playback. Keep volume control but do not advertise an idle input.
      if (manager.isExternalPlayback()) {
        return { ...base, available: available(target), playback_state: 'playing', supported_sources: [],
          capabilities: ['set_volume'], volume: status.volume >= 0 && status.volume <= 100 ? status.volume / 100 : null };
      }
      const session = activeSession(manager);
      const song = session ? manager.getCurrentSong() : null;
      const capabilities: MediaPlayerDevice['capabilities'] = ['set_volume'];
      if (song) {
        capabilities.push('play', 'pause', 'stop', 'get_queue', 'play_at', 'set_play_mode');
        if (manager.getSongs().length > 1) capabilities.push('next', 'previous');
        if (song.type !== 'radio' && !song.is_live && song.duration > 3) capabilities.push('seek');
      }
      const playbackState = status.state === 'playing' || status.state === 'paused' ? status.state : 'idle';
      return {
        ...base, available: available(target), capabilities, playback_state: playbackState,
        session_id: session || undefined, queue: song ? summary(manager) : undefined,
        play_mode: song ? manager.getStatus().play_mode : undefined,
        media: song ? mediaOf(song) : null,
        position: song && status.position >= 0 ? status.position : null,
        duration: song && status.duration > 0 ? status.duration : null,
        position_updated_at: song && status.position >= 0 ? new Date().toISOString() : null,
        playback_rate: song ? (status.speed ?? 1) : null,
        volume: status.volume >= 0 && status.volume <= 100 ? status.volume / 100 : null,
      };
    } catch {
      return base;
    }
  }

  async function control(id: string, body: MediaPlayerAction): Promise<void> {
    const target = await findTarget(id);
    const { account_id, device_id } = target.members[0];
    const manager = players.get(account_id, device_id);
    if (body.session_id && (!manager || body.session_id !== activeSession(manager))) throw new MediaPlayerError(409);
    if (body.action === 'set_volume') {
      if (!Number.isFinite(body.volume) || body.volume < 0 || body.volume > 1) throw new MediaPlayerError(409);
      const volume = Math.round(body.volume * 100);
      if (!await mina.setVolume(account_id, device_id, volume)) throw new MediaPlayerError(503);
      updateDeviceStatusCache(account_id, device_id, { volume, lockVolume: true });
      await groups.fanOutSetVolume(account_id, device_id, volume);
      return;
    }
    const song = manager?.getCurrentSong();
    if (!manager || !song || !owns(target, manager) || !activeSession(manager)) throw new MediaPlayerError(409);
    const session = activeSession(manager);
    const current = () => owns(target, manager) && manager.getQueueIdentity().session_id === session;
    const state = manager.getStatus().state;
    if (body.action === 'play_at' && (body.queue_revision !== manager.getQueueIdentity().revision ||
      body.index < 0 || body.index >= manager.getSongs().length)) throw new MediaPlayerError(409);
    cancelVoice(target);
    let accepted: boolean;
    switch (body.action) {
      case 'play':
        accepted = state === 'playing' || await manager.resumePlayback({ isCurrent: current });
        break;
      case 'pause':
        accepted = state === 'paused' || await manager.pause(current, true);
        break;
      case 'stop':
        accepted = await manager.stop(true, current, true);
        break;
      case 'next':
      case 'previous':
      case 'play_at':
        manager.setAnnounceOnSongChange(false);
        accepted = body.action === 'play_at' ? await manager.playAtIndex(body.index, current) : await manager[body.action](current);
        break;
      case 'seek': {
        if (song.type === 'radio' || song.is_live || !(song.duration > 3)) throw new MediaPlayerError(409);
        accepted = await manager.replayCurrent(manager.deviceSeekPosition(body.position), current);
        if (accepted && state === 'paused' && current()) accepted = await manager.pause(current, true);
        break;
      }
      case 'set_play_mode':
        await manager.setPlayMode(body.play_mode);
        accepted = true;
        break;
      default: throw new MediaPlayerError(409);
    }
    if (!current()) throw new MediaPlayerError(409);
    if (!accepted) throw new MediaPlayerError(503);
    saveStatus(target, manager);
  }

  return registerMediaPlayerProvider(router, {
    async listDevices() {
      const acceptsMedia = await canReceive();
      return Promise.all((await targets()).map(target => describe(target, acceptsMedia)));
    },
    control,
    async play(id, request) {
      const target = await findTarget(id);
      const primary = target.members[0];
      if (!await canReceive()) throw new MediaPlayerError(409);
      const manager = await players.getOrCreate(primary.account_id, primary.device_id);
      const current = () => owns(target, manager) && !manager.isExternalPlayback();
      const revision = manager.getPlaybackRevision();
      const queue = manager.getQueueIdentity();
      const expected = request.expected_session_id;
      const ready = () => current() && revision === manager.getPlaybackRevision() &&
        manager.getQueueIdentity().session_id === queue.session_id && manager.getQueueIdentity().revision === queue.revision &&
        (expected === undefined || activeSession(manager) === expected);
      if (!ready()) throw new MediaPlayerError(409);
      const source = request.source;
      const input = source.type === 'playlist'
        ? { type: 'playlist' as const, source }
        : { type: 'songs' as const, songs: await loadMediaSongs(source, ready), index: source.type === 'queue' ? source.start_index : 0 };
      const latest = await findTarget(id);
      if (!ready() || !owns(latest, manager)) throw new MediaPlayerError(409);
      // Loading a playlist may yield to another request, including a restore
      // that replaces the queue without changing the playback timer.
      const beforeReplace = () => {
        if (!ready()) throw new MediaPlayerError(409);
        cancelVoice(target);
        manager.setAnnounceOnSongChange(false);
      };
      let accepted: boolean;
      if (input.type === 'playlist') {
        accepted = await manager.playDevicePlaylist(input.source.playlist_id, {
          songId: input.source.song_id, mode: request.play_mode, seekSeconds: request.position, isCurrent: current, beforeReplace,
        });
      } else {
        beforeReplace();
        accepted = await manager.playTemporaryQueue(input.songs, {
          startIndex: input.index,
          mode: request.play_mode ?? 'order', seekSeconds: request.position,
          artistQuery: '', isCurrent: current,
        });
      }
      if (!accepted || !current() || !activeSession(manager)) throw new MediaPlayerError(503);
      saveStatus(target, manager);
      return { session_id: activeSession(manager), playback_state: 'playing' };
    },
    async getQueue(id, query) {
      const target = await findTarget(id);
      const primary = target.members[0];
      const manager = players.get(primary.account_id, primary.device_id);
      if (!manager || !owns(target, manager) || !activeSession(manager) ||
          (query.session_id && query.session_id !== activeSession(manager)) ||
          (query.queue_revision && query.queue_revision !== manager.getQueueIdentity().revision)) {
        throw new MediaPlayerError(409);
      }
      const items = manager.getSongs().slice(query.offset, query.offset + query.limit)
        .map((song, i) => ({ index: query.offset + i, ...mediaOf(song), duration: song.duration > 0 ? song.duration : undefined }));
      return { ...summary(manager), session_id: activeSession(manager), items };
    },
  });
}
