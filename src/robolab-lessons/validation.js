import {validateMaster} from './master.js';
import {validatePlan} from './plan.js';
export const MAX_BYTES=50*1024*1024;
const types=['uno','bread','led','resistor','battery','button','sensor','ir','servo','motor','driver','wheel','chassis','box','cylinder','sphere','cone','geo-box','geo-cylinder','geo-sphere','geo-cone'];
export function cleanPlan(raw,complete=false){
 const plan=validatePlan(raw,m=>validateMaster(m,{types}),{complete});
 const p=plan.master.project, ids=new Set(p.parts.map(x=>x.id));
 const check=(ok,msg)=>{if(!ok)throw Error(msg);};
 for(const j of p.joints)check(j&&ids.has(j.a)&&ids.has(j.b)&&j.a!==j.b,'Liên kết cố định không hợp lệ.');
 const anchors=new Map();for(const a of p.anchors){check(a&&typeof a.id==='string'&&!anchors.has(a.id)&&ids.has(a.partId),'Anchor không hợp lệ.');anchors.set(a.id,a);}
 const joints=new Set();for(const j of p.motionJoints){check(j&&typeof j.id==='string'&&!joints.has(j.id)&&ids.has(j.a)&&ids.has(j.b)&&j.a!==j.b&&anchors.has(j.source)&&anchors.has(j.target),'Motion Joint không hợp lệ.');joints.add(j.id);}
 for(const d of p.drives)check(d&&joints.has(d.joint)&&ids.has(d.device),'Drive không hợp lệ.');
 return plan;
}
export function encodePlan(raw,complete=false){const plan=cleanPlan(raw,complete),data=Buffer.from(JSON.stringify(plan));if(data.length>MAX_BYTES)throw Error('Gói bài giảng vượt 50 MiB.');return {plan,data};}
export function visibleRef(record,role){if(!record||record.archived)return null;return role==='admin'?record.draft:role==='student'?record.published:null;}
export function metadata(record,role){const ref=visibleRef(record,role);if(!ref)return null;return {id:String(record._id),title:ref.title,goal:ref.goal,partCount:ref.partCount,stepCount:ref.stepCount,version:ref.version,status:role==='admin'?(record.published?.version===ref.version?'published':'draft'):'published',...(role==='admin'?{revision:record.revision,publishedVersion:record.published?.version??null}:{}),updatedAt:ref.createdAt};}
export function expectedRevision(header){if(typeof header!=='string'||!/^"[1-9][0-9]{0,14}"$/.test(header))return null;const n=Number(header.slice(1,-1));return Number.isSafeInteger(n)?n:null;}
