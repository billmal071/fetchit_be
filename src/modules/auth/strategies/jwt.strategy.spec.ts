import { ConfigService } from '@nestjs/config';
import { UserStatus } from '@prisma/client';
import { JwtStrategy } from './jwt.strategy';
import { UsersService } from '@/modules/users/users.service';
import { EmailNotVerifiedException } from '@/common/exceptions';
import { IJwtPayload } from '@/common/interfaces';

describe('JwtStrategy', () => {
  let strategy: JwtStrategy;
  let usersService: { findById: jest.Mock };

  const makeStrategy = (enforceTokenCutoff?: boolean): JwtStrategy => {
    const configService = {
      get: jest.fn().mockReturnValue({ secret: 'a'.repeat(32), enforceTokenCutoff }),
    } as unknown as ConfigService;
    return new JwtStrategy(configService, usersService as unknown as UsersService);
  };

  const payload: IJwtPayload = {
    sub: 'user-1',
    email: 'user@test.com',
    role: 'CUSTOMER',
  } as IJwtPayload;

  const baseUser = {
    id: 'user-1',
    email: 'user@test.com',
    role: 'CUSTOMER',
    status: UserStatus.ACTIVE,
    emailVerified: true,
  };

  beforeEach(() => {
    usersService = { findById: jest.fn() };
    // Default: AUTH_ENFORCE_TOKEN_CUTOFF unset (dark launch off).
    strategy = makeStrategy();
  });

  it('returns the request user when active and email-verified', async () => {
    usersService.findById.mockResolvedValue(baseUser);

    await expect(strategy.validate(payload)).resolves.toEqual({
      id: 'user-1',
      email: 'user@test.com',
      role: 'CUSTOMER',
    });
  });

  describe('with AUTH_ENFORCE_TOKEN_CUTOFF off (default)', () => {
    it('ignores tokensValidAfter, as on dev (even a token with no iat)', async () => {
      usersService.findById.mockResolvedValue({
        ...baseUser,
        tokensValidAfter: new Date('2026-12-10T12:00:10Z'),
      });

      await expect(strategy.validate({ ...payload, iat: 1 })).resolves.toEqual(
        expect.objectContaining({ id: 'user-1' }),
      );
      await expect(strategy.validate(payload)).resolves.toEqual(
        expect.objectContaining({ id: 'user-1' }),
      );
    });

    it('does exactly one user lookup per request', async () => {
      usersService.findById.mockResolvedValue(baseUser);

      await strategy.validate(payload);

      expect(usersService.findById).toHaveBeenCalledTimes(1);
      expect(usersService.findById).toHaveBeenCalledWith('user-1');
    });
  });

  describe('with AUTH_ENFORCE_TOKEN_CUTOFF=true', () => {
    beforeEach(() => {
      strategy = makeStrategy(true);
    });

    it('adds no query: still exactly one user lookup', async () => {
      usersService.findById.mockResolvedValue({ ...baseUser, tokensValidAfter: null });

      await strategy.validate({ ...payload, iat: 1 });

      expect(usersService.findById).toHaveBeenCalledTimes(1);
    });

    it('rejects an access token issued before tokensValidAfter (old token after Google link / reset)', async () => {
      const bump = new Date('2026-12-10T12:00:10Z');
      usersService.findById.mockResolvedValue({ ...baseUser, tokensValidAfter: bump });

      await expect(
        strategy.validate({ ...payload, iat: Math.floor(bump.getTime() / 1000) - 5 }),
      ).rejects.toThrow('Token is no longer valid');
    });

    it('accepts a token issued at or after tokensValidAfter', async () => {
      const bump = new Date('2026-12-10T12:00:10.500Z');
      usersService.findById.mockResolvedValue({ ...baseUser, tokensValidAfter: bump });

      await expect(
        strategy.validate({ ...payload, iat: Math.floor(bump.getTime() / 1000) }),
      ).resolves.toEqual(expect.objectContaining({ id: 'user-1' }));
    });

    it('rejects a token with no iat once a cutoff is set (fail closed)', async () => {
      usersService.findById.mockResolvedValue({
        ...baseUser,
        tokensValidAfter: new Date('2026-12-10T12:00:10Z'),
      });

      await expect(strategy.validate(payload)).rejects.toThrow('Token is no longer valid');
    });
  });

  it('throws "User not found" when the user does not exist', async () => {
    usersService.findById.mockResolvedValue(null);

    await expect(strategy.validate(payload)).rejects.toThrow('User not found');
  });

  it('throws EmailNotVerifiedException (403) for an unverified PENDING user, not a generic 401', async () => {
    usersService.findById.mockResolvedValue({
      ...baseUser,
      status: UserStatus.PENDING,
      emailVerified: false,
    });

    await expect(strategy.validate(payload)).rejects.toBeInstanceOf(EmailNotVerifiedException);
  });

  it('throws "User account is not active" for a verified but non-active (e.g. suspended) user', async () => {
    usersService.findById.mockResolvedValue({
      ...baseUser,
      status: UserStatus.SUSPENDED,
      emailVerified: true,
    });

    await expect(strategy.validate(payload)).rejects.toThrow('User account is not active');
  });
});
