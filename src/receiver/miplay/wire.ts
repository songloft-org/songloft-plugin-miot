import { concatBytes } from '@noble/ciphers/utils.js';

export type Socket = Awaited<ReturnType<typeof songloft.net.tcpConnect>>;
export type Listener = Awaited<ReturnType<typeof songloft.net.tcpListen>>;
export interface ReceiverOptions {
  name: string;
  address: string;
  controlPort?: number;
  speakerAddress: string;
  phone: string;
}
export const CONTROL_PORT = 8899;
export const LIVE_PATH = '/miplay/live/';
export const concat = concatBytes;
export const utf8 = (value: string) => new TextEncoder().encode(value);
export const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
export const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
export const message = (e: unknown) => e instanceof Error ? e.message : String(e);
export const warn = (e: unknown) => songloft.log.warn('[MiPlay] ' + message(e));

export function incoming(data: string): Uint8Array {
  const raw = atob(data);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; ++i) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

export function u16(n: number) { return Uint8Array.of(n >>> 8, n); }
export function u32(n: number) { return Uint8Array.of(n >>> 24, n >>> 16, n >>> 8, n); }
export function label(value: string) {
  const bytes = utf8(value);
  if (bytes.length > 255) throw new Error('妙播字段过长');
  return concat(Uint8Array.of(bytes.length), bytes);
}

// Serialize reads while a previous command or pipe write is awaiting.
// read() consumes a complete record synchronously or returns undefined.
export class SerialInput {
  private draining = false;

  async drain(read: () => Promise<void> | undefined): Promise<void> {
    if (this.draining) return;
    this.draining = true;
    try {
      for (;;) {
        const next = read();
        if (!next) break;
        await next;
      }
    } finally { this.draining = false; }
  }
}

// TCP callbacks are push-based. Keep one bounded input window per socket.
export class Input extends SerialInput {
  private buffer = new Uint8Array(0);
  private start = 0;
  private end = 0;

  constructor(private limit: number) { super(); }

  get data(): Uint8Array { return this.buffer.subarray(this.start, this.end); }

  push(chunk: Uint8Array): void {
    const length = this.end - this.start;
    const size = length + chunk.length;
    if (size > this.limit) throw new Error('妙播接收缓冲已满');
    if (this.end + chunk.length > this.buffer.length) {
      if (size > this.buffer.length) {
        const next = new Uint8Array(Math.min(this.limit, Math.max(size, this.buffer.length * 2, 4096)));
        next.set(this.data);
        this.buffer = next;
      } else {
        this.buffer.copyWithin(0, this.start, this.end);
      }
      this.start = 0;
      this.end = length;
    }
    this.buffer.set(chunk, this.end);
    this.end += chunk.length;
  }

  take(size: number): Uint8Array {
    const result = this.buffer.slice(this.start, this.start + size);
    this.start += size;
    if (this.start === this.end) this.start = this.end = 0;
    return result;
  }
}

export async function cleanup(tasks: Promise<unknown>[]): Promise<void> {
  const results = await Promise.allSettled(tasks);
  const errors = results.flatMap(r => r.status === 'rejected' ? [message(r.reason)] : []);
  if (errors.length) throw new Error(errors.join('，'));
}
