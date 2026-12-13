import { createHash, randomBytes } from "node:crypto";
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from "jose";
import { SafeError } from "../errors.ts";
import { requestJson } from "../http.ts";
import type { FetchLike, LogFn } from "../types.ts";
import type { Identity } from "./policy.ts";

/** An OpenID Connect provider: where to discover it, which `iss` values it signs with, and its hosted-domain claim. */
export interface ProviderEndpoints {
  issuer: string;
  /** Accepted `iss` values in ID tokens. */
  issuers: string[];
  /** The claim naming the account's organization domain (Google: hd). */
  domainClaim: string;
  /** Extra authorization request parameters, given the allowed domains. */
  authParams?: (allowedDomains: string[]) => Record<string, string>;
}

/** Known providers, by web.auth.provider. */
export const PROVIDERS: Record<string, ProviderEndpoints> = {
  google: {
    issuer: "https://accounts.google.com",
    // Google documents both forms.
    issuers: ["https://accounts.google.com", "accounts.google.com"],
    domainClaim: "hd",
    // hd only narrows Google's account chooser; the hd claim in the ID token is what is enforced.
    authParams: (domains) => ({ hd: domains.length === 1 ? domains[0] : "*", prompt: "select_account" }),
  },
};

/** An ID token that failed verification. `detail` is the jose error code and claim: never the token. */
export class IdTokenError extends SafeError {
  override readonly name = "IdTokenError";
  readonly detail: string;
  constructor(detail: string) {
    super(`id token rejected: ${detail}`);
    this.detail = detail;
  }
}

/** Random URL-safe value (state, nonce, PKCE verifier): 256 bits. */
export const randomToken = (): string => randomBytes(32).toString("base64url");

/** PKCE S256 challenge for a verifier (RFC 7636). */
export const pkceChallenge = (verifier: string): string => createHash("sha256").update(verifier).digest("base64url");

interface Discovered {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  jwks: ReturnType<typeof createRemoteJWKSet>;
}

export interface OidcOptions {
  provider: ProviderEndpoints;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  allowedDomains: string[];
  fetchImpl: FetchLike;
  log: LogFn;
}

const SOURCE = "oidc";
/** Allowed clock skew between us and the provider when checking exp, iat and nbf. */
const CLOCK_TOLERANCE_S = 30;

/** Authorization code flow with PKCE against one provider. Discovery and the JWKS are fetched once and cached (jose refreshes keys on rotation). */
export class OidcClient {
  private discovered: Promise<Discovered> | null = null;

  private readonly o: OidcOptions;

  constructor(o: OidcOptions) {
    this.o = o;
  }

  private discover(): Promise<Discovered> {
    if (!this.discovered) {
      const started = Date.now();
      const url = `${this.o.provider.issuer.replace(/\/$/, "")}/.well-known/openid-configuration`;
      this.discovered = requestJson(this.o.fetchImpl, SOURCE, url, { log: this.o.log }).then((body) => {
        const d = (body ?? {}) as Record<string, unknown>;
        const str = (k: string) => (typeof d[k] === "string" ? (d[k] as string) : "");
        if (str("issuer") !== this.o.provider.issuer || !str("authorization_endpoint") || !str("token_endpoint") || !str("jwks_uri")) {
          throw new IdTokenError("discovery document is missing endpoints or names another issuer");
        }
        this.o.log({ event: "auth_discovered", issuer: this.o.provider.issuer, ms: Date.now() - started });
        return { authorizationEndpoint: str("authorization_endpoint"), tokenEndpoint: str("token_endpoint"), jwks: createRemoteJWKSet(new URL(str("jwks_uri"))) };
      });
      // A failed discovery is retried on the next login, not cached.
      this.discovered.catch(() => {
        this.discovered = null;
      });
    }
    return this.discovered;
  }

  async authorizationUrl(p: { state: string; nonce: string; codeVerifier: string }): Promise<string> {
    const d = await this.discover();
    const u = new URL(d.authorizationEndpoint);
    const params: Record<string, string> = {
      response_type: "code",
      client_id: this.o.clientId,
      redirect_uri: this.o.redirectUri,
      scope: "openid email profile",
      state: p.state,
      nonce: p.nonce,
      code_challenge: pkceChallenge(p.codeVerifier),
      code_challenge_method: "S256",
      ...(this.o.provider.authParams?.(this.o.allowedDomains) ?? {}),
    };
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    return u.toString();
  }

  /** Trade the one-time code for an ID token. One try: a code is single-use. */
  async exchange(code: string, codeVerifier: string): Promise<string> {
    const d = await this.discover();
    const body = new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: this.o.redirectUri, client_id: this.o.clientId, client_secret: this.o.clientSecret, code_verifier: codeVerifier });
    const res = (await requestJson(this.o.fetchImpl, SOURCE, d.tokenEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: body.toString(),
      tries: 1,
    })) as Record<string, unknown> | null;
    const idToken = res?.id_token;
    if (typeof idToken !== "string" || !idToken) throw new IdTokenError("token response has no id_token");
    return idToken;
  }

  /** Verify signature (provider JWKS), iss, aud, exp and the nonce; return who it vouches for. */
  async verify(idToken: string, nonce: string): Promise<{ identity: Identity; nonceOk: boolean }> {
    const d = await this.discover();
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(idToken, d.jwks, { issuer: this.o.provider.issuers, audience: this.o.clientId, algorithms: ["RS256"], clockTolerance: CLOCK_TOLERANCE_S, requiredClaims: ["sub", "exp", "iat"] }));
    } catch (e) {
      const code = e instanceof Error && "code" in e && typeof e.code === "string" ? e.code : "invalid";
      const claim = e instanceof Error && "claim" in e && typeof e.claim === "string" ? ` (${e.claim})` : "";
      throw new IdTokenError(`${code}${claim}`);
    }
    const domain = payload[this.o.provider.domainClaim];
    return {
      nonceOk: typeof payload.nonce === "string" && payload.nonce === nonce,
      identity: {
        sub: String(payload.sub),
        email: typeof payload.email === "string" ? payload.email : "",
        // Strictly true: a string "true" or a missing claim is not verified.
        emailVerified: payload.email_verified === true,
        domain: typeof domain === "string" && domain ? domain.toLowerCase() : null,
      },
    };
  }
}
