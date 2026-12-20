interface DsqlAuthTokenSigner {
  getDbConnectAuthToken(): Promise<string>;
}

export interface DsqlTokenProviderOptions {
  signer: DsqlAuthTokenSigner;
  tokenLifetimeMs?: number;
  refreshMarginMs?: number;
  now?: () => number;
}

const DEFAULT_TOKEN_LIFETIME_MS = 15 * 60 * 1000;
const DEFAULT_REFRESH_MARGIN_MS = 60 * 1000;

export class DsqlTokenProvider {
  private token: string | undefined;
  private expiresAt = 0;
  private inFlight: Promise<string> | undefined;
  private readonly tokenLifetimeMs: number;
  private readonly refreshMarginMs: number;
  private readonly now: () => number;

  constructor(private readonly options: DsqlTokenProviderOptions) {
    this.tokenLifetimeMs = options.tokenLifetimeMs ?? DEFAULT_TOKEN_LIFETIME_MS;
    this.refreshMarginMs = options.refreshMarginMs ?? DEFAULT_REFRESH_MARGIN_MS;
    this.now = options.now ?? (() => Date.now());
  }

  async getToken(): Promise<string> {
    const now = this.now();
    if (this.token !== undefined && now < this.expiresAt - this.refreshMarginMs) {
      return this.token;
    }
    if (this.inFlight) return this.inFlight;

    this.inFlight = this.refresh();
    try {
      return await this.inFlight;
    } finally {
      this.inFlight = undefined;
    }
  }

  private async refresh(): Promise<string> {
    const token = await this.options.signer.getDbConnectAuthToken();
    this.token = token;
    this.expiresAt = this.now() + this.tokenLifetimeMs;
    return token;
  }
}
