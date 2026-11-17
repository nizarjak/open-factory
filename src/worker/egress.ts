/**
 * An allowlisting forward proxy: the enforcement point of a run's network policy.
 *
 * The worker starts one per restricted run and points the agent's process at it through the
 * usual proxy variables. A request to a host the policy does not allow is refused and noted on
 * the run. In the Docker backend the container can additionally be put on a network with no
 * other route out (`worker.docker.network`), which makes the proxy the only way out; without
 * that, and in the direct backend, a program that ignores the proxy variables is not stopped.
 */
import http from 'node:http';
import net from 'node:net';

export interface EgressProxy { port: number; blocked: Set<string>; close(): Promise<void> }

export function startEgressProxy(allowed: string[], onBlocked: (host: string) => void = () => undefined): Promise<EgressProxy> {
  const allow = new Set(allowed.map((h) => h.toLowerCase()));
  const blocked = new Set<string>();
  const ok = (host: string) => {
    const h = host.toLowerCase().replace(/^\[|\]$/g, '');
    if (allow.has(h)) return true;
    if (!blocked.has(h)) {
      blocked.add(h);
      onBlocked(h);
    }
    return false;
  };
  const refuse = (host: string) => `Blocked by the factory's network policy: ${host} is not an allowed host.\n`;

  // Plain HTTP: forward the request when its host is allowed.
  const server = http.createServer((req, res) => {
    let target: URL;
    try {
      target = new URL(req.url ?? '');
    } catch {
      res.writeHead(400).end('this proxy only forwards absolute URLs\n');
      return;
    }
    if (!ok(target.hostname)) {
      res.writeHead(403, { 'content-type': 'text/plain' }).end(refuse(target.hostname));
      return;
    }
    const headers = { ...req.headers };
    delete headers['proxy-connection'];
    const out = http.request({ host: target.hostname, port: target.port || 80, path: `${target.pathname}${target.search}`, method: req.method, headers }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    out.on('error', () => res.writeHead(502).end('upstream error\n'));
    req.pipe(out);
  });
  // HTTPS and anything else tunnelled with CONNECT.
  server.on('connect', (req, client: net.Socket, head) => {
    const [host, port = '443'] = (req.url ?? '').replace(/^\[([^\]]+)\]/, '$1').split(/:(?=\d+$)/);
    if (!ok(host)) {
      client.end(`HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n\r\n${refuse(host)}`);
      return;
    }
    const upstream = net.connect(Number(port), host, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(client);
      client.pipe(upstream);
    });
    upstream.on('error', () => client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'));
    client.on('error', () => upstream.destroy());
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    // Listening on every interface lets a container reach the proxy through the host gateway.
    server.listen(0, '0.0.0.0', () => resolve({
      port: (server.address() as net.AddressInfo).port, blocked,
      close: () => new Promise<void>((done) => { server.closeAllConnections?.(); server.close(() => done()); }),
    }));
  });
}

/** Proxy variables as the common tools read them. */
export function proxyEnv(host: string, port: number, noProxy: string[] = []): Record<string, string> {
  const url = `http://${host}:${port}`;
  const none = ['localhost', '127.0.0.1', ...noProxy].join(',');
  return { HTTP_PROXY: url, HTTPS_PROXY: url, http_proxy: url, https_proxy: url, ALL_PROXY: url, NO_PROXY: none, no_proxy: none };
}
