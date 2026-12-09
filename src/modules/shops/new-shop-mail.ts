import { Types } from 'mongoose';
import { env } from '../../config/env';
import { newShopEmail } from '../../services/email-templates';
import { queueMail } from '../../services/mail-queue';
import { dayLabel, istClock } from '../../utils/date';
import { AdminUserModel } from '../admin/admin.model';
import { staffByCode } from '../field/field.service';
import { ReferralModel } from '../referral/referral.model';
import { SubscriptionModel } from '../subscription/subscription.model';
import { UserModel } from '../user/user.model';
import { ShopModel } from './shop.model';

const at = (d: Date) => `${dayLabel(d)}, ${istClock(d)} IST`;

/** A real signup (never the demo shop): every active super and support admin gets the shop's details. */
export async function mailNewShop(shopId: string, code: string | undefined, now = new Date()): Promise<number> {
  const id = new Types.ObjectId(shopId);
  const shop = await ShopModel.findById(id).select('name ownerUserId phone email address gstin drugLicenseNumber drugLicenseExpiry demo createdAt').lean();
  if (!shop || shop.demo) return 0;
  const [owner, sub, admins, count, referral, partner] = await Promise.all([
    UserModel.findById(shop.ownerUserId).select('name email phone').lean(),
    SubscriptionModel.findOne({ shopId: id }).select('endDate').lean(),
    AdminUserModel.find({ role: { $in: ['super', 'support'] }, status: 'active' }).select('email').lean(),
    ShopModel.countDocuments({ demo: { $ne: true }, mainShopId: { $exists: false } }),
    ReferralModel.findOne({ refereeShopId: id }).select('referrerShopId').lean(),
    code ? staffByCode(code) : Promise.resolve(null),
  ]);
  if (!admins.length) return 0;
  const referrer = referral ? await ShopModel.findById(referral.referrerShopId).select('name').lean() : null;
  const a = shop.address;
  const place = a ? [a.line1, a.line2, a.city, a.state, a.pincode].filter(Boolean).join(', ') : '';
  const came = partner ? `Partner ${partner.name} (code ${partner.code})` : referrer ? `Referred by ${referrer.name}` : 'On its own (no code)';
  const rows: [string, string][] = [
    ['Shop', shop.name],
    ['Owner', owner?.name ?? '—'],
    ['Owner email', owner?.email ?? '—'],
    ['Owner phone', owner?.phone ?? '—'],
    ['Shop phone', shop.phone],
    ['Address', place || '—'],
    ['Drug licence', `${shop.drugLicenseNumber}${shop.drugLicenseExpiry ? ` · valid till ${dayLabel(shop.drugLicenseExpiry)}` : ''}`],
    ['GSTIN', shop.gstin ?? '—'],
    ['Free trial till', sub ? dayLabel(sub.endDate) : '—'],
    ['Came by', came],
    ['Signed up', at(shop.createdAt)],
  ];
  const mail = newShopEmail({ shopName: shop.name, count, link: `${env.ADMIN_APP_URL}/shops/${shopId}`, rows });
  for (const admin of admins) await queueMail({ kind: 'new_shop', to: admin.email, ...mail }, now);
  return admins.length;
}
