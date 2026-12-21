import { artistCreditKeys, prepareVoiceField, type VoiceField } from './song_match';

export interface VoiceTrack {
  id: number;
  title: string;
  artist: string;
  titleLower: string;
  artistLower: string;
}

export interface VoiceIndexEntry {
  key: string;
  track: VoiceTrack;
  title: VoiceField;
  artist: VoiceField;
  order: number;
  positions?: Map<number, number>;
}

function trackKey(track: VoiceTrack): string {
  return track.titleLower.length + ':' + track.titleLower + track.artistLower;
}

function exactKeys({ title, artist, track }: VoiceIndexEntry): Set<string> {
  const keys = new Set([title.text]);
  if (artist.text) {
    keys.add(title.text + artist.text);
    keys.add(artist.text + title.text);
  }
  for (const credit of artistCreditKeys(track.artist)) {
    keys.add('artist:' + credit);
  }
  return keys;
}

/** One entry per song ID and distinct searchable metadata, even across many playlists. */
export class VoiceSongIndex {
  private readonly byId = new Map<number, Map<string, VoiceIndexEntry>>();
  private readonly byExactKey = new Map<string, Set<VoiceIndexEntry>>();
  readonly entries = new Set<VoiceIndexEntry>();

  find(track: VoiceTrack): VoiceIndexEntry | undefined {
    return this.byId.get(track.id)?.get(trackKey(track));
  }

  forSong(id: number): Iterable<VoiceIndexEntry> {
    return this.byId.get(id)?.values() ?? [];
  }

  hasEquivalent(entry: VoiceIndexEntry): boolean {
    return this.byId.get(entry.track.id)?.has(entry.key) ?? false;
  }

  add(track: VoiceTrack, order = 0, prepared?: VoiceIndexEntry): VoiceIndexEntry {
    const key = trackKey(track);
    let variants = this.byId.get(track.id);
    if (!variants) {
      variants = new Map();
      this.byId.set(track.id, variants);
    }
    const existing = variants.get(key);
    if (existing) return existing;

    const entry: VoiceIndexEntry = {
      key,
      track,
      order,
      title: prepared?.title ?? prepareVoiceField(track.titleLower),
      artist: prepared?.artist ?? prepareVoiceField(track.artistLower, [track.artist]),
    };
    variants.set(key, entry);
    this.entries.add(entry);
    for (const value of exactKeys(entry)) {
      let matches = this.byExactKey.get(value);
      if (!matches) {
        matches = new Set();
        this.byExactKey.set(value, matches);
      }
      matches.add(entry);
    }
    return entry;
  }

  delete(entry: VoiceIndexEntry): void {
    const variants = this.byId.get(entry.track.id);
    variants?.delete(entry.key);
    if (!variants?.size) this.byId.delete(entry.track.id);
    this.entries.delete(entry);
    for (const value of exactKeys(entry)) {
      const matches = this.byExactKey.get(value);
      matches?.delete(entry);
      if (!matches?.size) this.byExactKey.delete(value);
    }
  }

  *findExact(keys: Iterable<string>): Iterable<VoiceIndexEntry> {
    for (const key of keys) {
      yield* this.byExactKey.get(key) ?? [];
    }
  }

  findExactArtist(artist: string): Iterable<VoiceIndexEntry> {
    const [credit] = artistCreditKeys(artist);
    return credit ? this.byExactKey.get('artist:' + credit) ?? [] : [];
  }
}
