import { Injectable, ExecutionContext } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { Response } from 'express';
import { OAuthService } from '../services/oauth.service';

@Injectable()
export class GoogleAuthGuard extends AuthGuard('google') {
  constructor(private readonly oauthService: OAuthService) {
    super();
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    try {
      return (await super.canActivate(context)) as boolean;
    } catch (error) {
      // e.g. Google profile with a missing/unverified email: send the browser
      // to the frontend error page instead of a raw JSON 401.
      const res = context.switchToHttp().getResponse<Response>();
      res.redirect(
        this.oauthService.getFrontendErrorUrl(
          error instanceof Error ? error.message : 'OAuth authentication failed',
        ),
      );
      return false;
    }
  }
}
