import connectDB from '../src/config/database.js';
import { loadEnvironment } from '../src/config/environment.js';
import { readyAuthModels } from '../src/robolab-auth/models.js';
import { normalizeUsername, usernamePattern, temporaryPassword, hashPassword } from '../src/robolab-auth/crypto.js';
const username=normalizeUsername(process.argv[2]||'');
const name=(process.argv[3]||'').trim();
if(!usernamePattern.test(username)||!name||name.length>100){console.error('Usage: node scripts/robolab-create-admin.js admin "RoboLab Admin"');process.exitCode=1;}else{
 let connection;
 try{const cfg=loadEnvironment();connection=await connectDB(cfg.mongoUri,cfg.mongoDnsServers);const {User}=await readyAuthModels(connection);const temp=temporaryPassword();await User.create({username,name,role:'admin',passwordHash:await hashPassword(temp),mustChangePassword:true});console.log('Admin created: '+username+'\nTemporary password (shown once): '+temp+'\nChange password at first login.');}catch(e){console.error(e.code===11000?'Username already exists; no account was changed.': 'Admin creation failed: '+e.name);process.exitCode=1;}finally{await connection?.close();}
}
