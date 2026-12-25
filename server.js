const http=require('http'),fs=require('fs'),path=require('path'),crypto=require('crypto');
const PORT=process.env.PORT||3000, ADMIN_KEY=process.env.ADMIN_KEY||'';
const DB=path.join(__dirname,'data.json');
let db={config:{phase:1,ads:false,premium:false,news:[],announcement:''},users:[]};
try{db=Object.assign(db,JSON.parse(fs.readFileSync(DB,'utf8')))}catch(e){}
const save=()=>{try{fs.writeFileSync(DB,JSON.stringify(db,null,1))}catch(e){}};
const send=(res,code,obj)=>{res.writeHead(code,{'Content-Type':'application/json','Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'Content-Type,x-admin-key','Access-Control-Allow-Methods':'GET,POST,OPTIONS'});res.end(JSON.stringify(obj))};
const body=req=>new Promise(r=>{let d='';req.on('data',c=>{d+=c;if(d.length>1e6)req.destroy()});req.on('end',()=>{try{r(JSON.parse(d||'{}'))}catch(e){r({})}})});
const isAdmin=req=>ADMIN_KEY&&req.headers['x-admin-key']===ADMIN_KEY;
http.createServer(async(req,res)=>{
 const u=new URL(req.url,'http://x');
 if(req.method==='OPTIONS')return send(res,200,{ok:true});
 if(u.pathname==='/'||u.pathname==='/health')return send(res,200,{ok:true,app:'Sixer Live Server',users:db.users.length,phase:db.config.phase});
 if(u.pathname==='/config'&&req.method==='GET')return send(res,200,db.config);
 if(u.pathname==='/config'&&req.method==='POST'){if(!isAdmin(req))return send(res,401,{error:'admin key required'});const b=await body(req);db.config={phase:b.premium?3:(b.ads?2:1),ads:!!b.ads,premium:!!b.premium,news:Array.isArray(b.news)?b.news.slice(0,30):[],announcement:String(b.announcement||'')};save();return send(res,200,{ok:true,config:db.config})}
 if(u.pathname==='/register'&&req.method==='POST'){const b=await body(req);const mobile=String(b.mobile||'').replace(/\D/g,'');if(mobile.length<10)return send(res,400,{error:'mobile required'});let ex=db.users.find(x=>x.mobile===mobile);if(!ex){ex={name:String(b.name||'').slice(0,60),mobile,favTeam:String(b.favTeam||''),referral:String(b.referral||''),at:Date.now()};db.users.push(ex);save()}return send(res,200,{ok:true,user:ex})}
 if(u.pathname==='/users'&&req.method==='GET'){if(!isAdmin(req))return send(res,401,{error:'admin key required'});return send(res,200,db.users)}
 if(u.pathname==='/stats')return send(res,200,{users:db.users.length,config:db.config});
 send(res,404,{error:'not found'});
}).listen(PORT,()=>console.log('Sixer Live server on '+PORT+(ADMIN_KEY?'':' WARNING: set ADMIN_KEY env')));
