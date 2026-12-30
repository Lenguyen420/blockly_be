import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {once} from 'node:events';
import mongoose from 'mongoose';
import express from 'express';
import router from '../src/robolab-auth/router.js';
import errorMiddleware from '../src/middlewares/errorMiddleware.js';
import {readyAuthModels} from '../src/robolab-auth/models.js';
import {hashPassword} from '../src/robolab-auth/crypto.js';
const db=mongoose.createConnection('mongodb://127.0.0.1:27017/robolab_lessons_test_'+randomBytes(8).toString('hex'),{serverSelectionTimeoutMS:5000});
let server,n=0;
try{await db.asPromise();const {User}=await readyAuthModels(db);for(const role of ['admin','student'])await User.create({username:role+'-test',name:role,role,passwordHash:await hashPassword('test password 1234'),mustChangePassword:false});
const app=express();app.locals.db=db;app.use('/api/v1/robolab',router('http://localhost:3000'));app.use(errorMiddleware);server=app.listen(0,'127.0.0.1');await once(server,'listening');const base=`http://127.0.0.1:${server.address().port}/api/v1/robolab`;
async function call(path,method='GET',cookie='',body,expected=200,revision,header=true){const r=await fetch(base+path,{method,headers:{...(cookie?{Cookie:cookie}:{}),...(header?{'X-RoboLab-Request':'1'}:{}),...(body!==undefined?{'Content-Type':'application/json'}:{}),...(revision?{'If-Match':'"'+revision+'"'}:{})},body:body===undefined?undefined:JSON.stringify(body)});const json=r.status===204?null:await r.json();assert.equal(r.status,expected,`${method} ${path}: ${JSON.stringify(json).slice(0,300)}`);n++;return {json,cookie:r.headers.get('set-cookie')?.split(';')[0]};}
const a=(await call('/auth/login','POST','',{username:'admin-test',password:'test password 1234'})).cookie,s=(await call('/auth/login','POST','',{username:'student-test',password:'test password 1234'})).cookie;
const p={format:'robolab-guided-assembly-v59b',title:'Robot',goal:'Học',outcome:'Xong',master:{format:'robolab-master-v59a',assets:[],project:{title:'Robot',code:'',parts:[{id:'p1',type:'uno',x:0,y:0,z:0,r:0}],wires:[]}},info:{p1:{name:'Uno',purpose:'Điều khiển',principle:'Xử lý',placement:'Khung',notes:''}},steps:[{title:'Lắp',description:'Lắp Uno',partIds:['p1']}]};
await call('/lessons','GET','',undefined,401);await call('/lessons','POST',s,p,403);await call('/lessons','POST',a,p,403,undefined,false);
const created=(await call('/lessons','POST',a,p,201)).json.data, id='/lessons/'+created.id;assert.equal(created.revision,1);
assert.equal((await call('/lessons','GET',s)).json.data.length,0);await call(id,'GET',s,undefined,404);await call(id+'/package','GET',s,undefined,404);await call(id+'/publish','POST',s,{},403,1);await call(id+'/publish','POST',a,{},428);await call(id+'/publish','POST',a,{},200,1);
assert.equal((await call(id+'/package','GET',s)).json.title,'Robot');assert.equal((await call('/lessons','GET',s)).json.data.length,1);
const changed={...p,title:'Robot V2'};await call(id,'PUT',a,changed,409,1);await call(id,'PUT',a,changed,200,2);assert.equal((await call(id+'/package','GET',s)).json.title,'Robot');assert.equal((await call(id+'/package','GET',a)).json.title,'Robot V2');await call(id+'/publish','POST',a,{},200,3);assert.equal((await call(id+'/package','GET',s)).json.title,'Robot V2');await call(id,'DELETE',s,undefined,403,4);await call(id,'DELETE',a,undefined,204,4);await call(id+'/package','GET',s,undefined,404);
// GridFS roundtrip larger than BSON's 16 MiB document limit.
const large=structuredClone(p);large.master.project.parts[0].type='step-abc';large.master.assets=[{id:'step-abc',name:'test STEP',filename:'test.step',data:Buffer.alloc(13*1024*1024,65).toString('base64')}];const big=(await call('/lessons','POST',a,large,201)).json.data;const read=(await call('/lessons/'+big.id+'/package','GET',a)).json;assert.equal(read.master.assets[0].data,large.master.assets[0].data);
console.log(`PASS: ${n} HTTP status checks + draft/publish/version/GridFS assertions.`);
}finally{if(server)await new Promise(r=>server.close(r));if(db.readyState===1)await db.dropDatabase();await db.close();}
