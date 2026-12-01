export function peerIP(address: string): string {
  return address.replace(/^\[::ffff:([\d.]+)\]:\d+$/, '$1').replace(/^([\d.]+):\d+$/, '$1');
}

function ipv4(ip: string): number | null {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip)) return null;
  const octets = ip.split('.').map(Number);
  if (octets.some(n => n > 255) || octets.join('.') !== ip) return null;
  return octets.reduce((value, octet) => value * 256 + octet, 0);
}

function unicastIPv4(ip: string): number | null {
  const address = ipv4(ip);
  if (address === null) return null;
  const first = address >>> 24;
  return first > 0 && first < 224 ? address : null;
}

function subnet(value: string) {
  const match = value.match(/^([\d.]+)\/([1-9]\d?)$/);
  if (!match) return null;
  const address = ipv4(match[1]);
  const prefix = Number(match[2]);
  if (address === null || prefix > 32) return null;
  const mask = 0xffffffff << (32 - prefix);
  return { network: (address & mask) >>> 0, mask, prefix };
}

export function normalizeAllowedSubnets(input: unknown): string[] {
  if (!Array.isArray(input) || input.length > 16) throw new Error('请填写最多 16 个自定义 IPv4 网段');
  const normalized = input.map(value => {
    const range = typeof value === 'string' ? subnet(value.trim()) : null;
    if (!range) throw new Error('自定义网段须使用 IPv4 CIDR 格式，前缀长度为 1–32');
    const { network, prefix } = range;
    const ip = [network >>> 24, (network >>> 16) & 255, (network >>> 8) & 255, network & 255].join('.');
    return ip + '/' + prefix;
  });
  return [...new Set(normalized)];
}

export function isAllowedPeer(ip: string, allowedSubnets: readonly string[]): boolean {
  const address = unicastIPv4(ip);
  if (address === null) return false;
  const first = address >>> 24;
  const second = (address >>> 16) & 255;
  if (first === 10 || first === 127 || (first === 192 && second === 168)
    || (first === 172 && second >= 16 && second <= 31) || (first === 169 && second === 254)) return true;
  return allowedSubnets.some(value => {
    const range = subnet(value);
    return range !== null && ((address & range.mask) >>> 0) === range.network;
  });
}

export function httpURL(value: string): { host: string; path: string } {
  // Do not depend on the host's lightweight URL polyfill for authority parsing.
  const m = value.match(/^https?:\/\/([^/?#]+)([^#]*)$/i);
  if (!m || /[\s\\\x00-\x1f\x7f]/.test(value) || m[1].includes('@')) throw new Error('需要有效的 HTTP/HTTPS 地址');
  const authority = m[1].match(/^([a-z\d.-]+)(?::(\d+))?$/i);
  if (!authority || (authority[2] && (+authority[2] < 1 || +authority[2] > 65535))) throw new Error('不支持该地址');
  return { host: authority[1].toLowerCase(), path: m[2] || '/' };
}

export function validateBaseURL(value: string, allowedSubnets: readonly string[]): void {
  const { host, path } = httpURL(value);
  if (!value.startsWith('http://') || unicastIPv4(host) === null || host.startsWith('127.') || path.includes('?')) {
    throw new Error('服务器地址须为非回环的单播 HTTP IPv4 地址，可包含部署子路径');
  }
  if (!isAllowedPeer(host, allowedSubnets)) throw new Error('请将服务器所在的自定义 IPv4 网段添加到允许投放的网段');
}
