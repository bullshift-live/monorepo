import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthClientProvider, OAuthDiscoveryState, StoredOAuthClientInformation, StoredOAuthTokens } from "@modelcontextprotocol/client";

export type McpOAuthState = {
  authorizationUrl?: string;
  clientInformation?: StoredOAuthClientInformation;
  tokens?: StoredOAuthTokens;
  codeVerifier?: string;
  discoveryState?: OAuthDiscoveryState;
};

export class McpOAuthProvider implements OAuthClientProvider {
  private readonly metadata: OAuthClientMetadata;
  constructor(readonly redirectUrl: string, private readonly data: McpOAuthState, private readonly stateValue: string, private readonly seededClient?: OAuthClientInformationMixed, private readonly persist?: () => Promise<void>) {
    this.metadata = {
      redirect_uris: [redirectUrl],
      token_endpoint_auth_method: (seededClient as { token_endpoint_auth_method?: string } | undefined)?.token_endpoint_auth_method || "client_secret_post",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      client_name: "Meeting Assistant",
    };
  }
  get clientMetadata(): OAuthClientMetadata { return this.metadata; }
  state() { return this.stateValue; }
  clientInformation() { return this.data.clientInformation || this.seededClient; }
  async saveClientInformation(value: StoredOAuthClientInformation) { this.data.clientInformation = value; await this.persist?.(); }
  tokens() { return this.data.tokens; }
  async saveTokens(value: StoredOAuthTokens) { this.data.tokens = value; await this.persist?.(); }
  redirectToAuthorization(value: URL) { this.data.authorizationUrl = value.toString(); }
  saveCodeVerifier(value: string) { this.data.codeVerifier = value; }
  codeVerifier() { if (!this.data.codeVerifier) throw new Error("OAuth PKCE verifier is missing"); return this.data.codeVerifier; }
  saveDiscoveryState(value: OAuthDiscoveryState) { this.data.discoveryState = value; }
  discoveryState() { return this.data.discoveryState; }
}
