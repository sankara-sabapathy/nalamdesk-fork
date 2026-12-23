// The relay: connectors arrive over SSH and visitors over TLS on one port. A
// visitor's bytes, ClientHello first, go unchanged down the SSH connection of
// the clinic it named. The relay holds no key that could open them.
// Protocol: docs/architecture/remote-access-relay.md.

import * as net from 'node:net';
import ssh2 from 'ssh2';
import type { AuthContext, Connection, ServerChannel } from 'ssh2';
import { addressKey, Counter } from './address.js';
import { MAX_HELLO_BYTES, readClientHello } from './client-hello.js';
import { clinicLabel, ed25519FromBlob } from './names.js';
import { type Approval, Bindings } from './registry.js';

export interface Limits {
    visitorsPerClinic: number;
    visitorsPerAddress: number;
    connections: number;
    unauthenticated: number;
    unauthenticatedPerAddress: number;
    /** First bytes, the ClientHello and SSH authentication must each finish in this time. */
    handshakeMs: number;
    /** A visitor connection with no bytes either way is closed. */
    idleMs: number;
    /** So is one holding bytes that nobody takes. */
    stallMs: number;
    /** Bytes waiting in all connections together; past it the fullest close. */
    bufferedBytes: number;
    keepaliveMs: number;
}

export const DEFAULT_LIMITS: Limits = {
    visitorsPerClinic: 128,
    visitorsPerAddress: 64,
    connections: 4096,
    unauthenticated: 64,
    unauthenticatedPerAddress: 8,
    handshakeMs: 10_000,
    idleMs: 10 * 60_000,
    stallMs: 60_000,
    bufferedBytes: 128 * 1024 * 1024,
    keepaliveMs: 30_000
};

export interface RelayOptions {
    /** Clinics are `<label>.<domain>`. */
    domain: string;
    /** OpenSSH-format `ssh-ed25519` private key. */
    hostKey: string;
    approval: Approval;
    bindings: Bindings;
    limits?: Partial<Limits>;
    log?: (event: string, detail: Record<string, unknown>) => void;
}

export interface Relay {
    listen(port: number, host?: string): Promise<number>;
    close(): Promise<void>;
    /** Bytes waiting to be passed on, and visitor connections open. */
    stats(): { bufferedBytes: number; visitors: number; clinics: number };
}

interface Clinic {
    label: string;
    installationId: string;
    move: boolean;
    client: Connection;
    socket: net.Socket;
    streams: Set<Stream>;
    bytes: number;
    since: number;
}

interface Stream {
    socket: net.Socket;
    channel: ServerChannel | null;
    clinic: Clinic;
    moved: number;
    changedAt: number;
    closed: boolean;
}

const MAX_AUTH_TRIES = 3;
/** How long an authenticated connection that may not forward stays, to ask why. */
const REFUSED_LINGER_MS = 30_000;
const SWEEP_MS = 250;

const SSH_PREFIX = Buffer.from('SSH-');
const TLS_HANDSHAKE = 0x16;

export function createRelay(options: RelayOptions): Relay {
    const limits: Limits = { ...DEFAULT_LIMITS, ...options.limits };
    const domain = options.domain.toLowerCase().replace(/\.$/, '');
    const log = options.log ?? (() => undefined);

    /** Clinics forwarding now, by label. */
    const active = new Map<string, Clinic>();
    const sockets = new Set<net.Socket>();
    const streams = new Set<Stream>();
    const pending = new Counter();
    const visitorAddresses = new Counter();
    let unauthenticated = 0;

    // Connectors reach ssh2 through this map, which carries what the accepting socket knew.
    const incoming = new WeakMap<net.Socket, { done: () => void }>();

    const ssh = new ssh2.Server({
        hostKeys: [options.hostKey],
        keepaliveInterval: limits.keepaliveMs,
        keepaliveCountMax: 3
    }, (client, info) => {
        const socket = (client as unknown as { _sock: net.Socket })._sock;
        connector(client, socket, incoming.get(socket)?.done ?? (() => undefined), info.ip);
    });

    function connector(client: Connection, socket: net.Socket, authenticated: () => void, ip: string): void {
        let label = '';
        let installationId = '';
        let move = false;
        let tries = 0;
        let clinic: Clinic | null = null;
        let linger: NodeJS.Timeout | null = null;

        client.on('error', () => socket.destroy());
        client.on('authentication', (ctx: AuthContext) => {
            const refuse = () => {
                ctx.reject(['publickey']);
                if (++tries >= MAX_AUTH_TRIES) client.end();
            };
            // Clients first ask which methods exist.
            if (ctx.method !== 'publickey') return refuse();
            const user = /^([0-9a-f]{32})(\+move)?$/.exec(ctx.username);
            const raw = ed25519FromBlob(ctx.key.data);
            if (!user || !raw || ctx.key.algo !== 'ssh-ed25519') return refuse();
            if (!ctx.signature) return ctx.accept();
            const key = ssh2.utils.parseKey(`ssh-ed25519 ${ctx.key.data.toString('base64')}`);
            if (key instanceof Error || key.verify(ctx.blob!, ctx.signature, ctx.hashAlgo) !== true) return refuse();
            label = clinicLabel(raw);
            installationId = user[1]!;
            move = !!user[2];
            ctx.accept();
        });

        client.on('ready', () => {
            authenticated();
            // A refused clinic may ask why, then has no reason to stay.
            linger = setTimeout(() => client.end(), REFUSED_LINGER_MS);

            client.on('request', (accept, reject, name, info) => {
                const forward = info as { bindAddr?: string; bindPort?: number };
                const own = forward.bindAddr?.toLowerCase() === label && forward.bindPort === 443;
                if (name === 'cancel-tcpip-forward' && own) {
                    if (clinic) drop(clinic);
                    return accept?.();
                }
                if (name !== 'tcpip-forward' || !own || refusal() !== null) return reject?.();
                const previous = active.get(label);
                if (previous && previous.client !== client) {
                    drop(previous);
                    previous.client.end();
                }
                options.bindings.hold(label, installationId);
                clinic ??= { label, installationId, move, client, socket, streams: new Set(), bytes: 0, since: Date.now() };
                active.set(label, clinic);
                if (linger) clearTimeout(linger);
                accept?.();
                log('clinic-connected', { label, moved: move });
            });

            client.on('session', (acceptSession, rejectSession) => {
                const session = acceptSession();
                if (!session) return rejectSession?.();
                session.on('exec', (accept, reject, info) => {
                    if (info.command !== 'status') return reject?.();
                    const stream = accept();
                    stream.on('error', () => undefined);
                    stream.write(`${refusal() ?? 'ok'}\n`);
                    stream.exit(0);
                    stream.end();
                });
                for (const request of ['shell', 'pty', 'subsystem', 'env', 'x11', 'auth-agent'] as const) {
                    (session as unknown as NodeJS.EventEmitter).on(request, (_accept: unknown, reject?: () => void) => reject?.());
                }
            });
        });

        client.on('close', () => {
            if (linger) clearTimeout(linger);
            if (clinic) drop(clinic);
        });

        /** Why this clinic may not forward, or null when it may. */
        function refusal(): 'not-approved' | 'other-installation' | null {
            if (!options.approval.approved(label)) return 'not-approved';
            // A move was confirmed by an admin on the new computer.
            if (!move && !options.bindings.mayHold(label, installationId)) return 'other-installation';
            return null;
        }
        void ip;
    }

    function drop(clinic: Clinic): void {
        if (active.get(clinic.label) !== clinic) return;
        active.delete(clinic.label);
        for (const stream of clinic.streams) closeStream(stream);
        log('clinic-disconnected', { label: clinic.label, bytes: clinic.bytes, seconds: Math.round((Date.now() - clinic.since) / 1000) });
    }

    /** Reads enough of a new connection to know which protocol it is, and whom a visitor wants. */
    function accept(socket: net.Socket): void {
        const ip = socket.remoteAddress ?? '';
        const address = addressKey(ip);
        sockets.add(socket);
        socket.on('error', () => socket.destroy());
        socket.on('close', () => sockets.delete(socket));
        socket.setNoDelay(true);

        if (unauthenticated >= limits.unauthenticated || !pending.take(address, limits.unauthenticatedPerAddress)) {
            socket.destroy();
            return;
        }
        unauthenticated++;
        let waiting = true;
        const done = () => {
            if (!waiting) return;
            waiting = false;
            unauthenticated--;
            pending.release(address);
            clearTimeout(deadline);
        };
        const deadline = setTimeout(() => socket.destroy(), limits.handshakeMs);
        socket.once('close', done);

        const chunks: Buffer[] = [];
        let length = 0;
        const read = (chunk: Buffer) => {
            chunks.push(chunk);
            length += chunk.length;
            const data = Buffer.concat(chunks);
            const stop = () => {
                socket.removeListener('data', read);
                socket.pause();
            };
            if (data[0] === TLS_HANDSHAKE) {
                const hello = readClientHello(data);
                if (hello.status === 'incomplete') return;
                stop();
                done();
                if (hello.status === 'ok') visit(socket, data, hello.serverName, address, ip);
                else socket.destroy();
            } else if (data.subarray(0, SSH_PREFIX.length).equals(SSH_PREFIX.subarray(0, data.length))) {
                if (data.length < SSH_PREFIX.length) {
                    if (length > MAX_HELLO_BYTES) socket.destroy();
                    return;
                }
                stop();
                socket.unshift(data);
                incoming.set(socket, { done });
                ssh.injectSocket(socket);
                socket.resume();
            } else {
                stop();
                socket.destroy();
            }
        };
        socket.on('data', read);
    }

    function visit(socket: net.Socket, hello: Buffer, serverName: string | null, address: string, ip: string): void {
        const label = serverName?.endsWith(`.${domain}`) ? serverName.slice(0, -(domain.length + 1)) : null;
        const clinic = label ? active.get(label) : undefined;
        if (!clinic || clinic.streams.size >= limits.visitorsPerClinic || !visitorAddresses.take(address, limits.visitorsPerAddress)) {
            socket.destroy();
            return;
        }
        const stream: Stream = { socket, channel: null, clinic, moved: 0, changedAt: Date.now(), closed: false };
        streams.add(stream);
        clinic.streams.add(stream);
        socket.once('close', () => {
            visitorAddresses.release(address);
            closeStream(stream);
        });
        const opening = setTimeout(() => closeStream(stream), limits.handshakeMs);

        clinic.client.forwardOut(clinic.label, 443, ip, socket.remotePort ?? 0, (error, channel) => {
            clearTimeout(opening);
            if (error || stream.closed) {
                channel?.close();
                closeStream(stream);
                return;
            }
            stream.channel = channel;
            channel.on('error', () => closeStream(stream));
            // The clinic closed: deliver what is still waiting, then end.
            channel.on('close', () => socket.end());
            channel.stderr.resume();
            channel.write(hello);
            socket.pipe(channel);
            channel.pipe(socket);
            socket.resume();
        });
    }

    function closeStream(stream: Stream): void {
        if (stream.closed) return;
        stream.closed = true;
        streams.delete(stream);
        stream.clinic.streams.delete(stream);
        stream.clinic.bytes += stream.socket.bytesRead + stream.socket.bytesWritten;
        const { channel, socket } = stream;
        if (channel) {
            socket.unpipe(channel);
            channel.unpipe(socket);
            channel.close();
            // Throw away what was waiting.
            channel.resume();
        }
        socket.destroy();
    }

    const waitingIn = (stream: Stream): number =>
        stream.socket.writableLength + (stream.channel ? stream.channel.readableLength + stream.channel.writableLength : 0);

    function bufferedBytes(): number {
        let total = 0;
        for (const stream of streams) total += waitingIn(stream);
        for (const clinic of active.values()) total += clinic.socket.writableLength;
        return total;
    }

    function sweep(): void {
        const now = Date.now();
        for (const stream of streams) {
            const moved = stream.socket.bytesRead + stream.socket.bytesWritten - stream.socket.writableLength;
            if (moved !== stream.moved) {
                stream.moved = moved;
                stream.changedAt = now;
            } else if (now - stream.changedAt > (waitingIn(stream) ? limits.stallMs : limits.idleMs)) {
                closeStream(stream);
            }
        }
        let total = bufferedBytes();
        if (total <= limits.bufferedBytes) return;
        // A connector that stops reading keeps every byte sent to it.
        for (const clinic of active.values()) {
            if (clinic.socket.writableLength > limits.bufferedBytes / 2) {
                total -= clinic.socket.writableLength;
                clinic.socket.destroy();
            }
        }
        const fullest = [...streams].sort((a, b) => waitingIn(b) - waitingIn(a));
        for (const stream of fullest) {
            if (total <= limits.bufferedBytes) break;
            total -= waitingIn(stream);
            log('buffer-limit', { label: stream.clinic.label });
            closeStream(stream);
        }
    }

    const server = net.createServer(accept);
    server.maxConnections = limits.connections;
    let sweeper: NodeJS.Timeout | null = null;

    return {
        listen(port, host) {
            return new Promise((resolve, reject) => {
                server.once('error', reject);
                server.listen(port, host, () => {
                    server.removeListener('error', reject);
                    server.on('error', (error) => log('server-error', { message: error.message }));
                    sweeper = setInterval(sweep, SWEEP_MS);
                    resolve((server.address() as net.AddressInfo).port);
                });
            });
        },
        close() {
            if (sweeper) clearInterval(sweeper);
            for (const socket of sockets) socket.destroy();
            return new Promise((resolve) => server.close(() => resolve()));
        },
        stats: () => ({ bufferedBytes: bufferedBytes(), visitors: streams.size, clinics: active.size })
    };
}
