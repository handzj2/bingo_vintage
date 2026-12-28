import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Notification } from './entities/notification.entity';
import { NotificationsService } from './notifications.service';
import { NotificationsController } from './notifications.controller';
import { NoticeOutboxService } from './notice-outbox.service';
import { AnnouncementsService } from './announcements.service';
import { AnnouncementsController } from './announcements.controller';

@Module({
  imports: [TypeOrmModule.forFeature([Notification])],
  providers: [NotificationsService, NoticeOutboxService, AnnouncementsService],
  controllers: [NotificationsController, AnnouncementsController],
  exports: [NotificationsService, NoticeOutboxService],
})
export class NotificationsModule {}
