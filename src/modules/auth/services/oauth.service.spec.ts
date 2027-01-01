import { Test, TestingModule } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { OAuthService, IGoogleUser } from './oauth.service';
import { UsersService } from '@/modules/users/users.service';
import { EmailService } from '@/jobs/services';
import { REFRESH_SESSION_REPOSITORY } from '@/database/repositories';

const mockGoogleUser: IGoogleUser = {
  googleId: 'g123',
  email: 'test@gmail.com',
  firstName: 'Test',
  lastName: 'User',
  picture: 'https://pic.url',
};

const mockUser = {
  id: 'u1',
  email: 'test@gmail.com',
  username: 'test_abc',
  role: 'CUSTOMER',
  status: 'ACTIVE',
  provider: 'LOCAL',
  googleId: null,
};

describe('OAuthService', () => {
  let service: OAuthService;
  let usersService: Record<string, jest.Mock>;
  let emailService: Record<string, jest.Mock>;
  let jwtService: Record<string, jest.Mock>;
  let refreshSessionRepo: Record<string, jest.Mock>;

  beforeEach(async () => {
    usersService = {
      findByGoogleId: jest.fn(),
      findByEmail: jest.fn(),
      findById: jest.fn(),
      linkGoogleAccount: jest.fn(),
      createOAuthUser: jest.fn(),
      updateLastLogin: jest.fn(),
    };
    emailService = { sendGoogleLinkedEmail: jest.fn().mockResolvedValue(undefined) };
    jwtService = {
      signAsync: jest.fn(),
      decode: jest.fn().mockReturnValue({ exp: Math.floor(Date.now() / 1000) + 604800 }),
    };
    refreshSessionRepo = { create: jest.fn() };

    jwtService.signAsync
      .mockResolvedValueOnce('access-token')
      .mockResolvedValueOnce('refresh-token');

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        OAuthService,
        { provide: UsersService, useValue: usersService },
        { provide: EmailService, useValue: emailService },
        { provide: JwtService, useValue: jwtService },
        { provide: REFRESH_SESSION_REPOSITORY, useValue: refreshSessionRepo },
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string) => {
              if (key === 'jwt')
                return {
                  secret: 's',
                  expiresIn: '15m',
                  refreshSecret: 'rs',
                  refreshExpiresIn: '7d',
                };
              if (key === 'app') return { frontendUrl: 'http://test.com' };
              return null;
            }),
          },
        },
      ],
    }).compile();

    service = module.get(OAuthService);
  });

  describe('handleGoogleLogin', () => {
    it('should return existing user found by Google ID', async () => {
      usersService.findByGoogleId.mockResolvedValue(mockUser);

      const result = await service.handleGoogleLogin(mockGoogleUser);

      expect(result.tokens.accessToken).toBe('access-token');
      expect(result.isNewUser).toBe(false);
      expect(result.redirectUrl).toContain('http://test.com/auth/oauth-callback#accessToken=');
    });

    it('should reject a suspended account instead of issuing tokens', async () => {
      usersService.findByGoogleId.mockResolvedValue({ ...mockUser, status: 'SUSPENDED' });

      await expect(service.handleGoogleLogin(mockGoogleUser)).rejects.toThrow(
        'This account is not active',
      );
    });

    describe('when the email belongs to an existing account', () => {
      const linkTo = (result: unknown) => {
        usersService.findByGoogleId.mockResolvedValue(null);
        usersService.findByEmail.mockResolvedValue(mockUser);
        usersService.linkGoogleAccount.mockResolvedValue(result);
      };
      const linkedUser = { ...mockUser, googleId: 'g123' };

      it('links it and signs in as that user', async () => {
        linkTo({ outcome: 'linked', user: linkedUser, credentialsCleared: false });

        const result = await service.handleGoogleLogin(mockGoogleUser);

        expect(usersService.linkGoogleAccount).toHaveBeenCalledWith('u1', {
          googleId: 'g123',
          email: 'test@gmail.com',
          avatar: 'https://pic.url',
        });
        expect(result.tokens.accessToken).toBe('access-token');
        expect(result.isNewUser).toBe(false);
        expect(emailService.sendGoogleLinkedEmail).toHaveBeenCalledWith(
          'test@gmail.com',
          'test_abc',
          false,
        );
      });

      it('tells the owner when linking removed the old password', async () => {
        linkTo({ outcome: 'linked', user: linkedUser, credentialsCleared: true });

        await service.handleGoogleLogin(mockGoogleUser);

        expect(emailService.sendGoogleLinkedEmail).toHaveBeenCalledWith(
          'test@gmail.com',
          'test_abc',
          true,
        );
      });

      it('signs in without a second notice when a concurrent callback already linked it', async () => {
        linkTo({ outcome: 'already_linked', user: linkedUser });

        const result = await service.handleGoogleLogin(mockGoogleUser);

        expect(result.tokens.accessToken).toBe('access-token');
        expect(emailService.sendGoogleLinkedEmail).not.toHaveBeenCalled();
      });

      it('still signs in when that notice cannot be sent', async () => {
        linkTo({ outcome: 'linked', user: linkedUser, credentialsCleared: true });
        emailService.sendGoogleLinkedEmail.mockRejectedValue(new Error('mail down'));

        const result = await service.handleGoogleLogin(mockGoogleUser);

        expect(result.tokens.accessToken).toBe('access-token');
      });

      it.each([
        ['not_active', 'This account is not active'],
        ['other_google_account', 'Account already linked to a different Google account'],
        ['not_found', 'Failed to create or find user'],
      ])('issues no tokens or session when the link is refused (%s)', async (outcome, message) => {
        linkTo({ outcome });

        await expect(service.handleGoogleLogin(mockGoogleUser)).rejects.toThrow(message);

        expect(jwtService.signAsync).not.toHaveBeenCalled();
        expect(refreshSessionRepo.create).not.toHaveBeenCalled();
      });
    });

    it('should create new OAuth user when no match found', async () => {
      usersService.findByGoogleId.mockResolvedValue(null);
      usersService.findByEmail.mockResolvedValue(null);
      usersService.createOAuthUser.mockResolvedValue({ id: 'new1' });
      usersService.findById.mockResolvedValue({
        ...mockUser,
        id: 'new1',
        provider: 'GOOGLE',
        googleId: 'g123',
      });

      const result = await service.handleGoogleLogin(mockGoogleUser);

      expect(usersService.createOAuthUser).toHaveBeenCalledWith(
        expect.objectContaining({
          email: 'test@gmail.com',
          googleId: 'g123',
          avatar: 'https://pic.url',
        }),
      );
      expect(result.isNewUser).toBe(true);
    });

    it('should generate tokens and create a refresh session', async () => {
      usersService.findByGoogleId.mockResolvedValue(mockUser);

      await service.handleGoogleLogin(mockGoogleUser);

      expect(jwtService.signAsync).toHaveBeenCalledTimes(2);
      expect(refreshSessionRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'u1' }),
      );
      expect(usersService.updateLastLogin).toHaveBeenCalledWith('u1');
    });

    it('should build redirect URL with tokens in fragment', async () => {
      usersService.findByGoogleId.mockResolvedValue(mockUser);

      const result = await service.handleGoogleLogin(mockGoogleUser);

      expect(result.redirectUrl).toContain('#accessToken=access-token&refreshToken=refresh-token');
    });
  });

  describe('getFrontendErrorUrl', () => {
    it('should map "already linked" error to account_exists code', () => {
      const url = service.getFrontendErrorUrl('Account already linked');
      expect(url).toBe('http://test.com/auth/oauth-error?error=account_exists');
    });

    it('should map "suspended" error to account_suspended code', () => {
      const url = service.getFrontendErrorUrl('This account is not active');
      expect(url).toBe('http://test.com/auth/oauth-error?error=account_suspended');
    });

    it('should map unknown errors to oauth_failed code', () => {
      const url = service.getFrontendErrorUrl('Something went wrong');
      expect(url).toBe('http://test.com/auth/oauth-error?error=oauth_failed');
    });
  });
});
