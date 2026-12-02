import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIPv4 } from 'node:net';
import { Readable } from 'node:stream';
import type { HttpClient, HttpResponse } from '../src/seams/http';

const blocked = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) blocked.addSubnet(network, prefix, 'ipv4');

/** Keep the hostname for TLS and HTTP, but connect only to the checked DNS answer. */
export function publicGitHttp(): HttpClient {
  let active = 0;
  return {
    async request(req): Promise<HttpResponse> {
      const url = new URL(req.url);
      if (url.protocol !== 'https:' || url.port || url.username || url.password ||
          isIPv4(url.hostname) || url.hostname.startsWith('[')) throw new Error('Invalid Git HTTPS target.');
      if (active >= 4) throw new Error('Git transport is busy.');
      active++;
      let handedOff = false;
      try {
        const records = await lookup(url.hostname, { family: 4, all: true });
        req.signal.throwIfAborted();
        const address = records[0]?.address;
        if (address === undefined || records.some(ip => blocked.check(ip.address, 'ipv4'))) {
          throw new Error('Git DNS did not resolve exclusively to public IPv4.');
        }
        return await new Promise<HttpResponse>((resolve, reject) => {
          const outgoing = request(url, {
            method: req.method, headers: req.headers, signal: req.signal, agent: false, family: 4,
            lookup: (_hostname, _opts, cb) => cb(null, address, 4),
          }, (res) => {
            handedOff = true;
            res.once('close', () => { active--; });
            const body = Readable.toWeb(res) as unknown as ReadableStream<Uint8Array>;
            resolve({
              status: res.statusCode ?? 502,
              header: (name) => {
                const value = res.headers[name];
                return typeof value === 'string' ? value : null;
              },
              body,
            });
          });
          outgoing.once('error', reject);
          outgoing.end(req.body);
        });
      } finally {
        if (!handedOff) active--;
      }
    },
  };
}
