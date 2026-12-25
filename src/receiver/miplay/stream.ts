import type { HTTPRequest, HTTPResponse } from '@songloft/plugin-sdk';
import { isAllowedPeer, peerIP } from '../network';
import { cleanup, LIVE_PATH, warn } from './wire';

type ResponseStream = ReturnType<NonNullable<HTTPRequest['createStream']>>;
type Chunk = { data: string; size: number };
export const MAX_READERS = 8; // Host HTTP response-stream quota, independent of TCP sockets.
const HISTORY_BYTES = 48 * 1024;
const JOIN_BYTES = 192 * 1024;
const QUEUE_BYTES = 256 * 1024;
const IDLE_MS = 30_000;
const HEADERS = {
  'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store', 'Accept-Ranges': 'none',
  'transferMode.dlna.org': 'Streaming',
  'contentFeatures.dlna.org': 'DLNA.ORG_PN=MP3;DLNA.ORG_OP=00;DLNA.ORG_CI=1;DLNA.ORG_FLAGS=01700000000000000000000000000000',
};

class Reader {
  private queue: Chunk[] = [];
  private pending = 0;
  private sending = false;
  private ending = false;
  private closed = false;
  private lastWrite = Date.now();
  private timer?: ReturnType<typeof setTimeout>;
  ready = false;

  constructor(
    private handle: ResponseStream, private remove: () => void,
    private report: (reason: string) => void,
  ) {}

  async start() {
    this.handle.onClose(({ reason }) => {
      if (this.closed) return;
      this.detach();
      if (reason === 'write timeout') this.report('音箱读取妙播超时');
    });
    await this.handle.respond({ status: 200, headers: HEADERS });
    if (this.closed) return;
    this.ready = true;
    this.checkIdle();
    this.send();
  }

  private checkIdle() {
    if (this.closed) return;
    const remaining = IDLE_MS - (Date.now() - this.lastWrite);
    if (remaining > 0) this.timer = setTimeout(() => this.checkIdle(), remaining);
    else this.drop('妙播音频长时间无数据，已结束本次拉流');
  }

  offer(chunk: Chunk) {
    if (this.closed || this.ending) return;
    if (this.pending + chunk.size > QUEUE_BYTES) return this.drop('音箱读取过慢，已断开该拉流连接');
    this.queue.push(chunk);
    this.pending += chunk.size;
    this.send();
  }

  finish() {
    this.ending = true;
    this.send();
  }

  private send() {
    if (!this.ready || this.sending || this.closed) return;
    this.sending = true;
    void this.flush().catch(e => this.failed(e));
  }

  private async flush() {
    while (this.queue.length && !this.closed) {
      const next = this.queue.shift()!;
      await this.handle.write(next.data, { base64: true });
      this.lastWrite = Date.now();
      this.pending -= next.size;
    }
    this.sending = false;
    if (this.ending && !this.closed) {
      await this.handle.end();
      this.detach();
    }
  }

  private failed(e: unknown) {
    if (this.closed) return;
    warn(e);
    this.drop('音箱拉流连接已中断');
  }

  private drop(reason: string) {
    this.report(reason);
    void this.abort().catch(warn);
  }

  private detach() {
    this.closed = true;
    clearTimeout(this.timer);
    this.remove();
    this.queue.length = 0;
  }

  async abort() {
    if (this.closed) return;
    this.detach();
    await this.handle.abort();
  }
}

export class Streams {
  private clients = new Set<Reader>();
  private live?: { id: string; history: Chunk[]; bytes: number; joining: boolean };

  constructor(private report: (error: string) => void, private expected: number) {}

  get readers(): number {
    let count = 0;
    for (const c of this.clients) if (c.ready) count++;
    return count;
  }

  async handle(req: HTTPRequest): Promise<HTTPResponse> {
    const stream = this.live;
    if (!stream || req.path !== LIVE_PATH + stream.id + '.mp3' ||
        (req.method !== 'GET' && req.method !== 'HEAD') || !isAllowedPeer(peerIP(req.remoteAddr || ''), [])) {
      return { statusCode: 404 };
    }
    if (req.method === 'HEAD') return { statusCode: 200, headers: HEADERS };
    if (!req.createStream || this.clients.size >= MAX_READERS) return { statusCode: 503 };

    // createStream starts an async bridge call. Confirm only the headers before
    // returning, or the host can finalize an unopened request with HTTP 503.
    // The write loop is detached and never occupies the request worker.
    const handle = req.createStream({ writeTimeoutMs: 4000 });
    const reader = new Reader(handle, () => this.clients.delete(reader), this.report);
    this.clients.add(reader);
    for (const part of stream.history) reader.offer(part);
    if (this.clients.size >= this.expected) stream.joining = false;
    try { await reader.start(); }
    catch (e) {
      warn(e);
      await reader.abort().catch(warn);
      return { statusCode: 503 };
    }
    // SDK 2.32 exposes createStream but omits its handle from HTTPResponse.
    return handle as HTTPResponse;
  }

  publish(id: string, data: string): number {
    if (!this.live) this.live = { id, history: [], bytes: 0, joining: this.expected > 1 };
    if (this.live.id !== id) throw new Error('妙播直播会话已更换');
    const size = data.length / 4 * 3 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
    const chunk = { data, size };
    const stream = this.live;
    stream.history.push(chunk);
    stream.bytes += size;
    // FFmpeg may release the probe window in one burst. Preserve the first
    // reader's starting point while the rest of the group connects. Return
    // to a short live window after that, including for later reconnects.
    const limit = stream.joining && this.clients.size ? JOIN_BYTES : HISTORY_BYTES;
    while (stream.bytes > limit) stream.bytes -= stream.history.shift()!.size;
    for (const client of this.clients) client.offer(chunk);
    return size;
  }

  finish(id: string): void {
    if (this.live?.id !== id) return;
    this.live = undefined;
    for (const client of this.clients) client.finish();
  }

  async close() {
    this.live = undefined;
    await cleanup([...this.clients].map(client => client.abort()));
  }
}
