import { Injectable } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { Strategy, VerifyCallback, Profile } from 'passport-google-oauth20';
import { ConfigService } from '@nestjs/config';
import { IGoogleConfig } from '@/config';

export interface IGoogleProfile {
  googleId: string;
  email: string;
  firstName: string;
  lastName: string;
  picture: string;
}

/**
 * Typed as a boolean, but it is Google's `email_verified` claim passed through
 * as received, which some Google endpoints send as the string 'true'.
 */
const isVerified = (verified: unknown): boolean => verified === true || verified === 'true';

@Injectable()
export class GoogleStrategy extends PassportStrategy(Strategy, 'google') {
  constructor(private readonly configService: ConfigService) {
    const googleConfig = configService.get<IGoogleConfig>('google');

    if (!googleConfig?.callbackUrl) {
      throw new Error(
        'Google OAuth callbackUrl is not configured. Set GOOGLE_CALLBACK_URL in your environment.',
      );
    }

    super({
      clientID: googleConfig?.clientId || '',
      clientSecret: googleConfig?.clientSecret || '',
      callbackURL: googleConfig.callbackUrl,
      scope: ['email', 'profile'],
    });
  }

  async validate(
    _accessToken: string,
    _refreshToken: string,
    profile: Profile,
    done: VerifyCallback,
  ): Promise<void> {
    const { id, name, emails, photos } = profile;

    // Sign-in matches existing accounts by email, and new accounts are created
    // as already verified, so an address Google does not vouch for is refused.
    const primaryEmail = emails?.[0];
    if (!primaryEmail?.value || !isVerified(primaryEmail.verified)) {
      done(null, false, { message: 'Google email is missing or not verified' });
      return;
    }

    // Only pass fields needed for account creation/lookup.
    // Google access token is intentionally excluded — it is not stored or used
    // after the initial OAuth handshake.
    const user: IGoogleProfile = {
      googleId: id,
      email: primaryEmail.value,
      firstName: name?.givenName || '',
      lastName: name?.familyName || '',
      picture: photos?.[0]?.value || '',
    };

    done(null, user);
  }
}
