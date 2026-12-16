import { AdminRole } from '@prisma/client';

/** Everything an admin route can require. The names are sent to the admin UI as they are. */
export const ADMIN_PERMISSIONS = [
  'overview.view',
  'users.view',
  'users.manage',
  'verifications.manage',
  'operations.view',
  'operations.manage',
  'catalogue.manage',
  'waitlist.view',
  'settings.manage',
  'team.manage',
  'audit.view',
] as const;

export type AdminPermissionKey = (typeof ADMIN_PERMISSIONS)[number];

export interface IAdminRoleDefinition {
  label: string;
  description: string;
  permissions: readonly AdminPermissionKey[];
}

/**
 * What each admin role may do. Identity documents are only behind `verifications.manage`, so
 * SUPPORT and VIEWER never see them.
 */
export const ADMIN_ROLES: Record<AdminRole, IAdminRoleDefinition> = {
  SUPER_ADMIN: {
    label: 'Super admin',
    description: 'Full access, including the admin team, settings and the activity log.',
    permissions: ADMIN_PERMISSIONS,
  },
  OPERATIONS: {
    label: 'Operations',
    description: 'Reviews handymen and shoppers, runs jobs and orders, and edits the catalogue.',
    permissions: [
      'overview.view',
      'users.view',
      'verifications.manage',
      'operations.view',
      'operations.manage',
      'catalogue.manage',
      'waitlist.view',
    ],
  },
  SUPPORT: {
    label: 'Support',
    description: 'Helps users: looks up accounts, jobs and orders, and suspends accounts.',
    permissions: ['overview.view', 'users.view', 'users.manage', 'operations.view'],
  },
  VIEWER: {
    label: 'Viewer',
    description: 'Sees the overview numbers only. No personal details and no changes.',
    permissions: ['overview.view'],
  },
};

/** An admin without a role has no permissions: access is granted, never assumed. */
export const permissionsFor = (role?: AdminRole | null): readonly AdminPermissionKey[] =>
  role ? (ADMIN_ROLES[role]?.permissions ?? []) : [];
