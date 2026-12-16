import { METHOD_METADATA } from '@nestjs/common/constants';
import { UserRole, UserStatus } from '@prisma/client';
import { ADMIN_PERMISSION_KEY, ROLES_KEY } from '@/common/decorators';
import { PrismaService } from '@/database/prisma.service';
import { AuditService } from '@common/services/audit.service';
import { AdminCatalogueService } from './admin-catalogue.service';
import { AdminConsoleController } from './admin-console.controller';
import { AdminFeatureFlagsController } from './admin-feature-flags.controller';
import { periodStart } from './admin-overview.service';
import { AdminShopperVerificationController } from './admin-shopper-verification.controller';
import { AdminShoppingConfigController } from './admin-shopping-config.controller';
import { AdminTeamController } from './admin-team.controller';
import { AdminTeamService } from './admin-team.service';
import { AdminUsersController } from './admin-users.controller';
import { AdminUsersService } from './admin-users.service';
import { AdminVerificationController } from './admin-verification.controller';

const audit = { log: jest.fn() };
const prismaWith = (tx: object): PrismaService =>
  ({ $transaction: (work: (client: object) => unknown) => work(tx) }) as unknown as PrismaService;

beforeEach(() => audit.log.mockReset());

describe('admin routes', () => {
  it('all need the ADMIN role and, apart from /admin/access, a permission', () => {
    const open: string[] = [];
    for (const controller of [
      AdminConsoleController,
      AdminFeatureFlagsController,
      AdminShopperVerificationController,
      AdminShoppingConfigController,
      AdminTeamController,
      AdminUsersController,
      AdminVerificationController,
    ]) {
      expect(Reflect.getMetadata(ROLES_KEY, controller)).toEqual([UserRole.ADMIN]);
      const proto = controller.prototype as unknown as Record<string, object>;
      for (const name of Object.getOwnPropertyNames(proto)) {
        if (name === 'constructor') continue;
        if (Reflect.getMetadata(METHOD_METADATA, proto[name]) === undefined) continue;
        const permission =
          Reflect.getMetadata(ADMIN_PERMISSION_KEY, proto[name]) ??
          Reflect.getMetadata(ADMIN_PERMISSION_KEY, controller);
        if (!permission) open.push(`${controller.name}.${name}`);
      }
    }
    expect(open).toEqual(['AdminTeamController.access']);
  });
});

describe('periodStart', () => {
  it('starts at midnight in Lagos, today included', () => {
    expect(periodStart(1, new Date('2026-12-16T12:00:00Z')).toISOString()).toBe(
      '2026-12-15T23:00:00.000Z',
    );
    // 23:30 UTC is already the 17th in Lagos.
    expect(periodStart(7, new Date('2026-12-16T23:30:00Z')).toISOString()).toBe(
      '2026-12-10T23:00:00.000Z',
    );
  });
});

describe('AdminTeamService', () => {
  const build = (superAdmins: string[], user: object = {}): [AdminTeamService, jest.Mock] => {
    const update = jest.fn().mockResolvedValue({ id: 'b' });
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue(superAdmins.map((id) => ({ id }))),
      user: { findFirst: jest.fn().mockResolvedValue(user), update },
      refreshSession: { updateMany: jest.fn() },
    };
    return [new AdminTeamService(prismaWith(tx), audit as unknown as AuditService), update];
  };

  it('never lets anyone act on themselves', async () => {
    const [service, update] = build(['a']);
    await expect(service.remove('a', 'a')).rejects.toThrow('yourself');
    await expect(service.changeRole('a', 'a', 'VIEWER')).rejects.toThrow('your own');
    expect(update).not.toHaveBeenCalled();
  });

  it('re-checks the caller under the lock', async () => {
    const [service, update] = build(['b']);
    await expect(service.remove('a', 'b')).rejects.toThrow('Only a super admin');
    expect(update).not.toHaveBeenCalled();
  });

  it('refuses an account with a handyman profile', async () => {
    const [service, update] = build(['a'], {
      role: 'HANDYMAN',
      status: 'ACTIVE',
      emailVerified: true,
      handymanProfile: { id: 'h' },
    });
    await expect(service.add('a', { email: 'h@x.ng', adminRole: 'SUPPORT' })).rejects.toThrow(
      'separate account',
    );
    expect(update).not.toHaveBeenCalled();
  });

  it('audits a role change with both roles', async () => {
    const [service] = build(['a'], { id: 'b', adminRole: 'SUPPORT' });
    await service.changeRole('a', 'b', 'OPERATIONS');
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ entityId: 'b', details: { from: 'SUPPORT', to: 'OPERATIONS' } }),
      expect.anything(),
    );
  });
});

describe('AdminUsersService', () => {
  const build = (user: object, openJobs = 0): [AdminUsersService, jest.Mock] => {
    const update = jest.fn();
    const tx = {
      $queryRaw: jest.fn(),
      user: { findUnique: jest.fn().mockResolvedValue(user), update },
      shopperProfile: { updateMany: jest.fn() },
      refreshSession: { updateMany: jest.fn() },
      serviceRequest: { count: jest.fn().mockResolvedValue(openJobs) },
      shoppingRequest: { count: jest.fn().mockResolvedValue(0) },
      shopperOrder: { count: jest.fn().mockResolvedValue(0) },
    };
    const prisma = { ...tx, ...prismaWith(tx) } as unknown as PrismaService;
    return [new AdminUsersService(prisma, audit as unknown as AuditService), update];
  };

  it('never touches an admin account', async () => {
    const [service, update] = build({ role: UserRole.ADMIN, status: UserStatus.ACTIVE });
    await expect(service.suspend('a', 'b', 'x')).rejects.toThrow('admin team');
    expect(update).not.toHaveBeenCalled();
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('refuses to change the role or close while work is in progress', async () => {
    const [service, update] = build({ role: 'CUSTOMER', status: 'ACTIVE', deletedAt: null }, 2);
    await expect(service.changeRole('a', 'b', { role: 'HANDYMAN' })).rejects.toThrow('(2)');
    await expect(service.close('a', 'b', 'x')).rejects.toThrow('(2)');
    expect(update).not.toHaveBeenCalled();
  });

  it('sends an unverified account back to PENDING, not ACTIVE', async () => {
    const [service, update] = build({
      role: 'CUSTOMER',
      status: 'SUSPENDED',
      emailVerified: false,
    });
    await service.reactivate('a', 'b');
    expect(update).toHaveBeenCalledWith({ where: { id: 'b' }, data: { status: 'PENDING' } });
  });
});

describe('AdminCatalogueService', () => {
  const service = new AdminCatalogueService(prismaWith({}), audit as unknown as AuditService);

  it('refuses a field the kind does not have', async () => {
    await expect(service.create('a', 'markets', { name: 'Mile 12', fee: 5 })).rejects.toThrow(
      'Market has no fee',
    );
  });

  it('refuses an empty edit', async () => {
    await expect(service.update('a', 'markets', 'm', {})).rejects.toThrow('at least one field');
  });
});
