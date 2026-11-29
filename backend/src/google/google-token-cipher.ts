import { TokenCipher } from "../common/token-cipher";

export class GoogleTokenCipher extends TokenCipher {
  constructor() { super("GOOGLE_TOKEN_ENCRYPTION_KEY"); }
}
