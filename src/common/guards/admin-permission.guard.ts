import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { UserRole } from '../enums';
import { AdminPermissionKey, permissionsFor } from '../constants/admin-access';
import { ADMIN_PERMISSION_KEY } from '../decorators/admin-permission.decorator';
import { ForbiddenException } from '../exceptions/base.exception';
import { IRequestUser } from '../interfaces';

/** Enforces `@AdminPermission`. Routes without it are left to the other guards. */
@Injectable()
export class AdminPermissionGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const permission = this.reflector.getAllAndOverride<AdminPermissionKey | undefined>(
      ADMIN_PERMISSION_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (!permission) return true;

    const user = context.switchToHttp().getRequest<{ user?: IRequestUser }>().user;
    if (user?.role === UserRole.ADMIN && permissionsFor(user.adminRole).includes(permission)) {
      return true;
    }
    throw new ForbiddenException('Your admin role does not allow this');
  }
}
