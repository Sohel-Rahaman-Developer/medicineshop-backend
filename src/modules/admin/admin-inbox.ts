import { AdminUserModel, PlatformSettingsModel, type AdminRole } from './admin.model';

/** Where a mail for the platform team goes: the active admins with these roles, plus the copy address set in Settings. */
export async function adminInboxes(roles: AdminRole[]) {
  const [admins, s] = await Promise.all([
    AdminUserModel.find({ role: { $in: roles }, status: 'active' }).select('email').lean(),
    PlatformSettingsModel.findById('platform').select('mailCopy').lean(),
  ]);
  const copy = s?.mailCopy.toLowerCase() ?? '';
  const known = admins.some((a) => a.email.toLowerCase() === copy);
  return { admins, copy: copy && !known ? copy : null };
}

/** Every address once: the admins first, then the copy. */
export async function adminEmails(roles: AdminRole[]): Promise<string[]> {
  const { admins, copy } = await adminInboxes(roles);
  return [...admins.map((a) => a.email), ...(copy ? [copy] : [])];
}
