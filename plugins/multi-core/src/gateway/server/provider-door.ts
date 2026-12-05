// ---------------------------------------------------------------------------
// The provider door: the gateway as the HTTPS proxy of a CLI it starts.
//
// Claude Code reaches the gateway through the front door (front-door.ts) for its own API
// host. A native CLI that Multi starts can reach it the same way, so that Multi can stand
// in for a subagent of that CLI: the CLI stays signed in to its own service and sends its
// own requests, and the gateway passes them on untouched, except the few its provider
// answers itself (a stand-in subagent's model calls, which never leave the machine).
//
// - A CLI gets `HTTPS_PROXY=http://<key>@127.0.0.1:<port>`: the key (DoorKey) names the
//   process and opens nothing else; it is checked on every CONNECT.
// - CONNECT with a key to a host its provider declares (ProviderDoorHandler.hosts) ends
//   in TLS here, with a certificate for that host that only that CLI trusts (`ca`). Its
//   requests go to the provider's handler, never to the gateway's own routes.
// - CONNECT with a key to any other host is a byte tunnel, through the user's own proxy
//   when one is set. Without a key, the door claims nothing.
// ---------------------------------------------------------------------------

import { randomBytes } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import tls from 'node:tls';
import { createGunzip, gunzipSync } from 'node:zlib';
import { claimedConnects, openTunnel } from './front-door.ts';
import { type ServerCertificate, selfSignedCertificate } from './self-signed.ts';

/** One decrypted request from a CLI, as its provider's handler sees it. */
export interface DoorRequest {
  /** The key of the process that sent it. */
  key: string;
  host: string;
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  /** The body as sent, decompressed when the CLI compressed it. */
  body: Buffer;
  /** For an answer of the handler's own; streamed as it likes. */
  res: http.ServerResponse;
}

/**
 * Watches a passed-on response as it streams back to the CLI, decoded. Each chunk reaches
 * the tap before the CLI; `end` is called exactly once, with `complete` false when the
 * response failed or the CLI gave up on it.
 */
export interface DoorTap {
  chunk(data: Buffer): void;
  end(complete: boolean): void;
}

/** What a provider declares: the hosts it reads, and what it does with their requests. */
export interface ProviderDoorHandler {
  hosts: readonly string[];
  /**
   * `answered` when the handler wrote the response itself; otherwise the request goes on
   * to its host untouched, and a tap, if returned, sees the response.
   */
  handle(request: DoorRequest): Promise<'answered' | DoorTap | undefined>;
}

/** What a CLI process is started with to come through the door. */
export interface DoorKey {
  key: string;
  /** For `HTTPS_PROXY`. */
  proxyUrl: string;
  /** PEM certificates the CLI must trust for the decrypted hosts. */
  certificates: string;
  /** The process is gone: its key opens nothing more. */
  release(): void;
}

/** A provider's way to its door, when the gateway has one for it. */
export interface DoorAccess {
  open(): DoorKey;
}

type Owner = { provider: string; key: string; host: string };

const STRIPPED = new Set([
  'proxy-authorization',
  'proxy-connection',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'upgrade',
]);

function refuse(socket: Duplex, status: string) {
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

/** The key in a CONNECT's `Proxy-Authorization: Basic <key:>`. */
function keyOf(req: http.IncomingMessage): string | undefined {
  const value = req.headers['proxy-authorization'];
  const match = typeof value === 'string' ? /^Basic\s+(\S+)$/i.exec(value) : null;
  if (!match) {
    return undefined;
  }
  const decoded = Buffer.from(match[1], 'base64').toString('utf8');
  const user = decoded.split(':')[0];
  try {
    return decodeURIComponent(user);
  } catch {
    return user;
  }
}

function target(authority: string | undefined): { host: string; port: number } | undefined {
  if (!authority) {
    return undefined;
  }
  try {
    const url = new URL(`http://${authority}`);
    const port = Number(url.port || 443);
    const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return host && Number.isInteger(port) && port > 0 ? { host, port } : undefined;
  } catch {
    return undefined;
  }
}

/** A model call's request is a conversation; this bounds what one held in memory can be. */
const maximumBodyBytes = 64 * 1024 * 1024;

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maximumBodyBytes) {
        req.destroy(new Error('Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
    req.on('close', () => reject(new Error('The request closed before its body ended')));
  });
}

/** What the handler reads: a gzip body decompressed, any other left as it is. */
function decodedBody(body: Buffer, headers: http.IncomingHttpHeaders): Buffer {
  if (!/gzip/i.test(String(headers['content-encoding'] ?? ''))) {
    return body;
  }
  try {
    return gunzipSync(body);
  } catch {
    return body;
  }
}

/** A tunnel to the machine itself would reach the gateway, or anything else local, by the CLI's key. */
function local(host: string): boolean {
  return (
    host === 'localhost' ||
    (net.isIP(host) !== 0 && /^(?:127\.|::1$|0\.|::$|::ffff:127\.)/.test(host))
  );
}

/** The doors of every provider that declares one, on one gateway server. */
export class ProviderDoors {
  private readonly handlers = new Map<string, ProviderDoorHandler>();
  private readonly keys = new Map<string, string>();
  private readonly certificates = new Map<
    string,
    ServerCertificate & { context: tls.SecureContext }
  >();
  private readonly owners = new WeakMap<object, Owner>();
  private readonly decrypted: http.Server;
  private port: number | undefined;
  private readonly env: NodeJS.ProcessEnv;

  constructor(env: NodeJS.ProcessEnv) {
    this.env = env;
    this.decrypted = http.createServer((req, res) => {
      void this.serve(req, res).catch(() => {
        // A failure after the answer began must not read as its clean end.
        if (res.headersSent) {
          res.destroy();
          return;
        }
        res.writeHead(502);
        res.end();
      });
    });
    // A held answer can take many minutes; the CLI decides when it gives up.
    this.decrypted.requestTimeout = 0;
    this.decrypted.headersTimeout = 0;
    this.decrypted.keepAliveTimeout = 0;
  }

  register(provider: string, handler: ProviderDoorHandler) {
    this.handlers.set(provider, handler);
  }

  /** The gateway listens on `port` now; keys made from here name it. */
  bind(port: number) {
    this.port = port;
  }

  /**
   * Serves CONNECT on `server` ahead of the front door, which opens later or never: a
   * CONNECT no door claims is the front door's, and refused when it is closed.
   */
  listen(server: http.Server) {
    server.on('connect', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
      if (!this.claim(req, socket, head) && server.listenerCount('connect') === 1) {
        socket.on('error', () => socket.destroy());
        refuse(socket, '403 Forbidden');
      }
    });
  }

  /** The way in for `provider`'s processes, when it declares a door. */
  access(provider: string): DoorAccess | undefined {
    const handler = this.handlers.get(provider);
    if (!handler) {
      return undefined;
    }
    return {
      open: () => {
        if (this.port === undefined) {
          throw new Error('The gateway is not listening yet');
        }
        const key = randomBytes(24).toString('hex');
        this.keys.set(key, provider);
        return {
          key,
          proxyUrl: `http://${key}@127.0.0.1:${this.port}`,
          certificates: handler.hosts
            .map((host) => `${this.certificate(host).cert.trim()}\n`)
            .join(''),
          release: () => this.keys.delete(key),
        };
      },
    };
  }

  private certificate(host: string) {
    let certificate = this.certificates.get(host);
    if (!certificate) {
      const made = selfSignedCertificate(host);
      certificate = { ...made, context: tls.createSecureContext(made) };
      this.certificates.set(host, certificate);
    }
    return certificate;
  }

  /** The gateway is closing: no decrypted connection stays open. */
  close() {
    this.keys.clear();
    this.decrypted.closeAllConnections();
    this.decrypted.close();
  }

  /**
   * Takes a CONNECT that carries proxy credentials: decrypted for its provider's hosts,
   * tunnelled for any other, refused when the key is not (or no longer) valid, so that a
   * CLI's call never goes around its door. Returns false for one with no credentials,
   * which is the front door's (Claude Code sends none).
   */
  claim(req: http.IncomingMessage, socket: Duplex, head: Buffer): boolean {
    if (req.headers['proxy-authorization'] === undefined) {
      return false;
    }
    claimedConnects.add(socket);
    socket.on('error', () => socket.destroy());
    const key = keyOf(req);
    const provider = key ? this.keys.get(key) : undefined;
    if (!key || !provider) {
      refuse(socket, '407 Proxy Authentication Required');
      return true;
    }
    const to = target(req.url);
    if (!to || local(to.host)) {
      refuse(socket, to ? '403 Forbidden' : '400 Bad Request');
      return true;
    }
    const handler = this.handlers.get(provider);
    if (handler?.hosts.includes(to.host) && to.port === 443) {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) {
        socket.unshift(head);
      }
      const secure = new tls.TLSSocket(socket, {
        isServer: true,
        secureContext: this.certificate(to.host).context,
        ALPNProtocols: ['http/1.1'],
      });
      secure.on('error', () => secure.destroy());
      this.owners.set(secure, { provider, key, host: to.host });
      this.decrypted.emit('connection', secure);
      return true;
    }
    void openTunnel(to, this.env).then(
      (upstream) => {
        if (socket.destroyed) {
          upstream.destroy();
          return;
        }
        upstream.on('error', () => socket.destroy());
        socket.on('close', () => upstream.destroy());
        upstream.on('close', () => socket.destroy());
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) {
          upstream.write(head);
        }
        socket.pipe(upstream);
        upstream.pipe(socket);
      },
      () => refuse(socket, '502 Bad Gateway'),
    );
    return true;
  }

  private async serve(req: http.IncomingMessage, res: http.ServerResponse) {
    const owner = this.owners.get(req.socket);
    const handler = owner ? this.handlers.get(owner.provider) : undefined;
    if (!owner || !handler || !this.keys.has(owner.key)) {
      res.writeHead(403);
      res.end();
      return;
    }
    const body = await readBody(req);
    const decision = await handler.handle({
      key: owner.key,
      host: owner.host,
      method: req.method ?? 'GET',
      path: req.url ?? '/',
      headers: req.headers,
      body: decodedBody(body, req.headers),
      res,
    });
    if (decision === 'answered') {
      return;
    }
    await this.passOn(req, body, owner.host, res, decision);
  }

  /**
   * Sends the request on to its host as the CLI wrote it, and streams the answer back. A
   * tapped request asks for an uncompressed answer, so the tap reads each chunk before the
   * CLI does: the CLI acts on a call only after Multi has seen it.
   */
  private async passOn(
    req: http.IncomingMessage,
    body: Buffer,
    host: string,
    res: http.ServerResponse,
    tap: DoorTap | undefined,
  ) {
    let tapped = false;
    const endTap = (complete: boolean) => {
      if (!tapped) {
        tapped = true;
        tap?.end(complete);
      }
    };
    try {
      await this.forward(req, body, host, res, tap, endTap);
    } finally {
      endTap(false);
    }
  }

  private async forward(
    req: http.IncomingMessage,
    body: Buffer,
    host: string,
    res: http.ServerResponse,
    tap: DoorTap | undefined,
    endTap: (complete: boolean) => void,
  ) {
    if (res.destroyed) {
      return;
    }
    const tunnel = await openTunnel({ host, port: 443 }, this.env);
    if (res.destroyed) {
      tunnel.destroy();
      return;
    }
    const secure = tls.connect({ socket: tunnel, servername: host, ALPNProtocols: ['http/1.1'] });
    secure.on('error', () => secure.destroy());
    const headers: string[] = [];
    for (let index = 0; index + 1 < req.rawHeaders.length; index += 2) {
      const name = req.rawHeaders[index];
      const lower = name.toLowerCase();
      if (!STRIPPED.has(lower) && !(tap && lower === 'accept-encoding')) {
        headers.push(name, req.rawHeaders[index + 1]);
      }
    }
    if (tap) {
      headers.push('Accept-Encoding', 'identity');
    }
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (error?: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      };
      const upstream = http.request(
        { host, method: req.method, path: req.url, headers, createConnection: () => secure },
        (answer) => this.relay(answer, res, tap, endTap, done),
      );
      upstream.on('error', (error) => {
        // Once the answer has started, a failure must not look like its clean end.
        if (res.headersSent) {
          res.destroy();
        }
        done(error);
      });
      res.on('close', () => {
        upstream.destroy();
        done();
      });
      upstream.end(body);
    });
  }

  /** Streams one answer back to the CLI, the tap seeing each chunk first. */
  private relay(
    answer: http.IncomingMessage,
    res: http.ServerResponse,
    tap: DoorTap | undefined,
    endTap: (complete: boolean) => void,
    done: (error?: Error) => void,
  ) {
    const out: string[] = [];
    for (let index = 0; index + 1 < answer.rawHeaders.length; index += 2) {
      const name = answer.rawHeaders[index];
      if (!STRIPPED.has(name.toLowerCase())) {
        out.push(name, answer.rawHeaders[index + 1]);
      }
    }
    res.writeHead(answer.statusCode ?? 502, out);
    // Asked for none, a host may compress all the same: the tap then reads it decoded,
    // and the CLI's answer ends once the tap has read it all.
    const decoded =
      tap && /gzip/i.test(String(answer.headers['content-encoding'] ?? ''))
        ? createGunzip()
        : undefined;
    const finish = () => {
      endTap(true);
      res.end();
      done();
    };
    decoded?.on('data', (chunk: Buffer) => tap?.chunk(chunk));
    decoded?.on('end', finish);
    decoded?.on('error', () => {
      res.destroy();
      done(new Error('Undecodable answer'));
    });
    answer.on('data', (chunk: Buffer) => {
      if (decoded) {
        decoded.write(chunk);
      } else {
        tap?.chunk(chunk);
      }
      res.write(chunk);
    });
    answer.on('end', () => {
      if (decoded) {
        decoded.end();
      } else {
        finish();
      }
    });
    answer.on('error', (error) => {
      res.destroy();
      done(error);
    });
  }
}
