import { UnauthorizedException } from '@nestjs/common';
import { User, UserStatus } from '@prisma/client';
import { EmailNotVerifiedException } from '@/common/exceptions';

/**
 * The checks every access-token consumer (JwtStrategy, the websocket gateway)
 * must apply on top of signature verification. Throws if the token's user must
 * not be served.
 */
export interface IAccessTokenCheckOptions {
  /**
   * Apply the users.tokensValidAfter cutoff. Off unless
   * AUTH_ENFORCE_TOKEN_CUTOFF=true, so the default path is exactly the
   * pre-existing user/status/emailVerified check.
   */
  enforceTokenCutoff: boolean;
}

export function assertAccessTokenUserValid(
  user: User | null,
  payloadIat: number | undefined,
  { enforceTokenCutoff }: IAccessTokenCheckOptions,
): asserts user is User {
  if (!user) {
    throw new UnauthorizedException('User not found');
  }

  // Tokens minted before a password reset / pre-hijack Google link are dead.
  // JWT iat is whole seconds, so compare at second granularity. Intentionally
  // NOT rounded up: a ceil would also reject the fresh tokens the link itself
  // issues within the same second as the bump. Tokens issued in that same
  // second therefore survive; that residual window is accepted.
  if (
    enforceTokenCutoff &&
    user.tokensValidAfter &&
    (payloadIat ?? 0) < Math.floor(user.tokensValidAfter.getTime() / 1000)
  ) {
    throw new UnauthorizedException('Token is no longer valid');
  }

  // An unverified user is technically not ACTIVE yet. Surface the actionable
  // "verify your email" 403 instead of a generic "account is not active" 401,
  // otherwise this preempts the EmailNotVerifiedException guard on routes like
  // /users/onboard and users get an opaque auth error before verifying.
  if (!user.emailVerified) {
    throw new EmailNotVerifiedException();
  }

  if (user.status !== UserStatus.ACTIVE) {
    throw new UnauthorizedException('User account is not active');
  }
}
