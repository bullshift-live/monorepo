import { CanActivate, ExecutionContext, Injectable } from "@nestjs/common";
import { AuthService } from "./auth.service";
import type { PrincipalRequest } from "./auth.types";

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(private readonly auth: AuthService) {}
  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<PrincipalRequest>();
    request.auth = await this.auth.resolve(request.headers.authorization);
    return true;
  }
}

@Injectable()
export class ReadAccessGuard implements CanActivate {
  constructor(private readonly auth: AuthService) {}
  async canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<PrincipalRequest>();
    request.auth = await this.auth.resolve(request.headers.authorization, true);
    return true;
  }
}
