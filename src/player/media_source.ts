import { MediaPlayerError } from '@songloft/plugin-sdk';
import type { MediaPlayerMedia, MediaPlayerSource } from '@songloft/plugin-sdk';
import { callHostAPI } from '../utils/http';
import type { Song } from './manager';

export function mediaOf(song: Song): MediaPlayerMedia {
  return {
    song_id: song.id > 0 ? song.id : undefined,
    title: song.title,
    artist: song.artist,
    album: song.album ?? '',
    cover_url: song.id > 0 ? '/api/v1/songs/' + song.id + '/cover' : null,
    is_live: song.type === 'radio' || song.is_live,
  };
}

// Only resolve library IDs. The host supplies the playback projection, never a
// user-provided device URL. Re-expand duplicates in the requested order.
export async function loadMediaSongs(source: Exclude<MediaPlayerSource, { type: 'playlist' }>, current: () => boolean): Promise<Song[]> {
  const ids = source.type === 'queue' ? source.song_ids : [source.song_id];
  const result: Song[] = [];
  for (let offset = 0; offset < ids.length; offset += 200) {
    const batch = ids.slice(offset, offset + 200);
    const page = await callHostAPI<{ songs: Record<string, Song> }>(
      'POST', '/api/v1/songs/batch', { ids: batch, view: 'playback' }, { timeoutMs: 5000 },
    );
    if (!current()) throw new MediaPlayerError(409);
    for (const id of batch) {
      const song = page.songs[id];
      if (!song || song.id !== id) throw new MediaPlayerError(404);
      if (source.type !== 'queue' && (source.type === 'radio') !== (song.type === 'radio')) {
        throw new MediaPlayerError(409);
      }
      result.push({ ...song });
    }
  }
  return result;
}
