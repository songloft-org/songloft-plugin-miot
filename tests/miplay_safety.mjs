// Independent simulated sender using Node's native crypto primitives.
import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto';

const offer = { authKeyTypes: 1, authAlgorithmTypes: 4, integrityTypes: 1, aesKeyTypes: 1, aesIvTypes: 2 };

function checksum(bytes) {
  let value = 0xffffffff;
  for (const byte of bytes) {
    for (let bit = 7; bit >= 0; bit--) {
      const flag = (value >>> 31) ^ ((byte >> bit) & 1);
      value = (value << 1) ^ (flag * 0x04c11db7);
    }
  }
  return value >>> 0;
}

export function envelope(tag, value) {
  const json = JSON.stringify(value);
  const data = Buffer.alloc(9 + Buffer.byteLength(json));
  data.write('\x03' + tag + '\x1e', 0);
  data.writeUInt32BE(data.length - 9, 5);
  data.write(json, 9);
  return data;
}

export function sender(server, phone, ivMode = 'type-2') {
  const material = (server + phone).replaceAll(':', '').replace(/\d/g, d => String.fromCharCode(97 + Number(d)));
  const secret = Buffer.from(createHash('md5').update(material).digest('hex'));
  const key = secret.subarray(0, 16);
  const sendIV = ivMode === 'type-1-compat' ? key : secret.subarray(16);
  const send = createCipheriv('aes-128-cbc', key, sendIV).setAutoPadding(false);
  const receive = createDecipheriv('aes-128-cbc', key, key).setAutoPadding(false);
  function seal(value) {
    const pad = 16 - value.length % 16;
    const body = send.update(Buffer.concat([value, Buffer.alloc(pad)]));
    const header = Buffer.from([0, 7, 1, 224, pad, 0, 0, 0, 0]);
    header.writeUInt32LE(checksum(body), 5);
    return Buffer.concat([header, body]);
  }
  function open(value) {
    const body = value.subarray(9);
    assert.equal(value.readUInt32LE(5), checksum(body));
    return receive.update(body).subarray(0, -value[4]);
  }
  const sign = text => createHmac('sha256', secret).update(text).digest('hex');
  const challenge = randomBytes(16).toString('hex');
  return {
    offer: envelope('cmd', offer), seal, open,
    challenge: () => seal(envelope('cmd', { authMsg: challenge })),
    answer(packet) {
      const request = JSON.parse(open(packet).subarray(9));
      assert.match(request.authMsg, /^[a-f0-9]{32}$/);
      return seal(envelope('ack', { result: '0', authMsgAck: sign(request.authMsg) }));
    },
    verify(packet) {
      const value = JSON.parse(open(packet).subarray(9));
      assert.ok(value.result === '0' && value.authMsgAck === sign(challenge));
    },
  };
}
