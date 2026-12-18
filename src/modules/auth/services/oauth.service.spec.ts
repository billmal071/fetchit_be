import { Test, TestingModule } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { OAuthService, IGoogleUser } from './oauth.service';
import { UsersService } from '@/modules/users/users.service';
import { PrismaService } from '@/database/prisma.service';
import { Prisma } from '@prisma/client';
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
  let prisma: Record<string, Record<string, jest.Mock>>;
  let tx: Record<string, Record<string, jest.Mock>>;
  let emailService: Record<string, jest.Mock>;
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
    // `prisma` is the outer client; `tx` is a distinct object handed to the
    // $transaction callback, so any write through `this.prisma` inside the
    // transaction hits `prisma` (unexpected) instead of `tx`.
    tx = {
      user: { update: jest.fn(), updateMany: jest.fn(), findUniqueOrThrow: jest.fn() },
      refreshSession: { updateMany: jest.fn() },
    };
    prisma = {
      user: { update: jest.fn(), updateMany: jest.fn(), findUniqueOrThrow: jest.fn() },
      refreshSession: { updateMany: jest.fn() },
    };
    (prisma as unknown as Record<string, jest.Mock>).$transaction = jest.fn((cb) => cb(tx));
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
        { provide: PrismaService, useValue: prisma },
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

    const expectNoOuterWrites = (): void => {
      expect(prisma.user.update).not.toHaveBeenCalled();
      expect(prisma.user.updateMany).not.toHaveBeenCalled();
      expect(prisma.refreshSession.updateMany).not.toHaveBeenCalled();
    };

    it('links a verified local user, keeping password, sessions and profile data', async () => {
      const verified = { ...mockUser, emailVerified: true };
      usersService.findByGoogleId.mockResolvedValue(null);
      usersService.findByEmail.mockResolvedValue(verified);
      tx.user.updateMany.mockResolvedValue({ count: 0 });
      tx.user.findUniqueOrThrow.mockResolvedValue({ ...verified, googleId: 'g123' });

      const result = await service.handleGoogleLogin(mockGoogleUser);

      expect(tx.user.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ googleId: 'g123', emailVerified: true }),
        }),
      );
      expect(tx.refreshSession.updateMany).not.toHaveBeenCalled();
      expect(emailService.sendGoogleLinkedEmail).not.toHaveBeenCalled();
      expect(result.isNewUser).toBe(false);
      expectNoOuterWrites();
    });

    // Race: the account looked unverified when read, but a concurrent callback
    // already flipped it (flip count 0) -> this request must not revoke
    // the winner's fresh session or send the notice.
    it('does not revoke sessions when a concurrent callback already flipped verification', async () => {
      const unverified = { ...mockUser, status: 'PENDING', emailVerified: false };
      usersService.findByGoogleId.mockResolvedValue(null);
      usersService.findByEmail.mockResolvedValue(unverified);
      tx.user.updateMany.mockResolvedValue({ count: 0 });
      tx.user.findUniqueOrThrow.mockResolvedValue({
        ...unverified,
        emailVerified: true,
        status: 'ACTIVE',
      });

      await service.handleGoogleLogin(mockGoogleUser);

      expect(tx.refreshSession.updateMany).not.toHaveBeenCalled();
      expect(emailService.sendGoogleLinkedEmail).not.toHaveBeenCalled();
    });

    // Bug #13 regression + pre-hijack: a never-verified PENDING account is
    // activated only via a conditional PENDING -> ACTIVE update, and everything
    // the (possibly attacker) registrant set is wiped.
    it('wipes password, sessions, tokens and registrant-chosen data on an unverified link', async () => {
      const unverified = { ...mockUser, status: 'PENDING', emailVerified: false };
      usersService.findByGoogleId.mockResolvedValue(null);
      usersService.findByEmail.mockResolvedValue(unverified);
      tx.user.updateMany.mockResolvedValueOnce({ count: 1 });
      tx.user.findUniqueOrThrow.mockResolvedValue({
        ...unverified,
        googleId: 'g123',
        emailVerified: true,
        status: 'ACTIVE',
      });

      const result = await service.handleGoogleLogin(mockGoogleUser);

      expect(tx.user.updateMany).toHaveBeenCalledWith({
        where: {
          id: 'u1',
          emailVerified: false,
          status: { notIn: ['SUSPENDED', 'INACTIVE'] },
        },
        data: expect.objectContaining({
          emailVerified: true,
          password: null,
          phone: null,
          onboardedAt: null,
          role: 'CUSTOMER',
          username: expect.stringMatching(/^test_/),
        }),
      });
      // Flip must NOT write the cutoff itself: it is a separate monotonic write.
      const flipData = (
        tx.user.updateMany.mock.calls[0] as unknown as [{ data: Record<string, unknown> }]
      )[0].data;
      expect(flipData).not.toHaveProperty('tokensValidAfter');
      const cutoffCall = (
        tx.user.updateMany.mock.calls as unknown as [
          { where: { id: string; OR?: unknown[] }; data: { tokensValidAfter?: Date } },
        ][]
      ).find(([a]) => a.data.tokensValidAfter)![0];
      expect(cutoffCall.where.OR).toEqual([
        { tokensValidAfter: null },
        { tokensValidAfter: { lt: cutoffCall.data.tokensValidAfter } },
      ]);
      expect(tx.user.updateMany).toHaveBeenCalledWith({
        where: { id: 'u1', status: 'PENDING' },
        data: { status: 'ACTIVE' },
      });
      expect(tx.refreshSession.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { userId: 'u1', revokedAt: null } }),
      );
      expect(emailService.sendGoogleLinkedEmail).toHaveBeenCalledWith('test@gmail.com', 'test_abc');
      expect(result.tokens.accessToken).toBe('access-token');
      expectNoOuterWrites();
    });

    it.each(['SUSPENDED', 'INACTIVE'])(
      'refuses to link or reactivate a %s account by email',
      async (status) => {
        usersService.findByGoogleId.mockResolvedValue(null);
        usersService.findByEmail.mockResolvedValue({ ...mockUser, status });

        await expect(service.handleGoogleLogin(mockGoogleUser)).rejects.toThrow(
          'This account is not active',
        );
        expect(tx.user.update).not.toHaveBeenCalled();
        expect(tx.user.updateMany).not.toHaveBeenCalled();
        expect(refreshSessionRepo.create).not.toHaveBeenCalled();
      },
    );

    it('re-checks status after linking: an account suspended mid-link gets no tokens', async () => {
      const verified = { ...mockUser, emailVerified: true };
      usersService.findByGoogleId.mockResolvedValue(null);
      usersService.findByEmail.mockResolvedValue(verified);
      tx.user.updateMany.mockResolvedValue({ count: 0 });
      tx.user.findUniqueOrThrow.mockResolvedValue({ ...verified, status: 'SUSPENDED' });

      await expect(service.handleGoogleLogin(mockGoogleUser)).rejects.toThrow(
        'This account is not active',
      );
      expect(refreshSessionRepo.create).not.toHaveBeenCalled();
    });

    // Suspended after findByEmail: the flip predicate skips and the status-
    // guarded link write finds no row, aborting the transaction.
    it('aborts the link when the account is suspended after it was read', async () => {
      const unverified = { ...mockUser, status: 'PENDING', emailVerified: false };
      usersService.findByGoogleId.mockResolvedValue(null);
      usersService.findByEmail.mockResolvedValue(unverified);
      tx.user.updateMany.mockResolvedValue({ count: 0 });
      tx.user.update.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('Record not found', {
          code: 'P2025',
          clientVersion: 'test',
        }),
      );

      await expect(service.handleGoogleLogin(mockGoogleUser)).rejects.toThrow(
        'This account is not active',
      );
      expect(tx.user.update).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'u1', status: { notIn: ['SUSPENDED', 'INACTIVE'] } },
        }),
      );
      expect(tx.refreshSession.updateMany).not.toHaveBeenCalled();
      expect(emailService.sendGoogleLinkedEmail).not.toHaveBeenCalled();
      expect(refreshSessionRepo.create).not.toHaveBeenCalled();
    });

    const collision = (): Prisma.PrismaClientKnownRequestError =>
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test',
      });

    describe('username generation', () => {
      const setupUnverifiedLink = (): void => {
        const unverified = { ...mockUser, status: 'PENDING', emailVerified: false };
        usersService.findByGoogleId.mockResolvedValue(null);
        usersService.findByEmail.mockResolvedValue(unverified);
        tx.user.updateMany.mockResolvedValue({ count: 1 });
        tx.user.findUniqueOrThrow.mockResolvedValue({ ...unverified, status: 'ACTIVE' });
      };

      it('retries the link transaction with a new username on a P2002 collision', async () => {
        setupUnverifiedLink();
        (prisma.$transaction as unknown as jest.Mock)
          .mockRejectedValueOnce(collision())
          .mockImplementation((cb) => cb(tx));

        await service.handleGoogleLogin(mockGoogleUser);

        expect(prisma.$transaction).toHaveBeenCalledTimes(2);
        expect(tx.user.findUniqueOrThrow).toHaveBeenCalled();
      });

      it('gives up after a bounded number of collisions', async () => {
        setupUnverifiedLink();
        (prisma.$transaction as unknown as jest.Mock).mockRejectedValue(collision());

        await expect(service.handleGoogleLogin(mockGoogleUser)).rejects.toBeInstanceOf(
          Prisma.PrismaClientKnownRequestError,
        );
        expect(prisma.$transaction).toHaveBeenCalledTimes(3);
      });

      it('does not retry non-collision errors', async () => {
        setupUnverifiedLink();
        (prisma.$transaction as unknown as jest.Mock).mockRejectedValue(new Error('boom'));

        await expect(service.handleGoogleLogin(mockGoogleUser)).rejects.toThrow('boom');
        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      });

      it('retries user creation on a P2002 collision', async () => {
        usersService.findByGoogleId.mockResolvedValue(null);
        usersService.findByEmail.mockResolvedValue(null);
        usersService.createOAuthUser
          .mockRejectedValueOnce(collision())
          .mockResolvedValue({ id: 'u2' });
        usersService.findById.mockResolvedValue({ ...mockUser, id: 'u2' });

        await service.handleGoogleLogin(mockGoogleUser);

        expect(usersService.createOAuthUser).toHaveBeenCalledTimes(2);
      });

      it('truncates a very long Google given name so the username fits VarChar(100)', async () => {
        setupUnverifiedLink();

        await service.handleGoogleLogin({ ...mockGoogleUser, firstName: 'a'.repeat(300) });

        const { username } = tx.user.updateMany.mock.calls[0][0].data;
        expect(username.length).toBeLessThanOrEqual(100);
      });
    });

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
