import { Test, TestingModule } from '@nestjs/testing';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { MESSAGE_METADATA } from '@nestjs/websockets/constants';
import { UsersService } from '@/modules/users/users.service';
import { EventsGateway } from './events.gateway';

/**
 * Regression tests for bug #1: any authenticated client could join an
 * arbitrary room (including another user's `user:<id>` room) via `join-room`,
 * and an unauthenticated socket stayed connected indefinitely. The fix
 * removes `join-room`/`leave-room` and disconnects unauthenticated sockets.
 */
describe('EventsGateway', () => {
  let gateway: EventsGateway;
  let jwtService: { verifyAsync: jest.Mock };
  let usersService: { findById: jest.Mock };
  let jwtConfig: { secret: string; enforceTokenCutoff?: boolean };

  const makeClient = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    id: 'socket-1',
    handshake: { headers: {}, auth: {} },
    connected: true,
    join: jest.fn(),
    disconnect: jest.fn(),
    ...overrides,
  });

  beforeEach(async () => {
    jwtService = { verifyAsync: jest.fn() };
    // Default config: AUTH_ENFORCE_TOKEN_CUTOFF unset (dark launch off).
    jwtConfig = { secret: 'x' };
    usersService = {
      findById: jest.fn().mockResolvedValue({
        id: 'user-1',
        status: 'ACTIVE',
        emailVerified: true,
        tokensValidAfter: null,
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        EventsGateway,
        { provide: JwtService, useValue: jwtService },
        { provide: UsersService, useValue: usersService },
        { provide: ConfigService, useValue: { get: jest.fn(() => jwtConfig) } },
      ],
    }).compile();

    gateway = module.get<EventsGateway>(EventsGateway);
  });

  it('disconnects a socket with no auth token instead of accepting it anonymously', async () => {
    const client = makeClient();

    await gateway.handleConnection(client as never);

    expect(client.disconnect).toHaveBeenCalled();
    expect(client.join).not.toHaveBeenCalled();
  });

  it("joins only the caller's own user:<id> room for a valid token", async () => {
    jwtService.verifyAsync.mockResolvedValue({ sub: 'user-1', email: 'a@b.com' });
    const client = makeClient({
      handshake: { headers: { authorization: 'Bearer tok' }, auth: {} },
    });

    await gateway.handleConnection(client as never);

    expect(client.join).toHaveBeenCalledTimes(1);
    expect(client.join).toHaveBeenCalledWith('user:user-1');
    expect(client.disconnect).not.toHaveBeenCalled();
  });

  describe('with AUTH_ENFORCE_TOKEN_CUTOFF off (default): handshake unchanged from dev', () => {
    const validToken = (): Record<string, unknown> =>
      makeClient({ handshake: { headers: { authorization: 'Bearer tok' }, auth: {} } });

    it('admits a validly signed token without any user lookup', async () => {
      jwtService.verifyAsync.mockResolvedValue({ sub: 'user-1', email: 'a@b.com', iat: 1 });
      const client = validToken();

      await gateway.handleConnection(client as never);

      expect(usersService.findById).not.toHaveBeenCalled();
      expect(client.join).toHaveBeenCalledWith('user:user-1');
      expect(client.disconnect).not.toHaveBeenCalled();
    });

    it('does not reject connections during a user-lookup outage', async () => {
      jwtService.verifyAsync.mockResolvedValue({ sub: 'user-1', email: 'a@b.com' });
      usersService.findById.mockRejectedValue(new Error('db down'));
      const client = validToken();

      await gateway.handleConnection(client as never);

      expect(client.join).toHaveBeenCalledWith('user:user-1');
      expect(client.disconnect).not.toHaveBeenCalled();
    });

    it.each([
      ['suspended', { status: 'SUSPENDED', emailVerified: true, tokensValidAfter: null }],
      ['unverified', { status: 'PENDING', emailVerified: false, tokensValidAfter: null }],
      [
        'issued before tokensValidAfter',
        { status: 'ACTIVE', emailVerified: true, tokensValidAfter: new Date(2_000_000_000_000) },
      ],
    ])('applies no account checks (user %s is admitted, as on dev)', async (_name, user) => {
      jwtService.verifyAsync.mockResolvedValue({ sub: 'user-1', email: 'a@b.com', iat: 1 });
      usersService.findById.mockResolvedValue({ id: 'user-1', ...user });
      const client = validToken();

      await gateway.handleConnection(client as never);

      expect(client.join).toHaveBeenCalledWith('user:user-1');
      expect(client.disconnect).not.toHaveBeenCalled();
    });

    it('still disconnects an invalid signature', async () => {
      jwtService.verifyAsync.mockRejectedValue(new Error('invalid signature'));
      const client = validToken();

      await gateway.handleConnection(client as never);

      expect(client.disconnect).toHaveBeenCalled();
      expect(client.join).not.toHaveBeenCalled();
    });
  });

  describe('with AUTH_ENFORCE_TOKEN_CUTOFF=true', () => {
    beforeEach(() => {
      jwtConfig.enforceTokenCutoff = true;
    });

    it('joins when the token iat is at/after tokensValidAfter (iat must be passed through)', async () => {
      const cutoffSec = 1_700_000_000;
      jwtService.verifyAsync.mockResolvedValue({
        sub: 'user-1',
        email: 'a@b.com',
        iat: cutoffSec,
      });
      usersService.findById.mockResolvedValue({
        id: 'user-1',
        status: 'ACTIVE',
        emailVerified: true,
        tokensValidAfter: new Date(cutoffSec * 1000),
      });
      const client = makeClient({
        handshake: { headers: { authorization: 'Bearer tok' }, auth: {} },
      });

      await gateway.handleConnection(client as never);

      expect(client.join).toHaveBeenCalledWith('user:user-1');
      expect(client.disconnect).not.toHaveBeenCalled();
    });

    it.each([
      ['suspended', { status: 'SUSPENDED', emailVerified: true, tokensValidAfter: null }],
      ['unverified', { status: 'PENDING', emailVerified: false, tokensValidAfter: null }],
      [
        'issued before tokensValidAfter',
        { status: 'ACTIVE', emailVerified: true, tokensValidAfter: new Date(2_000_000_000_000) },
      ],
    ])('disconnects a validly signed token whose user is %s', async (_name, user) => {
      jwtService.verifyAsync.mockResolvedValue({
        sub: 'user-1',
        email: 'a@b.com',
        iat: 1_700_000_000,
      });
      usersService.findById.mockResolvedValue({ id: 'user-1', ...user });
      const client = makeClient({
        handshake: { headers: { authorization: 'Bearer tok' }, auth: {} },
      });

      await gateway.handleConnection(client as never);

      expect(client.disconnect).toHaveBeenCalled();
      expect(client.join).not.toHaveBeenCalled();
    });

    it('disconnects when the token user no longer exists', async () => {
      jwtService.verifyAsync.mockResolvedValue({ sub: 'gone', email: 'a@b.com' });
      usersService.findById.mockResolvedValue(null);
      const client = makeClient({
        handshake: { headers: { authorization: 'Bearer tok' }, auth: {} },
      });

      await gateway.handleConnection(client as never);

      expect(client.disconnect).toHaveBeenCalled();
      expect(client.join).not.toHaveBeenCalled();
    });

    it('does not join or register a socket that closed during the user lookup', async () => {
      jwtService.verifyAsync.mockResolvedValue({ sub: 'user-1', email: 'a@b.com' });
      const client = makeClient({
        handshake: { headers: { authorization: 'Bearer tok' }, auth: {} },
      });
      usersService.findById.mockImplementation(async () => {
        client.connected = false;
        return { id: 'user-1', status: 'ACTIVE', emailVerified: true, tokensValidAfter: null };
      });

      await gateway.handleConnection(client as never);

      expect(client.join).not.toHaveBeenCalled();
      expect(client.userId).toBeUndefined();
    });

    it('fails closed (disconnects, no join) when the user lookup throws', async () => {
      jwtService.verifyAsync.mockResolvedValue({ sub: 'user-1', email: 'a@b.com' });
      usersService.findById.mockRejectedValue(new Error('db down'));
      const client = makeClient({
        handshake: { headers: { authorization: 'Bearer tok' }, auth: {} },
      });

      await gateway.handleConnection(client as never);

      expect(client.disconnect).toHaveBeenCalled();
      expect(client.join).not.toHaveBeenCalled();
    });
  });

  it('has no handler registered for join-room or leave-room', () => {
    // Check the actual Nest registration (@SubscribeMessage's MESSAGE_METADATA
    // on the method), not a method name — a handler renamed to anything else
    // would still register the vulnerable event and pass a name-based check.
    const registeredMessages = Object.getOwnPropertyNames(EventsGateway.prototype)
      .map((key) => (gateway as unknown as Record<string, () => unknown>)[key])
      .filter((value): value is (...args: unknown[]) => unknown => typeof value === 'function')
      .map((fn) => Reflect.getMetadata(MESSAGE_METADATA, fn))
      .filter((message): message is string => message !== undefined);

    expect(registeredMessages).not.toContain('join-room');
    expect(registeredMessages).not.toContain('leave-room');
  });
});
