import { Injectable } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { ConfigService } from '@nestjs/config';
import { assertAccessTokenUserValid } from '@/common/utils';
import { IJwtPayload, IRequestUser } from '@/common/interfaces';
import { IJwtConfig } from '@/config';
import { UsersService } from '@/modules/users/users.service';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  private readonly enforceTokenCutoff: boolean;

  constructor(
    private readonly configService: ConfigService,
    private readonly usersService: UsersService,
  ) {
    const jwtConfig = configService.get<IJwtConfig>('jwt');
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: jwtConfig?.secret,
    });
    this.enforceTokenCutoff = jwtConfig?.enforceTokenCutoff === true;
  }

  async validate(payload: IJwtPayload): Promise<IRequestUser> {
    // The same single lookup as before; the cutoff reads a column of this row,
    // so enforcing it adds no query.
    const user = await this.usersService.findById(payload.sub);
    assertAccessTokenUserValid(user, payload.iat, {
      enforceTokenCutoff: this.enforceTokenCutoff,
    });

    return {
      id: user.id,
      email: user.email,
      role: user.role,
    };
  }
}
