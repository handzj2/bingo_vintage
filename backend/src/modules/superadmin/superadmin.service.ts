// patch 2026-06-16
import {
  Injectable, NotFoundException, ConflictException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { SettingsService } from '../settings/settings.service';
import { Repository, DataSource } from 'typeorm';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { Tenant }    from '../tenants/entities/tenant.entity';
import { User }      from '../users/entities/user.entity';
import { Audit }     from '../audit/entities/audit-log.entity';
import { NoticeOutboxService } from '../notifications/notice-outbox.service';
import { RESTRICTION_TEXT } from '../auth/restriction.util';
import { CreateTenantDto } from './dto/create-tenant.dto';
import { ImpersonateDto }  from './dto/impersonate.dto';
import { LoanProductTemplateService } from '../loan-products/loan-product-template.service';

@Injectable()
export class SuperAdminService {
  constructor(
    private readonly settingsService: SettingsService,
    @InjectRepository(Tenant) private tenantRepo: Repository<Tenant>,
    @InjectRepository(User)   private userRepo:   Repository<User>,
    @InjectRepository(Audit)  private auditRepo:  Repository<Audit>,
    private readonly dataSource: DataSource,
    private readonly jwtService: JwtService,
    private readonly loanProductTemplateService: LoanProductTemplateService,
    private readonly outbox: NoticeOutboxService,
  ) {}

  // ── List all tenants with user counts ────────────────────────────────────
  async listTenants() {
    return this.dataSource.query(`
      SELECT
        t.id, t.name, t.slug, t.is_active,
        t.contact_email, t.created_at,
        COUNT(DISTINCT u.id)::int AS user_count,
        COUNT(DISTINCT l.id)::int AS loan_count
      FROM tenants t
      LEFT JOIN users u ON u.tenant_id = t.id
      LEFT JOIN loans l ON l.tenant_id = t.id
      WHERE t.id != 0
      GROUP BY t.id
      ORDER BY t.created_at DESC
    `);
  }

  // ── Get single tenant with users ─────────────────────────────────────────
  async getTenant(id: number) {
    const tenant = await this.tenantRepo.findOne({ where: { id } });
    if (!tenant) throw new NotFoundException('Tenant not found');
    const users = await this.userRepo.find({
      where: { tenantId: id },
      select: ['id', 'username', 'email', 'isActive', 'createdAt'],
    });
    return { ...tenant, users };
  }

  // ── Create tenant + seed roles + admin user ───────────────────────────────
  async createTenant(dto: CreateTenantDto, superAdminId: number) {
    const existing = await this.tenantRepo.findOne({ where: { slug: dto.slug } });
    if (existing) throw new ConflictException(`Slug "${dto.slug}" already taken`);

    return this.dataSource.transaction(async em => {
      // 1. Create tenant
      const tenant = em.create(Tenant, {
        name:         dto.name,
        slug:         dto.slug,
        description:  dto.description,
        contactEmail: dto.contactEmail,
        contactPhone: dto.contactPhone,
        isActive:     true,
      });
      const savedTenant = await em.save(Tenant, tenant);

      // 2. Seed standard roles
      const roleNames = ['admin', 'manager', 'cashier', 'loan_officer'];
      const roleIds: Record<string, number> = {};
      for (const name of roleNames) {
        const res = await em.query(
          `INSERT INTO roles (name, tenant_id, created_at, updated_at)
           VALUES ($1, $2, NOW(), NOW()) RETURNING id`,
          [name, savedTenant.id],
        );
        roleIds[name] = res[0].id;
      }

      // 3. Seed default Main Branch
      const branchResult = await em.query(
        `INSERT INTO branches (tenant_id, name, location, is_active, created_at, updated_at)
         VALUES ($1, $2, $3, true, NOW(), NOW()) RETURNING id`,
        [savedTenant.id, dto.branchName || 'Main Branch', dto.branchLocation || ''],
      );
      const branchId = branchResult[0].id;

      // Seed additional branches if provided
      if (dto.additionalBranches && dto.additionalBranches.length > 0) {
        for (const b of dto.additionalBranches) {
          await em.query(
            `INSERT INTO branches (tenant_id, name, location, is_active, created_at, updated_at)
             VALUES ($1, $2, $3, true, NOW(), NOW())`,
            [savedTenant.id, b.name, b.location || ''],
          );
        }
      }

      // 4. Create tenant admin user (settings seeded after transaction commits)
      const hash = await bcrypt.hash(dto.adminPassword, 10);
      await em.query(
        `INSERT INTO users
           (username, email, password_hash, full_name, role_id, tenant_id,
            is_active, must_change_password, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5,$6,true,true,NOW(),NOW())`,
        [dto.adminUsername, dto.adminEmail, hash,
         `${dto.name} Admin`, roleIds['admin'], savedTenant.id],
      );

      // 4. Audit log
      await em.query(
        `INSERT INTO audit (action, table_name, record_id, description, new_values, "user", created_at)
         VALUES ($1, $2, $3, $4, $5, $6, NOW())`,
        ['SUPERADMIN_CREATE_TENANT', 'tenants', savedTenant.id,
         `Superadmin created tenant: ${dto.name}`,
         JSON.stringify({ name: dto.name, slug: dto.slug }),
         String(superAdminId)],
      );

      // 5. Seed default settings inside transaction so FK is guaranteed
      const settingDefaults = [
        ['LOAN_INTEREST_RATE',       '0.15',  'Annual interest rate'],
        ['LATE_FEE_DAILY',           '1000',  'Daily penalty amount in UGX'],
        ['loan.processing_fee',      '0',     'Loan processing fee'],
        ['loan.default_term_months', '12',    'Default loan term in months'],
        ['LOAN_LATE_FEE_RATE',       '0.05',  'Annual late fee rate'],
      ];
      for (const [key, value, description] of settingDefaults) {
        await em.query(
          `INSERT INTO app_settings (key, value, description, tenant_id, created_at, updated_at)
           VALUES ($1, $2, $3, $4, NOW(), NOW())
           ON CONFLICT (key, tenant_id) DO NOTHING`,
          [key, value, description, savedTenant.id],
        );
      }

      // 6. Loan products this tenant offers. Each product is tenant-owned
      // (its own row, its own rate/limits) — this matches the existing
      // LoanProduct entity design exactly, not a shared-catalog model.
      // If the request omits loanProducts, the default set comes entirely
      // from LoanProductTemplateService — no business values are embedded
      // in this method.
      const requestedProducts = (dto.loanProducts && dto.loanProducts.length > 0)
        ? dto.loanProducts.map(p => this.loanProductTemplateService.normalizeProduct(p))
        : this.loanProductTemplateService.getDefaultProducts();

      for (const p of requestedProducts) {
        await em.query(
          `INSERT INTO loan_products
             (tenant_id, code, name, category, product_type, interest_rate,
              min_term_months, max_term_months, min_amount, max_amount,
              processing_fee, late_fee_daily, is_active, description,
              created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,true,$13,NOW(),NOW())`,
          [
            savedTenant.id,
            p.productType,
            p.name,
            p.productType,
            p.productType,
            p.interestRate,
            p.minTermMonths,
            p.maxTermMonths,
            p.minAmount,
            p.maxAmount,
            p.processingFee,
            p.lateFeeDaily,
            p.description,
          ],
        );
      }

      return savedTenant;
    });
  }

  // Called by superadmin controller after createTenant transaction commits.
  // NOTE: settings are already seeded inside createTenant()'s own transaction
  // (see Step 5 above) — this method intentionally does nothing further.
  // It is kept (rather than removed) because the controller still calls it
  // unconditionally; removing the call site is a separate, smaller cleanup
  // outside the scope of this feature.
  async finaliseTenantCreation(tenantId: number, adminUsername: string): Promise<void> {
    // Intentionally a no-op — see note above.
  }

  // ── Toggle tenant active status ───────────────────────────────────────────
  async setTenantStatus(id: number, isActive: boolean, superAdminId: number) {
    const tenant = await this.tenantRepo.findOne({ where: { id } });
    if (!tenant) throw new NotFoundException('Tenant not found');
    await this.dataSource.transaction(async em => {
      await em.update(Tenant, id, { isActive });
      const audit = await em.save(Audit, em.create(Audit, {
        action:      isActive ? 'SUPERADMIN_ACTIVATE_TENANT' : 'SUPERADMIN_DEACTIVATE_TENANT',
        tableName:   'tenants',
        recordId:    id,
        user:        String(superAdminId),
        description: `Tenant ${tenant.name} ${isActive ? 'activated' : 'deactivated'}`,
      }));
      if (tenant.isActive === isActive) return; // nothing changed for the organisation
      await this.outbox.enqueue(em, {
        tenantId: id,
        eventKey: `${isActive ? 'restored' : 'restricted'}:${audit.id}`,
        resolve: [{
          types: isActive ? ['BILLING_SUSPENDED'] : ['BILLING_REACTIVATED'],
          resolution: isActive ? 'Access restored' : 'Access restricted again',
        }],
        notice: {
          type:     isActive ? 'BILLING_REACTIVATED' : 'BILLING_SUSPENDED',
          title:    isActive ? 'Account restored' : 'Bingo Vintage has restricted your account',
          body:     isActive ? 'Bingo Vintage has restored your organisation’s access.' : RESTRICTION_TEXT.DEACTIVATED,
          severity: isActive ? 'success' : 'danger',
          entityType: 'tenant',
          entityId: id,
        },
      });
    });
    await this.outbox.dispatch();
    return { success: true, isActive };
  }

  // ── List users across all tenants ─────────────────────────────────────────
  async listAllUsers(search?: string) {
    const where = search
      ? `AND (u.username ILIKE $1 OR u.email ILIKE $1)`
      : '';
    const params = search ? [`%${search}%`] : [];
    return this.dataSource.query(`
      SELECT u.id, u.username, u.email, u.is_active,
             u.created_at, t.name AS tenant_name, r.name AS role_name
      FROM users u
      LEFT JOIN tenants t ON t.id = u.tenant_id
      LEFT JOIN roles   r ON r.id = u.role_id
      WHERE u.tenant_id != 0 ${where}
      ORDER BY u.created_at DESC
      LIMIT 200
    `, params);
  }

  // ── Impersonate a user ────────────────────────────────────────────────────
  async impersonate(dto: ImpersonateDto, superAdminId: number) {
    const user = await this.userRepo.findOne({
      where: { id: dto.userId, tenantId: dto.tenantId },
    });
    if (!user) throw new NotFoundException('User not found in that tenant');

    const token = this.jwtService.sign(
      {
        sub:          user.id,
        tenantId:     user.tenantId,
        impersonator: superAdminId,
        scope:        'impersonation',
      },
      { expiresIn: '15m' },
    );

    await this.auditRepo.save(this.auditRepo.create({
      action:      'SUPERADMIN_IMPERSONATE',
      tableName:   'users',
      recordId:    dto.userId,
      user:        String(superAdminId),
      description: `Impersonation of user ${user.username} (tenant ${dto.tenantId}). Reason: ${dto.reason ?? 'not provided'}`,
    }));

    return { token, username: user.username, expiresIn: '15m' };
  }

  // ── Branch management ────────────────────────────────────────────────────
  async listTenantBranches(tenantId: number) {
    return this.dataSource.query(`
      SELECT id, name, location, is_active, manager_name, contact_phone, created_at
      FROM branches WHERE tenant_id = $1 ORDER BY name ASC
    `, [tenantId]);
  }

  async createBranch(tenantId: number, data: {
    name: string; location?: string; managerName?: string; contactPhone?: string;
  }, superAdminId: number) {
    const res = await this.dataSource.query(
      `INSERT INTO branches (tenant_id, name, location, manager_name, contact_phone, is_active, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,true,NOW(),NOW()) RETURNING *`,
      [tenantId, data.name, data.location ?? '', data.managerName ?? '', data.contactPhone ?? ''],
    );
    await this.auditRepo.save(this.auditRepo.create({
      action: 'SUPERADMIN_CREATE_BRANCH', tableName: 'branches',
      recordId: res[0].id, user: String(superAdminId),
      description: `Branch "${data.name}" created for tenant ${tenantId}`,
    }));
    return res[0];
  }

  async toggleBranch(branchId: number, isActive: boolean, superAdminId: number) {
    await this.dataSource.query(
      `UPDATE branches SET is_active=$1, updated_at=NOW() WHERE id=$2`,
      [isActive, branchId],
    );
    await this.auditRepo.save(this.auditRepo.create({
      action: isActive ? 'SUPERADMIN_ACTIVATE_BRANCH' : 'SUPERADMIN_DEACTIVATE_BRANCH',
      tableName: 'branches', recordId: branchId, user: String(superAdminId),
      description: `Branch ${branchId} ${isActive ? 'activated' : 'deactivated'}`,
    }));
    return { success: true, isActive };
  }

  // ── Audit log viewer ──────────────────────────────────────────────────────
  async getAuditLogs(page = 1, limit = 50) {
    const offset = (page - 1) * limit;
    const [rows, total] = await this.auditRepo.findAndCount({
      order: { createdAt: 'DESC' },
      take:  limit,
      skip:  offset,
    });
    return { rows, total, page, limit };
  }

  // ── Platform stats ────────────────────────────────────────────────────────
  async getStats() {
    const [[tenants], [users], [loans], [activeLoans]] = await Promise.all([
      this.dataSource.query(`SELECT COUNT(*)::int AS count FROM tenants WHERE id != 0 AND is_active = true`),
      this.dataSource.query(`SELECT COUNT(*)::int AS count FROM users WHERE tenant_id != 0`),
      this.dataSource.query(`SELECT COUNT(*)::int AS count FROM loans`),
      this.dataSource.query(`SELECT COUNT(*)::int AS count FROM loans WHERE status = 'ACTIVE'`),
    ]);
    return {
      tenants:     tenants.count,
      users:       users.count,
      totalLoans:  loans.count,
      activeLoans: activeLoans.count,
    };
  }
}
