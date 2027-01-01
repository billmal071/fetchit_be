import { Injectable, Logger } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';

@Injectable()
export class GoogleAuthGuard extends AuthGuard('google') {
  private readonly logger = new Logger(GoogleAuthGuard.name);

  /**
   * The browser is mid-navigation here, so a JSON 401 would strand the person
   * on the API's domain. On failure (consent denied, code reused, unverified
   * Google email) leave request.user empty and let the route handler redirect
   * to the frontend error page.
   */
  handleRequest<TUser = unknown>(err: unknown, user: TUser | false | null, info?: unknown): TUser {
    if (err || !user) {
      const reason = (err ?? info) as { message?: unknown } | undefined;
      // Partly taken from the callback's query string: quoted and capped so it
      // cannot forge or flood log lines.
      this.logger.warn(
        `Google authentication failed: ${JSON.stringify(String(reason?.message ?? 'no profile')).slice(0, 200)}`,
      );
      return null as TUser;
    }
    return user;
  }
}
