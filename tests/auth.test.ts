import { ACCOUNTS, P, api, bearer, lastCode, login } from './helpers';
import { prisma } from '../src/lib/prisma';

const newCustomer = (email: string) => ({
  firstName: 'Test',
  lastName: 'Customer',
  email,
  mobile: '082 555 0199',
  password: 'Secret123',
  acceptTerms: true,
  marketingConsent: true,
});

describe('auth', () => {
  it('registers a customer only when the Terms are accepted', async () => {
    const refused = await api().post(`${P}/auth/register`).send({ ...newCustomer('noterms@example.test'), acceptTerms: false });
    expect(refused.status).toBe(422);
    expect(refused.body.error.details.fields.acceptTerms).toBeTruthy();

    const res = await api().post(`${P}/auth/register`).send(newCustomer('new.customer@example.test'));
    expect(res.status).toBe(201);
    expect(res.body.token).toBeTruthy();
    expect(res.body.user.roles).toEqual(['CUSTOMER']);
    expect(res.body.user.emailVerified).toBe(false);

    const stored = await prisma.user.findUniqueOrThrow({ where: { email: 'new.customer@example.test' } });
    expect(stored.passwordHash).not.toContain('Secret123');
    expect(stored.passwordHash.startsWith('$2')).toBe(true);
    expect(stored.termsAcceptedAt).toBeTruthy();
    expect(stored.mobile).toBe('+27825550199');
    // Marketing consent is recorded with its time.
    expect(await prisma.newsletterSubscriber.findUnique({ where: { email: 'new.customer@example.test' } })).toMatchObject({ marketingConsent: true });
  });

  it('rejects weak passwords and duplicate emails', async () => {
    const weak = await api().post(`${P}/auth/register`).send({ ...newCustomer('weak@example.test'), password: 'short' });
    expect(weak.status).toBe(422);
    const dup = await api().post(`${P}/auth/register`).send({ ...newCustomer(ACCOUNTS.customer), mobile: undefined });
    expect(dup.status).toBe(409);
  });

  it('verifies the email and mobile with one-time codes', async () => {
    const reg = await api().post(`${P}/auth/register`).send({ ...newCustomer('verify.me@example.test'), mobile: '082 555 0177' });
    const token = reg.body.token;
    const wrong = await api().post(`${P}/auth/otp/verify`).set(bearer(token)).send({ channel: 'email', code: '000000' });
    expect(wrong.status).toBe(422);
    const ok = await api().post(`${P}/auth/otp/verify`).set(bearer(token)).send({ channel: 'email', code: lastCode('verify.me@example.test') });
    expect(ok.status).toBe(200);
    expect(ok.body.user.emailVerified).toBe(true);

    // No SMS account yet: the mobile code is also emailed.
    await api().post(`${P}/auth/otp/send`).set(bearer(token)).send({ channel: 'mobile' }).expect(200);
    const mobile = await api().post(`${P}/auth/otp/verify`).set(bearer(token)).send({ channel: 'mobile', code: lastCode('verify.me@example.test') });
    expect(mobile.body.user.mobileVerified).toBe(true);
  });

  it('locks a code after five wrong attempts', async () => {
    const reg = await api().post(`${P}/auth/register`).send({ ...newCustomer('lock@example.test'), mobile: undefined });
    const code = lastCode('lock@example.test');
    for (let i = 0; i < 5; i++) await api().post(`${P}/auth/otp/verify`).set(bearer(reg.body.token)).send({ channel: 'email', code: code === '111111' ? '222222' : '111111' });
    const late = await api().post(`${P}/auth/otp/verify`).set(bearer(reg.body.token)).send({ channel: 'email', code });
    expect(late.status).toBe(422);
  });

  it('signs customers in with email and password, and refuses wrong passwords', async () => {
    const bad = await api().post(`${P}/auth/login`).send({ email: ACCOUNTS.customer, password: 'Wrong123' });
    expect(bad.status).toBe(401);
    const res = await api().post(`${P}/auth/login`).send({ email: ACCOUNTS.customer, password: 'Martify#Test2026' });
    expect(res.status).toBe(200);
    expect(res.body.twoFactorRequired).toBe(false);
    const me = await api().get(`${P}/auth/me`).set(bearer(res.body.token));
    expect(me.body.user.email).toBe(ACCOUNTS.customer);
    expect(me.body.user.permissions).toEqual(['account.self', 'wallet.self']);
  });

  it('requires a second factor for staff', async () => {
    const res = await api().post(`${P}/auth/login`).send({ email: ACCOUNTS.finance, password: 'Martify#Test2026' });
    expect(res.status).toBe(200);
    expect(res.body.twoFactorRequired).toBe(true);
    expect(res.body.token).toBeUndefined();
    const wrong = await api().post(`${P}/auth/login/2fa`).send({ challengeToken: res.body.challengeToken, code: '123456' === lastCode(ACCOUNTS.finance) ? '654321' : '123456' });
    expect(wrong.status).toBe(422);
    const ok = await api().post(`${P}/auth/login/2fa`).send({ challengeToken: res.body.challengeToken, code: lastCode(ACCOUNTS.finance) });
    expect(ok.status).toBe(200);
    expect(ok.body.user.roles).toContain('FINANCE_ADMIN');
    // A 2FA challenge token is not an access token.
    expect((await api().get(`${P}/auth/me`).set(bearer(res.body.challengeToken))).status).toBe(401);
  });

  it('resets a forgotten password with an emailed code and signs out other sessions', async () => {
    await api().post(`${P}/auth/register`).send({ ...newCustomer('forgot@example.test'), mobile: undefined });
    const session = await login('forgot@example.test', 'Secret123');
    const unknown = await api().post(`${P}/auth/password/forgot`).send({ email: 'nobody@example.test' });
    expect(unknown.status).toBe(200); // same answer whether or not the account exists
    await api().post(`${P}/auth/password/forgot`).send({ email: 'forgot@example.test' }).expect(200);
    const res = await api().post(`${P}/auth/password/reset`).send({ email: 'forgot@example.test', code: lastCode('forgot@example.test'), password: 'NewSecret456' });
    expect(res.status).toBe(200);
    expect((await api().get(`${P}/auth/me`).set(bearer(session))).status).toBe(401);
    await login('forgot@example.test', 'NewSecret456');
  });

  it('signs out by revoking the session', async () => {
    const token = await login(ACCOUNTS.customer);
    await api().post(`${P}/auth/logout`).set(bearer(token)).expect(204);
    expect((await api().get(`${P}/auth/me`).set(bearer(token))).status).toBe(401);
  });

  it('refuses suspended accounts', async () => {
    await api().post(`${P}/auth/register`).send({ ...newCustomer('suspended@example.test'), mobile: undefined });
    await prisma.user.update({ where: { email: 'suspended@example.test' }, data: { status: 'SUSPENDED' } });
    const res = await api().post(`${P}/auth/login`).send({ email: 'suspended@example.test', password: 'Secret123' });
    expect(res.status).toBe(403);
  });
});
