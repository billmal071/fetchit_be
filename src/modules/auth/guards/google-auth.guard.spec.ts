import { ExecutionContext } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { GoogleAuthGuard } from './google-auth.guard';
import { OAuthService } from '../services/oauth.service';

describe('GoogleAuthGuard', () => {
  it('redirects to the frontend error page instead of a raw 401 when passport fails', async () => {
    const redirect = jest.fn();
    const oauth = { getFrontendErrorUrl: jest.fn().mockReturnValue('http://fe/oauth-error?e=x') };
    const guard = new GoogleAuthGuard(oauth as unknown as OAuthService);
    jest
      .spyOn(AuthGuard('google').prototype, 'canActivate')
      .mockRejectedValue(new Error('Google email is missing or not verified'));
    const ctx = {
      switchToHttp: () => ({ getResponse: () => ({ redirect }) }),
    } as unknown as ExecutionContext;

    await expect(guard.canActivate(ctx)).resolves.toBe(false);

    expect(oauth.getFrontendErrorUrl).toHaveBeenCalledWith(
      'Google email is missing or not verified',
    );
    expect(redirect).toHaveBeenCalledWith('http://fe/oauth-error?e=x');
  });
});
