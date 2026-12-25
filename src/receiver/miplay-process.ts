type ControlSocket = Awaited<ReturnType<typeof songloft.net.tcpConnect>>;

export interface ReceiverOptions { name: string; address: string; phone: string; }
export interface MiPlayStats { connected: boolean; frames: number; bytes: number; readers: number; problem: string; }
export type MiPlayEvent =
  | { event: 'play' | 'stop'; stream: string }
  | { event: 'volume'; stream: string; value: number }
  | { event: 'getVolume'; request: number }
  | ({ event: 'status' } & MiPlayStats);

const PROGRAM = 'miplay-receiver';
const LOOPBACK = '127.0.0.1';
const PROTOCOL = 1;

function receiverArgs(action: string, { name, address, phone }: ReceiverOptions): string[] {
  // The receiver has no need for account IDs, speaker IDs or a Songloft token.
  return [action, JSON.stringify({ name, address, phone })];
}

export function installed(): Promise<boolean> {
  return songloft.command.exists(PROGRAM);
}

async function invoke(options: ReceiverOptions, nonce?: string): Promise<{ arch: string; port: number }> {
  if (!await installed()) throw new Error('未安装接收程序，请将 miplay-receiver 放入 jsplugins_data/miot/bin');
  const result = await songloft.command.exec(PROGRAM, receiverArgs(nonce ? 'launch' : 'check', options), {
    timeout: 10000, env: nonce ? { MIPLAY_NONCE: nonce } : undefined,
  });
  if (result.exitCode !== 0) throw new Error(result.stderr.trim() || '妙播接收程序执行失败');
  const info = JSON.parse(result.stdout);
  if (info?.protocol !== PROTOCOL || typeof info.arch !== 'string' || !info.arch) {
    throw new Error('妙播接收程序版本不兼容');
  }
  if (nonce && (!Number.isInteger(info.port) || info.port < 1 || info.port > 65535)) {
    throw new Error('妙播接收程序未报告本机控制端口');
  }
  return { arch: info.arch, port: info.port };
}

export async function checkReceiver(options: ReceiverOptions): Promise<string> {
  return (await invoke(options)).arch;
}

function parseEvent(msg: any): MiPlayEvent {
  const count = (v: unknown) => Number.isSafeInteger(v) && Number(v) >= 0;
  if (msg.event === 'status' && typeof msg.connected === 'boolean' &&
      count(msg.frames) && count(msg.bytes) && count(msg.readers) && typeof msg.problem === 'string') {
    return { event: 'status', connected: msg.connected, frames: msg.frames, bytes: msg.bytes, readers: msg.readers, problem: msg.problem };
  }
  if (msg.event === 'getVolume' && count(msg.request)) return { event: 'getVolume', request: msg.request };
  // Never accept arbitrary media URLs from a receiver.
  if (typeof msg.stream === 'string' && /^[a-f0-9]{40}$/.test(msg.stream)) {
    if (msg.event === 'play' || msg.event === 'stop') return { event: msg.event, stream: msg.stream };
    if (msg.event === 'volume' && count(msg.value) && msg.value <= 100) {
      return { event: 'volume', stream: msg.stream, value: msg.value };
    }
  }
  throw new Error('妙播接收程序返回了无效事件');
}

function decode(bytes: string): any {
  const text = new TextDecoder().decode(Uint8Array.from(bytes, ch => ch.charCodeAt(0)));
  return JSON.parse(text);
}

// The launcher returns the bound loopback port. Its worker exits on EOF,
// including when Songloft exits without onDeinit. Audio never enters QuickJS.
export class MiPlayProcess {
  private socket?: ControlSocket;
  private closing = false;
  private closed = false;
  private exiting = false;
  private onExit?: () => void;

  constructor(private receive: (event: MiPlayEvent) => void, private failed: (message: string) => void) {}

  async start(options: ReceiverOptions): Promise<string> {
    const nonce = crypto.randomBytes(24).toString('hex');
    const { arch, port } = await invoke(options, nonce);
    const socket = this.socket = await songloft.net.tcpConnect(LOOPBACK, port, { timeout: 3000 });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending = '', ready = false, failed = false;
    try {
      await new Promise<void>((resolve, reject) => {
        const fail = (reason: string) => {
          if (this.closing || failed) return;
          failed = true;
          if (!ready) reject(new Error(reason));
          else this.failed(reason);
        };
        timer = setTimeout(() => reject(new Error('等待妙播广播就绪超时')), 10000);
        socket.onClose(() => {
          this.closed = true;
          this.onExit?.();
          fail('妙播接收程序已断开');
        });
        socket.onData(chunk => {
          if (failed || this.closing) return;
          try {
            pending += atob(chunk);
            let end: number;
            while ((end = pending.indexOf('\n')) >= 0) {
              if (end > 8192) throw new Error('妙播控制消息过长');
              const line = pending.slice(0, end);
              pending = pending.slice(end + 1);
              const msg = decode(line);
              if (msg.event === 'error') {
                this.exiting = true;
                fail(typeof msg.message === 'string' ? msg.message : '妙播接收失败');
                return;
              }
              if (!ready) {
                if (msg.event !== 'ready' || msg.protocol !== PROTOCOL) throw new Error('未确认妙播广播');
                ready = true;
                resolve();
              } else {
                this.receive(parseEvent(msg));
              }
            }
            if (pending.length > 8192) throw new Error('妙播控制消息过长');
          } catch { fail('无法解析妙播控制消息'); }
        });
        void socket.send(JSON.stringify({ nonce }) + '\n').catch(reject);
      });
      return arch;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async volume(request: number, value: number): Promise<void> {
    if (this.closing || this.closed) return;
    await this.socket!.send(JSON.stringify({ request, value }) + '\n');
  }

  async close(): Promise<void> {
    this.closing = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      if (this.socket && !this.closed) {
        const exited = new Promise<void>((resolve, reject) => {
          this.onExit = resolve;
          timer = setTimeout(() => reject(new Error('妙播接收程序未正常退出')), 5000);
        });
        if (this.exiting) await exited;
        else await Promise.all([this.socket.send('{"shutdown":true}\n'), exited]);
      }
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      await this.socket?.close();
    }
  }
}
