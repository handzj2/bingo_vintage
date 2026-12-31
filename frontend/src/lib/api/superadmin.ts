// lib/api/superadmin.ts — typed calls to /api/superadmin/*
import { api } from './client';

export const superadminApi = {
  getStats:           () => api.get('/superadmin/stats'),
  listTenants:        () => api.get('/superadmin/tenants'),
  getTenant:          (id: number) => api.get(`/superadmin/tenants/${id}`),
  createTenant:       (data: any)  => api.post('/superadmin/tenants', data),
  activateTenant:     (id: number) => api.patch(`/superadmin/tenants/${id}/activate`, {}),
  deactivateTenant:   (id: number) => api.patch(`/superadmin/tenants/${id}/deactivate`, {}),
  // Branch management
  listBranches:       (tenantId: number) => api.get(`/superadmin/tenants/${tenantId}/branches`),
  createBranch:       (tenantId: number, data: any) => api.post(`/superadmin/tenants/${tenantId}/branches`, data),
  activateBranch:     (branchId: number) => api.patch(`/superadmin/branches/${branchId}/activate`, {}),
  deactivateBranch:   (branchId: number) => api.patch(`/superadmin/branches/${branchId}/deactivate`, {}),
  // Users
  listUsers:          (search?: string) =>
    api.get(`/superadmin/users${search ? `?search=${encodeURIComponent(search)}` : ''}`),
  impersonate:        (data: { userId: number; tenantId: number; reason: string }) =>
    api.post('/superadmin/impersonate', data),
  getAuditLogs:       (page = 1) => api.get(`/superadmin/audit-logs?page=${page}`),

  // Organisation subscription billing
  billingDashboard:   () => api.get('/superadmin/billing/dashboard'),
  listSubscriptions:  (params?: { status?: string; search?: string; overdueOnly?: boolean }) => {
    const q = new URLSearchParams();
    if (params?.status) q.set('status', params.status);
    if (params?.search) q.set('search', params.search);
    if (params?.overdueOnly) q.set('overdueOnly', 'true');
    const qs = q.toString();
    return api.get(`/superadmin/billing/subscriptions${qs ? `?${qs}` : ''}`);
  },
  getTenantBilling:   (tenantId: number) => api.get(`/superadmin/billing/subscriptions/tenant/${tenantId}`),
  createSubscription: (data: any) => api.post('/superadmin/billing/subscriptions', data),
  updateSubscription: (id: number, data: any) => api.patch(`/superadmin/billing/subscriptions/${id}`, data),
  recordSubPayment:   (data: any) => api.post('/superadmin/billing/payments', data),
  reverseSubPayment:  (id: number, reason: string) => api.post(`/superadmin/billing/payments/${id}/reverse`, { reason }),
  updateSubPaymentMeta:(id: number, data: any) => api.patch(`/superadmin/billing/payments/${id}/metadata`, data),
  suspendSubscription:(id: number, reason: string) => api.post(`/superadmin/billing/subscriptions/${id}/suspend`, { reason }),
  reactivateSubscription:(id: number, reason: string) => api.post(`/superadmin/billing/subscriptions/${id}/reactivate`, { reason }),
};
