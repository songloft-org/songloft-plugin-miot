/** The speaker must be able to reach this address from another machine. */
export function getServerHostStatus(host?: string): 'empty' | 'loopback' | 'ok' {
  if (!host?.trim()) return 'empty';
  // QuickJS has no browser URL parser. Strip the scheme, credentials and path
  // before splitting the port, including bracketed IPv6 authorities.
  const authority = host.trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
    .split(/[/?#]/, 1)[0].split('@').pop() || '';
  const hostname = authority.startsWith('[')
    ? authority.slice(1).split(']', 1)[0]
    : authority.split(':').length > 2 ? authority : authority.split(':', 1)[0].replace(/\.$/, '');
  if (!hostname) return 'empty';
  if (hostname === 'localhost' || hostname.startsWith('127.') ||
      hostname === '::1' || hostname === '0:0:0:0:0:0:0:1' ||
      hostname.startsWith('::ffff:127.') || hostname === '0.0.0.0' || hostname === '::') return 'loopback';
  return 'ok';
}
