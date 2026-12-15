import type { Types } from 'mongoose';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import { mailState } from '../../services/mail-health';
import { sendCodeMail, type MailInput } from '../../services/mailer';
import { generateNumericOtp, hashOtp } from '../../utils/crypto';
import { OtpTokenModel } from './models/otp-token.model';

interface QuietCode {
  audience: 'admin' | 'field';
  email: string;
  member: { _id: Types.ObjectId } | null;
  mail: (otp: string) => Omit<MailInput, 'to'>;
  ip?: string;
}

/** Same work, same time and same answer for a member and a stranger; a stranger's code is a decoy nobody is sent. */
export async function issueQuietCode({ audience, email, member, mail, ip }: QuietCode) {
  await OtpTokenModel.updateMany({ audience, email, consumedAt: null }, { $set: { consumedAt: new Date() } });
  const otp = member ? (env.DEV_STATIC_OTP ?? generateNumericOtp(env.OTP_LENGTH)) : generateNumericOtp(env.OTP_LENGTH);
  await OtpTokenModel.create({ email, otpHash: await hashOtp(otp), audience, decoy: !member, maxAttempts: env.OTP_MAX_ATTEMPTS, expiresAt: new Date(Date.now() + env.OTP_TTL_MINUTES * 60_000), ip });
  const mailDown = (await mailState()).state === 'failing';
  // Not awaited: waiting for the mail server would tell a stranger which address is real. A refused send alerts by itself.
  if (member) void sendCodeMail({ to: email, ...mail(otp) }).catch(() => undefined);
  else logger.warn({ audience, email }, 'Sign-in code asked for an address with no access');
  return { expiresInMinutes: env.OTP_TTL_MINUTES, mailDown };
}
