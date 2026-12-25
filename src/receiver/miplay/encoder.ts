type Transcode = Awaited<ReturnType<typeof songloft.transcode.openStream>>;
export const PRESET = 'mp3-192k';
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

  async write(data: Uint8Array) {
    if (this.closing) return;
    if (!this.start) {
      this.start = openEncoder().then(stream => {
        this.output = this.read(stream);
        void this.output.catch(e => { if (!this.closing) this.fail(e); });
        return stream;
      });
    }
    const stream = await this.start;
    if (!this.closing) await stream.write(data);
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
        await this.output; // result() must precede cancel() on normal EOF.
      }
    } finally { await stream.cancel(); }
  }
}
