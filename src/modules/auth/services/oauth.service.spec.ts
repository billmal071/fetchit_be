import { Test, TestingModule } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { OAuthService, IGoogleUser } from './oauth.service';
import { UsersService } from '@/modules/users/users.service';
import { PrismaService } from '@/database/prisma.service';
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
  let prisma: Record<string, Record<string, jest.Mock>>;
  let jwtService: Record<string, jest.Mock>;
  let refreshSessionRepo: Record<string, jest.Mock>;

  beforeEach(async () => {
    usersService = {
      findByGoogleId: jest.fn(),
      findByEmail: jest.fn(),
      findById: jest.fn(),
      createOAuthUser: jest.fn(),
      updateLastLogin: jest.fn(),
    };
    prisma = {
      user: { update: jest.fn(), updateMany: jest.fn(), findUniqueOrThrow: jest.fn() },
      refreshSession: { updateMany: jest.fn() },
    };
    (prisma as unknown as Record<string, jest.Mock>).$transaction = jest.fn((cb) => cb(prisma));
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
        { provide: PrismaService, useValue: prisma },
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

    it('should link Google account to existing verified local user, keeping password', async () => {
      const verified = { ...mockUser, emailVerified: true };
      usersService.findByGoogleId.mockResolvedValue(null);
      usersService.findByEmail.mockResolvedValue(verified);
      prisma.user.updateMany.mockResolvedValue({ count: 0 });
      prisma.user.findUniqueOrThrow.mockResolvedValue({ ...verified, googleId: 'g123' });

      const result = await service.handleGoogleLogin(mockGoogleUser);

      expect(prisma.user.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ googleId: 'g123', emailVerified: true }),
        }),
      );
      expect(prisma.refreshSession.updateMany).not.toHaveBeenCalled();
      expect(result.isNewUser).toBe(false);
    });

    // Bug #13 regression + pre-hijack: a never-verified PENDING account is
    // activated, but only via a conditional PENDING -> ACTIVE update, and its
    // (possibly attacker-set) password and sessions are wiped.
    it('activates a never-verified local account and drops its password and sessions', async () => {
      const unverified = { ...mockUser, status: 'PENDING', emailVerified: false };
      usersService.findByGoogleId.mockResolvedValue(null);
      usersService.findByEmail.mockResolvedValue(unverified);
      prisma.user.updateMany.mockResolvedValueOnce({ count: 1 });
      prisma.user.findUniqueOrThrow.mockResolvedValue({
        ...unverified,
        googleId: 'g123',
        emailVerified: true,
        status: 'ACTIVE',
      });

      const result = await service.handleGoogleLogin(mockGoogleUser);

      expect(prisma.user.updateMany).toHaveBeenCalledWith({
        where: { id: 'u1', emailVerified: false },
        data: { emailVerified: true, password: null },
      });
      expect(prisma.user.updateMany).toHaveBeenCalledWith({
        where: { id: 'u1', status: 'PENDING' },
        data: { status: 'ACTIVE' },
      });
      expect(prisma.refreshSession.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { userId: 'u1', revokedAt: null } }),
      );
      expect(result.tokens.accessToken).toBe('access-token');
    });

    it.each(['SUSPENDED', 'INACTIVE'])(
      'refuses to link or reactivate a %s account by email',
      async (status) => {
        usersService.findByGoogleId.mockResolvedValue(null);
        usersService.findByEmail.mockResolvedValue({ ...mockUser, status });

        await expect(service.handleGoogleLogin(mockGoogleUser)).rejects.toThrow(
          'This account is not active',
        );
        expect(prisma.user.update).not.toHaveBeenCalled();
        expect(prisma.user.updateMany).not.toHaveBeenCalled();
        expect(refreshSessionRepo.create).not.toHaveBeenCalled();
      },
    );

    it('should throw when existing user already has Google provider', async () => {
      usersService.findByGoogleId.mockResolvedValue(null);
      usersService.findByEmail.mockResolvedValue({ ...mockUser, provider: 'GOOGLE' });

      await expect(service.handleGoogleLogin(mockGoogleUser)).rejects.toThrow(
        'Account already linked to a different Google account',
      );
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
