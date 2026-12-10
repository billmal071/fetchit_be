/**
 * HTTP-level wiring test for the Google callback. The risk is a double write:
 * a guard that redirects and then returns false makes Nest throw a 403 whose
 * handler tries to write a second response (ERR_HTTP_HEADERS_SENT). So this
 * boots a real app with the real AuthController, GoogleAuthGuard and
 * GlobalExceptionFilter, swaps only the Google strategy for a token-driven
 * one, and asserts a single redirect with the exception filter never invoked.
 */
import { Injectable, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { PassportModule, PassportStrategy } from '@nestjs/passport';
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

/** Stand-in for GoogleStrategy: ?t=<jwt> is the "Google profile". */
@Injectable()
class FakeGoogleStrategy extends PassportStrategy(Strategy, 'google') {
  constructor() {
    super({
      jwtFromRequest: (req: { query: { t?: string } }) => req.query.t ?? null,
      secretOrKey: SECRET,
    });
  }

  validate(payload: { googleId: string; bad?: boolean }): unknown {
    if (payload.bad) throw new Error('Google email is missing or not verified');
    return payload;
  }
}

const oauth = {
  handleGoogleLogin: jest.fn(),
  getFrontendErrorUrl: jest.fn((e: string) => `http://fe/auth/oauth-error?error=${e.length}`),
};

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

describe('GET /auth/google/callback (HTTP)', () => {
  let app: NestExpressApplication;
  let baseUrl: string;
  let filterSpy: jest.SpyInstance;

  const callback = (token?: string): Promise<Response> =>
    fetch(`${baseUrl}/auth/google/callback${token ? `?t=${token}` : ''}`, { redirect: 'manual' });

  beforeAll(async () => {
    app = await NestFactory.create<NestExpressApplication>(TestAppModule, { logger: false });
    app.useGlobalFilters(new GlobalExceptionFilter());
    await app.listen(0);
    baseUrl = (await app.getUrl()).replace('[::1]', '127.0.0.1');
    filterSpy = jest.spyOn(GlobalExceptionFilter.prototype, 'catch');
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    oauth.handleGoogleLogin.mockResolvedValue({ redirectUrl: 'http://fe/auth/oauth-callback#ok' });
  });

  it('redirects once to the FE error page when there is no Google profile', async () => {
    const res = await callback();

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('http://fe/auth/oauth-error');
    expect(oauth.handleGoogleLogin).not.toHaveBeenCalled();
    expect(filterSpy).not.toHaveBeenCalled();
  });

  it('redirects once to the FE error page when the strategy rejects the profile', async () => {
    const res = await callback(signer.sign({ googleId: 'g1', bad: true }));

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toContain('http://fe/auth/oauth-error');
    expect(oauth.handleGoogleLogin).not.toHaveBeenCalled();
    expect(filterSpy).not.toHaveBeenCalled();
  });

  it('redirects once to the login result for a valid profile', async () => {
    const res = await callback(signer.sign({ googleId: 'g1', email: 'a@b.com' }));

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('http://fe/auth/oauth-callback#ok');
    expect(filterSpy).not.toHaveBeenCalled();
  });
});
