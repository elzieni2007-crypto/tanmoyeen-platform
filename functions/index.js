// منصة الفرص – دالة الذكاء الاصطناعي (fpai)
// الجمعية بتبعت طلب الكتابة هنا مع توكن الدخول، والدالة بتتأكد إن الحساب ساري وإن المستخدم مدير حساب أو مُعِد،
// وبعدين تكلم Claude API بالمفتاح المحفوظ في Secret Manager وترجع الرد، وتسجل الاستهلاك لكل جمعية في fp_usage.
const {onRequest}=require('firebase-functions/v2/https');
const {defineSecret}=require('firebase-functions/params');
const admin=require('firebase-admin');
const {FieldValue,Timestamp}=require('firebase-admin/firestore');
admin.initializeApp();
const db=admin.firestore();
const KEY=defineSecret('ANTHROPIC_API_KEY');

const ADMIN_EMAIL='elzieni2007@gmail.com';
const ORIGINS=['https://elzieni2007-crypto.github.io'];
// المقترح الكامل والترجمة بـ Opus، والاستخراج والأفكار والتحليل بـ Sonnet، والمهام السريعة بـ Haiku
const MODELS={full:process.env.FP_MODEL_FULL||'claude-opus-5-5',std:process.env.FP_MODEL_STD||'claude-sonnet-5-5',quick:process.env.FP_MODEL_QUICK||'claude-haiku-5-5'};
const MAXTOK={full:16000,std:8000,quick:4000};
const MAX_PROMPT=400000;
const BASE=process.env.ANTHROPIC_BASE_URL||'https://api.anthropic.com';
const JSON_SYS='You are a careful assistant for Egyptian NGOs. Reply with exactly one valid JSON value and nothing else: no markdown fences, no commentary. Never invent facts, numbers or requirements that are not in the input. Never mention Claude, Anthropic, AI or a model in any value.';
const TEXT_SYS='You are a careful proposal-writing assistant for Egyptian NGOs. Follow the user instructions exactly. Never invent facts, figures, partners or results that are not in the input; where data is missing, leave the placeholder the instructions ask for. Output only the requested document text: never mention Claude, Anthropic, AI, a model or yourself, and add no notes about the translation or the writing process.';

const bad=(res,code,error)=>{if(!res.headersSent)res.status(code).json({error})};

async function who(req){
  const h=req.get('Authorization')||'';const m=h.match(/^Bearer (.+)$/);if(!m)throw [401,'لازم تسجل دخول الأول'];
  let t;try{t=await admin.auth().verifyIdToken(m[1])}catch(e){throw [401,'انتهت جلسة الدخول. سجل دخول تاني']}
  if(t.email===ADMIN_EMAIL)return {uid:t.uid,orgId:'_admin',name:'الإدارة'};
  const u=await db.doc('users/'+t.uid).get();const orgId=u.exists&&u.data().orgId;if(!orgId)throw [403,'الحساب ده مش مربوط بجمعية'];
  const [o,mm]=await Promise.all([db.doc('orgs/'+orgId).get(),db.doc('orgs/'+orgId+'/members/'+t.uid).get()]);
  const org=o.data()||{},mem=mm.data()||{};
  const until=org.paidUntil&&org.paidUntil.toDate?org.paidUntil.toDate():null;
  if(org.status!=='active'||!until||until<new Date())throw [403,'اشتراك الجمعية متوقف أو منتهي. تواصل مع إدارة تنمويين مصر'];
  if(mem.status!=='active')throw [403,'حسابك متوقف من مدير حساب الجمعية'];
  if(!['owner','editor'].includes(mem.role))throw [403,'صلاحيتك «مراجع» مش بتسمح بالكتابة بالذكاء الاصطناعي'];
  return {uid:t.uid,orgId,name:mem.name||t.email,email:t.email,org};
}

// ===== مراقبة التكلفة =====
// تكلفة تقديرية بالدولار لكل مليون توكن (داخل، خارج). تقدر تغيرها من fp_meta/ai.rates.
const RATES0={full:[4,20],std:[2,10],quick:[0.1,0.5]};
// الحدود الافتراضية لكل جمعية (تقدر تغيرها من شاشة «مالية المنصة» للكل أو لكل جمعية لوحدها)
// 0 = من غير حد. دلوقتي مراقبة بس، والحدود بتتفعل من شاشة «مالية المنصة» لو احتجناها
const CAP0={enabled:true,orgMonthUsd:0,orgDayUsd:0,totalMonthUsd:0};
// ===== الحساب التجريبي =====
// الجمعية التجريبية بتشوف الفرص وتحللها وتاخد أفكار، والكتابة نفسها (المقترح والموازنة والترجمة والإيميل) للمشتركين بس.
// القفل هنا في السيرفر، مش في الشاشة بس.
const TRIAL_TASKS={ideas:3,guide:2,extract:6};// أقصى عدد لكل مهمة في الفترة التجريبية
const TRIAL_USD=1;// حد التكلفة لكل حساب تجريبي، لو مفيش حد خاص بالجمعية
const isTrial=o=>!!o&&o.plan==='trial';
let _tc=null,_tcAt=0;
async function trialCfg(){if(_tc&&Date.now()-_tcAt<60e3)return _tc;const d=await db.doc('fp_meta/trial').get().catch(()=>null);const x=(d&&d.exists&&d.data())||{};
  const until=/^\d{4}-\d{2}-\d{2}$/.test(x.until||'')?x.until:'2026-11-30';
  _tc={open:x.open!==false,until,end:new Date(until+'T23:59:00+02:00'),wa:String(x.wa||'').replace(/\D/g,'')};_tcAt=Date.now();return _tc}
const cairoDay=()=>new Date(Date.now()+2*3600e3).toISOString().slice(0,10);
let _cfg=null,_cfgAt=0;
async function aiCfg(){if(_cfg&&Date.now()-_cfgAt<60e3)return _cfg;const d=await db.doc('fp_meta/ai').get().catch(()=>null);
  const x=(d&&d.exists&&d.data())||{};_cfg={enabled:x.enabled!==false,orgMonthUsd:+x.orgMonthUsd||0,orgDayUsd:+x.orgDayUsd||0,totalMonthUsd:+x.totalMonthUsd||0,rates:Object.assign({},RATES0,x.rates||{})};_cfgAt=Date.now();return _cfg}
const usdOf=(cfg,tier,i,o)=>{const r=cfg.rates[tier]||RATES0.full;return (i*r[0]+o*r[1])/1e6};
async function quota(me){const cfg=await aiCfg(),day=cairoDay(),mon=day.slice(0,7);
  const [u,tot]=await Promise.all([db.doc(`fp_usage/${me.orgId}_${mon}`).get(),db.doc(`fp_usage/_total_${mon}`).get()]);
  const ud=u.data()||{},td=tot.data()||{},o=me.org||{};
  const capM=+o.aiMonthUsd>0?+o.aiMonthUsd:isTrial(o)?TRIAL_USD:cfg.orgMonthUsd,capD=+o.aiDayUsd>0?+o.aiDayUsd:cfg.orgDayUsd;
  return {cfg,tasks:ud.tasks||{},monthUsd:+ud.usd||0,dayUsd:+((ud.days||{})[day]||{}).usd||0,totalUsd:+td.usd||0,capM,capD,unlimited:o.aiUnlimited===true}}
async function checkCap(me){if(me.orgId==='_admin')return null;const q=await quota(me);
  if(!q.cfg.enabled)return 'الكتابة بالذكاء الاصطناعي متوقفة مؤقتًا من الإدارة. جرب بعد شوية أو كلمنا';
  if(q.unlimited)return null;
  if(isTrial(me.org)&&me.task&&TRIAL_TASKS[me.task]&&(+q.tasks[me.task]||0)>=TRIAL_TASKS[me.task])return 'خلصتوا المسموح بيه للأداة دي في الحساب التجريبي. اشتركوا علشان تكملوا من غير حدود';
  if(q.cfg.totalMonthUsd>0&&q.totalUsd>=q.cfg.totalMonthUsd)return 'الكتابة بالذكاء الاصطناعي متوقفة مؤقتًا لضغط الاستخدام الشهر ده. كلم إدارة تنمويين مصر';
  if(q.capM>0&&q.monthUsd>=q.capM)return 'جمعيتكم وصلت للحد الشهري للكتابة بالذكاء الاصطناعي. تقدروا تكملوا تعديل المقترحات بإيديكم، أو تكلموا الإدارة لزيادة الحد';
  if(q.capD>0&&q.dayUsd>=q.capD)return 'جمعيتكم وصلت لحد النهارده للكتابة بالذكاء الاصطناعي. الحد بيتجدد بكرة، وتقدروا تكملوا تعديل المقترح بإيديكم';
  return null}
async function logUsage(orgId,tier,model,usage,task){
  const cfg=await aiCfg(),day=cairoDay(),mon=day.slice(0,7);const inc=FieldValue.increment;
  const i=(usage&&usage.input_tokens)||0,o=(usage&&usage.output_tokens)||0,usd=usdOf(cfg,tier,i,o);
  await Promise.all([
    db.doc(`fp_usage/${orgId}_${mon}`).set({orgId,month:mon,calls:inc(1),inTok:inc(i),outTok:inc(o),usd:inc(usd),
      by:{[tier]:{calls:inc(1),in:inc(i),out:inc(o),usd:inc(usd)}},tasks:{[task||'other']:inc(1)},days:{[day]:{calls:inc(1),usd:inc(usd)}},model:{[tier]:model},
      last:FieldValue.serverTimestamp()},{merge:true}),
    db.doc(`fp_usage/_total_${mon}`).set({orgId:'_total',month:mon,calls:inc(1),usd:inc(usd),days:{[day]:{calls:inc(1),usd:inc(usd)}},last:FieldValue.serverTimestamp()},{merge:true})
  ]).catch(e=>console.error('usage',e));
}

// «عميل ساخن»: جمعية تجريبية حاولت تستخدم أداة للمشتركين بس. بيظهر للأدمن في «حسابات المنصة» علشان يكلمها.
async function markHot(orgId,feature,opp,email){if(!orgId||orgId==='_admin')return;
  await db.doc('orgs/'+orgId).set({hot:{count:FieldValue.increment(1),last:FieldValue.serverTimestamp(),feature:String(feature||'').slice(0,40),opp:String(opp||'').slice(0,200),by:String(email||'').slice(0,120)}},{merge:true}).catch(e=>console.error('hot',e))}
const LOCKED_MSG='كتابة المقترح والموازنة والترجمة متاحة للجمعيات المشتركة. اشتركوا علشان تكملوا المقترح من الفكرة اللي اخترتوها';

// بيكلم Claude بالـ streaming وبيبعت كل جزء نص لـ onDelta
async function claude({model,maxTok,system,prompt,signal,onDelta}){
  const r=await fetch(BASE+'/v1/messages',{method:'POST',signal,headers:{'content-type':'application/json','x-api-key':KEY.value(),'anthropic-version':'2023-06-01'},
    body:JSON.stringify({model,max_tokens:maxTok,stream:true,system,messages:[{role:'user',content:prompt}]})});
  if(!r.ok){const t=await r.text();console.error('anthropic',r.status,t.slice(0,500));throw new Error(r.status===429||r.status===529?'الخدمة عليها ضغط دلوقتي. جرب كمان دقيقة':'خدمة الكتابة رجعت خطأ ('+r.status+')')}
  const rd=r.body.getReader(),td=new TextDecoder();let buf='',text='',stop='',usage={input_tokens:0,output_tokens:0};
  for(;;){const {value,done}=await rd.read();if(done)break;buf+=td.decode(value,{stream:true});let i;
    while((i=buf.indexOf('\n'))>=0){const line=buf.slice(0,i).trim();buf=buf.slice(i+1);if(!line.startsWith('data:'))continue;let ev;try{ev=JSON.parse(line.slice(5))}catch(e){continue}
      if(ev.type==='message_start'&&ev.message&&ev.message.usage)usage.input_tokens=ev.message.usage.input_tokens||0;
      else if(ev.type==='content_block_delta'&&ev.delta&&ev.delta.type==='text_delta'){text+=ev.delta.text;onDelta&&onDelta(ev.delta.text)}
      else if(ev.type==='message_delta'){if(ev.delta&&ev.delta.stop_reason)stop=ev.delta.stop_reason;if(ev.usage&&ev.usage.output_tokens)usage.output_tokens=ev.usage.output_tokens}
      else if(ev.type==='error')throw new Error('خدمة الكتابة رجعت خطأ: '+((ev.error&&ev.error.message)||''))}}
  return {text,stop,usage};
}

function parseJSON(t){let s=String(t).trim().replace(/^```(?:json)?\s*/i,'').replace(/```\s*$/,'');
  try{return JSON.parse(s)}catch(e){}
  const a=Math.min(...['{','['].map(c=>{const k=s.indexOf(c);return k<0?Infinity:k}));const b=Math.max(s.lastIndexOf('}'),s.lastIndexOf(']'));
  if(a<Infinity&&b>a)return JSON.parse(s.slice(a,b+1));throw new Error('bad json')}

exports.fpai=onRequest({secrets:[KEY],region:'us-central1',cors:ORIGINS.concat(process.env.FP_EXTRA_ORIGIN?[process.env.FP_EXTRA_ORIGIN]:[]),timeoutSeconds:540,memory:'512MiB',maxInstances:20,concurrency:40},async(req,res)=>{
  if(req.method!=='POST')return bad(res,405,'POST only');
  let me;try{me=await who(req)}catch(e){return Array.isArray(e)?bad(res,e[0],e[1]):bad(res,500,'حصلت مشكلة في التحقق من الحساب')}
  const {mode,prompt}=req.body||{};const task=String((req.body&&req.body.task)||'').slice(0,20);me.task=task;
  if(isTrial(me.org)&&!TRIAL_TASKS[task]){await markHot(me.orgId,task||'write',req.body&&req.body.opp,me.email);return bad(res,402,LOCKED_MSG)}
  const tier=['full','std','quick'].includes(req.body&&req.body.tier)?req.body.tier:'std';
  if(typeof prompt!=='string'||!prompt.trim())return bad(res,400,'الطلب فاضي');
  if(prompt.length>MAX_PROMPT)return bad(res,413,'النص طويل جدًا. قلل حجم المستندات المرفوعة');
  try{const capMsg=await checkCap(me);if(capMsg)return bad(res,429,capMsg)}catch(e){console.error('cap',e)}
  const model=MODELS[tier],ctl=new AbortController();res.on('close',()=>{if(!res.writableEnded)ctl.abort()});
  if(mode==='json'){
    try{const out=await claude({model,maxTok:MAXTOK[tier],system:JSON_SYS,prompt,signal:ctl.signal});await logUsage(me.orgId,tier,model,out.usage,task);
      let data;try{data=parseJSON(out.text)}catch(e){return bad(res,502,'الرد ما كانش بالشكل المطلوب. جرب تاني')}
      return res.json({data})}catch(e){if(ctl.signal.aborted)return;return bad(res,502,e.message)}}
  // mode text: NDJSON stream {t:"…"} … {end:true,truncated}
  res.status(200).set({'Content-Type':'application/x-ndjson; charset=utf-8','Cache-Control':'no-cache','X-Accel-Buffering':'no'});
  if(res.flushHeaders)res.flushHeaders();
  try{const out=await claude({model,maxTok:MAXTOK[tier],system:TEXT_SYS,prompt,signal:ctl.signal,onDelta:t=>res.write(JSON.stringify({t})+'\n')});
    await logUsage(me.orgId,tier,model,out.usage,task);res.write(JSON.stringify({end:true,truncated:out.stop==='max_tokens'})+'\n');res.end()}
  catch(e){if(ctl.signal.aborted)return;res.write(JSON.stringify({err:e.message})+'\n');res.end()}
});

// ===== fpteam: ربط الأشخاص بالجمعيات =====
// الموقع الرئيسي والمنصة على نفس نظام الدخول، فالإيميل ممكن يكون عليه حساب بالفعل (مورد، باحث عن عمل، مؤسسة…).
// الدالة دي بتربط الحساب الموجود بالجمعية بدل ما تعمل حساب جديد، وبتسمح لنفس الشخص يبقى في أكتر من جمعية.
// users/{uid}: orgs = كل الجمعيات اللي هو فيها، orgId = الجمعية المفتوحة دلوقتي.
const ROLES=['owner','editor','reviewer'];
const caller=async req=>{const h=req.get('Authorization')||'';const m=h.match(/^Bearer (.+)$/);if(!m)throw [401,'لازم تسجل دخول الأول'];
  try{return await admin.auth().verifyIdToken(m[1])}catch(e){throw [401,'انتهت جلسة الدخول. سجل دخول تاني']}};
const orgOk=o=>{const u=o&&o.paidUntil&&o.paidUntil.toDate?o.paidUntil.toDate():null;return !!o&&o.status==='active'&&!!u&&u>new Date()};
const rndPw=()=>require('crypto').randomBytes(24).toString('base64url')+'Aa1!';

// ===== عرض السعر للحساب التجريبي =====
// بيستخدم نفس نظام عروض الأسعار في لوحة الأدمن: quote_public/{token} + funding_waitlist.quote/quoteToken، ورابط الموافقة quote.html?k=
// لو الحجز عليه عرض اتجهز قبل كده بيرجعه زي ما هو. لو مفيش، بيعمل عرض جديد بنسخة من «العرض الافتراضي»:
// العرض اللي الأدمن اختاره في إعدادات التجربة (fp_meta/trial.quoteTpl)، وإلا آخر عرض اتبعت.
const QUOTE_URL='https://elzieni2007-crypto.github.io/tanmoyeen-masr/quote.html?k=';
const arDate=d=>d.toLocaleDateString('ar-EG-u-nu-latn',{day:'numeric',month:'long',year:'numeric',timeZone:'Africa/Cairo'});
async function quoteTemplate(){const c=await db.doc('fp_meta/trial').get().catch(()=>null);const tok=c&&c.exists&&c.data().quoteTpl;
  let pub=null;if(tok){const d=await db.doc('quote_public/'+tok).get();if(d.exists)pub={tok,...d.data()}}
  if(!pub){const q=await db.collection('quote_public').where('status','==','open').get();
    const L=q.docs.map(d=>({tok:d.id,...d.data()})).filter(x=>x.source!=='trial'&&+x.monthly>0).sort((a,b)=>((b.updatedAt&&b.updatedAt.toMillis?b.updatedAt.toMillis():0)-(a.updatedAt&&a.updatedAt.toMillis?a.updatedAt.toMillis():0)));pub=L[0]||null}
  if(!pub)return null;let bq={};if(pub.bookingId){const b=await db.doc('funding_waitlist/'+pub.bookingId).get();bq=(b.exists&&b.data().quote)||{}}
  return {pub,bq}}
async function quoteFor(orgId,o,email){
  const now=FieldValue.serverTimestamp();
  let w=null;if(o.waitlistId){const d=await db.doc('funding_waitlist/'+o.waitlistId).get();if(d.exists)w={id:d.id,...d.data()}}
  if(!w){const q=await db.collection('funding_waitlist').where('orgId','==',orgId).limit(1).get();if(!q.empty)w={id:q.docs[0].id,...q.docs[0].data()}}
  await db.doc('orgs/'+orgId).set({quoteReq:{count:FieldValue.increment(1),last:now,by:String(email||'').slice(0,120)},
    hot:{count:FieldValue.increment(1),last:now,feature:'طلب عرض السعر',by:String(email||'').slice(0,120)}},{merge:true});
  if(w&&w.quoteToken){const p=await db.doc('quote_public/'+w.quoteToken).get();
    if(p.exists&&p.data().status!=='void'){await db.doc('funding_waitlist/'+w.id).update({quoteRequestedAt:now});return {url:QUOTE_URL+w.quoteToken,no:p.data().no||'',existing:true}}}
  const tpl=await quoteTemplate();
  if(!w||!tpl){if(w)await db.doc('funding_waitlist/'+w.id).update({quoteRequestedAt:now});return {pending:true}}
  // رقم العرض: سلسلة خاصة بالعروض التلقائية (W) علشان ماتتلخبطش مع ترقيم لوحة الأدمن
  const y=new Date().getFullYear(),seqRef=db.doc('fp_meta/quoteSeq');
  const n=await db.runTransaction(async tx=>{const d=(await tx.get(seqRef)).data()||{};const k='y'+y,v=(+d[k]||0)+1;tx.set(seqRef,{[k]:v},{merge:true});return v});
  const no='TM-FP-'+y+'-W'+String(n).padStart(3,'0'),tok=require('crypto').randomBytes(12).toString('hex');
  const today=new Date(),valid=+tpl.bq.valid||30,vu=new Date(today.getTime()+valid*864e5),P=tpl.pub;
  const assoc=o.name||w.orgName||'',contact=w.contactName||o.contactName||'';
  const pub={bookingId:w.id,no,assoc,contact,setup:+P.setup||0,monthly:+P.monthly||0,annualMonths:+P.annualMonths||10,deposit:+P.deposit||0,cap:+P.cap||100,
    validUntil:arDate(vu),bankName:P.bankName||'',bankAcc:P.bankAcc||'',instapay:P.instapay||'',senderEmail:P.senderEmail||'',senderPhone:P.senderPhone||'',
    status:'open',source:'trial',updatedAt:now};
  const q=Object.assign({},tpl.bq,{assoc,contact,email:w.contactEmail||o.email||'',phone:w.phone||o.phone||'',no,date:new Date(today.getTime()+2*3600e3).toISOString().slice(0,10),valid,
    setup:pub.setup,monthly:pub.monthly,annualMonths:pub.annualMonths,deposit:pub.deposit,cap:pub.cap,bankName:pub.bankName,bankAcc:pub.bankAcc,instapay:pub.instapay,
    senderEmail:pub.senderEmail,senderPhone:pub.senderPhone,intro:'',acceptUrl:QUOTE_URL+tok,status:'sent',source:'trial',updatedAt:today.toISOString()});
  const up={quote:q,quoteToken:tok,quoteRequestedAt:now,updatedAt:now};if(['pending','contacted',undefined,''].includes(w.status))up.status='quoted';
  await db.doc('quote_public/'+tok).set(pub);await db.doc('funding_waitlist/'+w.id).update(up);
  return {url:QUOTE_URL+tok,no,created:true}}

exports.fpteam=onRequest({region:'us-central1',cors:ORIGINS.concat(process.env.FP_EXTRA_ORIGIN?[process.env.FP_EXTRA_ORIGIN]:[]),maxInstances:10},async(req,res)=>{
  if(req.method!=='POST')return bad(res,405,'POST only');
  let t;try{t=await caller(req)}catch(e){return bad(res,e[0],e[1])}
  const isAdm=t.email===ADMIN_EMAIL,b=req.body||{},action=b.action;
  try{
    if(action==='mine'){
      const u=await db.doc('users/'+t.uid).get();const ud=u.data()||{};const ids=[...new Set([...(ud.orgs||[]),...(ud.orgId?[ud.orgId]:[])])];
      const out=[];for(const id of ids){const [o,m]=await Promise.all([db.doc('orgs/'+id).get(),db.doc('orgs/'+id+'/members/'+t.uid).get()]);if(!o.exists||!m.exists)continue;
        const od=o.data(),md=m.data();out.push({orgId:id,name:od.name||'',role:md.role,status:md.status,orgActive:orgOk(od)})}
      return res.json({current:ud.orgId||'',orgs:out})}
    if(action==='quota'){
      const u=await db.doc('users/'+t.uid).get();const orgId=(u.data()||{}).orgId;if(!orgId&&!isAdm)return bad(res,404,'مش مربوط بجمعية');
      const oid=isAdm&&b.orgId?String(b.orgId):orgId;const o=await db.doc('orgs/'+oid).get();
      const q=await quota({orgId:oid,org:o.data()||{}});
      return res.json({monthUsd:q.monthUsd,dayUsd:q.dayUsd,capM:q.capM,capD:q.capD,unlimited:q.unlimited,enabled:q.cfg.enabled})}
    if(action==='hot'){
      const u=await db.doc('users/'+t.uid).get();const orgId=(u.data()||{}).orgId;if(!orgId)return res.json({ok:false});
      const m=await db.doc('orgs/'+orgId+'/members/'+t.uid).get();if(!m.exists)return res.json({ok:false});
      const o=await db.doc('orgs/'+orgId).get();if(!isTrial(o.data()))return res.json({ok:false});
      await markHot(orgId,b.feature,b.opp,t.email);return res.json({ok:true})}
    if(action==='resetlink'){// للأدمن بس: رابط تعيين كلمة المرور علشان يتبعت للجمعية على واتساب لو الإيميل ما وصلش
      if(!isAdm)return bad(res,403,'للأدمن بس');const email=String(b.email||'').trim().toLowerCase();if(!email)return bad(res,400,'الإيميل ناقص');
      try{let link=await admin.auth().generatePasswordResetLink(email,{url:'https://elzieni2007-crypto.github.io/tanmoyeen-platform/'});link=/[?&]lang=/.test(link)?link.replace(/([?&])lang=[^&]*/,'$1lang=ar'):link+'&lang=ar';return res.json({link})}
      catch(e){if(e.code==='auth/user-not-found'||e.code==='auth/email-not-found')return bad(res,404,'مفيش حساب بالإيميل ده');throw e}}
    if(action==='quote'){// الجمعية التجريبية تطلب عرض السعر: نفتحلها العرض اللي اتجهزلها، ولو مفيش نجهزه من العرض الافتراضي
      const u=await db.doc('users/'+t.uid).get();const orgId=(u.data()||{}).orgId;if(!orgId)return bad(res,404,'الحساب ده مش مربوط بجمعية');
      const m=await db.doc('orgs/'+orgId+'/members/'+t.uid).get();if(!m.exists)return bad(res,403,'إنت مش عضو في الجمعية دي');
      const o=(await db.doc('orgs/'+orgId).get()).data()||{};
      return res.json(await quoteFor(orgId,o,t.email))}
    if(action==='switch'){
      const orgId=String(b.orgId||'');const m=await db.doc('orgs/'+orgId+'/members/'+t.uid).get();
      if(!m.exists||m.data().status!=='active')return bad(res,403,'إنت مش عضو نشط في الجمعية دي');
      await db.doc('users/'+t.uid).set({orgId,orgs:FieldValue.arrayUnion(orgId)},{merge:true});return res.json({ok:true})}
    if(action==='add'){
      const orgId=String(b.orgId||''),email=String(b.email||'').trim().toLowerCase(),name=String(b.name||'').trim().slice(0,120),role=String(b.role||'');
      if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))return bad(res,400,'الإيميل مكتوب غلط');
      if(!ROLES.includes(role))return bad(res,400,'الدور مش صحيح');
      const oRef=db.doc('orgs/'+orgId),o=await oRef.get();if(!orgId||!o.exists)return bad(res,404,'الجمعية مش موجودة');
      const od=o.data();
      if(!isAdm){
        const me=await db.doc('orgs/'+orgId+'/members/'+t.uid).get();const md=me.data()||{};
        if(md.role!=='owner'||md.status!=='active')return bad(res,403,'إضافة الزملاء لمدير حساب الجمعية بس');
        if(!orgOk(od))return bad(res,403,'اشتراك الجمعية متوقف أو منتهي');
        if(role==='owner')return bad(res,403,'مدير الحساب واحد بس، والإدارة هي اللي تغيره');
        const act=await oRef.collection('members').where('status','==','active').get();
        if(act.size>=(+od.seats||3))return bad(res,409,'وصلت للحد الأقصى للمستخدمين');
      }
      let user,existed=true;
      try{user=await admin.auth().getUserByEmail(email)}catch(e){if(e.code!=='auth/user-not-found')throw e;existed=false;
        user=await admin.auth().createUser({email,password:rndPw(),displayName:name||undefined})}
      const mRef=oRef.collection('members').doc(user.uid),mm=await mRef.get();
      if(mm.exists&&!(isAdm&&role==='owner'))return bad(res,409,mm.data().status==='active'?'الشخص ده موجود في الفريق بالفعل':'الشخص ده في الفريق بس موقوف. شغّله من قائمة الفريق');
      const now=FieldValue.serverTimestamp(),uRef=db.doc('users/'+user.uid),ud=(await uRef.get()).data()||{};
      let keepCur=false;if(ud.orgId&&ud.orgId!==orgId){const cm=await db.doc('orgs/'+ud.orgId+'/members/'+user.uid).get();keepCur=cm.exists&&cm.data().status==='active'}
      const bt=db.batch();
      bt.set(mRef,{email,name:name||(mm.exists?mm.data().name:'')||'',role,status:'active',addedAt:now,addedBy:t.email||''},{merge:true});
      bt.set(uRef,Object.assign({orgs:FieldValue.arrayUnion(orgId)},keepCur?{}:{orgId}),{merge:true});
      if(role==='owner')bt.update(oRef,{ownerUid:user.uid,email,updatedAt:now});
      await bt.commit();
      return res.json({ok:true,uid:user.uid,existed})}
    return bad(res,400,'طلب غير معروف')}
  catch(e){console.error('fpteam',e);return bad(res,500,'حصلت مشكلة: '+(e.message||e))}
});

// ===== fptrial: الجمعية بتفعّل حسابها التجريبي بنفسها =====
// بتكتب الموبايل ورقم الإشهار اللي حجزت بيهم، وبعدين تأكد إيميلها أو تصححه (مرة واحدة قبل التفعيل)،
// والدالة بتعمل حساب تجريبي بمستخدم واحد لحد آخر يوم في الفترة التجريبية. مفيش تسجيل دخول هنا، فبنحد عدد المحاولات.
const AR_DIG={'٠':'0','١':'1','٢':'2','٣':'3','٤':'4','٥':'5','٦':'6','٧':'7','٨':'8','٩':'9','۰':'0','۱':'1','۲':'2','۳':'3','۴':'4','۵':'5','۶':'6','۷':'7','۸':'8','۹':'9'};
const enDig=x=>String(x||'').replace(/[٠-٩۰-۹]/g,c=>AR_DIG[c]);
const normPhone=x=>{let d=enDig(x).replace(/\D/g,'');if(d.startsWith('0020'))d=d.slice(4);else if(d.startsWith('20')&&d.length>=12)d=d.slice(2);if(d.startsWith('0'))d=d.slice(1);return d.length>=9?d.slice(-10):''};
const normReg=x=>{const d=enDig(x).replace(/\D/g,'').replace(/^0+/,'');return d||String(x||'').trim().toLowerCase().replace(/\s+/g,'')};
// رقم الإشهار من غير السنة: الناس بتكتبه بأشكال كتير («1234 لسنة 2010»، «1234/2010»، «1234»، «12342010»)
// فبنطلع منه الرقم الأساسي ونقارن على الأرقام دي، والموبايل لازم يطابق كمان.
const isYear=g=>/^(19[5-9]\d|20[0-3]\d)$/.test(g);
function regKeys(x){const t=enDig(x),K=new Set(),full=normReg(t);if(full)K.add(full);
  const G=(t.match(/\d+/g)||[]).map(g=>g.replace(/^0+/,'')).filter(Boolean);
  const main=G.filter(g=>!isYear(g));
  if(main.length)K.add(main[0]);else if(G.length)K.add(G[0]);
  // رقم وسنة لازقين في بعض من غير فاصل: 12342010 → 1234
  if(G.length===1&&G[0].length>=6&&isYear(G[0].slice(-4)))K.add(G[0].slice(0,-4).replace(/^0+/,''));
  // السنة الأول: 20101234 → 1234
  if(G.length===1&&G[0].length>=6&&isYear(G[0].slice(0,4)))K.add(G[0].slice(4).replace(/^0+/,''));
  K.delete('');return K}
const regMatch=(a,b)=>{const A=regKeys(a),B=regKeys(b);for(const k of A)if(B.has(k))return true;return false};
const maskMail=e=>{const [a,b]=String(e||'').split('@');if(!b)return '';return a.slice(0,Math.min(2,a.length))+'***@'+b};
const okMail=e=>/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/i.test(e);
let _wl=null,_wlAt=0;
async function waitlist(force){if(!force&&_wl&&Date.now()-_wlAt<60e3)return _wl;const q=await db.collection('funding_waitlist').get();_wl=q.docs.map(d=>Object.assign({id:d.id},d.data()));_wlAt=Date.now();return _wl}
async function rateOk(req,max){const ip=String(req.get('x-forwarded-for')||req.ip||'').split(',')[0].trim();const id=require('crypto').createHash('sha256').update('fpt'+ip).digest('hex').slice(0,32);
  const ref=db.doc('fp_rl/'+id),d=(await ref.get()).data()||{},hr=Math.floor(Date.now()/3600e3);const n=d.hr===hr?(+d.n||0):0;
  if(n>=max)return false;await ref.set({hr,n:n+1},{merge:false});return true}
// الحجز اللي بيطابق الموبايل ورقم الإشهار (لو أكتر من حجز، الأولوية للي عليه حساب، وبعدين الأحدث)
async function findBooking(phone,reg,force){const P=normPhone(phone),G=normReg(reg);if(!P||!G)return null;
  const L=(await waitlist(force)).filter(w=>normPhone(w.phone)===P&&regMatch(w.regNumber,reg));
  if(!L.length)return null;L.sort((a,b)=>(b.orgId?1:0)-(a.orgId?1:0)||((b.timestamp&&b.timestamp.toMillis?b.timestamp.toMillis():0)-(a.timestamp&&a.timestamp.toMillis?a.timestamp.toMillis():0)));return L[0]}
// لو الجمعية عندها حساب بالفعل (من الحجز ده أو من حجز تاني بنفس الموبايل أو رقم الإشهار)
async function orgFor(w){if(w.orgId){const o=await db.doc('orgs/'+w.orgId).get();if(o.exists)return {id:o.id,...o.data()}}
  const P=normPhone(w.phone),G=normReg(w.regNumber);const q=await db.collection('orgs').get();
  const m=q.docs.find(d=>{const x=d.data();return (P&&normPhone(x.phone)===P&&G&&regMatch(x.regNumber,w.regNumber))});return m?{id:m.id,...m.data()}:null}
function stateOf(o,cfg){if(!o)return (cfg.open&&cfg.end>new Date())?'eligible':'closed';
  const ok=orgOk(o);if(isTrial(o))return ok?'trial':'ended';return ok?'subscribed':'expired'}
const STATE_MSG={closed:'الفترة التجريبية خلصت. كلمنا على واتساب علشان تشترك',subscribed:'جمعيتكم مشتركة بالفعل. ادخلوا من صفحة الدخول بالإيميل وكلمة المرور',
  expired:'اشتراك جمعيتكم منتهي. كلمنا على واتساب علشان نجدده',ended:'الفترة التجريبية لجمعيتكم خلصت. كلمنا على واتساب علشان تشتركوا وتكملوا'};

exports.fptrial=onRequest({region:'us-central1',cors:ORIGINS.concat(process.env.FP_EXTRA_ORIGIN?[process.env.FP_EXTRA_ORIGIN]:[]),maxInstances:5},async(req,res)=>{
  if(req.method!=='POST')return bad(res,405,'POST only');
  const b=req.body||{},action=b.action;
  try{
    const cfg=await trialCfg();
    if(action==='cfg')return res.json({open:cfg.open&&cfg.end>new Date(),until:cfg.until,wa:cfg.wa});
    if(!await rateOk(req,30))return bad(res,429,'محاولات كتير. جرب كمان ساعة، أو كلمنا على واتساب');
    const w=await findBooking(b.phone,b.reg,action==='activate');
    if(!w)return res.status(404).json({error:'مش لاقيين حجز بالموبايل ورقم الإشهار دول. اتأكد إنهم نفس اللي حجزت بيهم، أو كلمنا على واتساب',wa:cfg.wa});
    const o=await orgFor(w),st=stateOf(o,cfg);
    if(action==='lookup')return res.json({state:st,orgName:(o&&o.name)||w.orgName||'',email:maskMail((o&&o.email)||w.contactEmail),until:st==='trial'?cfg.until:'',msg:STATE_MSG[st]||'',wa:cfg.wa});
    if(action!=='activate')return bad(res,400,'طلب غير معروف');
    const email=String(b.email||'').trim().toLowerCase();if(!okMail(email))return bad(res,400,'الإيميل مكتوب غلط');
    if(st==='trial'){// الحساب متفعّل: نبعت رابط كلمة المرور تاني بس لو نفس الإيميل
      if(String(o.email||'').toLowerCase()!==email)return res.status(409).json({error:'الحساب التجريبي متفعّل بالفعل على إيميل تاني ('+maskMail(o.email)+'). لو عايز تغيره كلمنا على واتساب',wa:cfg.wa});
      return res.json({ok:true,state:'trial',again:true,until:cfg.until})}
    if(st!=='eligible')return res.status(409).json({error:STATE_MSG[st],state:st,wa:cfg.wa});
    // حساب تجريبي جديد بمستخدم واحد
    const name=String(w.contactName||'').slice(0,120),now=FieldValue.serverTimestamp(),old=String(w.contactEmail||'').trim().toLowerCase();
    const oRef=db.collection('orgs').doc();
    await oRef.set({name:String(w.orgName||'').slice(0,150),email,phone:w.phone||'',gov:w.gov||'',regNumber:w.regNumber||'',contactName:name,ownerUid:'',seats:1,
      status:'active',plan:'trial',paidUntil:Timestamp.fromDate(cfg.end),notes:'',waitlistId:w.id,createdAt:now,updatedAt:now,createdBy:'trial-self',trialAt:now,
      trialEmailOld:old&&old!==email?old:''});
    let user,existed=true;
    try{user=await admin.auth().getUserByEmail(email)}catch(e){if(e.code!=='auth/user-not-found'){await oRef.delete();throw e}existed=false;user=await admin.auth().createUser({email,password:rndPw(),displayName:name||undefined})}
    const uRef=db.doc('users/'+user.uid),ud=(await uRef.get()).data()||{};
    let keepCur=false;if(ud.orgId){const cm=await db.doc('orgs/'+ud.orgId+'/members/'+user.uid).get();keepCur=cm.exists&&cm.data().status==='active'}
    const bt=db.batch();
    bt.set(oRef.collection('members').doc(user.uid),{email,name,role:'owner',status:'active',addedAt:now,addedBy:'trial-self'});
    bt.set(uRef,Object.assign({orgs:FieldValue.arrayUnion(oRef.id)},keepCur?{}:{orgId:oRef.id}),{merge:true});
    bt.update(oRef,{ownerUid:user.uid});
    bt.update(db.doc('funding_waitlist/'+w.id),Object.assign({orgId:oRef.id,trialOrg:oRef.id,trialAt:now,contactEmail:email},old&&old!==email?{contactEmailOld:old}:{}));
    await bt.commit();_wl=null;
    return res.json({ok:true,state:'trial',existed,until:cfg.until})}
  catch(e){console.error('fptrial',e);return bad(res,500,'حصلت مشكلة. جرب تاني، أو كلمنا على واتساب')}
});

// ---------- تذكير الفرص المتابَعة (fpremind) ----------
// كل يوم 9 الصبح بتوقيت القاهرة: لكل جمعية اشتراكها ساري، بنشوف الفرص اللي دايسة عليها ⭐ «تابع»،
// ونبعت إيميل واحد لمدير الحساب (إيميل الجمعية الأساسي) لما يفضل أسبوع على آخر موعد، وتاني لما يفضل 3 أيام.
// الإرسال من Gmail الأدمن بكلمة مرور تطبيقات محفوظة في Secret Manager باسم GMAIL_APP_PASSWORD.
const {onSchedule}=require('firebase-functions/v2/scheduler');
const MAIL_PW=defineSecret('GMAIL_APP_PASSWORD');
const APP_URL='https://elzieni2007-crypto.github.io/tanmoyeen-platform/app.html';
const decJ=s=>{if(!s||!s.exists)return undefined;const x=s.data();if(x&&typeof x.j==='string'){try{return JSON.parse(x.j)}catch(e){return undefined}}return x};
const escH=t=>String(t==null?'':t).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const okHttp=u=>/^https?:\/\/[^\s"'<>]+$/i.test(String(u||'').trim());
const cairoToday=()=>new Date().toLocaleDateString('en-CA',{timeZone:'Africa/Cairo'});
const dayDiff=(a,b)=>Math.round((Date.parse(a+'T00:00:00Z')-Date.parse(b+'T00:00:00Z'))/864e5);
const arDay=d=>{try{return new Date(d+'T12:00:00Z').toLocaleDateString('ar-EG-u-nu-latn',{day:'numeric',month:'long',year:'numeric',timeZone:'UTC'})}catch(e){return d}};
const leftTxt=n=>n===0?'آخر يوم النهارده':n===1?'فاضل يوم واحد':n===2?'فاضل يومين':`فاضل ${n} أيام`;
function remindMail(org,items){
  const rows=items.map(x=>`<tr><td style="padding:12px 14px;border-bottom:1px solid #e6edf3"><div style="font-weight:700;font-size:15px;color:#132238">${escH(x.t)}</div>
    <div style="color:#5b6b80;font-size:13px;margin-top:2px">${escH(x.d)} · آخر موعد ${escH(arDay(x.dl))}</div>
    ${okHttp(x.url)?`<div style="margin-top:6px"><a href="${escH(x.url)}" style="color:#1a3a6e;font-size:13px">صفحة الدعوة والتقديم</a></div>`:''}</td>
    <td style="padding:12px 14px;border-bottom:1px solid #e6edf3;white-space:nowrap;vertical-align:top"><span style="display:inline-block;padding:4px 10px;border-radius:999px;font-size:12px;font-weight:700;background:${x.n<=3?'#fde4e4':'#fdf2dc'};color:${x.n<=3?'#b42318':'#8a5a00'}">${leftTxt(x.n)}</span></td></tr>`).join('');
  return `<!doctype html><html lang="ar" dir="rtl"><body style="margin:0;background:#f3f6fa;font-family:Tahoma,Arial,sans-serif;direction:rtl">
  <div style="max-width:600px;margin:0 auto;padding:24px 14px"><div style="background:#fff;border:1px solid #dde5ef;border-radius:14px;overflow:hidden">
  <div style="background:#1a3a6e;color:#fff;padding:18px 20px"><div style="font-size:13px;opacity:.85">منصة الفرص – تنمويين مصر</div><div style="font-size:19px;font-weight:700;margin-top:4px">تذكير بمواعيد التقديم</div></div>
  <div style="padding:18px 20px 6px;color:#132238;font-size:15px;line-height:1.8">أهلا ${escH(org.contactName||org.name||'')}،<br>دي الفرص اللي ${escH(org.name||'جمعيتكم')} بتتابعها على المنصة وآخر موعد للتقديم عليها قرّب:</div>
  <table role="presentation" style="width:100%;border-collapse:collapse;direction:rtl;text-align:right">${rows}</table>
  <div style="padding:18px 20px"><a href="${APP_URL}" style="display:inline-block;background:#1a3a6e;color:#fff;text-decoration:none;padding:11px 20px;border-radius:10px;font-weight:700;font-size:14px">افتح المنصة وكمّل المقترح</a></div>
  <div style="padding:0 20px 18px;color:#5b6b80;font-size:12.5px;line-height:1.7">وصلكم الإيميل ده لأن حد من فريق الجمعية داس ⭐ «تابع» على الفرص دي في المنصة. لو مش عايزين تذكير بفرصة، افتحوها في المنصة ودوسوا «بتتابعوها» تاني عشان تشيلوها.</div>
  </div></div></body></html>`}
exports.fpremind=onSchedule({schedule:'0 9 * * *',timeZone:'Africa/Cairo',region:'us-central1',secrets:[MAIL_PW],timeoutSeconds:300,memory:'256MiB'},async()=>{
  const today=cairoToday(),now=new Date();
  const pw=(MAIL_PW.value()||'').replace(/\s+/g,'');if(!pw){console.error('fpremind: GMAIL_APP_PASSWORD فاضي');return}
  const nodemailer=require('nodemailer');
  const tx=nodemailer.createTransport({service:'gmail',auth:{user:ADMIN_EMAIL,pass:pw}});
  const shared={};(await db.collection('fp_opps').get()).docs.forEach(d=>{const v=decJ(d);if(v)shared[d.id]=v});
  const orgs=await db.collection('orgs').where('status','==','active').get();
  let sent=0,failed=0,checked=0;
  for(const od of orgs.docs){const org=od.data()||{};
    const until=org.paidUntil&&org.paidUntil.toDate?org.paidUntil.toDate():null;if(!until||until<now)continue;
    const to=String(org.email||'').trim();if(!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to))continue;
    const layer=await od.ref.collection('fp_opps').get();if(layer.empty)continue;
    const marks={};(await od.ref.collection('fp_remind').get()).docs.forEach(d=>marks[d.id]=d.data());
    const due=[];
    layer.docs.forEach(d=>{const l=decJ(d);if(!l||l.__hidden||!l.watch)return;const o=Object.assign({},shared[d.id]||{},l);checked++;
      const dl=String(o.dl||'').slice(0,10);if(!/^\d{4}-\d{2}-\d{2}$/.test(dl)||o.status==='closed')return;
      const n=dayDiff(dl,today);if(n<0||n>7)return;
      const m=marks[d.id]&&marks[d.id].dl===dl?marks[d.id]:{};const kind=n<=3?'s3':'s7';if(m[kind]||(kind==='s7'&&m.s3))return;
      due.push({id:d.id,kind,dl,n,t:o.t||'فرصة',d:o.d||'',url:o.url||o.srcUrl||''})});
    if(!due.length)continue;due.sort((a,b)=>a.n-b.n);
    try{await tx.sendMail({from:{name:'منصة الفرص – تنمويين مصر',address:ADMIN_EMAIL},to,replyTo:ADMIN_EMAIL,
        subject:due.length===1?`تذكير: ${leftTxt(due[0].n)} على «${due[0].t}»`.slice(0,180):`تذكير: آخر موعد ${due.length===2?'فرصتين':due.length<=10?due.length+' فرص':due.length+' فرصة'} بتتابعوها قرّب`,
        html:remindMail(org,due),text:due.map(x=>`${x.t} – ${x.d} – آخر موعد ${x.dl} (${leftTxt(x.n)})`).join('\n')+`\n\nافتح المنصة: ${APP_URL}`});
      const bt=db.batch();due.forEach(x=>{const prev=marks[x.id]&&marks[x.id].dl===x.dl?marks[x.id]:{};bt.set(od.ref.collection('fp_remind').doc(x.id),Object.assign({},prev,{dl:x.dl,[x.kind]:true,at:FieldValue.serverTimestamp(),to}))});
      await bt.commit();sent++}
    catch(e){failed++;console.error('fpremind mail',od.id,e&&e.message)}}
  await db.doc('fp_remind_log/'+today).set({orgs:orgs.size,watched:checked,sent,failed,at:FieldValue.serverTimestamp()},{merge:true});
  console.log('fpremind',today,{sent,failed,checked})});
