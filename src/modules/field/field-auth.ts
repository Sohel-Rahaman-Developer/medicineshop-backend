import bcrypt from 'bcryptjs';
import type { CookieOptions, Request, RequestHandler, Response } from 'express';
import type { Types } from 'mongoose';
import { env } from '../../config/env';
import { readCookie } from '../../core/cookies';
import { AppError } from '../../core/errors';
import { fieldOtpEmail } from '../../services/email-templates';
import type { Lang } from '../../core/lang';
import { compareOtp, generateOpaqueToken, sha256 } from '../../utils/crypto';
import { OtpTokenModel } from '../auth/models/otp-token.model';
import { issueQuietCode } from '../auth/quiet-code';
import { FieldPasswordTryModel, FieldSessionModel, FieldStaffModel } from './field.model';

// D100: field staff sign in with a password or an email code — their choice, no authenticator — and stay signed in
// for 7 days so email codes are not spent every day. Their own cookie, path and routes: never the admin console.
export const FIELD_COOKIE = 'ms_fld';
const SESSION_MS = 7 * 86_400_000;
const LOCK_AFTER = 5;
const LOCK_MS = 15 * 60_000;
const TRIES_KEPT_MS = 24 * 3_600_000;
const HASH_ROUNDS = 12;
// Checked when there is no partner or no password, so a wrong try takes the same time for every email.
const decoyHash = bcrypt.hash(generateOpaqueToken(), HASH_ROUNDS);

const cookie = (): CookieOptions => ({ httpOnly: true, secure: env.COOKIE_SECURE, sameSite: env.COOKIE_SAMESITE, path: `${env.API_PREFIX}/field` });

export interface FieldActor {
  id: string;
  name: string;
  email: string;
  code: string;
  sessionId: string;
  method: 'password' | 'otp';
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      field?: FieldActor;
    }
  }
}

const wrong = () => AppError.unauthenticated('Email or password is wrong — or sign in with an email code');

/** Same answer whether or not the address is field staff. */
export async function requestCode(rawEmail: string, ip?: string, lang: Lang = 'en') {
  const email = rawEmail.toLowerCase().trim();
  const staff = await FieldStaffModel.findOne({ email, status: 'active' }).select('_id').lean();
  return issueQuietCode({ audience: 'field', email, member: staff, ip, mail: (otp) => fieldOtpEmail(otp, env.OTP_TTL_MINUTES, lang) });
}

async function startSession(req: Request, res: Response, staffId: Types.ObjectId, method: 'password' | 'otp') {
  const token = generateOpaqueToken();
  await FieldSessionModel.create({ staffId, tokenHash: sha256(token), method, expiresAt: new Date(Date.now() + SESSION_MS), ip: req.ip, userAgent: req.get('user-agent')?.slice(0, 300) });
  await FieldStaffModel.updateOne({ _id: staffId }, { $set: { lastLoginAt: new Date() } });
  res.cookie(FIELD_COOKIE, token, { ...cookie(), maxAge: SESSION_MS });
  return me(staffId);
}

export async function verifyCode(req: Request, res: Response, rawEmail: string, otp: string) {
  const email = rawEmail.toLowerCase().trim();
  const invalid = () => AppError.unauthenticated('That code is wrong or has expired');
  const token = await OtpTokenModel.findOne({ audience: 'field', email, consumedAt: null }).sort({ createdAt: -1 });
  if (!token || token.expiresAt.getTime() < Date.now()) throw invalid();
  if (token.attempts >= token.maxAttempts) throw AppError.unauthenticated('Too many wrong attempts. Please request a new code.');
  if (!(await compareOtp(otp, token.otpHash))) {
    await OtpTokenModel.updateOne({ _id: token._id }, { $inc: { attempts: 1 } });
    throw invalid();
  }
  const consumed = await OtpTokenModel.findOneAndUpdate({ _id: token._id, consumedAt: null }, { $set: { consumedAt: new Date() } });
  if (!consumed || consumed.decoy) throw invalid();
  const staff = await FieldStaffModel.findOne({ email, status: 'active' }).select('_id').lean();
  if (!staff) throw invalid();
  await forgetPasswordTries(email);
  return startSession(req, res, staff._id, 'otp');
}

export const forgetPasswordTries = (email: string) => FieldPasswordTryModel.deleteOne({ _id: sha256(email) });

/** Counts the try before the password is checked, in one step, so tries sent together cannot slip past the lock. */
async function countTry(email: string) {
  const _id = sha256(email);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + TRIES_KEPT_MS);
  const fails = { $add: ['$fails', 1] };
  await FieldPasswordTryModel.updateOne({ _id }, { $setOnInsert: { fails: 0, expiresAt } }, { upsert: true });
  const counted = await FieldPasswordTryModel.updateOne(
    { _id, lockedUntil: { $not: { $gt: now } } },
    [{ $set: { fails, expiresAt, lockedUntil: { $cond: [{ $gte: [fails, LOCK_AFTER] }, new Date(now.getTime() + LOCK_MS), null] } } }],
    { updatePipeline: true },
  );
  if (!counted.matchedCount) throw AppError.unauthenticated('Too many wrong passwords — wait 15 minutes, or sign in with an email code');
}

/** Five wrong passwords lock the password for 15 minutes — for any email typed; an email code still works. */
export async function passwordLogin(req: Request, res: Response, rawEmail: string, password: string) {
  const email = rawEmail.toLowerCase().trim();
  const staff = await FieldStaffModel.findOne({ email, status: 'active' }).select('passwordHash').lean();
  await countTry(email);
  const right = await bcrypt.compare(password, staff?.passwordHash ?? (await decoyHash));
  if (!staff?.passwordHash || !right) throw wrong();
  await forgetPasswordTries(email);
  return startSession(req, res, staff._id, 'password');
}

export async function me(staffId: Types.ObjectId | string) {
  const s = await FieldStaffModel.findById(staffId).select('name email phone code passwordHash').lean();
  if (!s) throw AppError.unauthenticated();
  return { id: String(s._id), name: s.name, email: s.email, phone: s.phone, code: s.code, hasPassword: Boolean(s.passwordHash) };
}

/** A first password after an email code; changing one needs the current password unless this session used a code. */
export async function setPassword(f: FieldActor, password: string, current?: string) {
  const staff = await FieldStaffModel.findById(f.id);
  if (!staff) throw AppError.unauthenticated();
  if (staff.passwordHash && f.method === 'password' && !(current && (await bcrypt.compare(current, staff.passwordHash)))) {
    throw AppError.validation('Your current password is wrong', [{ field: 'body.current', message: 'Wrong password' }]);
  }
  staff.set({ passwordHash: await bcrypt.hash(password, HASH_ROUNDS) });
  await staff.save();
  await forgetPasswordTries(staff.email);
  await FieldSessionModel.updateMany({ staffId: staff._id, _id: { $ne: f.sessionId }, revokedAt: null }, { $set: { revokedAt: new Date() } });
}

export async function signOut(req: Request, res: Response) {
  const raw = readCookie(req, FIELD_COOKIE);
  if (raw) await FieldSessionModel.updateOne({ tokenHash: sha256(raw) }, { $set: { revokedAt: new Date() } });
  res.clearCookie(FIELD_COOKIE, cookie());
}

/** Every field route but sign-in: a live session of an active staff member. */
export const requireField: RequestHandler = (req, _res, next) => {
  void (async () => {
    const raw = readCookie(req, FIELD_COOKIE);
    if (!raw) throw AppError.unauthenticated('Please sign in');
    const s = await FieldSessionModel.findOne({ tokenHash: sha256(raw), revokedAt: null }).lean();
    if (!s || s.expiresAt.getTime() < Date.now()) throw AppError.unauthenticated('Your session has ended — sign in again');
    const staff = await FieldStaffModel.findOne({ _id: s.staffId, status: 'active' }).select('name email code').lean();
    if (!staff) throw AppError.unauthenticated('Please sign in');
    req.field = { id: String(staff._id), name: staff.name, email: staff.email, code: staff.code, sessionId: String(s._id), method: s.method };
  })().then(() => { next(); }, next);
};

export const fieldOf = (req: Request): FieldActor => {
  if (!req.field) throw AppError.unauthenticated();
  return req.field;
};
