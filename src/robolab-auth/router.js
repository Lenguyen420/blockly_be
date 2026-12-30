import lessonRouter from '../robolab-lessons/router.js';
import express, { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { HttpError } from '../utils/httpError.js';
import { readyAuthModels } from './models.js';
import { normalizeUsername, usernamePattern, validPassword, temporaryPassword, studentDefaultPassword, hashPassword, verifyPassword, sessionToken, hashToken, cookieName, readToken, SESSION_MS, sessionIsValid, publicUser } from './crypto.js';
const username = z.string().max(80).transform(normalizeUsername).pipe(z.string().regex(usernamePattern));
const password = z.string().refine(validPassword, 'Mật khẩu cần ít nhất 6 ký tự, tối đa 256 byte.');
const name = z.string().trim().min(1).max(100);
const className = z.string().trim().max(40);
const loginSchema = z.strictObject({ username, password: z.string().min(1).max(256) });
const createSchema = z.strictObject({ username, name, className: className.optional() });
const editSchema = z.strictObject({ name: name.optional(), className: className.optional(), active: z.boolean().optional() }).refine(x => Object.keys(x).length > 0);
const changeSchema = z.strictObject({ currentPassword: z.string().min(1).max(256), newPassword: password });
const idCheck = id => { if (!/^[a-f0-9]{24}$/i.test(id)) throw new HttpError(400, 'ID không hợp lệ.'); return id; };
const unauthorized = () => new HttpError(401, 'Phiên đăng nhập không hợp lệ hoặc đã hết hạn.');
const cookieOptions = () => ({ httpOnly: true, sameSite: 'strict', secure: process.env.NODE_ENV === 'production' || process.env.VERCEL === '1', path: '/' });
let dummyHash;
function limit(max, windowMs) { return rateLimit({ limit:max, windowMs, standardHeaders:'draft-7', legacyHeaders:false, message:{ statusCode:429, message:'Quá nhiều yêu cầu. Vui lòng thử lại sau.' } }); }
export default function robolabAuthRouter(corsOrigins = '') {
  const router = Router();
  const origins = new Set(corsOrigins.split(',').map(x=>x.trim()).filter(Boolean));
  router.use((req,res,next)=>{
    res.set('Cache-Control','no-store');
    if (!['GET','HEAD','OPTIONS'].includes(req.method)) {
      // Non-simple header + explicit origin allowlist: protects cookie-authenticated writes from CSRF.
      if (req.get('X-RoboLab-Request') !== '1' || (req.get('Origin') && !origins.has(req.get('Origin')))) throw new HttpError(403,'Nguồn yêu cầu không hợp lệ.');
    }
    next();
  });
  router.use('/lessons', lessonRouter(requireUser, changed));
  router.use(express.json({limit:'16kb'}));
  async function models(req) { return readyAuthModels(req.app.locals.db); }
  async function requireUser(req,res,next) {
    const token = readToken(req.get('Cookie'));
    if (!token) throw unauthorized();
    const {User,Session} = await models(req);
    const session = await Session.findOne({tokenHash:hashToken(token),expiresAt:{$gt:new Date()}}).lean();
    const user = session && await User.findById(session.userId).lean();
    if (!sessionIsValid(session,user)) throw unauthorized();
    req.robolabUser = user; req.robolabSession = session; next();
  }
  function changed(req,_res,next) { if(req.robolabUser.role==='admin' && req.robolabUser.mustChangePassword) throw new HttpError(403,'Cần đổi mật khẩu tạm thời trước khi tiếp tục.'); next(); }
  function admin(req,_res,next) { if(req.robolabUser.role!=='admin') throw new HttpError(403,'Chỉ quản trị viên được thực hiện.'); next(); }
  router.post('/auth/login',limit(10,15*60*1000),async(req,res)=>{
    const data=loginSchema.parse(req.body); const {User,Session}=await models(req);
    const user=await User.findOne({username:data.username}).select('+passwordHash').lean();
    dummyHash ??= hashPassword(temporaryPassword());
    const ok=await verifyPassword(data.password,user?.passwordHash || await dummyHash);
    if(!ok || !user?.active) throw new HttpError(401,'Tên đăng nhập hoặc mật khẩu không đúng.');
    const old=readToken(req.get('Cookie')); if(old) await Session.deleteOne({tokenHash:hashToken(old)});
    const token=sessionToken(); await Session.create({tokenHash:hashToken(token),userId:user._id,version:user.sessionVersion,expiresAt:new Date(Date.now()+SESSION_MS)});
    res.cookie(cookieName,token,{...cookieOptions(),maxAge:SESSION_MS}).json({data:publicUser(user)});
  });
  router.get('/auth/me',requireUser,(req,res)=>res.json({data:publicUser(req.robolabUser)}));
  router.post('/auth/logout',async(req,res)=>{
    const token=readToken(req.get('Cookie')); if(token){const {Session}=await models(req); await Session.deleteOne({tokenHash:hashToken(token)});}
    res.clearCookie(cookieName,cookieOptions()).status(204).end();
  });
  router.post('/auth/change-password',limit(10,15*60*1000),requireUser,async(req,res)=>{
    if(req.robolabUser.role!=='admin') throw new HttpError(403,'Mật khẩu học sinh do quản trị viên quản lý.');
    const data=changeSchema.parse(req.body); const {User}=await models(req); const u=req.robolabUser;
    const current=await User.findById(u._id).select('+passwordHash').lean();
    if(!current || !await verifyPassword(data.currentPassword,current.passwordHash)) throw new HttpError(400,'Mật khẩu hiện tại không đúng.');
    if(await verifyPassword(data.newPassword,current.passwordHash)) throw new HttpError(400,'Mật khẩu mới phải khác mật khẩu hiện tại.');
    const result=await User.updateOne({_id:u._id,active:true,sessionVersion:u.sessionVersion},{$set:{passwordHash:await hashPassword(data.newPassword),mustChangePassword:false},$inc:{sessionVersion:1}});
    if(!result.modifiedCount) throw unauthorized();
    res.clearCookie(cookieName,cookieOptions()).json({data:{loginRequired:true}});
  });
  const students=Router();
  students.use(requireUser,changed,admin);
  students.get('/',async(req,res)=>{
    const {User}=await models(req); const page=z.coerce.number().int().min(1).max(10000).default(1).parse(req.query.page);
    const filter={role:'student'}; const [rows,total]=await Promise.all([User.find(filter).sort({username:1}).skip((page-1)*50).limit(50).lean(),User.countDocuments(filter)]);
    res.json({data:rows.map(publicUser),page,total});
  });
  students.post('/',limit(30,15*60*1000),async(req,res)=>{
    const data=createSchema.parse(req.body); const {User}=await models(req); const temp=studentDefaultPassword();
    const user=await User.create({...data,role:'student',passwordHash:await hashPassword(temp),mustChangePassword:false});
    res.status(201).json({data:publicUser(user),temporaryPassword:temp});
  });
  students.patch('/:id',async(req,res)=>{
    const data=editSchema.parse(req.body); const {User}=await models(req);
    const update={$set:data,...(data.active!==undefined?{$inc:{sessionVersion:1}}:{})};
    const u=await User.findOneAndUpdate({_id:idCheck(req.params.id),role:'student'},update,{new:true,runValidators:true}).lean();
    if(!u) throw new HttpError(404,'Không tìm thấy học sinh.'); res.json({data:publicUser(u)});
  });
  students.post('/:id/reset-password',limit(30,15*60*1000),async(req,res)=>{
    const {User}=await models(req); const temp=temporaryPassword();
    const u=await User.findOneAndUpdate({_id:idCheck(req.params.id),role:'student'},{$set:{passwordHash:await hashPassword(temp),mustChangePassword:false},$inc:{sessionVersion:1}},{new:true}).lean();
    if(!u) throw new HttpError(404,'Không tìm thấy học sinh.'); res.json({data:publicUser(u),temporaryPassword:temp});
  });
  router.use('/admin/users',students);
  router.use((_req,res)=>res.status(404).json({statusCode:404,message:'Không tìm thấy API RoboLab.'}));
  return router;
}
