import { Body, Controller, Param, Patch, Req, UseGuards } from "@nestjs/common";
import { AuthGuard } from "../auth/auth.guard";
import type { PrincipalRequest } from "../auth/auth.types";
import { CommitmentsService } from "./commitments.service";

@Controller("api/commitments")
@UseGuards(AuthGuard)
export class CommitmentsController {
  constructor(private readonly commitments: CommitmentsService) {}

  @Patch(":id")
  update(@Req() request: PrincipalRequest, @Param("id") id: string, @Body() body: unknown) {
    return this.commitments.update(request.auth.userId, id, body);
  }
}
