type Transcode = Awaited<ReturnType<typeof songloft.transcode.openStream>>;
export const PRESET = 'mp3-192k';
// DRAIN_TIMEOUT_MS bounds the wait after EOF. A host encoder that never settles
// would otherwise hang shutdown and keep the plugin worker busy.
const DRAIN_TIMEOUT_MS = 8000;
export const openEncoder = () => songloft.transcode.openStream({
  input: { format: 'mpegts', codec: 'aac' }, output: { preset: PRESET },
});

// One host-managed encoder for all speakers. The WFD reader serializes input
// writes. Pass the base64 output straight to the host HTTP streams.
export class Encoder {
  private start?: Promise<Transcode>;
  private output?: Promise<void>;
  private closing = false;
  private cancelled = false;

  constructor(
    private publish: (data: string) => void,
    private fail: (error: unknown) => void,
  ) {}

  async write(data: string) {
    if (this.closing) return;
    if (!this.start) {
      this.start = openEncoder().then(stream => {
        this.output = this.read(stream);
        void this.output.catch(e => { if (!this.closing) this.fail(e); });
        return stream;
      });
    }
    const stream = await this.start;
    if (!this.closing) await stream.write(data, { base64: true });
  }

  private async read(stream: Transcode) {
    while (!this.cancelled) {
      const data = await stream.read({ base64: true });
      if (this.cancelled) return;
      if (data === null) break;
      if (typeof data !== 'string') throw new Error('宿主转码数据格式无效');
      if (data) this.publish(data);
    }
    if (this.cancelled) return;
    const result = await stream.result();
    if (!this.closing || result.exitCode !== 0 || result.error) {
      const detail = result.error || result.stderr.trim().slice(-300);
      throw new Error('宿主转码中断，退出码 ' + result.exitCode + '。' + detail);
    }
  }

  async close(drain: boolean): Promise<void> {
    this.closing = true;
    this.cancelled = !drain;
    if (!this.start) return;
    const stream = await this.start;
    try {
      if (drain) {
        await stream.closeInput();
        // result() must precede cancel() on normal EOF.
        const output = this.output;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const drained = await Promise.race([
            (output ?? Promise.resolve()).then(() => true),
            new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), DRAIN_TIMEOUT_MS); }),
          ]);
          if (!drained) throw new Error('宿主转码未在限时内收尾');
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
    } finally { await stream.cancel(); }
  }
}
