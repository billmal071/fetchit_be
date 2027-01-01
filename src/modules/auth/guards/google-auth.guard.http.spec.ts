/**
 * Google sign-in failures over HTTP, with the real controller, guard and
 * exception filter. The risk is in the wiring: a failure must produce exactly
 * one redirect to the frontend, never a JSON 401 and never a second write to a
 * response that was already sent. Only the Google strategy is replaced.
 */
import { Injectable, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { PassportModule, PassportStrategy } from '@nestjs/passport';
import { Request } from 'express';
import { Strategy } from 'passport-jwt';
import { JwtService } from '@nestjs/jwt';
import { GlobalExceptionFilter } from '@/common/filters';
import { AuthController } from '../auth.controller';
import { AuthService } from '../auth.service';
import { PasswordResetService } from '../services/password-reset.service';
import { EmailVerificationService } from '../services/email-verification.service';
import { OAuthService } from '../services/oauth.service';

const SECRET = 'x'.repeat(32);
const signer = new JwtService({ secret: SECRET });
const SIGNED_IN = 'http://fe/auth/oauth-callback#ok';
const GOOGLE = 'https://accounts.google.test/consent';
const FAILED = 'http://fe/auth/oauth-error?error=oauth_failed';

/**
 * Stand-in for GoogleStrategy: `?t=<jwt>` carries the Google profile, and
 * `?start` sends the browser to Google and `?denied=` fails with the query
 * value as its message, both as the real one does.
 */
@Injectable()
class FakeGoogleStrategy extends PassportStrategy(Strategy, 'google') {
  constructor() {
    super({
      jwtFromRequest: (req: { query: { t?: string } }) => req.query.t ?? null,
      secretOrKey: SECRET,
    });
  }

  authenticate(req: Request, options?: unknown): void {
    if ('start' in req.query) {
      this.redirect(GOOGLE);
      return;
    }
    if ('denied' in req.query) {
      this.fail({ message: req.query.denied }, 401);
      return;
    }
    super.authenticate(req, options);
  }

  validate(payload: { bad?: boolean }): unknown {
    if (payload.bad) throw new Error('token exchange failed');
    return payload;
  }
}

const oauth = { handleGoogleLogin: jest.fn(), getFrontendErrorUrl: jest.fn() };

@Module({
  imports: [PassportModule],
  controllers: [AuthController],
  providers: [
    FakeGoogleStrategy,
    { provide: AuthService, useValue: {} },
    { provide: PasswordResetService, useValue: {} },
    { provide: EmailVerificationService, useValue: {} },
    { provide: OAuthService, useValue: oauth },
  ],
})
class TestAppModule {}

describe('Google sign-in routes (HTTP)', () => {
  let app: NestExpressApplication;
  let baseUrl: string;
  const filterSpy = jest.spyOn(GlobalExceptionFilter.prototype, 'catch');

  const get = (path: string, profile?: object): Promise<Response> =>
    fetch(`${baseUrl}/auth/${path}${profile ? `?t=${signer.sign(profile)}` : ''}`, {
      redirect: 'manual',
    });

  beforeAll(async () => {
    app = await NestFactory.create<NestExpressApplication>(TestAppModule, { logger: false });
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.listen(0, '127.0.0.1');
    baseUrl = await app.getUrl();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    oauth.handleGoogleLogin.mockResolvedValue({ redirectUrl: SIGNED_IN });
    oauth.getFrontendErrorUrl.mockReturnValue(FAILED);
  });

  it.each([
    ['the callback has no usable profile', 'google/callback', undefined],
    ['the strategy errors', 'google/callback', { googleId: 'g1', bad: true }],
    ['the flow could not be started', 'google', undefined],
    ['consent is denied', 'google/callback?denied=no', undefined],
    ['the error detail is not a string', 'google/callback?denied[toString]=x', undefined],
  ])('sends the browser to the frontend error page when %s', async (_case, path, profile) => {
    const res = await get(path, profile);

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(FAILED);
    expect(oauth.handleGoogleLogin).not.toHaveBeenCalled();
    expect(filterSpy).not.toHaveBeenCalled();
  });

  it('sends the browser to Google, and only there, when the flow starts', async () => {
    const res = await get('google?start');

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(GOOGLE);
    expect(oauth.getFrontendErrorUrl).not.toHaveBeenCalled();
    expect(filterSpy).not.toHaveBeenCalled();
  });

  it('sends the browser to the sign-in result for a valid profile', async () => {
    const res = await get('google/callback', { googleId: 'g1', email: 'a@b.com' });

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(SIGNED_IN);
    expect(oauth.handleGoogleLogin).toHaveBeenCalledWith(
      expect.objectContaining({ googleId: 'g1', email: 'a@b.com' }),
    );
    expect(filterSpy).not.toHaveBeenCalled();
  });
});
