import { cbc } from '@noble/ciphers/aes.js';
import { equalBytes } from '@noble/ciphers/utils.js';
import { hmac } from '@noble/hashes/hmac.js';
import { md5, sha1 } from '@noble/hashes/legacy.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { randomHex } from '../../utils/crypto';
import { concat, decode, label, u32, utf8, view } from './wire';

// These algorithms and ASCII encodings are fixed by the MiPlay wire formats.
// They are only used inside the local receiver session.
export function verifyLegacy(challenge: Uint8Array, answer: Uint8Array): void {
  const key = utf8(bytesToHex(md5(utf8('0.0.0.0'))));
  if (!equalBytes(answer, utf8(bytesToHex(hmac(sha1, key, challenge))))) {
    throw new Error('妙播连接认证失败');
  }
}

function checksum(data: Uint8Array): number {
  // CRC-32/MPEG-2, stored little-endian in SafetyData.
  let crc = -1;
  for (const byte of data) {
    crc ^= byte << 24;
    for (let bit = 0; bit < 8; bit++) crc = (crc << 1) ^ (crc < 0 ? 0x04c11db7 : 0);
  }
  return crc >>> 0;
}

function envelope(tag: 'cmd' | 'ack', value: object): Uint8Array {
  const body = utf8(JSON.stringify(value));
  return concat(label(tag), Uint8Array.of(30), u32(body.length), body);
}

function matchesEnvelope(tag: 'cmd' | 'ack', data: Uint8Array): boolean {
  return data.length >= 9 && data[0] === 3 && decode(data.subarray(1, 4)) === tag &&
    data[4] === 30 && view(data).getUint32(5) === data.length - 9;
}

function unpack(tag: 'cmd' | 'ack', data: Uint8Array): Record<string, unknown> {
  if (!matchesEnvelope(tag, data)) throw new Error('妙播认证消息格式错误');
  try {
    const result = JSON.parse(decode(data.subarray(9)));
    if (result && typeof result === 'object' && !Array.isArray(result)) return result;
  } catch { /* Do not include the peer's authentication payload in diagnostics. */ }
  throw new Error('妙播认证消息无效');
}

const profile = { authKeyType: '1', authAlgorithmType: '4', integrityType: '1', aesKeyType: '1', aesIvType: '2' };

export class SafetyChannel {
  private readonly material: Uint8Array;
  private readonly key: Uint8Array;
  private receiveIV?: Uint8Array;
  private sendIV: Uint8Array;
  private readonly challenge = randomHex(16);
  private verified = false;
  private answered = false;

  constructor(local: string, remote: string) {
    const endpoints = (local + remote).replace(/:/g, '').replace(/\d/g, n => 'abcdefghij'[+n]);
    this.material = utf8(bytesToHex(md5(utf8(endpoints))));
    this.key = this.material.slice(0, 16);
    // The two directions have independent CBC state.
    this.sendIV = this.key.slice();
  }

  negotiate(data: Uint8Array) {
    const offer = unpack('cmd', data);
    for (const [field, mask] of Object.entries(profile)) {
      const value = String(offer[field + 's']);
      if (!/^\d+$/.test(value) || Number(value) > 0xffffffff || !(Number(value) & +mask)) {
        throw new Error('手机不支持当前妙播认证方式');
      }
    }
    return {
      selection: envelope('ack', { result: '0', ...profile }),
      request: this.seal(envelope('cmd', { authMsg: this.challenge })),
    };
  }

  private sign(text: string): string {
    return bytesToHex(hmac(sha256, this.material, utf8(text)));
  }

  answer(data: Uint8Array): Uint8Array {
    const { authMsg } = unpack('cmd', this.open(data, 'cmd'));
    if (this.answered || typeof authMsg !== 'string' || !/^[a-f\d]{32}$/i.test(authMsg)) {
      throw new Error('妙播双向认证请求无效');
    }
    this.answered = true;
    return this.seal(envelope('ack', { result: '0', authMsgAck: this.sign(authMsg) }));
  }

  verify(data: Uint8Array): void {
    const { result, authMsgAck } = unpack('ack', this.open(data, 'ack'));
    if (this.verified || result !== '0' || typeof authMsgAck !== 'string' ||
        !equalBytes(utf8(authMsgAck), utf8(this.sign(this.challenge)))) throw new Error('妙播双向认证失败');
    this.verified = true;
  }

  get ready() { return this.verified && this.answered; }

  seal(data: Uint8Array): Uint8Array {
    const padding = 16 - data.length % 16;
    const padded = new Uint8Array(data.length + padding);
    padded.set(data);
    const body = cbc(this.key, this.sendIV, { disablePadding: true }).encrypt(padded);
    this.sendIV = body.slice(-16);
    const packet = concat(Uint8Array.of(0, 7, 1, 224, padding), new Uint8Array(4), body);
    view(packet).setUint32(5, checksum(body), true);
    return packet;
  }

  open(data: Uint8Array, tag?: 'cmd' | 'ack'): Uint8Array {
    const body = data.subarray(9), padding = data[4];
    if (!body.length || body.length % 16 || view(data).getUint32(0) !== 0x000701e0 ||
        padding < 1 || padding > 16 || view(data).getUint32(5, true) !== checksum(body)) {
      throw new Error('妙播数据校验失败');
    }
    // K70 Pro uses the type-1-compatible IV in both directions even after
    // negotiating type 2. Only the first authentication envelope selects the
    // inbound profile. All subsequent packets continue the same CBC chain.
    const ivs = this.receiveIV ? [this.receiveIV] : [this.material.subarray(16), this.key];
    for (const iv of ivs) {
      const plain = cbc(this.key, iv, { disablePadding: true }).decrypt(body);
      const payload = plain.subarray(0, plain.length - padding);
      if (!this.receiveIV && (!tag || !matchesEnvelope(tag, payload))) continue;
      if (plain.subarray(-padding).some(byte => byte !== 0)) throw new Error('妙播数据校验失败');
      this.receiveIV = body.slice(-16);
      return payload;
    }
    throw new Error('妙播认证消息格式错误');
  }
}
