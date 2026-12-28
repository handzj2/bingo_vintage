import { Body, Controller, Get, Param, ParseIntPipe, Post, Request, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { SuperAdminGuard } from '../superadmin/guards/superadmin.guard';
import { AuthRequest } from '../../common/helpers/role-helper';
import { AnnouncementsService } from './announcements.service';
import { PublishAnnouncementDto } from './dto/publish-announcement.dto';

@ApiTags('Super Admin')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, SuperAdminGuard)
@Controller('superadmin/announcements')
export class AnnouncementsController {
  constructor(private readonly service: AnnouncementsService) {}

  @Get('recipients')
  recipients() { return this.service.recipients(); }

  @Get()
  list() { return this.service.list(); }

  @Get(':id')
  detail(@Param('id', ParseIntPipe) id: number) { return this.service.detail(id); }

  @Post()
  @ApiOperation({ summary: 'Publish a persistent message to selected organisations' })
  publish(@Body() dto: PublishAnnouncementDto, @Request() req: AuthRequest) {
    return this.service.publish(dto, req.user.id);
  }
}
