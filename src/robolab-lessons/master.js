// Portable, immutable master snapshot; independent of practice lesson schemas.
export const FORMAT='robolab-master-v59a';
export const MAX_BYTES=45*1024*1024, MAX_STEP_BYTES=30*1024*1024;
const fail=m=>{throw Error(m);};
const obj=x=>x&&typeof x==='object'&&!Array.isArray(x);
const bounded=(x,n)=>typeof x==='string'&&x.length<=n;
const num=(x,lim=100000)=>Number.isFinite(x)&&Math.abs(x)<=lim;
const stepId=x=>typeof x==='string'&&/^step-[a-f0-9]+$/.test(x);
const color=x=>typeof x==='string'&&/^#[a-f0-9]{6}$/i.test(x);
const clone=x=>JSON.parse(JSON.stringify(x));
const bytes=x=>new Blob([JSON.stringify(x)]).size;
export function validateMaster(raw,{types=[],validateGeometry,validateRelations,pinValid}={}){
 if(!obj(raw)||raw.format!==FORMAT||!obj(raw.project)||!Array.isArray(raw.assets)||raw.assets.length>100)fail('Gói mô hình mẫu không hợp lệ.');
 const p=raw.project;if(!bounded(p.title,200)||!bounded(p.code,1000000)||!Array.isArray(p.parts)||!p.parts.length||p.parts.length>500||!Array.isArray(p.wires)||p.wires.length>2000)fail('Mô hình cần 1–500 linh kiện và tối đa 2.000 dây.');
 const assets=new Map();let total=0;
 for(const a of raw.assets){if(!obj(a)||!stepId(a.id)||assets.has(a.id)||!bounded(a.name,255)||!a.name.trim()||!bounded(a.filename,255)||! /\.(step|stp)$/i.test(a.filename)||!bounded(a.data,28000000)||!a.data.length||a.data.length%4||! /^[A-Za-z0-9+/]+={0,2}$/.test(a.data))fail('File STEP trong gói không hợp lệ.');
  total+=a.data.length*3/4-(a.data.endsWith('==')?2:a.data.endsWith('=')?1:0);if(total>MAX_STEP_BYTES)fail('Tổng STEP vượt 30 MB.');assets.set(a.id,{id:a.id,name:a.name,filename:a.filename,data:a.data});}
 const ids=new Set(),used=new Set(),by=new Map(),allowed=new Set(types);
 const parts=p.parts.map(q=>{if(!obj(q)||typeof q.id!=='string'||!/^p\d{1,9}$/.test(q.id)||ids.has(q.id)||typeof q.type!=='string'||!(allowed.has(q.type)||assets.has(q.type))||stepId(q.type)&&!assets.has(q.type)||!['x','y','z','r'].every(k=>num(q[k]))||!['rx','rz'].every(k=>q[k]===undefined||num(q[k],360000))||q.stepColor!==undefined&&!color(q.stepColor))fail('Linh kiện không hợp lệ hoặc thiếu STEP.');
  ids.add(q.id);by.set(q.id,q.type);if(assets.has(q.type))used.add(q.type);
  const base={id:q.id,type:q.type,x:q.x,y:q.y,z:q.z,r:q.r,rx:q.rx??0,rz:q.rz??0,closed:!!q.closed};if(q.stepColor!==undefined)base.stepColor=q.stepColor;
  if(q.type.startsWith('geo-')){if(!obj(q.geometry)||!['x','y','z'].every(k=>num(q.geometry[k],100)&&q.geometry[k]>=.1)||!color(q.geometry.color))fail('Kích thước hoặc màu khối không hợp lệ.');base.geometry=clone(q.geometry);if(q.booleanMesh!==undefined){if(!Array.isArray(q.booleanMesh)||!q.booleanMesh.length||q.booleanMesh.length%9||!q.booleanMesh.every(v=>num(v)))fail('Mesh Boolean không hợp lệ.');base.booleanMesh=q.booleanMesh.slice();}if(q.customName!==undefined){if(!bounded(q.customName,80)||!q.customName.trim())fail('Tên khối không hợp lệ.');base.customName=q.customName;}if(q.customDescription!==undefined){if(!bounded(q.customDescription,300))fail('Mô tả khối không hợp lệ.');base.customDescription=q.customDescription;}if(validateGeometry)Object.assign(base,validateGeometry(base));}
  else if(q.booleanMesh!==undefined)fail('Mesh Boolean sai loại.');return base;});
 if(used.size!==assets.size)fail('Gói chứa STEP không được sử dụng.');
 const wireIds=new Set();const wires=p.wires.map(w=>{if(!obj(w)||typeof w.id!=='string'||!/^w[\w-]+$/.test(w.id)||wireIds.has(w.id)||!color(w.color)||w.a===w.b)fail('Dây nối không hợp lệ.');for(const ep of [w.a,w.b]){if(typeof ep!=='string'||!/^p\d{1,9}:[\w+.-]+$/.test(ep))fail('Chân điện không hợp lệ.');const [id,pin]=ep.split(':');if(!ids.has(id)||assets.has(by.get(id))||pinValid&&!pinValid(by.get(id),pin))fail('Chân điện không tồn tại.');}wireIds.add(w.id);return {id:w.id,a:w.a,b:w.b,color:w.color};});
 const project={title:p.title,template:'blank',parts,wires,code:p.code};
 for(const k of ['joints','anchors','motionJoints','drives']){if(p[k]!==undefined&&(!Array.isArray(p[k])||p[k].length>2000))fail('Danh sách cơ khí không hợp lệ: '+k);project[k]=clone(p[k]||[]);}
 project.robot=clone(p.robot??null);if(p.arena!==undefined)project.arena=clone(p.arena);
 if(validateRelations)Object.assign(project,validateRelations(project));
 const out={format:FORMAT,project,assets:[...assets.values()]};if(bytes(out)>MAX_BYTES)fail('Gói mô hình mẫu vượt 45 MB.');return out;
}
export async function captureMaster(project,lookup,options){const assets=[];let size=0;for(const id of new Set(project.parts.map(p=>p.type))){if(!stepId(id))continue;const a=lookup(id);if(!a||!(a.original instanceof Blob))fail('Thiếu file STEP gốc: '+id);size+=a.original.size;if(size>MAX_STEP_BYTES||a.original.size>21000000)fail('STEP vượt giới hạn dung lượng.');const b=new Uint8Array(await a.original.arrayBuffer());let binary='';for(let i=0;i<b.length;i+=32768)binary+=String.fromCharCode(...b.subarray(i,i+32768));assets.push({id,name:a.name,filename:a.original.name||'model.step',data:btoa(binary)});}return validateMaster({format:FORMAT,project,assets},options);}
export function projectPack(master){return {format:'robolab-project-v2',project:clone(master.project),assets:clone(master.assets)};}
