import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { OrganisationSubscription } from './entities/organisation-subscription.entity';
import { SubscriptionInvoice } from './entities/subscription-invoice.entity';
import { SubscriptionPayment } from './entities/subscription-payment.entity';
import { SubscriptionPaymentAllocation } from './entities/subscription-payment-allocation.entity';
import { SubscriptionReminder } from './entities/subscription-reminder.entity';
import { SubscriptionCreditMovement } from './entities/subscription-credit-movement.entity';
import { Audit } from '../audit/entities/audit-log.entity';
import { SubscriptionService } from './subscription.service';
import { SubscriptionPaymentService } from './subscription-payment.service';
import { BillingAccessService } from './billing-access.service';
import { ReminderService } from './reminder.service';
import { BillingSchedulerJob } from './jobs/billing-scheduler.job';
import {
  SubscriptionBillingController,
  ClientBillingController,
} from './subscription-billing.controller';
import { ModuleControlModule } from '../module-control/module-control.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { SuperAdminModule } from '../superadmin/superadmin.module';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      OrganisationSubscription,
      SubscriptionInvoice,
      SubscriptionPayment,
      SubscriptionPaymentAllocation,
      SubscriptionReminder,
      SubscriptionCreditMovement,
      Audit,
    ]),
    forwardRef(() => ModuleControlModule),
    forwardRef(() => NotificationsModule),
    forwardRef(() => SuperAdminModule),
  ],
  controllers: [SubscriptionBillingController, ClientBillingController],
  providers: [
    SubscriptionService,
    SubscriptionPaymentService,
    BillingAccessService,
    ReminderService,
    BillingSchedulerJob,
  ],
  exports: [
    SubscriptionService,
    SubscriptionPaymentService,
    BillingAccessService,
  ],
})
export class SubscriptionBillingModule {}
