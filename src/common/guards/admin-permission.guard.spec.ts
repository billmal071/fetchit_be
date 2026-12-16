import { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AdminRole } from '@prisma/client';
import { ADMIN_PERMISSIONS, ADMIN_ROLES, AdminPermissionKey } from '../constants/admin-access';
import { AdminPermissionGuard } from './admin-permission.guard';

const run = (permission: AdminPermissionKey | undefined, user?: object): boolean => {
  const reflector = { getAllAndOverride: () => permission } as unknown as Reflector;
  const context = {
    getHandler: () => undefined,
    getClass: () => undefined,
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
  } as unknown as ExecutionContext;
  return new AdminPermissionGuard(reflector).canActivate(context);
};
const admin = (adminRole?: AdminRole | null): object => ({ id: 'a', role: 'ADMIN', adminRole });

describe('AdminPermissionGuard', () => {
  it('leaves routes without a permission alone', () => {
    expect(run(undefined)).toBe(true);
  });

  it('lets a super admin do everything', () => {
    for (const permission of ADMIN_PERMISSIONS) {
      expect(run(permission, admin(AdminRole.SUPER_ADMIN))).toBe(true);
    }
  });

  it('follows the role for everyone else', () => {
    expect(run('users.manage', admin(AdminRole.SUPPORT))).toBe(true);
    expect(() => run('verifications.manage', admin(AdminRole.SUPPORT))).toThrow('admin role');
    expect(() => run('users.view', admin(AdminRole.VIEWER))).toThrow('admin role');
  });

  it('gives an admin without a role nothing', () => {
    expect(() => run('overview.view', admin(null))).toThrow('admin role');
    expect(() => run('overview.view', admin())).toThrow('admin role');
  });

  it('ignores an admin role left on a non-admin account', () => {
    expect(() => run('users.view', { role: 'CUSTOMER', adminRole: 'SUPER_ADMIN' })).toThrow();
    expect(() => run('users.view')).toThrow();
  });

  it('keeps the team, settings and activity log to super admins', () => {
    for (const role of [AdminRole.OPERATIONS, AdminRole.SUPPORT, AdminRole.VIEWER]) {
      const { permissions } = ADMIN_ROLES[role];
      expect(permissions).not.toContain('team.manage');
      expect(permissions).not.toContain('settings.manage');
      expect(permissions).not.toContain('audit.view');
    }
  });
});
