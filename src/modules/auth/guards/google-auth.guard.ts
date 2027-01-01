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
      // Can come straight from the callback's query string, where it need not
      // even be a string. Quoted and capped so it cannot forge or flood logs.
      const message = ((err || info) as { message?: unknown } | undefined)?.message;
      const reason =
        typeof message === 'string' ? JSON.stringify(message).slice(0, 200) : 'unknown';
      this.logger.warn(`Google authentication failed: ${reason}`);
      return null as TUser;
    }
    return user;
  }
}
