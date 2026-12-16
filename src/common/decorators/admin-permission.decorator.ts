import { SetMetadata } from '@nestjs/common';
import type { AdminPermissionKey } from '../constants/admin-access';

export const ADMIN_PERMISSION_KEY = 'admin-permission';

/**
 * Limits an admin route to the admin roles that carry `permission`. Use it together with
 * `@Roles(UserRole.ADMIN)`. On a method it replaces the one on the class.
 */
export const AdminPermission = (permission: AdminPermissionKey): ReturnType<typeof SetMetadata> =>
  SetMetadata(ADMIN_PERMISSION_KEY, permission);
