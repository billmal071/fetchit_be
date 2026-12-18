import { Injectable, Logger } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';

@Injectable()
export class GoogleAuthGuard extends AuthGuard('google') {
  private readonly logger = new Logger(GoogleAuthGuard.name);

  // Don't throw (and don't write to the response) when authentication fails
  // (denied consent, reused code, missing/unverified Google email). Leave
  // request.user empty and let the callback handler redirect to the frontend
  // error page, so exactly one response is written.
  handleRequest<TUser = unknown>(err: unknown, user: TUser | false | null): TUser {
    if (err || !user) {
      this.logger.warn(
        `Google authentication failed: ${err instanceof Error ? err.message : 'no user'}`,
      );
      return null as TUser;
    }
    return user;
  }
}
