const express = require('express');
const {randomBytes, randomUUID, scrypt: scryptCallback, timingSafeEqual} = require('node:crypto');
const {promisify} = require('node:util');
const prisma = require('../lib/prisma');
const {enabled, hash, asyncHandler, createSession, tokenCookie, requireCustomer} = require('../middleware/customerAuth');
const scrypt = promisify(scryptCallback);
const router = express.Router();
const attempts = new Map();
router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store');
  if (!enabled()) return res.status(503).json({error: 'Customer accounts are not enabled yet'});
  if (req.method !== 'GET') {
    // ponytail: per-process limit; use a shared limiter when deploying multiple web instances.
    const key = req.ip;
    const entry = attempts.get(key);
    const now = Date.now();
    if (!entry || entry.until < now) attempts.set(key, {count: 1, until: now + 600000});
    else if (++entry.count > 20) return res.status(429).json({error: 'Too many attempts. Try again in ten minutes.'});
    if (attempts.size > 10000) for (const [k,v] of attempts) if (v.until < now) attempts.delete(k);
  }
  next();
});
function credentials(body = {}) {
  const email = String(body.email || '').trim().toLowerCase();
  const password = String(body.password || '');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 || password.length < 12 || password.length > 128) throw Object.assign(new Error('Use a valid email and a password of 12–128 characters.'), {status: 400});
  return {email, password};
}
async function passwordHash(password) {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${(await scrypt(password, salt, 64)).toString('hex')}`;
}
async function verify(password, encoded) {
  const [salt, digest] = (encoded || '0000000000000000:' + '0'.repeat(128)).split(':');
  const actual = await scrypt(password, salt, 64);
  const expected = Buffer.from(digest, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
function recoveryEmailConfig() {
  // Prefer Brevo when configured; never silently resend a reset link through another provider.
  const brevoKey = (process.env.BREVO_API_KEY || '').trim();
  const resendKey = (process.env.RESEND_API_KEY || '').trim();
  if (brevoKey) {
    const email = (process.env.BREVO_SENDER_EMAIL || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return null;
    return {provider:'Brevo',url:'https://api.brevo.com/v3/smtp/email',headers:{'api-key':brevoKey},sender:{name:process.env.BREVO_SENDER_NAME || 'ClipFlow Studio',email}};
  }
  if (resendKey && process.env.AUTH_EMAIL_FROM) return {provider:'Resend',url:'https://api.resend.com/emails',headers:{Authorization:`Bearer ${resendKey}`},from:process.env.AUTH_EMAIL_FROM};
  return null;
}
router.get('/me', (req,res) => res.json({user: req.user || null, recoveryAvailable: Boolean(recoveryEmailConfig())}));
router.use((req,res,next)=>{if(req.user?.deleting && !['/me','/logout','/delete-account'].includes(req.path))return res.status(423).json({error:'Account deletion is in progress.'});next();});

const profileFields = {name: true, email: true, avatarData: true};
const avatarPrefix = 'data:image/jpeg;base64,';
const maxAvatarBytes = 128 * 1024;

router.get('/profile', requireCustomer, asyncHandler(async (req, res) => {
  const profile = await prisma.user.findUnique({where: {id: req.user.id}, select: profileFields});
  if (!profile) return res.status(404).json({error: 'Profile not found.'});
  res.json({profile});
}));

router.patch('/profile', requireCustomer, asyncHandler(async (req, res) => {
  const {name, avatarData} = req.body || {};
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 80) {
    return res.status(400).json({error: 'Enter a name between 1 and 80 characters.'});
  }
  const data = {name: name.trim()};
  if (avatarData !== undefined) {
    if (avatarData !== null) {
      if (typeof avatarData !== 'string' || !avatarData.startsWith(avatarPrefix)) {
        return res.status(400).json({error: 'Upload a valid JPEG profile photo.'});
      }
      if (avatarData.length > avatarPrefix.length + Math.ceil(maxAvatarBytes / 3) * 4) {
        return res.status(400).json({error: 'Choose a smaller profile photo.'});
      }
      const encoded = avatarData.slice(avatarPrefix.length);
      const bytes = Buffer.from(encoded, 'base64');
      if (bytes.length < 5 || bytes.length > maxAvatarBytes || bytes.toString('base64') !== encoded
        || bytes.readUIntBE(0, 3) !== 0xffd8ff || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) {
        return res.status(400).json({error: 'Upload a valid JPEG profile photo.'});
      }
    }
    data.avatarData = avatarData;
  }
  const updated = await prisma.user.updateMany({where: {id: req.user.id, deletionRequestedAt: null}, data});
  if (!updated.count) return res.status(409).json({error: 'This profile is no longer available to edit.'});
  const profile = await prisma.user.findUnique({where: {id: req.user.id}, select: profileFields});
  res.json({profile});
}));

router.post('/register', asyncHandler(async (req,res) => {
  const {email,password} = credentials(req.body);
  const user = await prisma.user.create({data: {email, passwordHash: await passwordHash(password), name: String(req.body.name || '').trim().slice(0,80)}});
  await createSession(req,res,user.id);
  res.status(201).json({user: {id:user.id,email:user.email,name:user.name}});
}));
router.post('/login', asyncHandler(async (req,res) => {
  const {email,password} = credentials(req.body);
  const user = await prisma.user.findUnique({where:{email}});
  const valid = await verify(password,user?.passwordHash);
  if (!valid || !user?.passwordHash) return res.status(401).json({error:'Email or password is incorrect'});
  await createSession(req,res,user.id);
  res.json({user:{id:user.id,email:user.email,name:user.name}});
}));
router.post('/logout', asyncHandler(async (req,res) => {
  await prisma.customerSession.deleteMany({where:{tokenHash:hash(tokenCookie(req))}});
  res.clearCookie('clipflow_session',{path:'/'}).json({success:true});
}));
router.post('/forgot', asyncHandler(async (req,res) => {
  const config = recoveryEmailConfig();
  if (!config) return res.status(503).json({error:'Password recovery email is not configured. Contact support.'});
  const email = String(req.body.email || '').trim().toLowerCase();
  const user = await prisma.user.findUnique({where:{email}});
  if (user?.passwordHash) {
    const token = randomBytes(32).toString('base64url');
    await prisma.recoveryToken.create({data:{tokenHash:hash(token),userId:user.id,expiresAt:new Date(Date.now()+1800000)}});
    const origin = new URL(process.env.RENDER_EXTERNAL_URL || process.env.APP_URL).origin;
    try {
    const resetUrl = `${origin}/account.html#reset=${token}`;
    const text = `Reset your password within 30 minutes: ${resetUrl}\nIgnore this email if you did not request it.`;
    const safeUrl = resetUrl.replace(/[&<>"']/g, character => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[character]));
    const message = config.sender
      ? {sender:config.sender,to:[{email}],subject:'Reset your ClipFlow password',textContent:text,htmlContent:`<p>Reset your ClipFlow password within 30 minutes.</p><p><a href="${safeUrl}">Reset password</a></p><p>Ignore this email if you did not request it.</p>`}
      : {from:config.from,to:[email],subject:'Reset your ClipFlow password',text};
    const response = await fetch(config.url,{method:'POST',headers:{...config.headers,'Content-Type':'application/json'},body:JSON.stringify(message),signal:AbortSignal.timeout(15000)});
    if (!response.ok) {
      let reason = response.status === 401 ? 'authentication_rejected' : 'provider_rejected';
      // Log fixed diagnostic labels only; provider messages can contain private data.
      try {
        const detail = await response.json();
        const message = String(detail.message || '').toLowerCase();
        if (/\bip\b/.test(message) && /unauthori|unrecogni|not allowed|block/.test(message)) reason = 'server_ip_not_authorized';
        else if (/key/.test(message) && /not found|invalid|expired|disabled|not enabled/.test(message)) reason = 'api_key_invalid_or_disabled';
        else if (/not verified|not activated|not enabled|activation/.test(message)) reason = 'account_or_sender_not_approved';
        else if (/sender/.test(message)) reason = 'sender_rejected';
      } catch {}
      throw Object.assign(new Error('Email provider rejected recovery request'), {providerStatus:response.status,providerReason:reason});
    }
    console.info('Recovery email accepted by provider:', config.provider);
    } catch (error) {
      await prisma.recoveryToken.deleteMany({where:{tokenHash:hash(token)}});
      console.error('Recovery email delivery failed:', `provider=${config.provider}`, `status=${error.providerStatus || 'connection_error'}`, `reason=${error.providerReason || (error.name === 'TimeoutError' ? 'request_timed_out' : 'connection_failed')}`);
    }
  }
  res.json({message:'If this email has an account, a recovery link will be sent.'});
}));
router.post('/reset', asyncHandler(async (req,res) => {
  const password = String(req.body.password || '');
  if (password.length < 12 || password.length > 128) return res.status(400).json({error:'Use a password of 12–128 characters.'});
  const tokenHash = hash(String(req.body.token || ''));
  const encoded = await passwordHash(password);
  await prisma.$transaction(async tx => {
    const token = await tx.recoveryToken.findUnique({where:{tokenHash}});
    if (!token || token.expiresAt < new Date()) throw Object.assign(new Error('Recovery link is invalid or expired'),{status:400});
    const removed = await tx.recoveryToken.deleteMany({where:{tokenHash,expiresAt:{gt:new Date()}}});
    if (removed.count !== 1) throw Object.assign(new Error('Recovery link already used'),{status:400});
    await tx.user.update({where:{id:token.userId},data:{passwordHash:encoded}});
    await tx.customerSession.deleteMany({where:{userId:token.userId}});
    await tx.recoveryToken.deleteMany({where:{userId:token.userId}});
  });
  res.json({message:'Password updated. Sign in again.'});
}));
router.post('/delete-account', asyncHandler(async(req,res)=>{
  if (!req.user) return res.status(401).json({error:'Sign in to delete your account'});
  if (req.body.confirmation !== 'DELETE') return res.status(400).json({error:'Confirm account deletion'});
  if (typeof req.body.password !== 'string' || req.body.password.length > 128) return res.status(400).json({error:'Enter your password'});
  const user=await prisma.user.findUnique({where:{id:req.user.id}});
  if (!user?.passwordHash || !await verify(String(req.body.password||''),user.passwordHash)) return res.status(401).json({error:'Password is incorrect'});
  await require('../services/customerDeletionService').deleteCustomer(req.user.id);
  res.clearCookie('clipflow_session',{path:'/'}).json({success:true});
}));
router.use((error,req,res,next)=>{
  const requestId = randomUUID();
  const code = String(error.code || '');
  const meta = error.meta || {};
  const model = String(meta.modelName || '');
  const field = String(meta.column || meta.field_name || '');
  const schemaMissing = code === 'P2021' || code === 'P2022' || ['42P01','42703'].includes(code);
  const databaseUnavailable = ['P1001','P1002','P1017','ECONNREFUSED','ETIMEDOUT'].includes(code);
  const status = error.status || (code === 'P2002' ? 409 : schemaMissing || databaseUnavailable ? 503 : 500);

  // Keep diagnostic logs useful while excluding emails, passwords, reset tokens, and SQL parameters.
  console.error('Customer auth request failed', JSON.stringify({
    requestId,
    method: req.method,
    route: req.path,
    status,
    code: code || 'UNKNOWN',
    model: model || undefined,
    field: field || undefined
  }));

  let message;
  if (error.status) message = error.message;
  else if (code === 'P2002') message = 'An account with this email already exists. Try signing in or recovering your password.';
  else if (schemaMissing) message = 'The account database schema is incomplete. Please contact support and include this reference.';
  else if (databaseUnavailable) message = 'The account database is temporarily unavailable. Please try again shortly.';
  else message = 'We could not complete this account request. Please try again. If it continues, contact support with the reference below.';

  const payload = {error: message};
  if (status >= 500) payload.requestId = requestId;
  if (process.env.NODE_ENV !== 'production' && status >= 500) payload.code = code || 'UNKNOWN';
  return res.status(status).json(payload);
});
module.exports = {router,passwordHash,verify,credentials};
