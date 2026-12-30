import express,{Router} from 'express';
import mongoose from 'mongoose';
const {GridFSBucket,ObjectId}=mongoose.mongo;
import {Readable} from 'node:stream';
import {pipeline} from 'node:stream/promises';
import {createHash} from 'node:crypto';
import {rateLimit} from 'express-rate-limit';
import {HttpError} from '../utils/httpError.js';
import {encodePlan,MAX_BYTES,metadata,visibleRef,expectedRevision} from './validation.js';
const err=(s,m)=>new HttpError(s,m);
const idOf=x=>{if(!/^[a-f0-9]{24}$/i.test(x))throw err(400,'ID không hợp lệ.');return new ObjectId(x);};
const hash=b=>createHash('sha256').update(b).digest('hex');
const cache=new WeakMap();
async function storage(req){const db=req.app.locals.db.db;if(!cache.has(db)){const lessons=db.collection('robolab_lessons');const bucket=new GridFSBucket(db,{bucketName:'robolab_lesson_versions'});cache.set(db,lessons.createIndex({archived:1,'published.createdAt':-1}).then(()=>({lessons,bucket,files:db.collection('robolab_lesson_versions.files')})).catch(e=>{cache.delete(db);throw e;}));}return cache.get(db);}
const admin=(req,res,next)=>{if(req.robolabUser.role!=='admin')throw err(403,'Chỉ quản trị viên được thực hiện.');next();};
const limit=rateLimit({windowMs:60000,limit:20,standardHeaders:'draft-7',legacyHeaders:false,message:{statusCode:429,message:'Quá nhiều yêu cầu lưu bài.'}});
const parse=express.json({limit:MAX_BYTES,strict:true,inflate:false});
function checked(raw,complete=false){try{return encodePlan(raw,complete);}catch(e){throw err(400,e.message);}}
async function upload(s,id,version,user,body){const {plan,data}=body;const ref={fileId:new ObjectId(),version,title:plan.title,goal:plan.goal,partCount:plan.master.project.parts.length,stepCount:plan.steps.length,createdAt:new Date(),bytes:data.length,sha256:hash(data)};await pipeline(Readable.from([data]),s.bucket.openUploadStreamWithId(ref.fileId,String(id)+'-v'+version+'.json',{metadata:{lessonId:id,version,createdBy:user._id,sha256:ref.sha256}}));return ref;}
async function load(s,ref){const chunks=[];let size=0;for await(const chunk of s.bucket.openDownloadStream(ref.fileId)){size+=chunk.length;if(size>MAX_BYTES)throw err(500,'Gói lưu trữ vượt giới hạn.');chunks.push(chunk);}const buf=Buffer.concat(chunks);if(buf.length!==ref.bytes||hash(buf)!==ref.sha256)throw err(500,'Gói lưu trữ không toàn vẹn.');return buf;}
async function find(req,s){const row=await s.lessons.findOne({_id:idOf(req.params.id),archived:false});if(!visibleRef(row,req.robolabUser.role))throw err(404,'Không tìm thấy bài giảng.');return row;}
function revision(req,row){const rev=expectedRevision(req.get('If-Match'));if(rev===null)throw err(428,'Cần If-Match chứa revision hiện tại.');if(rev!==row.revision)throw err(409,'Bài giảng đã thay đổi. Tải lại trước khi lưu.');return rev;}
function send(res,row,role,status=200){if(role==='admin')res.set('ETag','"'+row.revision+'"');return res.status(status).json({data:metadata(row,role)});}
export default function lessonRouter(requireUser,changed){const router=Router();router.use(requireUser,changed);
 router.get('/',async(req,res)=>{const s=await storage(req);const role=req.robolabUser.role;const page=Number(req.query.page??1);if(!Number.isInteger(page)||page<1||page>10000)throw err(400,'Trang không hợp lệ.');const filter={archived:false,...(role==='student'?{published:{$ne:null}}:{})};const [rows,total]=await Promise.all([s.lessons.find(filter).sort({updatedAt:-1,_id:1}).skip((page-1)*25).limit(25).toArray(),s.lessons.countDocuments(filter)]);res.json({data:rows.map(x=>metadata(x,role)).filter(Boolean),page,total});});
 router.get('/:id',async(req,res)=>{const s=await storage(req);send(res,await find(req,s),req.robolabUser.role);});
 router.get('/:id/package',async(req,res)=>{const s=await storage(req),row=await find(req,s),ref=visibleRef(row,req.robolabUser.role);const data=await load(s,ref);res.type('application/json').set('ETag','"'+ref.sha256+'"').send(data);});
 router.post('/',admin,limit,parse,async(req,res)=>{const body=checked(req.body),s=await storage(req),id=new ObjectId(),ref=await upload(s,id,1,req.robolabUser,body);const row={_id:id,createdBy:req.robolabUser._id,createdAt:new Date(),updatedAt:new Date(),revision:1,draft:ref,published:null,archived:false};await s.lessons.insertOne(row);send(res,row,'admin',201);});
 router.put('/:id',admin,limit,parse,async(req,res)=>{const body=checked(req.body),s=await storage(req),row=await find(req,s),rev=revision(req,row);const draft=await upload(s,row._id,row.draft.version+1,req.robolabUser,body);const next=await s.lessons.findOneAndUpdate({_id:row._id,revision:rev,archived:false},{$set:{draft,updatedAt:new Date()},$inc:{revision:1}},{returnDocument:'after'});if(!next){await s.bucket.delete(draft.fileId).catch(()=>{});throw err(409,'Bài giảng đã thay đổi.');}send(res,next,'admin');});
 router.post('/:id/publish',admin,limit,async(req,res)=>{const s=await storage(req),row=await find(req,s),rev=revision(req,row);checked(JSON.parse((await load(s,row.draft)).toString('utf8')),true);const next=await s.lessons.findOneAndUpdate({_id:row._id,revision:rev,archived:false},{$set:{published:row.draft,updatedAt:new Date()},$inc:{revision:1}},{returnDocument:'after'});if(!next)throw err(409,'Bài giảng đã thay đổi.');send(res,next,'admin');});
 router.delete('/:id',admin,async(req,res)=>{const s=await storage(req),row=await find(req,s),rev=revision(req,row);const result=await s.lessons.updateOne({_id:row._id,revision:rev,archived:false},{$set:{archived:true,updatedAt:new Date()},$inc:{revision:1}});if(!result.modifiedCount)throw err(409,'Bài giảng đã thay đổi.');res.status(204).end();});
 return router;}
