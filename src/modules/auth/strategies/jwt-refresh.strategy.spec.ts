import { ConfigService } from '@nestjs/config';
import { UnauthorizedException } from '@nestjs/common';
import { Request } from 'express';
import { JwtRefreshStrategy } from './jwt-refresh.strategy';
import { UsersService } from '@/modules/users/users.service';
import { IRefreshSessionRepository } from '@/database/repositories';
import { IJwtPayload } from '@/common/interfaces';
import { hashToken } from '@/common/utils';

describe('JwtRefreshStrategy', () => {
  const CUTOFF = new Date('2027-01-01T12:00:10.500Z');
  const CUTOFF_SECOND = Math.floor(CUTOFF.getTime() / 1000);
  const user = { id: 'u1', email: 'a@b.com', tokensValidAfter: null as Date | null };
  const request = { body: { refreshToken: 'rt' } } as Request;

  const setup = ({ enforce, cutoff }: { enforce?: boolean; cutoff?: Date | null } = {}) => {
    const findActiveByTokenHash = jest.fn().mockResolvedValue({ id: 's1', userId: 'u1' });
    const strategy = new JwtRefreshStrategy(
      {
        get: () => ({ refreshSecret: 'a'.repeat(32), enforceTokenCutoff: enforce }),
      } as unknown as ConfigService,
      {
        findById: jest.fn().mockResolvedValue({ ...user, tokensValidAfter: cutoff ?? null }),
      } as unknown as UsersService,
      { findActiveByTokenHash } as unknown as IRefreshSessionRepository,
    );
    const validate = (iat?: number) =>
      strategy.validate(request, { sub: 'u1', iat } as IJwtPayload);
    return { validate, findActiveByTokenHash };
  };

  it('accepts a token with a live session', async () => {
    const { validate, findActiveByTokenHash } = setup();

    await expect(validate(1)).resolves.toEqual({ id: 'u1', email: 'a@b.com', refreshToken: 'rt' });
    expect(findActiveByTokenHash).toHaveBeenCalledWith(hashToken('rt'));
  });

  it.each([
    ['there is no live session', null],
    ['the session belongs to someone else', { id: 's1', userId: 'u2' }],
  ])('refuses a token when %s', async (_case, session) => {
    const { validate, findActiveByTokenHash } = setup();
    findActiveByTokenHash.mockResolvedValue(session);

    await expect(validate(1)).rejects.toThrow(UnauthorizedException);
  });

  describe('token cutoff', () => {
    it('refuses a token issued before it, even with a live session', async () => {
      const { validate } = setup({ enforce: true, cutoff: CUTOFF });

      await expect(validate(CUTOFF_SECOND - 1)).rejects.toThrow(UnauthorizedException);
      await expect(validate(undefined)).rejects.toThrow(UnauthorizedException);
    });

    it('accepts a token issued in the same second or later', async () => {
      const { validate } = setup({ enforce: true, cutoff: CUTOFF });

      await expect(validate(CUTOFF_SECOND)).resolves.toMatchObject({ id: 'u1' });
      await expect(validate(CUTOFF_SECOND + 60)).resolves.toMatchObject({ id: 'u1' });
    });

    it('accepts any token when the user has no cutoff', async () => {
      const { validate } = setup({ enforce: true });

      await expect(validate(1)).resolves.toMatchObject({ id: 'u1' });
    });

    it('is not applied while AUTH_ENFORCE_TOKEN_CUTOFF is off', async () => {
      const { validate } = setup({ cutoff: CUTOFF });

      await expect(validate(1)).resolves.toMatchObject({ id: 'u1' });
    });
  });
});
