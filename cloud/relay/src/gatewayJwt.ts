import { createLocalJWKSet, createRemoteJWKSet, jwtVerify, type JSONWebKeySet, type JWTVerifyGetKey } from 'jose';

export interface GatewayJwtOptions {
    /** JWKS URL the gateway signs callbacks with. */
    certsUrl: string;
    /** Expected `iss`; enforced when set. Confirm the v3 value with NHA (#152). */
    issuer?: string;
    /** Test hook: supply keys directly instead of fetching the JWKS. */
    keys?: JWTVerifyGetKey;
    /**
     * The v3 certs endpoint answers 401 without a gateway session token
     * (confirmed live against the sandbox, #152). When set, the JWKS is
     * fetched with this bearer token instead of anonymously.
     */
    authorize?: AuthorizedJwksSource;
}

export interface AuthorizedJwksSource {
    token: () => Promise<string>;
    /** Drops a cached token after the certs endpoint answers 401. */
    invalidate: () => void;
    fetchFn?: (input: string, init?: RequestInit) => Promise<Response>;
    nowMs?: () => number;
}

const JWKS_CACHE_MS = 10 * 60 * 1000;
const JWKS_COOLDOWN_MS = 30 * 1000;

/**
 * A key resolver over a JWKS that needs the vendor's gateway token. The set
 * is cached for ten minutes; an unknown `kid` refetches it at most every
 * thirty seconds, so a rotated key is picked up without a redeploy.
 */
export function authorizedJwks(certsUrl: string, source: AuthorizedJwksSource): JWTVerifyGetKey {
    const fetchFn = source.fetchFn ?? fetch;
    const nowMs = source.nowMs ?? Date.now;
    let cached: { resolve: JWTVerifyGetKey; at: number } | null = null;
    let inflight: Promise<JWTVerifyGetKey> | null = null;

    const download = async (): Promise<JWTVerifyGetKey> => {
        const get = async () => fetchFn(certsUrl, {
            headers: { Authorization: `Bearer ${await source.token()}`, Accept: 'application/json' },
            signal: AbortSignal.timeout(5_000)
        });
        let response = await get();
        if (response.status === 401) {
            await response.body?.cancel();
            source.invalidate();
            response = await get();
        }
        if (!response.ok) throw new Error(`gateway_certs_unavailable:${response.status}`);
        const resolve = createLocalJWKSet(await response.json() as JSONWebKeySet);
        cached = { resolve, at: nowMs() };
        return resolve;
    };
    const load = (): Promise<JWTVerifyGetKey> => {
        if (!inflight) inflight = download().finally(() => { inflight = null; });
        return inflight;
    };

    return async (header, token) => {
        const current = cached && nowMs() - cached.at < JWKS_CACHE_MS ? cached.resolve : await load();
        try {
            return await current(header, token);
        } catch (error) {
            const noMatch = (error as { code?: string })?.code === 'ERR_JWKS_NO_MATCHING_KEY';
            if (!noMatch || !cached || nowMs() - cached.at < JWKS_COOLDOWN_MS) throw error;
            return (await load())(header, token);
        }
    };
}

export type GatewayJwtVerifier = (authorization: string | undefined) => Promise<boolean>;

/**
 * Verifies the bearer JWT ABDM puts on every callback: signature against the
 * gateway's published keys, expiry, and issuer when configured. Anything
 * missing or malformed is a plain rejection; nothing about the failure is
 * echoed to the caller.
 */
export function createGatewayJwtVerifier(options: GatewayJwtOptions): GatewayJwtVerifier {
    const keys = options.keys ?? (options.authorize ? authorizedJwks(options.certsUrl, options.authorize) : createRemoteJWKSet(new URL(options.certsUrl), {
        cacheMaxAge: 10 * 60 * 1000,
        cooldownDuration: 30 * 1000,
        timeoutDuration: 5 * 1000
    }));
    return async (authorization) => {
        const match = /^Bearer\s+([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(String(authorization || '').trim());
        if (!match) return false;
        try {
            await jwtVerify(match[1] as string, keys, {
                algorithms: ['RS256', 'RS384', 'RS512', 'PS256', 'ES256'],
                requiredClaims: ['exp'],
                clockTolerance: 30,
                ...(options.issuer ? { issuer: options.issuer } : {})
            });
            return true;
        } catch {
            return false;
        }
    };
}
