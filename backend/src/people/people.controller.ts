import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Req, UseGuards } from "@nestjs/common";
import { AuthGuard } from "../auth/auth.guard";
import type { PrincipalRequest } from "../auth/auth.types";
import { CommitmentsService } from "./commitments.service";
import { PortraitAboutService } from "./portrait-about.service";
import { contactPortraitSections } from "./telegram-portrait";
import { PeopleService } from "./people.service";

@Controller("api/people")
@UseGuards(AuthGuard)
export class PeopleController {
  constructor(
    private readonly people: PeopleService,
    private readonly commitments: CommitmentsService,
    private readonly portraitAbout: PortraitAboutService,
  ) {}

  @Get()
  list(@Req() request: PrincipalRequest, @Query("q") query?: string) {
    return this.people.list(request.auth.userId, query);
  }

  @Get(":id")
  async get(@Req() request: PrincipalRequest, @Param("id") id: string) {
    const userId = request.auth.userId;
    const person = await this.people.get(userId, id);
    const [recent_reports, open_commitments, telegram_portrait, decisions, telegram_agreements] = await Promise.all([
      this.people.recentReports(userId, person.id),
      this.commitments.listForPerson(userId, person.id),
      this.people.telegramPortrait(userId, person.id),
      this.people.decisionsForPerson(userId, person.id),
      this.people.telegramAgreements(userId, person.id),
    ]);
    const about = await this.portraitAbout.get(userId, person.id, telegram_portrait);
    const agreements = [...new Set([...decisions, ...telegram_agreements.map(item => item.text)])];
    return { ...person, recent_reports, open_commitments, agreements, telegram_agreements,
      telegram_portrait: { ...telegram_portrait, sections: contactPortraitSections(telegram_portrait.facts), ...about },
    };
  }

  @Get(":id/materials")
  materials(@Req() request: PrincipalRequest, @Param("id") id: string,
    @Query("offset") offset?: string, @Query("limit") limit?: string) {
    return this.people.materials(request.auth.userId, id, offset, limit);
  }

  @Get(":id/commitments")
  listCommitments(
    @Req() request: PrincipalRequest, @Param("id") id: string,
    @Query("status") status?: string, @Query("offset") offset?: string, @Query("limit") limit?: string,
  ) {
    return this.commitments.listForPerson(request.auth.userId, id, status, offset, limit);
  }

  @Post()
  create(@Req() request: PrincipalRequest, @Body() body: unknown) {
    return this.people.create(request.auth.userId, body);
  }

  @Patch(":id")
  update(@Req() request: PrincipalRequest, @Param("id") id: string, @Body() body: unknown) {
    return this.people.update(request.auth.userId, id, body);
  }

  @Delete(":id")
  remove(@Req() request: PrincipalRequest, @Param("id") id: string) {
    return this.people.remove(request.auth.userId, id);
  }
}
