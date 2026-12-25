const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto');
const PORT=process.env.PORT||3000,ADMIN_KEY=process.env.ADMIN_KEY||'';
const DB=path.join(__dirname,'data.json');
let db={config:{phase:1,ads:false,premium:false,news:'',announcement:'',announcementMeta:null,announcements:[]},users:[]};
try{const old=JSON.parse(fs.readFileSync(DB,'utf8'));db.config=Object.assign(db.config,old.config||{});db.users=Array.isArray(old.users)?old.users:[];}catch(e){}
if(!Array.isArray(db.config.announcements))db.config.announcements=[];
if(db.config.announcement&&!db.config.announcementMeta){db.config.announcementMeta={id:'a'+Date.now(),text:db.config.announcement,at:new Date().toISOString()};if(!db.config.announcements.length)db.config.announcements=[db.config.announcementMeta];}
const save=()=>{try{fs.writeFileSync(DB,JSON.stringify(db,null,2));}catch(e){}};
const send=(res,code,obj)=>{res.writeHead(code,{'Content-Type':'application/json','Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type,x-admin-key','Access-Control-Allow-Methods':'GET,POST,OPTIONS'});res.end(JSON.stringify(obj));};
const body=req=>new Promise(r=>{let d='';req.on('data',c=>d+=c);req.on('end',()=>{try{r(JSON.parse(d||'{}'));}catch(e){r({});}});});
const isAdmin=req=>ADMIN_KEY&&req.headers['x-admin-key']===ADMIN_KEY;
const sha=s=>crypto.createHash('sha256').update(String(s)).digest('hex');
const hashPassword=p=>{const salt=crypto.randomBytes(16).toString('hex');return salt+':'+sha(salt+':'+p);};
const safeUser=u=>({name:u.name||'',mobile:u.mobile||'',favTeam:u.favTeam||'',referral:u.referral||'',at:u.at||null});
http.createServer(async(req,res)=>{
const u=new URL(req.url,'http://x');
if(req.method==='OPTIONS')return send(res,200,{ok:true});
if(u.pathname==='/'||u.pathname==='/health')return send(res,200,{ok:true,app:'Sixer Live',version:3,notifications:true,resetPassword:true,users:db.users.length,phase:db.config.phase});
if(u.pathname==='/config'&&req.method==='GET')return send(res,200,db.config);
if(u.pathname==='/config'&&req.method==='POST'){if(!isAdmin(req))return send(res,401,{error:'unauthorized'});const b=await body(req);const prev=db.config.announcement;db.config=Object.assign(db.config,b);if(!Array.isArray(db.config.announcements))db.config.announcements=[];if(typeof b.announcement==='string'&&b.announcement&&b.announcement!==prev){const meta={id:'a'+Date.now(),text:b.announcement,at:new Date().toISOString()};db.config.announcementMeta=meta;db.config.announcements=[meta].concat(db.config.announcements.filter(a=>a&&a.text!==b.announcement)).slice(0,30);}save();return send(res,200,{ok:true,config:db.config});}
if(u.pathname==='/register'&&req.method==='POST'){const b=await body(req);const mobile=String(b.mobile||'').trim();if(!mobile)return send(res,400,{error:'mobile required'});let user=db.users.find(x=>x.mobile===mobile);if(!user){user={name:'',mobile,favTeam:'',referral:'',at:new Date().toISOString()};db.users.push(user);}if(typeof b.name==='string'&&b.name.trim())user.name=b.name.trim().slice(0,80);if(typeof b.favTeam==='string')user.favTeam=b.favTeam.trim().slice(0,80);if(typeof b.referral==='string')user.referral=b.referral.trim().slice(0,80);const pw=b.password||b.newPassword;if(typeof pw==='string'&&pw)user.passwordHash=hashPassword(pw);save();return send(res,200,{ok:true,user:safeUser(user)});}
if(u.pathname==='/users'&&req.method==='GET'){if(!isAdmin(req))return send(res,401,{error:'unauthorized'});return send(res,200,{users:db.users.map(safeUser)});}
if(u.pathname==='/admin/reset-password'&&req.method==='POST'){if(!isAdmin(req))return send(res,401,{error:'unauthorized'});const b=await body(req);const mobile=String(b.mobile||'').trim();const user=db.users.find(x=>x.mobile===mobile);if(!user)return send(res,404,{error:'user not found'});const code=String(crypto.randomInt(100000,1000000));user.resetCodeHash=sha(mobile+':'+code);user.resetExpires=Date.now()+15*60*1000;save();return send(res,200,{ok:true,mobile,code,expiresAt:new Date(user.resetExpires).toISOString()});}
if(u.pathname==='/reset-password'&&req.method==='POST'){const b=await body(req);const mobile=String(b.mobile||'').trim(),code=String(b.code||'').trim(),pw=b.newPassword||b.password;const user=db.users.find(x=>x.mobile===mobile);if(!user||!code||typeof pw!=='string'||!pw)return send(res,400,{error:'mobile, code and newPassword required'});if(!user.resetCodeHash||!user.resetExpires||Date.now()>user.resetExpires)return send(res,400,{error:'code expired'});if(sha(mobile+':'+code)!==user.resetCodeHash)return send(res,400,{error:'invalid code'});user.passwordHash=hashPassword(pw);delete user.resetCodeHash;delete user.resetExpires;save();return send(res,200,{ok:true,user:safeUser(user)});}
if(u.pathname==='/stats')return send(res,200,{users:db.users.length,config:db.config,version:3});
send(res,404,{error:'not found'});
}).listen(PORT,()=>console.log('Sixer Live server v3 on '+PORT));
