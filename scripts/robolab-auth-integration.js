// Uses a newly generated temporary database on LOCAL MongoDB only. No existing database is touched.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import mongoose from 'mongoose';
import express from 'express';
import router from '../src/robolab-auth/router.js';
import errorMiddleware from '../src/middlewares/errorMiddleware.js';
import { readyAuthModels } from '../src/robolab-auth/models.js';
import { hashPassword } from '../src/robolab-auth/crypto.js';
const dbName='robolab_auth_test_'+randomBytes(8).toString('hex');
const connection=mongoose.createConnection('mongodb://127.0.0.1:27017/'+dbName,{serverSelectionTimeoutMS:5000});
let server;let n=0;
try{
 await connection.asPromise();const {User}=await readyAuthModels(connection);
 await User.create({username:'admin-test',name:'Admin test',role:'admin',passwordHash:await hashPassword('temporary admin 123'),mustChangePassword:true});
 const app=express();app.locals.db=connection;app.use('/api/v1/robolab',router('http://localhost:3000'));app.use(errorMiddleware);server=app.listen(0,'127.0.0.1');await once(server,'listening');
 const base=`http://127.0.0.1:${server.address().port}/api/v1/robolab`;
 async function call(path,method='GET',body,cookie='',expected=200,header=true,origin){const response=await fetch(base+path,{method,headers:{...(header?{'X-RoboLab-Request':'1'}:{}),...(body!==undefined?{'Content-Type':'application/json'}:{}),...(cookie?{Cookie:cookie}:{}),...(origin?{Origin:origin}:{})},...(body!==undefined?{body:JSON.stringify(body)}:{})});const json=response.status===204?null:await response.json();assert.equal(response.status,expected,`${method} ${path}: ${JSON.stringify(json)}`);n++;return{json,cookie:response.headers.get('set-cookie')?.split(';')[0],raw:response.headers.get('set-cookie')};}
 await call('/auth/me','GET',undefined,'',401);await call('/auth/register','POST',{},'',404);await call('/auth/login','POST',{username:'admin-test',password:'wrong'},'',401);await call('/auth/login','POST',{username:'admin-test',password:'temporary admin 123'},'',403,false);await call('/auth/login','POST',{username:'admin-test',password:'temporary admin 123'},'',403,true,'https://evil.example');
 let a=await call('/auth/login','POST',{username:'ADMIN-TEST',password:'temporary admin 123'});assert.match(a.raw,/HttpOnly/i);assert.match(a.raw,/SameSite=Strict/i);assert.equal(a.json.data.role,'admin');assert.equal(a.json.data.mustChangePassword,true);await call('/admin/users','GET',undefined,a.cookie,403);
 await call('/auth/change-password','POST',{currentPassword:'temporary admin 123',newPassword:'new admin password 123'},a.cookie);await call('/auth/me','GET',undefined,a.cookie,401);a=await call('/auth/login','POST',{username:'admin-test',password:'new admin password 123'});
 await call('/admin/users','POST',{username:'hs001',name:'Student',role:'admin'},a.cookie,400);
 const s=await call('/admin/users','POST',{username:'HS001',name:'Student',className:'6A'},a.cookie,201);assert.equal(s.json.data.role,'student');const id=s.json.data.id,temp=s.json.temporaryPassword;assert.equal(temp,'Aa@123');assert.equal(s.json.data.mustChangePassword,false);await call('/admin/users','POST',{username:'hs001',name:'Duplicate'},a.cookie,409);
 let st=await call('/auth/login','POST',{username:'hs001',password:temp});assert.equal(st.json.data.mustChangePassword,false);await call('/auth/change-password','POST',{currentPassword:temp,newPassword:'student new password'},st.cookie,403);await call('/admin/users','GET',undefined,st.cookie,403);await call('/admin/users','POST',{username:'hs002',name:'Denied'},st.cookie,403);await call('/admin/users','GET',undefined,a.cookie);
 await call('/admin/users/'+id,'PATCH',{active:false},a.cookie);await call('/auth/me','GET',undefined,st.cookie,401);await call('/auth/login','POST',{username:'hs001',password:temp},'',401);await call('/admin/users/'+id,'PATCH',{active:true},a.cookie);
 st=await call('/auth/login','POST',{username:'hs001',password:temp});const reset=await call('/admin/users/'+id+'/reset-password','POST',{},a.cookie);assert.equal(reset.json.temporaryPassword,'Aa@123');assert.equal(reset.json.data.mustChangePassword,false);await call('/auth/me','GET',undefined,st.cookie,401);await call('/auth/login','POST',{username:'hs001',password:'student new password'},'',401);st=await call('/auth/login','POST',{username:'hs001',password:reset.json.temporaryPassword});await call('/auth/logout','POST',{},st.cookie,204);await call('/auth/me','GET',undefined,st.cookie,401);
 console.log(`PASS: ${n} HTTP status checks + cookie, role and password assertions.`);
}finally{if(server)await new Promise(resolve=>server.close(resolve));if(connection.readyState===1)await connection.dropDatabase();await connection.close();}
