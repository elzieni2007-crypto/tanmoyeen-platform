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
const MAIL_PW=defineSecret('GMAIL_APP_PASSWORD');

const ADMIN_EMAIL='elzieni2007@gmail.com';
const SUPPORT_EMAIL='support@tanmoyeenmasr.com';
const NOTIFY_EMAIL='admin@tanmoyeenmasr.com'; // إشعارات الإدارة (طلبات عرض السعر) بتوصل هنا // إيميل الدعم الرسمي: الردود على إيميلات المنصة بتروح هنا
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

// إحصاءات عامة من مصادر رسمية بالبحث على الإنترنت (Claude web search). من غير streaming.
const STATS_SYS='You research public statistics for Egyptian NGO proposals. Use the web search tool. Only report a figure you found on an official or reputable source page (CAPMAS / الجهاز المركزي للتعبئة العامة والإحصاء, Egyptian ministries, UN agencies, World Bank, ILO, WHO, UNICEF, peer-reviewed or well-known research). Never estimate, round up or invent. If not found reliably, omit the item. Reply at the end with exactly one JSON object and nothing after it. Never mention Claude, Anthropic, AI or a model.';
async function claudeWeb({model,prompt,signal}){
  const r=await fetch(BASE+'/v1/messages',{method:'POST',signal,headers:{'content-type':'application/json','x-api-key':KEY.value(),'anthropic-version':'2023-06-01'},
    body:JSON.stringify({model,max_tokens:6000,system:STATS_SYS,tools:[{type:'web_search_20250305',name:'web_search',max_uses:6}],messages:[{role:'user',content:prompt}]})});
  if(!r.ok){const t=await r.text();console.error('anthropic-web',r.status,t.slice(0,500));throw new Error(r.status===429||r.status===529?'الخدمة عليها ضغط دلوقتي. جرب كمان دقيقة':'البحث عن الإحصاءات مش متاح دلوقتي ('+r.status+')')}
  const j=await r.json();const text=(j.content||[]).filter(c=>c.type==='text').map(c=>c.text).join('\n');
  const searches=(j.usage&&j.usage.server_tool_use&&j.usage.server_tool_use.web_search_requests)||0;
  return {text,usage:j.usage||{},searches}}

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
  if(mode==='stats'){// البحث عن إحصاءات عامة للخانات الصفرا: الرد اقتراحات بالمصدر، والجمعية بتراجع وتطبق
    let keys=Array.isArray(req.body.keys)?req.body.keys.map(k=>String(k).slice(0,300)).filter(Boolean).slice(0,15):[];if(!keys.length)return bad(res,400,'مفيش خانات');
    const ctx=String(req.body.ctx||'').slice(0,1500);
    const p=`Context of the project (Egypt): ${ctx}

Below are placeholders from an NGO proposal. Some ask for PUBLIC statistics (e.g. unemployment, poverty, literacy, population, health indicators for Egypt or a governorate). Others ask for the NGO's own internal data (its staff, its past results, its partners, its surveys) — SKIP those entirely.
For each public-statistic placeholder, search the web and find the most recent reliable figure. Prefer governorate-level data when the placeholder names a governorate, else national data, and say which level.
Return JSON: {"items":[{"k":"<the placeholder text exactly as given>","value":"<one short Arabic sentence stating the figure, e.g. بلغ معدل البطالة في مصر 6.4% عام 2025>","source":"<publisher name in Arabic or English>","year":"<year of the data>","url":"<the exact page URL where you found it>"}]}
Placeholders:
${keys.map((k,i)=>`${i+1}. ${k}`).join('\n')}`;
    try{const out=await claudeWeb({model:MODELS.std,prompt:p,signal:ctl.signal});
      await logUsage(me.orgId,'std',MODELS.std,out.usage,task||'stats');
      let data;try{data=parseJSON(out.text.slice(out.text.lastIndexOf('{"items"')>=0?out.text.lastIndexOf('{"items"'):0))}catch(e){data={items:[]}}
      const set=new Set(keys);const items=(Array.isArray(data&&data.items)?data.items:[]).map(x=>({k:String(x.k||''),value:String(x.value||'').slice(0,400),source:String(x.source||'').slice(0,160),year:String(x.year||'').slice(0,12),url:String(x.url||'').slice(0,500)}))
        .filter(x=>set.has(x.k)&&x.value&&/^https?:\/\//.test(x.url));
      return res.json({data:{items,searches:out.searches}})}catch(e){if(ctl.signal.aborted)return;return bad(res,502,e.message)}}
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
// ===== رابط كلمة المرور من إيميل المنصة (Gmail) =====
// إيميل Firebase الافتراضي (noreply@…firebaseapp.com) بيروح Spam كتير، وسيرفرات دومينات الجمعيات (زي info@جمعية.com) بتحجبه.
// فبنعمل الرابط هنا ونبعته من إيميل المنصة. لو الإرسال فشل بنرجع mailed:false والصفحة تبعت بطريقة Firebase القديمة.
const PORTAL_URL='https://elzieni2007-crypto.github.io/tanmoyeen-platform/';
async function pwLink(email){const link=await admin.auth().generatePasswordResetLink(email,{url:PORTAL_URL});
  return /[?&]lang=/.test(link)?link.replace(/([?&])lang=[^&]*/,'$1lang=ar'):link+'&lang=ar'}
const pwBtn=(href,t)=>'<p style="margin:20px 0"><a href="'+escH(href)+'" style="display:inline-block;background:#1a3a6e;color:#fff;text-decoration:none;padding:12px 24px;border-radius:10px;font-weight:700">'+escH(t)+'</a></p>';
const PW_FOOT='<p style="color:#5b6b80;font-size:13px;border-top:1px solid #e6edf5;padding-top:12px;margin-top:18px">منصة الفرص أداة مساعدة من تنمويين مصر لمتابعة فرص التمويل وتجهيز طلبات التقديم. تنمويين مصر مش جهة مانحة. لو عندك سؤال رد على الإيميل ده.</p>';
// kind: new = حساب جديد | reset = تغيير كلمة المرور | added = حساب موجود اتضاف لفريق جمعية (من غير رابط)
async function pwMail(email,{kind='new',name='',org=''}={}){
  try{const hi='<p>'+(name?'أهلا '+escH(name)+'،':'أهلا،')+'</p>',on=org?' «'+escH(org)+'»':'';
    const login='<p style="color:#5b6b80;font-size:13px">إيميل الدخول: <span dir="ltr">'+escH(email)+'</span><br>رابط المنصة: <a href="'+PORTAL_URL+'">'+PORTAL_URL+'</a></p>';
    if(kind==='added')return await mailSafe(email,'منصة الفرص – تنمويين مصر | اتضفت لفريق'+(org?' '+org:' الجمعية'),mailWrap('اتضفت لفريق الجمعية',
      hi+'<p>اتضفت لفريق'+on+' على منصة الفرص. الإيميل ده عليه حساب على تنمويين مصر بالفعل، فادخل بنفس كلمة المرور بتاعتك. لو ناسيها دوس «نسيت كلمة المرور» في صفحة الدخول.</p>'+pwBtn(PORTAL_URL,'ادخل المنصة')+login+PW_FOOT));
    const link=await pwLink(email),isNew=kind==='new';
    return await mailSafe(email,'منصة الفرص – تنمويين مصر | '+(isNew?'حدد كلمة المرور لحسابك':'رابط تغيير كلمة المرور'),mailWrap(isNew?'أهلا بيك في منصة الفرص':'تغيير كلمة المرور',
      hi+'<p>'+(isNew?'اتعملك حساب على منصة الفرص'+(org?' ضمن فريق'+on:'')+'. علشان تبدأ، حدد كلمة المرور بتاعتك من الزرار ده:':'وصلنا طلب لتغيير كلمة المرور لحسابك على منصة الفرص. حدد كلمة مرور جديدة من الزرار ده:')+'</p>'+
      pwBtn(link,isNew?'حدد كلمة المرور':'غيّر كلمة المرور')+
      '<p style="color:#5b6b80;font-size:13px">الرابط بيشتغل مرة واحدة ولمدة ساعة تقريبا. لو انتهى، اطلب رابط جديد من «نسيت كلمة المرور» في صفحة الدخول.'+(isNew?'':' لو ماطلبتش تغيير كلمة المرور، تجاهل الإيميل ده.')+'</p>'+login+PW_FOOT))}
  catch(e){console.error('pwMail',e.message||e);return false}}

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
  return quoteFromBooking(w,o)}
// عرض السعر لحجز معين: لو عليه عرض ساري بيرجعه، ولو مفيش بيعمل عرض جديد من العرض الافتراضي
async function quoteFromBooking(w,o){
  o=o||{};const now=FieldValue.serverTimestamp();
  if(w&&w.quoteToken){const p=await db.doc('quote_public/'+w.quoteToken).get();
    if(p.exists&&!['void','cancelled'].includes(p.data().status)){await db.doc('funding_waitlist/'+w.id).update({quoteRequestedAt:now});return {url:QUOTE_URL+w.quoteToken,no:p.data().no||'',existing:true}}}
  const tpl=await quoteTemplate();
  if(!w||!tpl){if(w)await db.doc('funding_waitlist/'+w.id).update({quoteRequestedAt:now});return {pending:true}}
  // رقم العرض: سلسلة خاصة بالعروض التلقائية (W) علشان ماتتلخبطش مع ترقيم لوحة الأدمن
  const y=new Date().getFullYear(),seqRef=db.doc('fp_meta/quoteSeq');
  const n=await db.runTransaction(async tx=>{const d=(await tx.get(seqRef)).data()||{};const k='y'+y,v=(+d[k]||0)+1;tx.set(seqRef,{[k]:v},{merge:true});return v});
  const no='TM-FP-'+y+'-W'+String(n).padStart(3,'0'),tok=require('crypto').randomBytes(12).toString('hex');
  const today=new Date(),valid=+tpl.bq.valid||30,vu=new Date(today.getTime()+valid*864e5),P=tpl.pub;
  const assoc=o.name||w.orgName||'',contact=w.contactName||o.contactName||'';
  // لو الحجز عليه قسيمة هدية بإعفاء من رسوم التأسيس: التأسيس 0، والجمعية بتدفع أول شهر اشتراك بس علشان تأكد مكانها
  const vx=w.voucher&&w.voucher.exempt?w.voucher:null;
  const pub={bookingId:w.id,no,assoc,contact,setup:vx?0:(+P.setup||0),monthly:+P.monthly||0,annualMonths:+P.annualMonths||10,deposit:vx?(+P.monthly||0):(+P.deposit||0),cap:+P.cap||100,
    voucher:vx?{code:vx.code,exempt:true,note:'معفى من رسوم التأسيس بقسيمة هدية '+vx.code}:null,
    validUntil:arDate(vu),bankName:P.bankName||'',bankAcc:P.bankAcc||'',instapay:P.instapay||'',senderEmail:P.senderEmail||'',senderPhone:P.senderPhone||'',
    status:'open',source:'trial',updatedAt:now};
  const q=Object.assign({},tpl.bq,{assoc,contact,email:w.contactEmail||o.email||'',phone:w.phone||o.phone||'',no,date:new Date(today.getTime()+2*3600e3).toISOString().slice(0,10),valid,
    setup:pub.setup,monthly:pub.monthly,annualMonths:pub.annualMonths,deposit:pub.deposit,cap:pub.cap,bankName:pub.bankName,bankAcc:pub.bankAcc,instapay:pub.instapay,
    senderEmail:pub.senderEmail,senderPhone:pub.senderPhone,intro:'',acceptUrl:QUOTE_URL+tok,status:'sent',source:'trial',updatedAt:today.toISOString()});
  const up={quote:q,quoteToken:tok,quoteRequestedAt:now,updatedAt:now};if(['pending','contacted',undefined,''].includes(w.status))up.status='quoted';
  await db.doc('quote_public/'+tok).set(pub);await db.doc('funding_waitlist/'+w.id).update(up);
  return {url:QUOTE_URL+tok,no,created:true}}

exports.fpteam=onRequest({region:'us-central1',cors:ORIGINS.concat(process.env.FP_EXTRA_ORIGIN?[process.env.FP_EXTRA_ORIGIN]:[]),maxInstances:10,secrets:[MAIL_PW]},async(req,res)=>{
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
      // الإيميل من إيميل المنصة: حساب جديد = رابط كلمة المرور، حساب موجود = إشعار إنه اتضاف
      const mailed=await pwMail(email,{kind:existed?'added':'new',name,org:od.name||''});
      return res.json({ok:true,uid:user.uid,existed,mailed})}
    if(action==='invite'){// إعادة إرسال رابط كلمة المرور لعضو في الفريق: للأدمن أو لمدير حساب الجمعية
      const orgId=String(b.orgId||''),email=String(b.email||'').trim().toLowerCase();if(!email)return bad(res,400,'الإيميل ناقص');
      if(!isAdm){if(!orgId)return bad(res,400,'الجمعية ناقصة');const me=(await db.doc('orgs/'+orgId+'/members/'+t.uid).get()).data()||{};
        if(me.role!=='owner'||me.status!=='active')return bad(res,403,'ده لمدير حساب الجمعية بس');
        if(!await rateOk(req,20,'fpinv'))return bad(res,429,'طلبات كتير. جرب كمان ساعة')}
      let u;try{u=await admin.auth().getUserByEmail(email)}catch(e){if(e.code==='auth/user-not-found')return bad(res,404,'مفيش حساب بالإيميل ده');throw e}
      let org='',nm=u.displayName||'';
      if(orgId){const [o,m]=await Promise.all([db.doc('orgs/'+orgId).get(),db.doc('orgs/'+orgId+'/members/'+u.uid).get()]);
        if(!m.exists&&!isAdm)return bad(res,403,'الشخص ده مش في فريق جمعيتك');org=(o.data()||{}).name||'';nm=(m.data()||{}).name||nm}
      return res.json({ok:true,mailed:await pwMail(email,{kind:'reset',name:nm,org})})}
    if(action==='remove'){// حذف عضو موقوف من فريق الجمعية (الحساب نفسه على تنمويين مصر بيفضل زي ما هو)
      const orgId=String(b.orgId||''),uid=String(b.uid||'');if(!orgId||!uid)return bad(res,400,'بيانات ناقصة');
      const oRef=db.doc('orgs/'+orgId),mRef=oRef.collection('members').doc(uid);const [o,m]=await Promise.all([oRef.get(),mRef.get()]);
      if(!o.exists||!m.exists)return bad(res,404,'العضو ده مش موجود في الفريق');
      if(!isAdm){const me=(await oRef.collection('members').doc(t.uid).get()).data()||{};
        if(me.role!=='owner'||me.status!=='active')return bad(res,403,'حذف الزملاء لمدير حساب الجمعية بس')}
      const md=m.data();
      if(md.role==='owner'||o.data().ownerUid===uid)return bad(res,409,'مدير الحساب ماينفعش يتحذف');
      if(md.status==='active')return bad(res,409,'وقّف العضو الأول، وبعدين احذفه');
      const uRef=db.doc('users/'+uid),ud=(await uRef.get()).data()||{},rest=(ud.orgs||[]).filter(x=>x!==orgId);
      const bt=db.batch();bt.delete(mRef);
      if((ud.orgs||[]).includes(orgId)||ud.orgId===orgId){const up={orgs:FieldValue.arrayRemove(orgId)};if(ud.orgId===orgId)up.orgId=rest[0]||FieldValue.delete();bt.set(uRef,up,{merge:true})}
      bt.set(oRef.collection('log').doc(),{action:'member_removed',email:md.email||'',by:t.email||'',at:FieldValue.serverTimestamp()});
      await bt.commit();return res.json({ok:true})}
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
async function rateOk(req,max,key){const ip=String(req.get('x-forwarded-for')||req.ip||'').split(',')[0].trim();const id=require('crypto').createHash('sha256').update((key||'fpt')+ip).digest('hex').slice(0,32);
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
const STATE_MSG={closed:'الفترة التجريبية خلصت. علشان تشترك، اطلب عرض سعر لجمعيتك من الزرار اللي تحت',subscribed:'جمعيتكم مشتركة بالفعل. ادخلوا من صفحة الدخول بالإيميل وكلمة المرور',
  expired:'اشتراك جمعيتكم منتهي. كلمنا على واتساب علشان نجدده',ended:'الفترة التجريبية لجمعيتكم خلصت. علشان تشتركوا وتكملوا، اطلبوا عرض سعر من الزرار اللي تحت'};

// ===== طلب عرض سعر مباشر (offer.html) =====
// أي جمعية تكتب بياناتها، فبنلاقي حجزها (بالموبايل ورقم الإشهار) أو نعمل حجز جديد، ونطلعلها عرض السعر على طول،
// ونبعت الرابط على إيميلها، ونبعت للأدمن إيميل فيه البيانات ورابط واتساب للمتابعة.
const QR_GOVS=['القاهرة','الإسكندرية','الجيزة','القليوبية','الشرقية','الدقهلية','البحيرة','الغربية','المنوفية','كفر الشيخ','دمياط','بورسعيد','الإسماعيلية','السويس','شمال سيناء','جنوب سيناء','الفيوم','بني سويف','المنيا','أسيوط','سوهاج','قنا','الأقصر','أسوان','البحر الأحمر','الوادي الجديد','مطروح'];
const clip=(x,n)=>String(x==null?'':x).replace(/[\u0000-\u001f]/g,' ').replace(/\s+/g,' ').trim().slice(0,n);
async function mailSafe(to,subject,html){try{const pw=(MAIL_PW.value()||'').replace(/\s+/g,'');if(!pw||!to)return false;
  const tx=require('nodemailer').createTransport({service:'gmail',auth:{user:ADMIN_EMAIL,pass:pw}});
  await tx.sendMail({from:{name:'منصة الفرص – تنمويين مصر',address:ADMIN_EMAIL},to,replyTo:SUPPORT_EMAIL,subject,html});return true}catch(e){console.error('mail',e.message);return false}}
// حد يومي لإيميلات عرض السعر (علشان لو حد استغل الفورم، حساب Gmail مايتوقفش وتذكيرات الفرص تفضل شغالة)
const QUOTE_MAIL_DAY=80;
async function mailBudget(){const ref=db.doc('fp_meta/quoteMail'),day=cairoDay();
  return db.runTransaction(async tx=>{const d=(await tx.get(ref)).data()||{};const n=d.day===day?(+d.n||0):0;if(n>=QUOTE_MAIL_DAY)return false;tx.set(ref,{day,n:n+1});return true}).catch(()=>false)}
const mailWrap=(title,body)=>`<!doctype html><html lang="ar" dir="rtl"><body style="margin:0;background:#f3f6fa;font-family:Tahoma,Arial,sans-serif;direction:rtl"><div style="max-width:600px;margin:0 auto;padding:24px 14px"><div style="background:#fff;border:1px solid #dde5ef;border-radius:14px;overflow:hidden"><div style="background:#1a3a6e;color:#fff;padding:18px 20px"><div style="font-size:13px;opacity:.85">منصة الفرص – تنمويين مصر</div><div style="font-size:19px;font-weight:700;margin-top:4px">${escH(title)}</div></div><div style="padding:18px 20px;color:#132238;font-size:15px;line-height:1.9">${body}</div></div><div style="color:#5b6b80;font-size:12.5px;text-align:center;padding:12px 6px">للمساعدة أو الاستفسار: <a href="mailto:${SUPPORT_EMAIL}" style="color:#1a3a6e" dir="ltr">${SUPPORT_EMAIL}</a></div></div></body></html>`;
async function quoteRequest(b,cfg){
  const orgName=clip(b.orgName,150),contactName=clip(b.contactName,120),gov=clip(b.gov,40),reg=clip(b.reg,60),email=clip(b.email,120).toLowerCase();
  const phone=enDig(b.phone).replace(/\D/g,'');
  if(orgName.length<3)throw Object.assign(new Error('اكتب اسم الجمعية'),{code:400});
  if(!reg)throw Object.assign(new Error('اكتب رقم الإشهار'),{code:400});
  if(!QR_GOVS.includes(gov))throw Object.assign(new Error('اختار المحافظة'),{code:400});
  if(!/^01[0125]\d{8}$/.test(phone))throw Object.assign(new Error('رقم الموبايل لازم يبقى 11 رقم ويبدأ بـ 010 أو 011 أو 012 أو 015'),{code:400});
  if(contactName.length<3)throw Object.assign(new Error('اكتب اسم المسؤول'),{code:400});
  if(!okMail(email))throw Object.assign(new Error('الإيميل مكتوب غلط'),{code:400});
  if(b.consent!==true)throw Object.assign(new Error('لازم توافق على التواصل معاك'),{code:400});
  let w=await findBooking(phone,reg,true),isNew=false;
  // نفس الإيميل طلب العرض خلال آخر 12 ساعة: بنرجعله العرض في الصفحة من غير ما نبعت إيميلات تاني
  const prevQ=w&&w.quoteForm,recent=!!(prevQ&&prevQ.email===email&&prevQ.at&&prevQ.at.toMillis&&Date.now()-prevQ.at.toMillis()<12*3600e3);
  if(w){const o=await orgFor(w),st=stateOf(o,cfg);
    if(st==='subscribed')return {state:'subscribed',msg:'جمعيتكم مشتركة بالفعل في المنصة. ادخلوا بالإيميل وكلمة المرور، ولو محتاجين مساعدة كلمونا على واتساب.',wa:cfg.wa}}
  else{const ref=db.collection('funding_waitlist').doc();
    w={id:ref.id,orgName,regNumber:reg,gov,phone,orgEmail:'',contactName,contactEmail:email,requests:'',notes:'',consent:true,status:'pending',source:'quote_form'};
    const doc=Object.assign({},w,{timestamp:FieldValue.serverTimestamp()});delete doc.id;
    await ref.set(doc);_wl=null;isNew=true}
  // اللي اتكتب في الفورم هو الأحدث للتواصل، من غير ما نمسح بيانات الحجز القديمة
  const up={quoteForm:{orgName,contactName,gov,phone,email,at:FieldValue.serverTimestamp()},quoteRequestedAt:FieldValue.serverTimestamp()};
  if(!w.contactEmail)up.contactEmail=email;if(!w.contactName)up.contactName=contactName;
  await db.doc('funding_waitlist/'+w.id).update(up);
  // العرض نفسه بيتكتب ببيانات اللي طلبه دلوقتي (الاسم والإيميل والموبايل)
  w=Object.assign({},w,{contactEmail:email,contactName,phone});
  const r=await quoteFromBooking(w,{name:w.orgName||orgName,contactName:w.contactName,email,phone});
  const waTxt='السلام عليكم أستاذ/ة '+contactName+'، معاك فريق منصة الفرص من تنمويين مصر بخصوص عرض السعر'+(r.no?' رقم '+r.no:'')+' لجمعية '+orgName+'. لو عندكم أي استفسار احنا موجودين.';
  const rows=[['الجمعية',orgName],['رقم الإشهار',reg],['المحافظة',gov],['المسؤول',contactName],['الموبايل',phone],['الإيميل',email],['العرض',r.no||(r.pending?'مستني تجهيز يدوي':'')],['الحالة',isNew?'حجز جديد من فورم عرض السعر':(r.existing?'كان عليه عرض قبل كده واتبعتله تاني':'حجز قديم واتعمله عرض')]];
  const canMail=!recent&&await mailBudget();
  // إيميل الأدمن بيتبعت بس لو العرض محتاج تجهيز يدوي (مفيش عرض افتراضي)، غير كده الموافقة على العرض هي اللي بيوصلها إيميل
  if(canMail&&!r.url)await mailSafe(NOTIFY_EMAIL,'📄 طلب عرض سعر محتاج تجهيز – '+orgName,mailWrap('طلب عرض سعر جديد',
    '<table style="width:100%;border-collapse:collapse">'+rows.map(x=>'<tr><td style="padding:6px 0;color:#5b6b80;width:110px">'+escH(x[0])+'</td><td style="padding:6px 0;font-weight:700">'+escH(x[1])+'</td></tr>').join('')+'</table>'+
    (r.url?'<p><a href="'+escH(r.url)+'">افتح العرض اللي وصل للجمعية</a></p>':'<p style="color:#b42318">مفيش عرض افتراضي متحدد في الأدمن، فالجمعية مستنية العرض منك.</p>')+
    '<p><a href="https://wa.me/2'+escH(phone)+'?text='+encodeURIComponent(waTxt)+'" style="display:inline-block;background:#127a45;color:#fff;text-decoration:none;padding:10px 18px;border-radius:10px;font-weight:700">💬 تابع معاهم على واتساب</a></p>'));
  if(r.url&&canMail)await mailSafe(email,'عرض سعر منصة الفرص لجمعية '+orgName+(r.no?' – '+r.no:''),mailWrap('عرض سعر منصة الفرص',
    'أهلا '+escH(contactName)+'،<br>شكرا لاهتمامكم بمنصة الفرص من تنمويين مصر. عرض السعر الخاص بجمعية <b>'+escH(orgName)+'</b> جاهز، وفيه امتيازات المنصة والأسعار وبيانات التحويل، وتقدروا توافقوا عليه من نفس الصفحة:'+
    '<p style="margin:18px 0"><a href="'+escH(r.url)+'" style="display:inline-block;background:#1a3a6e;color:#fff;text-decoration:none;padding:12px 22px;border-radius:10px;font-weight:700">افتح عرض السعر</a></p>'+
    '<p>🎥 شوفوا المنصة وهي شغالة فعليا: <a href="https://youtu.be/CHYFHgbMaNo">https://youtu.be/CHYFHgbMaNo</a></p>'+
    '<p style="color:#5b6b80;font-size:13px">إحنا مش الجهة المانحة ومش بنضمن الحصول على التمويل، دورنا نسهّل عليكم الوصول للفرصة المناسبة وتقديم طلب قوي. لو عندكم أي سؤال، ردوا على الإيميل ده'+(cfg.wa?' أو كلمونا على واتساب: <a href="https://wa.me/'+escH(cfg.wa)+'">'+escH(cfg.wa.replace(/^20/,'0'))+'</a>':'')+'.</p>'));
  return r.url?{ok:true,url:r.url,no:r.no||'',existing:!!r.existing,mailed:canMail,wa:cfg.wa}:{ok:true,pending:true,wa:cfg.wa}}

exports.fptrial=onRequest({region:'us-central1',cors:ORIGINS.concat(process.env.FP_EXTRA_ORIGIN?[process.env.FP_EXTRA_ORIGIN]:[]),maxInstances:5,secrets:[MAIL_PW]},async(req,res)=>{
  if(req.method!=='POST')return bad(res,405,'POST only');
  const b=req.body||{},action=b.action;
  try{
    const cfg=await trialCfg();
    if(action==='cfg')return res.json({open:cfg.open&&cfg.end>new Date(),until:cfg.until,wa:cfg.wa});
    if(!await rateOk(req,30))return bad(res,429,'محاولات كتير. جرب كمان ساعة، أو كلمنا على واتساب');
    if(action==='pwreset'){// «نسيت كلمة المرور» من صفحة الدخول: الرابط من إيميل المنصة لأعضاء الجمعيات
      if(!await rateOk(req,5,'fppw'))return bad(res,429,'محاولات كتير. جرب كمان ساعة');
      const email=String(b.email||'').trim().toLowerCase();if(!okMail(email))return bad(res,400,'الإيميل مكتوب غلط');
      let u=null;try{u=await admin.auth().getUserByEmail(email)}catch(e){if(e.code!=='auth/user-not-found')throw e}
      // نفس الرد سواء الإيميل مسجل أو لأ. mailed:false بس لو الإرسال فشل لحساب موجود، فالصفحة تبعت بطريقة Firebase
      if(!u)return res.json({ok:true,mailed:true});
      return res.json({ok:true,mailed:await pwMail(email,{kind:'reset',name:u.displayName||''})})}
    if(action==='quote'){if(!await rateOk(req,4,'fpq'))return bad(res,429,'طلبت عروض كتير من نفس الجهاز. جرب بعد ساعة، أو كلمنا على واتساب');return res.json(await quoteRequest(b,cfg))}
    const w=await findBooking(b.phone,b.reg,action==='activate');
    if(!w)return res.status(404).json({error:'مش لاقيين حجز بالموبايل ورقم الإشهار دول. اتأكد إنهم نفس اللي حجزت بيهم، أو كلمنا على واتساب',wa:cfg.wa});
    const o=await orgFor(w),st=stateOf(o,cfg);
    if(action==='lookup')return res.json({state:st,orgName:(o&&o.name)||w.orgName||'',email:maskMail((o&&o.email)||w.contactEmail),until:st==='trial'?cfg.until:'',msg:STATE_MSG[st]||'',wa:cfg.wa});
    if(action!=='activate')return bad(res,400,'طلب غير معروف');
    const email=String(b.email||'').trim().toLowerCase();if(!okMail(email))return bad(res,400,'الإيميل مكتوب غلط');
    if(st==='trial'){// الحساب متفعّل: نبعت رابط كلمة المرور تاني بس لو نفس الإيميل
      if(String(o.email||'').toLowerCase()!==email)return res.status(409).json({error:'الحساب التجريبي متفعّل بالفعل على إيميل تاني ('+maskMail(o.email)+'). لو عايز تغيره كلمنا على واتساب',wa:cfg.wa});
      return res.json({ok:true,state:'trial',again:true,until:cfg.until,mailed:await pwMail(email,{kind:'reset',name:o.contactName||'',org:o.name||''})})}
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
    const mailed=existed?false:await pwMail(email,{kind:'new',name,org:String(w.orgName||'')});
    return res.json({ok:true,state:'trial',existed,until:cfg.until,mailed})}
  catch(e){if(e&&e.code===400)return bad(res,400,e.message);console.error('fptrial',e);return bad(res,500,'حصلت مشكلة. جرب تاني، أو كلمنا على واتساب')}
});

// ---------- تذكير الفرص المتابَعة (fpremind) ----------
// كل يوم 9 الصبح بتوقيت القاهرة: لكل جمعية اشتراكها ساري، بنشوف الفرص اللي دايسة عليها ⭐ «تابع»،
// ونبعت إيميل واحد لمدير الحساب (إيميل الجمعية الأساسي) لما يفضل أسبوع على آخر موعد، وتاني لما يفضل 3 أيام.
// الإرسال من Gmail الأدمن بكلمة مرور تطبيقات محفوظة في Secret Manager باسم GMAIL_APP_PASSWORD.
const {onSchedule}=require('firebase-functions/v2/scheduler');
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
    try{await tx.sendMail({from:{name:'منصة الفرص – تنمويين مصر',address:ADMIN_EMAIL},to,replyTo:SUPPORT_EMAIL,
        subject:due.length===1?`تذكير: ${leftTxt(due[0].n)} على «${due[0].t}»`.slice(0,180):`تذكير: آخر موعد ${due.length===2?'فرصتين':due.length<=10?due.length+' فرص':due.length+' فرصة'} بتتابعوها قرّب`,
        html:remindMail(org,due),text:due.map(x=>`${x.t} – ${x.d} – آخر موعد ${x.dl} (${leftTxt(x.n)})`).join('\n')+`\n\nافتح المنصة: ${APP_URL}`});
      const bt=db.batch();due.forEach(x=>{const prev=marks[x.id]&&marks[x.id].dl===x.dl?marks[x.id]:{};bt.set(od.ref.collection('fp_remind').doc(x.id),Object.assign({},prev,{dl:x.dl,[x.kind]:true,at:FieldValue.serverTimestamp(),to}))});
      await bt.commit();sent++}
    catch(e){failed++;console.error('fpremind mail',od.id,e&&e.message)}}
  await db.doc('fp_remind_log/'+today).set({orgs:orgs.size,watched:checked,sent,failed,at:FieldValue.serverTimestamp()},{merge:true});
  console.log('fpremind',today,{sent,failed,checked})});


// ===== قسايم هدايا استفتاء 2026 (fpvoucher) =====
// الأكواد متسجلة في fp_vouchers/{code} ومقفولة تماما من المتصفح (مفيش قواعد ليها = Firestore بيرفض أي قراءة أو كتابة)،
// وكل التعامل معاها من هنا. الجمعية بتبعت الكود + الموبايل + رقم الإشهار، والطلب بيروح للأدمن يراجعه ويوافق.
// قواعد التداخل إعدادات في fp_meta/vouchers وبتتغير من صفحة الأدمن (vouchers.html).
const V_RE=/^TM26-[AVE]-[A-HJ-NP-Z2-9]{4}$/;
const V_CFG0={deadline:'2027-03-31',vWhenExempted:3,aWhenSetupPaid:3,maxMonths:12,setupPrice:5000,monthly:750,annualMonths:10};
const V_TYPES={A:'قسيمة جمعية',V:'قسيمة متطوع',E:'مقعد تدريب Enablix'};
function normCode(x){let s=String(x||'').toUpperCase().replace(/[\s\u200f\u200e]/g,'').replace(/[–—_‐-]/g,'-');
  if(/^TM26[AVE][A-Z0-9]{4}$/.test(s))s=s.slice(0,4)+'-'+s[4]+'-'+s.slice(5);
  else if(/^TM26-[AVE][A-Z0-9]{4}$/.test(s))s=s.slice(0,6)+'-'+s.slice(6);
  else if(/^TM26[AVE]-[A-Z0-9]{4}$/.test(s))s=s.slice(0,4)+'-'+s.slice(4);
  return s}
async function vCfg(){const d=await db.doc('fp_meta/vouchers').get().catch(()=>null);return Object.assign({},V_CFG0,(d&&d.exists&&d.data())||{})}
const vExpired=cfg=>Date.now()>Date.parse(cfg.deadline+'T23:59:59+02:00');
const giftTxt=g=>{const p=[];if(g&&g.exempt)p.push('إعفاء من رسوم التأسيس');if(g&&g.months)p.push(g.months+' شهور اشتراك مجاني');return p.join(' + ')||'—'};
// توحيد أسماء الجمعيات للمقارنة: الحروف المتشابهة، والكلمات العامة اللي في أغلب الأسماء
const AR_STOP=new Set(['جمعيه','جمعية','مؤسسه','مؤسسة','ال','لتنميه','لتنمية','تنميه','تنمية','المجتمع','المحلي','المحلى','الخيريه','الخيرية','للتنميه','للتنمية','و','ب','فرع']);
function normName(x){return String(x||'').replace(/[\u064B-\u065F\u0670]/g,'').replace(/[أإآ]/g,'ا').replace(/ة/g,'ه').replace(/ى/g,'ي').replace(/ؤ/g,'و').replace(/ئ/g,'ي')
  .replace(/[^\u0621-\u064Aa-z0-9\s]/gi,' ').toLowerCase().split(/\s+/).map(w=>w.replace(/^ال(?=..)/,'')).filter(w=>w&&!AR_STOP.has(w)).join(' ')}
function nameSim(a,b){const A=normName(a),B=normName(b);if(!A||!B)return 0;if(A===B)return 1;
  const bg=s=>{const t=s.replace(/\s+/g,' '),m=new Map();for(let i=0;i<t.length-1;i++){const k=t.slice(i,i+2);m.set(k,(m.get(k)||0)+1)}return m};
  const X=bg(A),Y=bg(B);let inter=0,n=0;X.forEach((v,k)=>{n+=v;if(Y.has(k))inter+=Math.min(v,Y.get(k))});Y.forEach(v=>n+=v);return n?2*inter/n:0}
const normGov=g=>String(g||'').replace(/[أإآ]/g,'ا').replace(/ة/g,'ه').replace(/ى/g,'ي').replace(/\s+/g,'').replace(/^ال/,'');
// الحساب المربوط بحجز (لو موجود)
async function orgOfBooking(w){if(!w)return null;if(w.orgId){const o=await db.doc('orgs/'+w.orgId).get();if(o.exists)return {id:o.id,...o.data()}}
  const q=await db.collection('orgs').where('waitlistId','==',w.id).limit(1).get();return q.empty?null:{id:q.docs[0].id,...q.docs[0].data()}}
// المدفوع من رسوم التأسيس: إيصالات العربون ورسوم الإعداد السارية على الحجز
async function setupPaid(w){if(!w)return 0;const q=await db.collection('receipts').where('bookingId','==',w.id).get();
  return q.docs.map(d=>d.data()).filter(r=>r.status!=='void'&&['deposit','setup'].includes(r.kind)).reduce((s,r)=>s+(+r.amount||0),0)}
// مفتاح الجمعية في سجل الاستخدام: الحجز، ولو مفيش حجز الحساب
const useKey=t=>t.bookingId?'b_'+t.bookingId:'o_'+t.orgId;
// الهدية الفعلية بعد قواعد التداخل. بترجع كمان التحذيرات اللي الأدمن لازم يشوفها قبل الموافقة
async function vEffect(v,t,cfg){
  const w=t.bookingId?await db.doc('funding_waitlist/'+t.bookingId).get().then(d=>d.exists?{id:d.id,...d.data()}:null):null;
  const o=t.orgId?await db.doc('orgs/'+t.orgId).get().then(d=>d.exists?{id:d.id,...d.data()}:null):await orgOfBooking(w);
  const led=(await db.doc('fp_voucher_uses/'+useKey({bookingId:w&&w.id,orgId:o&&o.id})).get()).data()||{};
  const gift=v.gift||{},warn=[];let exempt=!!gift.exempt,months=+gift.months||0,creditEgp=0,creditMonths=0,block='';
  const price=+((w&&w.quote&&w.quote.setup)||0)||cfg.setupPrice,monthly=+((w&&w.quote&&w.quote.monthly)||0)||cfg.monthly;
  const paidPlan=!!o&&o.plan!=='trial';let paid=await setupPaid(w);if(paidPlan&&paid<price)paid=price;// المشترك المدفوع اعتبرناه دافع التأسيس
  const others=(led.codes||[]).filter(c=>c!==v.code);
  if(v.type==='A'&&(led.codes||[]).some(c=>c!==v.code&&c.startsWith('TM26-A-')))block='الجمعية دي استخدمت قسيمة جمعية (A) قبل كده: '+others.filter(c=>c.startsWith('TM26-A-')).join('، ');
  if(exempt){
    if(led.exemptBy&&led.exemptBy!==v.code){exempt=false;months+=+cfg.vWhenExempted||0;warn.push('الإعفاء من رسوم التأسيس اتطبق قبل كده بقسيمة '+led.exemptBy+'، فالقسيمة دي اتحولت لـ '+cfg.vWhenExempted+' شهور مجانا')}
    else if(paid>=price){exempt=false;months+=+cfg.aWhenSetupPaid||0;warn.push('الجمعية دافعة رسوم التأسيس بالكامل'+(paidPlan?' (مشتركة بالفعل)':'')+'، فالإعفاء اتحول لـ '+cfg.aWhenSetupPaid+' شهور مجانا')}
    else if(paid>0){creditEgp=paid;creditMonths=Math.floor(paid/monthly);
      warn.push('الجمعية دافعة '+paid.toLocaleString('en-US')+' جنيه من رسوم التأسيس: باقي الرسوم اتلغى، والمدفوع بيتخصم من الاشتراك = '+creditMonths+' شهور'+(paid-creditMonths*monthly>0?' و'+(paid-creditMonths*monthly).toLocaleString('en-US')+' جنيه رصيد':''))}}
  const had=+led.months||0,max=+cfg.maxMonths||0;let total=months+creditMonths;
  if(max&&had+total>max){const cut=Math.max(0,max-had);warn.push('الحد الأقصى للشهور المجانية للجمعية '+max+' شهور (عندها '+had+' قبل كده)، فاتطبق '+cut+' بس بدل '+total);
    const over=had+total-max;if(months>=over)months-=over;else{creditMonths-=over-months;months=0}total=months+creditMonths}
  if(others.length)warn.push('الجمعية عندها قسايم تانية: '+others.join('، '));
  // مقارنة الاسم والمحافظة (قسيمة الجمعية بس)
  const tName=(o&&o.name)||(w&&w.orgName)||'',tGov=(o&&o.gov)||(w&&w.gov)||'';
  let sim=null;if(v.type==='A'){sim=Math.round(nameSim(v.assoc,tName)*100)/100;if(sim<0.6)warn.push('اسم الجمعية مختلف عن اسم القسيمة (تشابه '+Math.round(sim*100)+'%). اتأكد إنها نفس الجمعية');
    if(v.gov&&tGov&&normGov(v.gov)!==normGov(tGov))warn.push('المحافظة مختلفة: القسيمة «'+v.gov+'» والجمعية «'+tGov+'»')}
  if(v.type==='V')warn.push('قسيمة متطوع ('+(v.volunteer||'')+'): اتأكد مع المتطوع إنه اختار الجمعية دي قبل الموافقة');
  return {exempt,months,creditEgp,creditMonths,total,warn,block,sim,target:{bookingId:(w&&w.id)||'',orgId:(o&&o.id)||'',name:tName,gov:tGov,paidPlan,plan:(o&&o.plan)||'',paidSetup:paid,setupPrice:price,monthly}}}
const addMon=(d,m)=>{const x=new Date(d.getTime());const day=x.getDate();x.setMonth(x.getMonth()+m);if(x.getDate()<day)x.setDate(0);return x};
async function applyMonths(orgId,n,code,by){const ref=db.doc('orgs/'+orgId);
  return db.runTransaction(async tx=>{const o=(await tx.get(ref)).data()||{};const cur=o.paidUntil&&o.paidUntil.toDate?o.paidUntil.toDate():null;
    const base=cur&&cur>new Date()?cur:new Date(),nu=addMon(base,n);
    tx.update(ref,{paidUntil:Timestamp.fromDate(nu),updatedAt:FieldValue.serverTimestamp()});
    tx.set(ref.collection('log').doc(),{action:'voucher_months',code,months:n,from:cur?Timestamp.fromDate(cur):null,to:Timestamp.fromDate(nu),by,at:FieldValue.serverTimestamp()});return nu})}
const vLog=(code,what,extra)=>db.collection('fp_vouchers').doc(code).collection('log').add(Object.assign({what,at:FieldValue.serverTimestamp()},extra||{}));
// تسجيل الهدية في الحسابات: حركة في receipts بمبلغ صفر ونوع gift (مش إيصال رسمي: من غير رقم مسلسل ولا نسخة عامة)،
// والقيمة المتنازل عنها في waivedValue كمعلومة بس، علشان الإيراد مايتنفخش وتقرير الحسابات يطلّع إجمالي الهدايا والإعفاءات لوحده
async function vGift(id,d){const ymd=x=>x?new Date(x.getTime()+2*3600e3).toISOString().slice(0,10):'';
  const rec={no:id,kind:'gift',amount:0,status:'valid',source:'fpvoucher',token:'',giftType:d.giftType,waivedValue:Math.max(0,Math.round(+d.value||0)),
    months:+d.months||0,creditMonths:+d.creditMonths||0,from:ymd(d.from),to:ymd(d.to),reason:d.reason||'',voucherCode:d.code||'',note:d.note||'',
    bookingId:d.bookingId||'',orgId:d.orgId||'',assoc:d.assoc||'',date:ymd(new Date()),issuedBy:d.by||'',issuedAt:FieldValue.serverTimestamp()};
  try{await db.doc('receipts/'+id).set(rec,{merge:true});return true}catch(e){console.error('vGift',id,e);return false}}
const vReason=code=>'قسيمة هدية استفتاء 2026 ('+code+')';
const vPrice=c=>({setup:+c.setupPrice||0,monthly:+c.monthly||0,annualMonths:+c.annualMonths||10});
const egp=n=>Number(n||0).toLocaleString('en-US')+' ج.م';
// إيميل للجمعية بعد الموافقة: الهدية اتفعّلت، وإيه اللي جاي، وإيه اللي هتدفعه بالظبط (علشان محدش يفتكر إن المنصة مجانية)
async function vNotify({to,name,code,eff,n,applied,until,quoteUrl,cfg}){if(!to)return false;const P=vPrice(cfg);
  const li=a=>'<li style="margin:6px 0">'+a+'</li>';let got=[],next=[];
  if(eff.exempt)got.push(li('<b>إعفاء من رسوم التأسيس</b> ('+egp(P.setup)+')'));
  if(n>0)got.push(li('<b>'+n+' شهور اشتراك مجانا</b>'+(eff.creditMonths?' (منها '+eff.creditMonths+' شهور مقابل اللي دفعتوه من رسوم التأسيس)':'')));
  if(applied&&until)next.push(li('الشهور اتضافت على اشتراككم، واشتراككم بقى ساري لحد <b>'+escH(arDate(new Date(until)))+'</b>.'));
  else if(n>0)next.push(li('الشهور المجانية هتتضاف على اشتراككم أول ما الاشتراك يبدأ.'));
  if(quoteUrl){next.push(li('عرض السعر الخاص بجمعيتكم اتحدث بالإعفاء. افتحوه وراجعوا التفاصيل قبل أي دفع.'));
    next.push(li('الاشتراك في المنصة <b>شهري: '+egp(P.monthly)+' في الشهر</b>، أو <b>سنوي: '+egp(P.monthly*P.annualMonths)+'</b> (12 شهر بسعر '+P.annualMonths+').'));
    next.push(li('علشان تأكدوا مكانكم بتدفعوا أول شهر اشتراك بس ('+egp(P.monthly)+')، وده بيتحسب من اشتراككم.'));
    next.push(li('مفيش أي التزام غير لما توافقوا على العرض وتدفعوا.'))}
  const body='أهلا بيكم،<br>مبروك! قسيمة الهدية <b dir="ltr">'+escH(code)+'</b> اتفعّلت لـ <b>'+escH(name)+'</b>.'+
    '<p style="margin:14px 0 4px;font-weight:700">هديتكم:</p><ul style="margin:0;padding-right:20px">'+got.join('')+'</ul>'+
    (next.length?'<p style="margin:14px 0 4px;font-weight:700">اللي جاي:</p><ul style="margin:0;padding-right:20px">'+next.join('')+'</ul>':'')+
    (quoteUrl?'<p style="margin:18px 0"><a href="'+escH(quoteUrl)+'" style="display:inline-block;background:#1a3a6e;color:#fff;text-decoration:none;padding:12px 22px;border-radius:10px;font-weight:700">افتح عرض السعر</a></p>':'')+
    '<p style="color:#5b6b80;font-size:13px">منصة الفرص بتساعد جمعيتكم توصل للمنح المناسبة ليها، وتحلل شروطها، وتكتب المقترح والموازنة. إحنا مش الجهة المانحة ومش بنضمن الحصول على التمويل.</p>';
  return mailSafe(to,'🎁 قسيمة الهدية اتفعّلت لـ '+name,mailWrap('قسيمة الهدية اتفعّلت',body))}
const vPublic=v=>({code:v.code,type:v.type,typeTxt:V_TYPES[v.type],assoc:v.type==='A'?v.assoc||'':'',gift:giftTxt(v.gift)});
const maskPh=p=>{const d=String(p||'').replace(/\D/g,'');return d.length>4?'•••'+d.slice(-4):''};
function parseSeed(text){const out=[],bad=[];
  String(text||'').split(/\r?\n/).forEach((ln,i)=>{const line=ln.trim();if(!line)return;const cells=line.split(/\t|\s{2,}|\s*\|\s*/).map(x=>x.trim()).filter(Boolean);
    const code=normCode(cells[0]||'');if(!V_RE.test(code)){if(/TM26/i.test(line))bad.push((i+1)+': '+line.slice(0,60));return}
    const t=code[5],r={code,type:t};
    if(t==='A'){r.assoc=cells[1]||'';r.gov=cells[2]||'';r.reason=cells[3]||'';const g=cells.slice(4).join(' ');r.gift={exempt:true,months:/3\s*شهور|٣\s*شهور/.test(g)?3:0}}
    else if(t==='V'){r.volunteer=cells[1]||'';r.rank=cells[2]||'';r.gift={exempt:true,months:0}}
    else{r.assoc=cells[1]||'';r.gift={exempt:false,months:0}}
    out.push(r)});return {rows:out,bad}}
exports.fpvoucher=onRequest({region:'us-central1',cors:ORIGINS.concat(process.env.FP_EXTRA_ORIGIN?[process.env.FP_EXTRA_ORIGIN]:[]),maxInstances:5,secrets:[MAIL_PW]},async(req,res)=>{
  if(req.method!=='POST')return bad(res,405,'POST only');
  const b=req.body||{},action=String(b.action||'');
  try{
    const cfg=await vCfg();
    // ---------- الجمعيات (من غير تسجيل دخول) ----------
    if(action==='check'||action==='request'){
      if(!await rateOk(req,action==='check'?15:6,'fpv_'+action))return bad(res,429,'محاولات كتير من نفس الجهاز. جرب كمان ساعة، أو كلمنا على واتساب');
      const code=normCode(b.code);if(!V_RE.test(code))return bad(res,400,'الكود مش مكتوب صح. شكله زي كده: TM26-A-XXXX');
      const ref=db.doc('fp_vouchers/'+code),snap=await ref.get();if(!snap.exists)return bad(res,404,'الكود ده مش موجود. راجعه تاني');
      const v={code,...snap.data()};
      if(v.type==='E')return bad(res,409,'الكود ده مقعد تدريب Enablix، ومش بيتفعل على منصة الفرص. هنتواصل معاكم بخصوص التدريب');
      if(vExpired(cfg))return bad(res,410,'القسيمة كانت صالحة لحد '+arDay(cfg.deadline)+'، وانتهت');
      if(v.status==='requested')return bad(res,409,'الكود ده عليه طلب تفعيل بالفعل وبيتراجع. هنتواصل معاكم');
      if(['approved','applied'].includes(v.status))return bad(res,409,'الكود ده اتفعّل قبل كده');
      if(action==='check')return res.json({ok:true,voucher:vPublic(v),price:vPrice(cfg)});
      // طلب التفعيل: لازم حجز أو حساب بالموبايل ورقم الإشهار
      const phone=String(b.phone||''),reg=String(b.reg||'');
      if(!normPhone(phone)||!normReg(reg))return bad(res,400,'اكتب الموبايل ورقم الإشهار اللي سجلتوا بيهم');
      let w=await findBooking(phone,reg,true),o=w?await orgOfBooking(w):null;
      if(!o&&!w){const q=await db.collection('orgs').get();const m=q.docs.find(d=>{const x=d.data();return normPhone(x.phone)===normPhone(phone)&&regMatch(x.regNumber,reg)});o=m?{id:m.id,...m.data()}:null}
      if(!w&&!o)return res.status(404).json({error:'مش لاقيين جمعية مسجلة بالموبايل ورقم الإشهار دول. سجلوا جمعيتكم الأول، وبعدين فعلوا القسيمة',register:true});
      const name=clip((o&&o.name)||(w&&w.orgName)||'',150),gov=clip((o&&o.gov)||(w&&w.gov)||'',40);
      const ok=await db.runTransaction(async tx=>{const s=await tx.get(ref),x=s.data()||{};if(x.status&&x.status!=='available')return false;
        tx.update(ref,{status:'requested',req:{bookingId:(w&&w.id)||'',orgId:(o&&o.id)||'',name,gov,phone:maskPh(phone),contact:clip(b.contact||'',100),note:clip(b.note||'',300),at:FieldValue.serverTimestamp()},updatedAt:FieldValue.serverTimestamp()});return true});
      if(!ok)return bad(res,409,'الكود ده عليه طلب بالفعل');
      await vLog(code,'requested',{bookingId:(w&&w.id)||'',orgId:(o&&o.id)||'',name});
      mailSafe(NOTIFY_EMAIL,'🎁 طلب تفعيل قسيمة '+code+' – '+name,mailWrap('طلب تفعيل قسيمة هدية','<p>الكود: <b dir="ltr">'+escH(code)+'</b> ('+escH(V_TYPES[v.type])+')</p><p>الجمعية اللي طلبت: <b>'+escH(name)+'</b> – '+escH(gov)+'</p>'+(v.type==='A'?'<p>القسيمة باسم: '+escH(v.assoc||'')+'</p>':'<p>المتطوع: '+escH(v.volunteer||'')+'</p>')+'<p><a href="https://elzieni2007-crypto.github.io/tanmoyeen-platform/vouchers.html">راجع الطلب من صفحة القسايم</a></p>')).catch(()=>{});
      return res.json({ok:true,voucher:vPublic(v),assoc:name,price:vPrice(cfg)})}
    // ---------- الأدمن ----------
    let t;try{t=await caller(req)}catch(e){return bad(res,e[0],e[1])}
    if(t.email!==ADMIN_EMAIL||t.email_verified!==true)return bad(res,403,'للأدمن بس');
    const by=t.email;
    if(action==='list'){const q=await db.collection('fp_vouchers').get();const exp=vExpired(cfg);
      const L=await Promise.all(q.docs.map(async d=>{const v={code:d.id,...d.data()};let eff=null;
        if(v.status==='requested'&&v.req)eff=await vEffect(v,{bookingId:v.req.bookingId,orgId:v.req.orgId},cfg).catch(e=>({warn:['مشكلة في الحساب: '+e.message]}));
        let ready=false;if(v.status==='approved'&&v.appr&&+v.appr.pendingMonths>0){const o=v.appr.orgId?(await db.doc('orgs/'+v.appr.orgId).get()).data():(await orgOfBooking(v.appr.bookingId?{id:v.appr.bookingId}:null));ready=!!o&&o.plan!=='trial'}
        const view=v.type==='E'?'track':['available','requested'].includes(v.status||'available')&&exp?'expired':(v.status||'available');
        return Object.assign(v,{view,eff,ready,seededAt:undefined,updatedAt:undefined,req:v.req&&Object.assign({},v.req,{at:v.req.at&&v.req.at.toDate?v.req.at.toDate().toISOString():''}),
          appr:v.appr&&Object.assign({},v.appr,{at:v.appr.at&&v.appr.at.toDate?v.appr.at.toDate().toISOString():''})})}));
      return res.json({cfg,vouchers:L.sort((a,b)=>a.code.localeCompare(b.code))})}
    if(action==='seed'){const {rows,bad:badRows}=parseSeed(b.text);let added=0,updated=0,skipped=0;
      for(const r of rows){const ref=db.doc('fp_vouchers/'+r.code),s=await ref.get();
        if(!s.exists){await ref.set(Object.assign({status:'available',seededAt:FieldValue.serverTimestamp(),seededBy:by,updatedAt:FieldValue.serverTimestamp()},r));await vLog(r.code,'seeded',{by});added++}
        else if((s.data().status||'available')==='available'){await ref.set(Object.assign({updatedAt:FieldValue.serverTimestamp()},r),{merge:true});updated++}else skipped++}
      return res.json({ok:true,added,updated,skipped,bad:badRows})}
    if(action==='config'){if(b.set&&typeof b.set==='object'){const s=b.set,up={};
        if(/^\d{4}-\d{2}-\d{2}$/.test(s.deadline||''))up.deadline=s.deadline;
        ['vWhenExempted','aWhenSetupPaid','maxMonths','setupPrice','monthly'].forEach(k=>{if(s[k]!=null&&s[k]!==''&&isFinite(+s[k])&&+s[k]>=0)up[k]=Math.round(+s[k])});
        await db.doc('fp_meta/vouchers').set(Object.assign(up,{updatedAt:FieldValue.serverTimestamp(),updatedBy:by}),{merge:true})}
      return res.json({cfg:await vCfg()})}
    if(action==='search'){const qq=clip(b.q||'',80);if(qq.length<2)return res.json({items:[]});
      const [W,O]=await Promise.all([waitlist(true),db.collection('orgs').get()]);const items=[];
      O.docs.forEach(d=>{const x=d.data(),s=nameSim(qq,x.name);if(s>=0.35||String(x.name||'').includes(qq))items.push({kind:'org',orgId:d.id,bookingId:x.waitlistId||'',name:x.name||'',gov:x.gov||'',plan:x.plan||'',sim:s})});
      W.forEach(x=>{const s=nameSim(qq,x.orgName);if((s>=0.35||String(x.orgName||'').includes(qq))&&!items.some(i=>i.bookingId===x.id))items.push({kind:'booking',bookingId:x.id,orgId:x.orgId||'',name:x.orgName||'',gov:x.gov||'',sim:s})});
      return res.json({items:items.sort((a,b)=>b.sim-a.sim).slice(0,12)})}
    const code=normCode(b.code);if(!V_RE.test(code))return bad(res,400,'الكود غلط');
    const ref=db.doc('fp_vouchers/'+code),snap=await ref.get();if(!snap.exists)return bad(res,404,'الكود مش موجود');const v={code,...snap.data()};
    if(action==='preview'){const tg={bookingId:String(b.bookingId||''),orgId:String(b.orgId||'')};if(!tg.bookingId&&!tg.orgId)return bad(res,400,'اختار الجمعية');
      if(v.type==='E')return bad(res,409,'مقعد Enablix مش بيتفعل على المنصة');return res.json({eff:await vEffect(v,tg,cfg)})}
    if(action==='reject'){if(!['requested','available'].includes(v.status||'available'))return bad(res,409,'القسيمة دي اتفعّلت، ماينفعش ترفضها');
      await ref.update({status:'available',req:FieldValue.delete(),lastReject:{by,reason:clip(b.reason||'',200),at:FieldValue.serverTimestamp(),req:v.req||null},updatedAt:FieldValue.serverTimestamp()});
      await vLog(code,'rejected',{by,reason:clip(b.reason||'',200)});return res.json({ok:true})}
    if(action==='approve'){
      if(v.type==='E')return bad(res,409,'مقعد Enablix مش بيتفعل على المنصة');
      if(!['requested','available'].includes(v.status||'available'))return bad(res,409,'القسيمة دي اتفعّلت قبل كده');
      if(vExpired(cfg)&&!(v.status==='requested'))return bad(res,410,'القسيمة انتهت صلاحيتها');// الطلب اللي اتقدم قبل آخر ميعاد يتوافق عليه بعده
      const tg={bookingId:String(b.bookingId||(v.req&&v.req.bookingId)||''),orgId:String(b.orgId||(v.req&&v.req.orgId)||'')};
      if(!tg.bookingId&&!tg.orgId)return bad(res,400,'اختار الجمعية المستفيدة');
      const eff=await vEffect(v,tg,cfg);if(eff.block)return bad(res,409,eff.block);
      const T=eff.target,key=useKey(T),led=db.doc('fp_voucher_uses/'+key),now=FieldValue.serverTimestamp();
      // الإعفاء: عرض السعر بتاع الحجز يتغير (التأسيس 0، وجدية التعاقد = أول شهر)، ويتعلم على الحجز علشان أي عرض جديد يطلع معفى
      let quoteUpd=false;
      if(eff.exempt&&T.bookingId){const wr=db.doc('funding_waitlist/'+T.bookingId),w=(await wr.get()).data()||{};
        const vx={code,exempt:true,at:new Date().toISOString(),by};const up={voucher:vx,updatedAt:now};
        if(w.quote){const mo=+w.quote.monthly||cfg.monthly;up.quote=Object.assign({},w.quote,{setup:0,deposit:mo,voucher:{code,exempt:true,note:'معفى من رسوم التأسيس بقسيمة هدية '+code}});quoteUpd=true}
        await wr.update(up);
        if(w.quoteToken){const pr=db.doc('quote_public/'+w.quoteToken),p=await pr.get();if(p.exists)await pr.update({setup:0,deposit:+p.data().monthly||cfg.monthly,voucher:{code,exempt:true,note:'معفى من رسوم التأسيس بقسيمة هدية '+code},updatedAt:now})}}
      // الشهور: بتتطبق على طول لو الجمعية مشتركة (مش تجريبي)، وإلا بتستنى لحد ما الحساب يتفعل بالدفع
      const n=eff.months+eff.creditMonths;let applied=0,newUntil=null;
      if(n>0&&T.orgId&&T.paidPlan){newUntil=await applyMonths(T.orgId,n,code,by);applied=n}
      await led.set({codes:FieldValue.arrayUnion(code),months:FieldValue.increment(n),...(eff.exempt?{exemptBy:code}:{}),bookingId:T.bookingId,orgId:T.orgId,name:T.name,updatedAt:now},{merge:true});
      const appr={by,at:now,bookingId:T.bookingId,orgId:T.orgId,name:T.name,gov:T.gov,effect:{exempt:eff.exempt,months:eff.months,creditEgp:eff.creditEgp,creditMonths:eff.creditMonths},warn:eff.warn,quoteUpdated:quoteUpd,monthsApplied:applied,pendingMonths:n-applied,note:clip(b.note||'',300)};
      await ref.update({status:n-applied>0?'approved':'applied',appr,updatedAt:now});
      // تسجيل في الحسابات: الإعفاء وقت الموافقة، والشهور لما تتطبق فعلا
      if(eff.exempt){const paidS=+eff.creditEgp||0;
        await vGift('GIFT-'+code+'-setup',{giftType:'setup_waiver',value:(+T.setupPrice||cfg.setupPrice)-paidS,reason:vReason(code),code,bookingId:T.bookingId,orgId:T.orgId,assoc:T.name,by,
          note:'إعفاء من رسوم التأسيس'+(paidS?'. المدفوع من التأسيس ('+paidS+' ج.م) اتحول لـ '+(+eff.creditMonths||0)+' شهور اشتراك (مش هدية)':'')})}
      if(applied>0&&newUntil)await vGift('GIFT-'+code+'-months',{giftType:'free_months',months:eff.months,creditMonths:eff.creditMonths,value:(+eff.months||0)*(+T.monthly||cfg.monthly),
        from:addMon(newUntil,-applied),to:newUntil,reason:vReason(code),code,bookingId:T.bookingId,orgId:T.orgId,assoc:T.name,by,
        note:eff.months+' شهور مجانا'+(eff.creditMonths?' + '+eff.creditMonths+' شهور من المدفوع في التأسيس (مش هدية)':'')});
      // عرض السعر: لو الحجز معفى ومالوش عرض ساري، يتعمل عرض جديد (بيطلع بالإعفاء تلقائي)، وبعدين إيميل للجمعية بالتفاصيل
      let quoteUrl='',mailed=false;
      try{const w=T.bookingId?await db.doc('funding_waitlist/'+T.bookingId).get():null,wd=w&&w.exists?{id:w.id,...w.data()}:null;
        const o=T.orgId?(await db.doc('orgs/'+T.orgId).get()).data()||{}:{};
        if(wd&&eff.exempt&&!T.paidPlan){const r=await quoteFromBooking(wd,o);quoteUrl=(r&&r.url)||''}
        const to=(wd&&wd.contactEmail)||o.email||'';
        mailed=await vNotify({to,name:T.name,code,eff,n,applied,until:newUntil?newUntil.toISOString():'',quoteUrl,cfg});
        await ref.update({'appr.quoteUrl':quoteUrl,'appr.mailed':!!mailed})}catch(e){console.error('voucher notify',e)}
      await vLog(code,'approved',{by,target:T.name,exempt:eff.exempt,months:n,applied,mailed:!!mailed});
      return res.json({ok:true,eff,applied,pending:n-applied,until:newUntil?newUntil.toISOString():'',quoteUrl,mailed:!!mailed})}
    if(action==='applyMonths'){if(v.status!=='approved'||!v.appr||!(+v.appr.pendingMonths>0))return bad(res,409,'مفيش شهور مستنية التطبيق');
      let orgId=v.appr.orgId;if(!orgId){const o=await orgOfBooking(v.appr.bookingId?{id:v.appr.bookingId}:null);orgId=o&&o.id}
      const o=orgId?(await db.doc('orgs/'+orgId).get()).data():null;if(!o)return bad(res,409,'الجمعية لسه مالهاش حساب على المنصة');if(o.plan==='trial')return bad(res,409,'حساب الجمعية لسه تجريبي. الشهور بتتطبق بعد الاشتراك المدفوع');
      const n=+v.appr.pendingMonths,nu=await applyMonths(orgId,n,code,by);
      await ref.update({status:'applied','appr.orgId':orgId,'appr.monthsApplied':FieldValue.increment(n),'appr.pendingMonths':0,updatedAt:FieldValue.serverTimestamp()});
      const ef=v.appr.effect||{},fm=ef.months!=null?+ef.months:n,cm=ef.creditMonths!=null?+ef.creditMonths:0;
      await vGift('GIFT-'+code+'-months',{giftType:'free_months',months:fm,creditMonths:cm,value:fm*(+cfg.monthly||750),from:addMon(nu,-n),to:nu,reason:vReason(code),code,
        bookingId:v.appr.bookingId||'',orgId,assoc:v.appr.name||o.name||'',by,note:fm+' شهور مجانا'+(cm?' + '+cm+' شهور من المدفوع في التأسيس (مش هدية)':'')});
      await vLog(code,'months_applied',{by,months:n,orgId});return res.json({ok:true,until:nu.toISOString()})}
    return bad(res,400,'طلب غير معروف')}
  catch(e){console.error('fpvoucher',e);return bad(res,500,'حصلت مشكلة. جرب تاني')}
});
