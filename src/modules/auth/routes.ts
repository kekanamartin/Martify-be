import { secureRouter } from '../../lib/router';
import { asyncHandler } from '../../lib/http';
import { validate } from '../../middleware/validate';
import { authLimiter, loginLimiter, otpLimiter, passwordResetLimiter, twoFactorLimiter } from '../../middleware/rate-limit';
import { prisma } from '../../lib/prisma';
import { badRequest } from '../../lib/errors';
import { consumeOtp, issueOtp } from '../../services/otp';
import * as svc from './service';
import * as s from './schemas';
import { userView } from './user-view';

const r = secureRouter('/auth');

r.post('/register', 'public', authLimiter, validate(s.registerSchema), asyncHandler(async (req, res) => {
  const user = await svc.registerCustomer(req.body);
  const session = await svc.createSession(user.id, req);
  // Registration signs the customer in but does not count as "using" the account
  // for the never-used clean-up rule, so lastLoginAt is cleared again.
  await prisma.user.update({ where: { id: user.id }, data: { lastLoginAt: null } });
  res.status(201).json({ ...session, user: await userView(user.id) });
}));

r.post('/login', 'public', loginLimiter, validate(s.loginSchema), asyncHandler(async (req, res) => {
  res.json(await svc.login(req.body.email, req.body.password, req));
}));

r.post('/login/2fa', 'public', twoFactorLimiter, validate(s.twoFactorSchema), asyncHandler(async (req, res) => {
  res.json(await svc.completeTwoFactor(req.body.challengeToken, req.body.code, req));
}));

r.post('/logout', 'authenticated', asyncHandler(async (req, res) => {
  await prisma.userSession.update({ where: { id: req.user!.sessionId }, data: { revokedAt: new Date() } });
  res.status(204).end();
}));

r.get('/me', 'authenticated', asyncHandler(async (req, res) => {
  res.json({ user: await userView(req.user!.id) });
}));

r.post('/otp/send', 'authenticated', otpLimiter, validate(s.otpSendSchema), asyncHandler(async (req, res) => {
  const user = await prisma.user.findUniqueOrThrow({ where: { id: req.user!.id } });
  if (req.body.channel === 'mobile' && !user.mobile) throw badRequest('Add a mobile number to your profile first.');
  await issueOtp(user, req.body.channel === 'mobile' ? 'MOBILE_VERIFY' : 'EMAIL_VERIFY', req.body.channel);
  res.json({ sent: true, channel: req.body.channel, sentTo: req.body.channel === 'mobile' ? user.mobile : svc.maskEmail(user.email) });
}));

r.post('/otp/verify', 'authenticated', otpLimiter, validate(s.otpVerifySchema), asyncHandler(async (req, res) => {
  const purpose = req.body.channel === 'mobile' ? 'MOBILE_VERIFY' : 'EMAIL_VERIFY';
  await consumeOtp(req.user!.id, purpose, req.body.code);
  await prisma.user.update({
    where: { id: req.user!.id },
    data: purpose === 'MOBILE_VERIFY' ? { mobileVerifiedAt: new Date() } : { emailVerifiedAt: new Date() },
  });
  res.json({ verified: true, user: await userView(req.user!.id) });
}));

r.post('/password/forgot', 'public', passwordResetLimiter, validate(s.forgotSchema), asyncHandler(async (req, res) => {
  await svc.requestPasswordReset(req.body.email);
  res.json({ sent: true });
}));

r.post('/password/reset', 'public', passwordResetLimiter, validate(s.resetSchema), asyncHandler(async (req, res) => {
  await svc.resetPassword(req.body.email, req.body.code, req.body.password);
  res.json({ reset: true });
}));

r.post('/password/change', 'authenticated', authLimiter, validate(s.changePasswordSchema), asyncHandler(async (req, res) => {
  await svc.changePassword(req.user!.id, req.body.current, req.body.next, req.user!.sessionId);
  res.json({ changed: true, user: await userView(req.user!.id) });
}));

export default r;
