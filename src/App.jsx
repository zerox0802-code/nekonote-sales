import { useState, useEffect, useMemo, useCallback, useRef, Fragment } from "react";
import { dbGet, dbSet } from "./firebase";

const DEFAULT_PASSWORD = "nekono2024";
const SK = {
  properties:"props", cases:"cases", cleaning:"clean", settings:"cfg",
  staff:"staff", monthcnt:"monthcnt", password:"password",
  jobs:"jobs", customers:"customers",
  stayProps:"stayProps", stayClean:"stayClean", stayMonthCnt:"stayMc", stayExtra:"stayExtra",
  payments:"payments", invoiceCfg:"invoiceCfg", invoices:"invoices", gcalCfg:"gcalCfg", dailyPlan:"dailyPlan",
};
// 🗓 Googleカレンダー自動連携設定
// GOOGLE_CLOUD_CONSOLEで発行したOAuthクライアントIDに置き換えてください（Web案件、認証済みJavaScript生成元にVercelの本番URLを登録）
const GCAL_CLIENT_ID = "1096285265185-t5v60dstpgu7jkd3825vvt84qj6hq34j.apps.googleusercontent.com";
const GCAL_SCOPE = "https://www.googleapis.com/auth/calendar.events";
const DEFAULT_GCAL_CFG = { enabled:false, calendarId:"34a7368e2c6ff33ae8f6727c71299a32fea4d1133b96ec98abd6a0d7d1294ddf@group.calendar.google.com" };
// 自動でGoogleカレンダーに反映する状況。ここに無い状況（キャンセル）は削除される
const GCAL_SYNC_STATUSES = ["見込み","見積済","打合せ","予定","確定","完了"];
const GCAL_STATUS_BADGE = { "見込み":"🟣", "見積済":"🟣", "打合せ":"🟡", "予定":"🟡", "確定":"🔴", "完了":"🔴" };
// カレンダー予定名の先頭に付く担当者の頭文字（""なら何も付けない。ここに無い担当者は名前の1文字目）
const GCAL_STAFF_PREFIX = { "公文":"く", "広田":"ひ", "ねこのて":"" };
const gcalNextDay=d=>{const dt=new Date(d+"T00:00:00");dt.setDate(dt.getDate()+1);return dt.toISOString().slice(0,10);};
const gcalAddHour=t=>{const [h,m]=t.split(":").map(Number);const dt=new Date(2000,0,1,h,m);dt.setHours(dt.getHours()+1);return `${String(dt.getHours()).padStart(2,"0")}:${String(dt.getMinutes()).padStart(2,"0")}`;};
let gcalAuthFailed=false; // 直近のカレンダー通信で「接続切れ・権限なし（401/403）」になったか
const gcalFetch=async(url,opt)=>{const r=await fetch(url,opt);if(r.status===401||r.status===403)gcalAuthFailed=true;return r;};
// 複数日の案件：workDates に全日、workDate には最後の日（売上はこの日の月）
const jobDates=j=>j.workDates?.length?j.workDates:j.workDate?[j.workDate]:[];
const expandJobs=list=>list.flatMap(j=>{const d=jobDates(j);return d.length>1?d.map((x,i)=>({...j,workDate:x,_n:`${i+1}/${d.length}`,_last:i===d.length-1})):[j];});
// カレンダーは1日1件。複数日のIDは "m:{日付:予定ID}" の形で gcalEventId に保存する
async function syncJobToGCal(job,token,calendarId){
  if(!token||!calendarId)return job.gcalEventId||null;
  const old=String(job.gcalEventId||""),multi=old.startsWith("m:"),dates=jobDates(job);
  if(dates.length<2&&!multi)return syncOne(job,token,calendarId);
  const map=multi?JSON.parse(old.slice(2)):{};
  if(old&&!multi)map[dates[0]]=old;
  const next={};let failed=false;
  for(const [d,id] of Object.entries(map)){
    if(dates.includes(d))continue;
    await syncOne({...job,status:"キャンセル",gcalEventId:id},token,calendarId);
    if(gcalAuthFailed){failed=true;next[d]=id;}
  }
  for(let i=0;i<dates.length;i++){
    const d=dates[i];
    const id=await syncOne({...job,workDate:d,gcalEventId:map[d],content:`${job.content||job.client}${dates.length>1?` ${i+1}/${dates.length}`:""}`},token,calendarId);
    failed=failed||gcalAuthFailed;
    if(id)next[d]=id;
  }
  gcalAuthFailed=failed;
  return Object.keys(next).length?"m:"+JSON.stringify(next):null;
}
async function syncOne(job, token, calendarId){
  gcalAuthFailed=false;
  if(!token||!calendarId)return job.gcalEventId||null;
  const base=`https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(calendarId)}/events`;
  const headers={Authorization:`Bearer ${token}`,"Content-Type":"application/json"};
  const shouldSync=GCAL_SYNC_STATUSES.includes(job.status)&&job.workDate;
  if(!shouldSync){
    if(job.gcalEventId){try{await gcalFetch(`${base}/${job.gcalEventId}`,{method:"DELETE",headers});}catch{}}
    return null;
  }
  const prefix=job.staff?(GCAL_STAFF_PREFIX[job.staff]??job.staff[0]):"";
  const badge=GCAL_STATUS_BADGE[job.status]||"";
  const body={
    summary:job.jobType==="stay"?`⚪️${prefix}${job.content||job.client||"宿泊清掃"}`:`${prefix}${badge}${job.content||job.client||"案件"}`,
    description:[
      `【依頼者】${job.client||""}`,
      `【状況】${job.status}`,
      job.amount?`【金額】${yen(job.amount)}`:"【金額】未定",
      job.address?`【住所】${job.address}`:"",
      job.phone?`【電話番号】${job.phone}`:"",
      job.memo?`【メモ】${job.memo}`:"",
    ].filter(Boolean).join("\n"),
    location:job.address||undefined,
  };
  if(job.startTime){
    body.start={dateTime:`${job.workDate}T${job.startTime}:00+09:00`,timeZone:"Asia/Tokyo"};
    body.end={dateTime:`${job.workDate}T${job.endTime||gcalAddHour(job.startTime)}:00+09:00`,timeZone:"Asia/Tokyo"};
  }else{
    body.start={date:job.workDate};
    body.end={date:gcalNextDay(job.workDate)};
  }
  try{
    if(job.gcalEventId){
      const res=await gcalFetch(`${base}/${job.gcalEventId}`,{method:"PATCH",headers,body:JSON.stringify(body)});
      if(res.ok){const data=await res.json();return data.id||job.gcalEventId;}
      if(res.status===404){
        const res2=await gcalFetch(base,{method:"POST",headers,body:JSON.stringify(body)});
        const data2=await res2.json();return data2.id||null;
      }
      return job.gcalEventId;
    }
    const res=await gcalFetch(base,{method:"POST",headers,body:JSON.stringify(body)});
    const data=await res.json();
    return data.id||null;
  }catch(e){
    return job.gcalEventId||null;
  }
}
const DEFAULT_STAFF = [{name:"公文",taxTarget:true},{name:"広田",taxTarget:true},{name:"ねこのて",taxTarget:true}];
const DEFAULT_PROPS = [
  {id:1, name:"アメックス長尾ヒルズ", fee:30000, cnt:9},
  {id:2, name:"ティエドール柚須", fee:8000, cnt:4},
  {id:3, name:"グランリヴィエラ", fee:5000, cnt:4},
  {id:4, name:"ラヴィータ美松", fee:10000, cnt:5},
  {id:5, name:"フローレス長尾", fee:10000, cnt:5},
  {id:6, name:"塔原サンハイツ", fee:6600, cnt:1},
  {id:7, name:"ビオニール1", fee:8000, cnt:2},
  {id:8, name:"ホークヒルズ那珂川", fee:2500, cnt:1},
  {id:9, name:"サニーガーデン那珂川", fee:5000, cnt:2},
  {id:10, name:"アプリーレ1", fee:2500, cnt:1},
  {id:11, name:"サニータウン次郎丸", fee:2500, cnt:1},
  {id:12, name:"ホークヒルズ古賀", fee:8000, cnt:4},
  {id:13, name:"ホーユーコンフォルト大濠公", fee:12000, cnt:4},
  {id:14, name:"グレースコート", fee:12000, cnt:2},
  {id:15, name:"第5サンシャイン", fee:25300, cnt:5},
  {id:16, name:"グランドシャルマン", fee:17280, cnt:4},
  {id:17, name:"レクサスガーデン", fee:17600, cnt:4},
  {id:18, name:"サニーガーデン安井野", fee:8800, cnt:5},
  {id:19, name:"アクセス", fee:14000, cnt:2},
  {id:20, name:"鞍山コーポ", fee:4000, cnt:2},
];
const DEFAULT_STAY_PROPS = [];
const DEFAULT_CFG = { fixedCost:125000, taxRate:3, consumptionTax:10 };
const DEFAULT_INVOICE_CFG = {
  companyName:"", companyRep:"", companyPostal:"", companyAddress:"", companyPhone:"", companyEmail:"", registNo:"",
  bankName:"", bankBranch:"", accountType:"普通", accountNo:"", accountHolder:"",
};
const STATUS_LIST = ["見込み","見積済","打合せ","予定","確定","完了","キャンセル"];
const STATUS_COLOR = {
  "打合せ":{bg:"#fef08a",color:"#713f12",border:"#eab308"},
  "予定":  {bg:"#fefce8",color:"#854d0e",border:"#fde047"},
  "見積済":{bg:"#fef9c3",color:"#854d0e",border:"#fde047"},
  "確定": {bg:"#dbeafe",color:"#1e40af",border:"#93c5fd"},
  "完了": {bg:"#dcfce7",color:"#166534",border:"#86efac"},
  "キャンセル":{bg:"#f3f4f6",color:"#6b7280",border:"#d1d5db"},
  "見込み":{bg:"#f3e8ff",color:"#7c3aed",border:"#c4b5fd"},
};
const WEEKDAYS=["日","月","火","水","木","金","土"];
// 📅 案件リストの日付の色分け（アプリを開いた日＝今日を基準）。日本時間の端末の日付で判定する
const ymdLocal=d=>`${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,"0")}-${String(d.getDate()).padStart(2,"0")}`;
const localToday=()=>ymdLocal(new Date());
const fmtShortDate=d=>{if(!d)return "";const [y,m,day]=d.split("-").map(Number);return `${m}/${day}(${WEEKDAYS[new Date(y,m-1,day).getDay()]})`;};
const dayStyle=d=>{
  if(!d)return {kind:"none",bg:"#fff",bar:"#e5e7eb",dateColor:"#999",headBg:"#f3f4f6",headColor:"#6b7280",label:"日程未定"};
  const t=localToday();
  const tm=new Date();tm.setDate(tm.getDate()+1);
  if(d===t)return {kind:"today",bg:"#ffedd5",bar:"#f97316",dateColor:"#c2410c",headBg:"#f97316",headColor:"#fff",label:"今日"};
  if(d===ymdLocal(tm))return {kind:"tomorrow",bg:"#eff6ff",bar:"#3b82f6",dateColor:"#1d4ed8",headBg:"#3b82f6",headColor:"#fff",label:"明日"};
  if(d<t)return {kind:"past",bg:"#f5f5f5",bar:"#d1d5db",dateColor:"#9ca3af",headBg:"#e5e7eb",headColor:"#6b7280",label:""};
  return {kind:"future",bg:"#fff",bar:"#86efac",dateColor:"#047857",headBg:"#dcfce7",headColor:"#166534",label:""};
};
const toStaffObj=s=>typeof s==="string"?{name:s,taxTarget:true}:s;
const stNames=list=>list.map(s=>toStaffObj(s).name);
// 作業員を選ぶ画面（プルダウン）の並び順：ねこのて → 公文 → 広田 → その他（集計の列の順番には影響しない）
const STAFF_SELECT_ORDER=["ねこのて","公文","広田"];
const stSelectNames=list=>{const n=stNames(list);return [...STAFF_SELECT_ORDER.filter(x=>n.includes(x)),...n.filter(x=>!STAFF_SELECT_ORDER.includes(x))];};
const isTaxTarget=s=>toStaffObj(s).taxTarget!==false;
const yen=n=>"¥"+Math.round(Number(n)||0).toLocaleString();
const toDay=()=>new Date().toISOString().slice(0,10);
const fmtDateJp=d=>{if(!d)return "";const [y,m,day]=d.split("-");return `${y}年${Number(m)}月${Number(day)}日`;};
const INV_GREEN="#2fa84f";
const toMonth=()=>new Date().toISOString().slice(0,7);
const nextMo=ym=>{const [y,m]=ym.split("-").map(Number);return m===12?`${y+1}-01`:`${y}-${String(m+1).padStart(2,"0")}`;};
const mcKey=(month,pid)=>`${month}-cnt-${pid}`;
const cdKey=(month,pid,st)=>`${month}-${pid}-${st}`;
const exKey=(month,pid)=>`${month}-extra-${pid}`;
// 通信の失敗を画面に出し、読み込みに失敗した間は保存しない（空のデータで上書きしないため）
let readFailed=false;
const netBanner=msg=>{
  let el=document.getElementById("net-banner");
  if(!el){
    el=document.createElement("div");el.id="net-banner";
    el.style.cssText="position:fixed;top:0;left:0;right:0;z-index:5000;background:#b91c1c;color:#fff;font-size:12px;font-weight:700;text-align:center;padding:calc(env(safe-area-inset-top,0px) + 8px) 10px 8px";
    document.body.appendChild(el);
  }
  el.textContent=msg+"　［タップで再読み込み］";
  el.onclick=()=>window.location.reload();
};
const withTimeout=(pr,ms=10000)=>Promise.race([pr,new Promise((_,rej)=>setTimeout(()=>rej(new Error("timeout")),ms))]);
const CACHE="nk_c_";
const putCache=(k,v)=>{if(k==="password")return;try{v==null?localStorage.removeItem(CACHE+k):localStorage.setItem(CACHE+k,JSON.stringify(v));}catch{}};
const getCache=k=>{try{return JSON.parse(localStorage.getItem(CACHE+k));}catch{return null;}};
const stGet=async k=>{
  try{
    if(!navigator.onLine)throw new Error("offline");
    const v=await withTimeout(dbGet(k))||null;putCache(k,v);return v;
  }catch{
    readFailed=true;
    netBanner("⚠ 通信できません。前回の控えを表示中（保存されません）");
    return getCache(k);
  }
};
const stSet=async(k,v)=>{
  if(readFailed){netBanner("⚠ 保存していません。電波のある所で再読み込みしてください");return;}
  try{
    if(!navigator.onLine)throw new Error("offline");
    await withTimeout(dbSet(k,v));putCache(k,v);
  }catch{netBanner("⚠ 保存を確認できません。再読み込みして内容を確認してください");}
};
// 圏外でもアプリが開けるようにする（public/sw.js が必要）
if(typeof navigator!=="undefined"&&"serviceWorker" in navigator)navigator.serviceWorker.register("/sw.js").catch(()=>{});

// 日常清掃の回数。2027年1月分から、ねこのては「月回数−他の担当の回数」を自動で入れる（手入力した物件はその値）
function dailyCnt(data,month,pid,st,mc,names){
  const k=cdKey(month,pid,st);
  if(month<"2027-01"||st!=="ねこのて"||data?.[k+"-manual"])return Number(data?.[k]||0);
  return Math.max(0,mc-names.filter(n=>n!==st).reduce((a,n)=>a+Number(data?.[cdKey(month,pid,n)]||0),0));
}

// その月に出す物件か。回数が入っている月は必ず出す（過去の記録は消さない）
function propActive(p,month,data,names){
  if(names.some(n=>Number(data?.[cdKey(month,p.id,n)]||0)>0))return true;
  if(p.cycle==="off")return false;
  if(p.cycle==="3"&&p.base){const [y,m]=month.split("-").map(Number),[by,bm]=p.base.split("-").map(Number);return ((y-by)*12+m-bm)%3===0;}
  return true;
}

function calcStaffSales(fee,monthCnt,staffCounts,names){
  if(!monthCnt)return names.map(()=>0);
  const totalCnt=names.reduce((s,st)=>s+(staffCounts[st]||0),0);
  if(!totalCnt)return names.map(()=>0);
  let sales=names.map(st=>Math.floor(fee*(staffCounts[st]||0)/monthCnt));
  const distributed=Math.round(fee*totalCnt/monthCnt);
  const diff=distributed-sales.reduce((a,b)=>a+b,0);
  for(let i=names.length-1;i>=0;i--){if((staffCounts[names[i]]||0)>0){sales[i]+=diff;break;}}
  return sales;
}

function calcStayStaffSales(unitPrice,staffCounts,names){
  return names.map(st=>(unitPrice||0)*(staffCounts[st]||0));
}

function NumInput({value,onCommit,style,min=0}){
  const [local,setLocal]=useState(String(value??""));
  useEffect(()=>setLocal(String(value??"")), [value]);
  return <input type="text" inputMode="numeric" value={local}
    onChange={e=>{if(e.target.value===""||/^-?\d*$/.test(e.target.value))setLocal(e.target.value);}}
    onBlur={()=>{const n=Math.max(min,Number(local)||0);setLocal(String(n));if(onCommit)onCommit(n);}}
    onKeyDown={e=>e.key==="Enter"&&e.target.blur()}
    onFocus={e=>e.target.select()} style={style}/>;
}

// 🎨 ログイン画面の見た目（開くたびにランダムで切り替わる。直前と同じ組み合わせは出ない）
const LOGIN_THEMES = [
  {icon:"🐾",fx:"🐾",dir:"up",anim:"iconBounce",animDur:2.2,msg:"今日も一日、おつかれさまです",bg:"radial-gradient(ellipse at 50% 40%,#3a0808,#1a0505)",card:"rgba(28,8,8,0.95)",border:"#551111",btn:"linear-gradient(135deg,#a00,#e03)",sub:"#884444",input:"rgba(80,20,20,0.5)"},
  {icon:"🌙",fx:"✨",dir:"up",anim:"iconPulse",animDur:3,msg:"夜の作業もおつかれさまです",bg:"radial-gradient(ellipse at 50% 40%,#12295c,#050a1a)",card:"rgba(8,14,30,0.95)",border:"#1f3a6e",btn:"linear-gradient(135deg,#1e3a8a,#3b82f6)",sub:"#6b86b8",input:"rgba(20,40,90,0.5)"},
  {icon:"🌿",fx:"🍃",dir:"down",anim:"iconSway",animDur:3.2,msg:"ていねいな仕事が信頼になる",bg:"radial-gradient(ellipse at 50% 40%,#0f3a22,#04100a)",card:"rgba(6,24,14,0.95)",border:"#1d5a35",btn:"linear-gradient(135deg,#166534,#22c55e)",sub:"#6fa585",input:"rgba(20,80,45,0.5)"},
  {icon:"🌇",fx:"✨",dir:"up",anim:"iconPulse",animDur:3,msg:"今日もいい現場でありますように",bg:"radial-gradient(ellipse at 50% 40%,#5a2410,#1a0a05)",card:"rgba(30,14,6,0.95)",border:"#7a3a14",btn:"linear-gradient(135deg,#c2410c,#f59e0b)",sub:"#b98a5a",input:"rgba(100,50,20,0.5)"},
  {icon:"🐈‍⬛",fx:"✨",dir:"up",anim:"iconSway",animDur:3.2,msg:"ねこの手も借りたい日もある",bg:"radial-gradient(ellipse at 50% 40%,#3a1650,#12061c)",card:"rgba(22,8,32,0.95)",border:"#5b2a80",btn:"linear-gradient(135deg,#6b21a8,#c026d3)",sub:"#a07fbf",input:"rgba(70,25,100,0.5)"},
  {icon:"🐟",fx:"🫧",dir:"up",anim:"iconSwim",animDur:3.5,msg:"ピカピカに仕上げよう",bg:"radial-gradient(ellipse at 50% 40%,#0c3d44,#041418)",card:"rgba(6,24,28,0.95)",border:"#16666f",btn:"linear-gradient(135deg,#0e7490,#22d3ee)",sub:"#6fb0b8",input:"rgba(15,80,90,0.5)"},
  {icon:"🌸",fx:"🌸",dir:"down",anim:"iconSway",animDur:3.2,msg:"笑顔でいってらっしゃい",bg:"radial-gradient(ellipse at 50% 40%,#4a1230,#1a0510)",card:"rgba(30,8,20,0.95)",border:"#7a2250",btn:"linear-gradient(135deg,#be185d,#f472b6)",sub:"#c08aa5",input:"rgba(100,25,65,0.5)"},
  {icon:"☀️",fx:"✨",dir:"up",anim:"iconSpin",animDur:14,msg:"安全第一、今日もがんばろう",bg:"radial-gradient(ellipse at 50% 40%,#4a3a08,#1a1403)",card:"rgba(28,22,4,0.95)",border:"#7a6210",btn:"linear-gradient(135deg,#a16207,#eab308)",sub:"#b9a55a",input:"rgba(100,80,15,0.5)"},
];
const pickLoginThemeIdx=()=>{
  let last=-1;
  try{const v=localStorage.getItem("loginThemeIdx");if(v!==null)last=Number(v);}catch{}
  let i=0;
  if(LOGIN_THEMES.length>1){do{i=Math.floor(Math.random()*LOGIN_THEMES.length);}while(i===last);}
  try{localStorage.setItem("loginThemeIdx",String(i));}catch{}
  return i;
};

// 端末に残すのはパスワードそのものではなくハッシュ。パスワードを変えると一致しなくなり再入力になる
const AUTH_KEY="nekonote_auth";
const authHash=async v=>Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(v)))).map(b=>b.toString(16).padStart(2,"0")).join("");
const readAuth=()=>{try{return localStorage.getItem(AUTH_KEY);}catch{return null;}};
const rememberAuth=async v=>{try{localStorage.setItem(AUTH_KEY,await authHash(v));}catch{}};
const forgetAuth=()=>{try{localStorage.removeItem(AUTH_KEY);}catch{}};

function Login({onLogin,password}){
  const [pw,setPw]=useState("");const [err,setErr]=useState(false);const [shake,setShake]=useState(false);
  const [theme]=useState(()=>LOGIN_THEMES[pickLoginThemeIdx()]);
  const [parts]=useState(()=>Array.from({length:14},()=>({x:Math.random()*96,sz:14+Math.random()*16,dur:8+Math.random()*8,delay:-Math.random()*12})));
  const go=()=>{if(pw===password)onLogin();else{setErr(true);setShake(true);setTimeout(()=>setShake(false),500);}};
  return <div style={{...S.loginBg,background:theme.bg,position:"relative",overflow:"hidden"}}><style>{css}</style>
    {parts.map((q,i)=><span key={i} className="login-fx" style={{position:"absolute",left:q.x+"%",[theme.dir==="up"?"bottom":"top"]:-40,fontSize:q.sz,pointerEvents:"none",opacity:0,animation:`${theme.dir==="up"?"fxUp":"fxDown"} ${q.dur}s linear ${q.delay}s infinite`}}>{theme.fx}</span>)}
    <div style={{...S.loginCard,background:theme.card,border:`1px solid ${theme.border}`,position:"relative",zIndex:1,animation:shake?"shake .4s":"rise .5s ease"}}>
      <div className="login-icon" style={{...S.loginIcon,display:"inline-block",animation:`${theme.anim} ${theme.animDur}s ease-in-out infinite`}}>{theme.icon}</div>
      <div style={S.loginTitle}>便利屋 ねこのて</div>
      <div style={{...S.loginSub,color:theme.sub}}>売上管理システム</div>
      <div style={{fontSize:12,color:theme.sub,marginTop:-2,marginBottom:6,textAlign:"center"}}>{theme.msg}</div>
      <input style={{...S.loginInput,background:theme.input,borderColor:err?"#ff6b6b":theme.border}} type="password"
        placeholder="パスワードを入力" value={pw}
        onChange={e=>{setPw(e.target.value);setErr(false);}}
        onKeyDown={e=>e.key==="Enter"&&go()} autoFocus/>
      {err&&<p style={{color:"#ff6b6b",fontSize:12,marginTop:-4}}>パスワードが違います</p>}
      <button style={{...S.loginBtn,background:theme.btn}} onClick={go}>ログイン</button>
    </div>
  </div>;
}

export default function App(){
  const [authed,setAuthed]=useState(false);
  const [tab,setTab]=useState("jobs");
  const [month,setMonth]=useState(toMonth());
  const [props,setProps]=useState(DEFAULT_PROPS);
  const [staffList,setStaffList]=useState(DEFAULT_STAFF);
  const [cleanData,setCleanData]=useState({});
  const [monthCntData,setMonthCntData]=useState({});
  const [stayProps,setStayProps]=useState(DEFAULT_STAY_PROPS);
  const [stayClean,setStayClean]=useState({});
  const [stayMonthCnt,setStayMonthCnt]=useState({});
  const [stayExtra,setStayExtra]=useState({});
  const [cases,setCases]=useState([]);
  const [jobs,setJobs]=useState([]);
  const [customers,setCustomers]=useState([]);
  const [cfg,setCfg]=useState(DEFAULT_CFG);
  const [invoiceCfg,setInvoiceCfg]=useState(DEFAULT_INVOICE_CFG);
  const [invoices,setInvoices]=useState([]);
  const [payments,setPayments]=useState([]);
  const [password,setPassword]=useState(DEFAULT_PASSWORD);
  const [gcalCfg,setGcalCfg]=useState(DEFAULT_GCAL_CFG);
  const [gcalToken,setGcalToken]=useState(null);
  const [toast,setToast]=useState("");
  const [loading,setLoading]=useState(true);
  const [newCount,setNewCount]=useState(0);
  const showToast=msg=>{setToast(msg);setTimeout(()=>setToast(""),2500);};

  const [checking,setChecking]=useState(()=>!!readAuth());
  useEffect(()=>{(async()=>{
    try{
      const pw=await stGet(SK.password);if(pw)setPassword(pw);
      const saved=readAuth();
      // 通信できない時は、ログイン済みの端末なら閲覧できる
      if(saved&&(readFailed||saved===await authHash(pw||DEFAULT_PASSWORD)))setAuthed(true);
    }finally{setChecking(false);}
  })();}, []);
  useEffect(()=>{
    if(document.getElementById("gcal-gsi-script"))return;
    const s=document.createElement("script");
    s.src="https://accounts.google.com/gsi/client";
    s.async=true;s.id="gcal-gsi-script";
    document.body.appendChild(s);
  },[]);
  const connectGoogleCalendar=()=>{
    if(!window.google?.accounts?.oauth2){showToast("⚠ 読み込み中です。数秒待って再度お試しください");return;}
    const client=window.google.accounts.oauth2.initTokenClient({
      client_id:GCAL_CLIENT_ID,
      scope:GCAL_SCOPE,
      callback:resp=>{
        if(resp?.access_token){setGcalToken(resp.access_token);showToast("✅ Googleカレンダーに接続しました（このタブを閉じるまで有効）");}
        else{showToast("⚠ 接続に失敗しました");}
      },
    });
    client.requestAccessToken();
  };
  const disconnectGoogleCalendar=()=>{setGcalToken(null);showToast("Googleカレンダー連携を解除しました");};
  useEffect(()=>{
    if(!authed)return;
    (async()=>{
      const [p,cl,ca,c,sf,mc,j,cu,sp,sc,smc,se,ic,iv,gc]=await Promise.all([
        stGet(SK.properties),stGet(SK.cleaning),stGet(SK.cases),stGet(SK.settings),
        stGet(SK.staff),stGet(SK.monthcnt),stGet(SK.jobs),stGet(SK.customers),
        stGet(SK.stayProps),stGet(SK.stayClean),stGet(SK.stayMonthCnt),stGet(SK.stayExtra),
        stGet(SK.invoiceCfg),stGet(SK.invoices),stGet(SK.gcalCfg),
      ]);
      if(p)setProps(p); if(cl)setCleanData(cl); if(ca)setCases(ca); if(c)setCfg(c);
      if(sf)setStaffList(sf.map(toStaffObj)); if(mc)setMonthCntData(mc);
      if(j){setJobs(j.map(x=>x.jobType==="stay"?{...x,client:(sp||[]).find(p=>p.id===Number(x.stayPropId))?.name||x.client}:x));setNewCount((j||[]).filter(x=>x.isNew&&x.status!=="完了"&&x.status!=="キャンセル").length);}
      if(cu)setCustomers(cu);
      if(sp)setStayProps(sp); if(sc)setStayClean(sc); if(smc)setStayMonthCnt(smc); if(se)setStayExtra(se);
      if(ic)setInvoiceCfg(ic);
      if(iv)setInvoices(iv);
      const pm=await stGet(SK.payments);if(pm)setPayments(pm);
      const dp=await stGet(SK.dailyPlan);if(dp)setDailyPlan({rules:dp.rules||{},ov:dp.ov||{},extra:dp.extra||[],off:dp.off||[]});
      if(gc)setGcalCfg({...DEFAULT_GCAL_CFG,...gc});
      setLoading(false);
    })();
  },[authed]);

  const saveProps=async v=>{setProps(v);await stSet(SK.properties,v);};
  const saveClean=async v=>{setCleanData(v);await stSet(SK.cleaning,v);};
  const saveMonthCnt=async v=>{setMonthCntData(v);await stSet(SK.monthcnt,v);};
  const saveStayProps=async v=>{setStayProps(v);await stSet(SK.stayProps,v);};
  const saveStayClean=async v=>{setStayClean(v);await stSet(SK.stayClean,v);};
  const saveStayMonthCnt=async v=>{setStayMonthCnt(v);await stSet(SK.stayMonthCnt,v);};
  const saveStayExtra=async v=>{setStayExtra(v);await stSet(SK.stayExtra,v);};
  const saveCases=async v=>{setCases(v);await stSet(SK.cases,v);};
  const saveJobs=async v=>{setJobs(v);await stSet(SK.jobs,v);};
  const saveCustomers=async v=>{setCustomers(v);await stSet(SK.customers,v);};
  const saveCfg=async v=>{setCfg(v);await stSet(SK.settings,v);};
  const saveInvoiceCfg=async v=>{setInvoiceCfg(v);await stSet(SK.invoiceCfg,v);};
  const savePayments=async v=>{setPayments(v);await stSet(SK.payments,v);};
  const saveInvoices=async v=>{setInvoices(v);await stSet(SK.invoices,v);};
  const [dailyPlan,setDailyPlan]=useState({rules:{},ov:{},extra:[],off:[]});
  const saveDailyPlan=async v=>{setDailyPlan(v);await stSet(SK.dailyPlan,v);};
  const saveStaff=async v=>{setStaffList(v);await stSet(SK.staff,v);};
  const savePassword=async v=>{setPassword(v);await stSet(SK.password,v);await rememberAuth(v);};
  const saveGcalCfg=async v=>{setGcalCfg(v);await stSet(SK.gcalCfg,v);};

  const carryOver=async()=>{
    const nm=nextMo(month);
    const newClean={...cleanData};const newMc={...monthCntData};
    props.forEach(p=>{
      const curCnt=monthCntData[mcKey(month,p.id)]??p.cnt;
      if(!(mcKey(nm,p.id) in newMc))newMc[mcKey(nm,p.id)]=curCnt;
      stNames(staffList).forEach(s=>{const k=cdKey(nm,p.id,s);if(!(k in newClean))newClean[k]=0;});
    });
    const newSC={...stayClean};const newSMC={...stayMonthCnt};
    stayProps.forEach(p=>{
      stNames(staffList).forEach(s=>{const k=cdKey(nm,p.id,s);if(!(k in newSC))newSC[k]=0;});
    });
    await saveClean(newClean);await saveMonthCnt(newMc);
    await saveStayClean(newSC);await saveStayMonthCnt(newSMC);
    setMonth(nm);showToast(`✅ ${nm} にコピーしました`);
  };

  // 完了した通常案件を売上に追加する（一覧の✅と入力画面の保存で共通）
  const addCompletedCase=async(job)=>{
    const nc={id:Date.now(),jobId:job.id,date:job.workDate||toDay(),name:`${job.client} ${job.content}`,staff:job.staff,payment:job.payment||"振込",amount:Number(job.amount),customerId:job.customerId||""};
    // 同じ案件の売上が既にあれば置き換える（重複防止）。jobId導入前の古い行も、同名・同日なら置き換える
    const restCases=(cases||[]).filter(c=>c.jobId!==job.id&&!(c.jobId===undefined&&c.name===nc.name&&c.date===nc.date));
    await saveCases([nc,...restCases]);
  };

  // 成功時は更新後の案件一覧を返し、拒否（金額未入力・物件未選択など）の場合は null を返す
  const completeJob=async(job)=>{
    // 🏨 宿泊清掃（民泊・マンスリー）案件：完了時に宿泊タブの回数へ自動反映
    if(job.jobType==="stay"){
      if(!job.stayPropId){showToast("⚠ 物件を選択してください");return null;}
      const wd=job.workDate||toDay();
      const mo=wd.slice(0,7);
      const key=cdKey(mo,job.stayPropId,job.staff);
      const base={...stayClean};
      const oldKey=job.stayCountKey;
      if(oldKey&&Number(base[oldKey]||0)>0)base[oldKey]=Number(base[oldKey])-1; // 以前の完了分は先に取り消す（二重カウント防止）
      base[key]=Number(base[key]||0)+1;
      await saveStayClean(base);
      const updated=(jobs||[]).map(j=>j.id===job.id?{...j,status:"完了",isNew:false,completedAt:toDay(),stayCountKey:key}:j);
      await saveJobs(updated);
      setNewCount(n=>Math.max(0,n-1));
      showToast(`✅ 完了！宿泊タブ（${mo}）の回数に反映しました`);
      return updated;
    }
    if(!job.amount){showToast("⚠ 金額を入力してから完了にしてください");return null;}
    const updated=(jobs||[]).map(j=>j.id===job.id?{...j,status:"完了",isNew:false,completedAt:toDay()}:j);
    await saveJobs(updated);
    await addCompletedCase(job);
    setNewCount(n=>Math.max(0,n-1));
    showToast("✅ 完了！売上に反映しました");
    return updated;
  };

  const addStayCount=async job=>{
    const k=cdKey((job.workDate||toDay()).slice(0,7),job.stayPropId,job.staff);
    await saveStayClean({...stayClean,[k]:Number(stayClean[k]||0)+1});
    return k;
  };
  // 完了を取り消したとき：売上（通常案件）または宿泊タブの回数（宿泊清掃）を元に戻す
  const revertCompletion=async(job)=>{
    if(job.jobType==="stay"){
      const k=job.stayCountKey||cdKey((job.workDate||job.completedAt||toDay()).slice(0,7),job.stayPropId,job.staff);
      if(Number(stayClean[k]||0)>0)await saveStayClean({...stayClean,[k]:Number(stayClean[k])-1});
    }else{
      await saveCases((cases||[]).filter(c=>c.jobId!==job.id&&!(c.jobId===undefined&&c.name===`${job.client} ${job.content}`&&c.date===(job.workDate||job.completedAt))));
    }
  };
  // 完了のまま内容（担当・金額・日付など）を直したとき：売上の行も同じ内容に更新する
  const syncCompletedCase=async(job)=>{
    await saveCases((cases||[]).map(c=>c.jobId===job.id?{...c,date:job.workDate||c.date,name:`${job.client} ${job.content}`,staff:job.staff,payment:job.payment||"振込",amount:Number(job.amount)||c.amount,customerId:job.customerId||""}:c));
  };

  const clearNew=()=>{
    const updated=(jobs||[]).map(j=>({...j,isNew:false}));
    saveJobs(updated);setNewCount(0);
  };

  const monthProps=props.filter(p=>propActive(p,month,cleanData,stNames(staffList)));

  if(!authed&&checking)return <div style={{padding:40,textAlign:"center",color:"#999"}}>読み込み中…</div>;
  if(!authed)return <Login onLogin={()=>{rememberAuth(password);setAuthed(true);}} password={password}/>;

  const tabs=[
    ["jobs","🗂案件"+(newCount>0?"🆕":"")],
    ["future","📅来月〜"],
    ["cleaning","🏠清掃"],
    ["stay","🏨宿泊"],
    ["proplist","🏘一覧"],
    ["cases","📋売上"],
    ["pay","💳入金"],
    ["estimate","💴見積"],
    ["customers","👥顧客"],
    ["closing","📊締め"],
    ["invoice","🧾請求書"],
    ["cfg","⚙設定"],
  ];
  // 🗂 タブを4グループに整理（上段＝グループ、下段＝そのグループのタブ）
  const TAB_GROUPS=[
    ["🗂案件",["jobs","future","estimate"]],
    ["🧹清掃",["cleaning","stay","proplist"]],
    ["💰お金",["cases","pay","closing","invoice"]],
    ["📇管理",["customers","cfg"]],
  ];
  const curGroup=TAB_GROUPS.find(([,ks])=>ks.includes(tab))||TAB_GROUPS[0];
  const goTab=k=>{setTab(k);if(k==="jobs")clearNew();};

  return <div style={S.app}><style>{css}</style>
    {toast&&<div style={S.toast}>{toast}</div>}
    <div style={S.header}>
      <span style={{fontSize:22}}>🐾</span>
      <div style={{flex:1,marginLeft:10}}>
        <div style={S.hTitle}>便利屋 ねこのて</div>
        <div style={S.hSub}>売上管理システム</div>
      </div>
      <div style={{textAlign:"right",marginRight:10}}>
        <div style={{fontSize:10,color:"rgba(255,255,255,0.5)",marginBottom:2}}>対象月</div>
        <input type="month" value={month} onChange={e=>setMonth(e.target.value)}
          style={{background:"rgba(255,255,255,0.15)",border:"none",color:"#fff",fontSize:13,fontWeight:700,borderRadius:6,padding:"3px 8px",outline:"none",width:"auto"}}/>
      </div>
      <button style={S.logoutBtn} onClick={()=>{forgetAuth();setAuthed(false);}}>ログアウト</button>
    </div>
    <div style={S.tabs}>
      {curGroup[1].map(k=>{
        const v=tabs.find(t=>t[0]===k)[1];
        return <button key={k} style={{...S.tab,flex:1,...(tab===k?S.tabOn:{})}} onClick={()=>goTab(k)}>{v}</button>;
      })}
    </div>
    <nav className="no-print" style={S.nav}>
      {TAB_GROUPS.map(([label,keys])=>{
        const on=curGroup[0]===label;
        const [icon,...name]=Array.from(label);
        return <button key={label} onClick={()=>goTab(keys[0])} style={{...S.navBtn,color:on?"#c0392b":"#999",fontWeight:on?700:500,borderTop:on?"3px solid #c0392b":"3px solid transparent"}}>
          <span style={{fontSize:20}}>{icon}</span><span>{name.join("")}{keys.includes("jobs")&&newCount>0?"🆕":""}</span>
        </button>;
      })}
    </nav>
    <div style={S.body}>
      {loading?<div style={S.empty}>読み込み中…</div>:<>
        {tab==="cleaning"&&<CleaningTab month={month} props={monthProps} staffList={staffList} cleanData={cleanData} saveClean={saveClean} monthCntData={monthCntData} saveMonthCnt={saveMonthCnt} carryOver={carryOver}/>}
        {tab==="stay"&&<StayTab jobs={jobs} month={month} stayProps={stayProps} staffList={staffList} stayClean={stayClean} saveStayClean={saveStayClean} stayExtra={stayExtra} saveStayExtra={saveStayExtra}/>}
        {tab==="proplist"&&<PropertyListTab props={props} stayProps={stayProps}/>}
        {tab==="cases"&&<CasesTab month={month} cases={cases} staffList={staffList} saveCases={saveCases} showToast={showToast} customers={customers} dailyProps={monthProps} stayProps={stayProps} stayClean={stayClean} stayExtra={stayExtra} cleanData={cleanData} monthCntData={monthCntData}/>}
        {tab==="pay"&&<PayTab cleanData={cleanData} cases={cases} customers={customers} dailyProps={props} stayProps={stayProps} stayClean={stayClean} stayExtra={stayExtra} staffList={staffList} payments={payments} savePayments={savePayments} showToast={showToast}/>}
        {tab==="jobs"&&<JobsTab daily={{plan:dailyPlan,save:saveDailyPlan,props,staff:stNames(staffList),isActive:(x,mo)=>propActive(x,mo,cleanData,stNames(staffList)),count:(x,mo)=>Number(monthCntData[mcKey(mo,x.id)]??x.cnt)||0}} addStayCount={addStayCount} jobs={jobs} saveJobs={saveJobs} customers={customers} saveCustomers={saveCustomers} staffList={staffList} completeJob={completeJob} addCompletedCase={addCompletedCase} revertCompletion={revertCompletion} syncCompletedCase={syncCompletedCase} showToast={showToast} stayProps={stayProps} gcalCfg={gcalCfg} gcalToken={gcalToken} connectGoogleCalendar={connectGoogleCalendar} onGcalAuthError={()=>setGcalToken(null)}/>}
        {tab==="future"&&<FutureTab jobs={jobs} saveJobs={saveJobs} staffList={staffList} setTab={setTab} showToast={showToast}/>}
        {tab==="estimate"&&<EstimateTab jobs={jobs} saveJobs={saveJobs} staffList={staffList} setTab={setTab} showToast={showToast} consumptionTax={cfg.consumptionTax??10}/>}
        {tab==="customers"&&<CustomersTab customers={customers} saveCustomers={saveCustomers} jobs={jobs} showToast={showToast}/>}
        {tab==="closing"&&<ClosingTab month={month} props={monthProps} staffList={staffList} cleanData={cleanData} monthCntData={monthCntData} stayProps={stayProps} stayClean={stayClean} stayExtra={stayExtra} cases={cases} cfg={cfg} saveCfg={saveCfg} showToast={showToast}/>}
        {tab==="invoice"&&<InvoiceTab jobs={jobs} customers={customers} dailyProps={props} stayProps={stayProps} invoiceCfg={invoiceCfg} invoices={invoices} saveInvoices={saveInvoices} showToast={showToast} consumptionTax={cfg.consumptionTax??10}/>}
        {tab==="cfg"&&<CfgTab props={props} saveProps={saveProps} staffList={staffList} saveStaff={saveStaff} cfg={cfg} saveCfg={saveCfg} password={password} savePassword={savePassword} stayProps={stayProps} saveStayProps={saveStayProps} invoiceCfg={invoiceCfg} saveInvoiceCfg={saveInvoiceCfg} showToast={showToast} customers={customers} gcalCfg={gcalCfg} saveGcalCfg={saveGcalCfg} gcalToken={gcalToken} connectGoogleCalendar={connectGoogleCalendar} disconnectGoogleCalendar={disconnectGoogleCalendar}/>}
      </>}
    </div>
  </div>;
}

// ══════════════════════════════════════════
// 🏨 宿泊清掃タブ
// ══════════════════════════════════════════
function StayTab({month,stayProps,staffList,stayClean,saveStayClean,stayExtra,saveStayExtra,jobs}){
  const names=stNames(staffList);
  const dn=stSelectNames(staffList);
  const [memoPopup,setMemoPopup]=useState(null);

  const getC=(pid,st)=>Number(stayClean[cdKey(month,pid,st)]||0);
  const setC=useCallback(async(pid,st,num)=>{
    await saveStayClean({...stayClean,[cdKey(month,pid,st)]:num});
  },[month,stayClean,saveStayClean]);

  const getExtra=(pid)=>Number(stayExtra?.[exKey(month,pid)]||0);
  const setExtra=useCallback(async(pid,num)=>{
    await saveStayExtra({...(stayExtra||{}),[exKey(month,pid)]:num});
  },[month,stayExtra,saveStayExtra]);

  const getExtraStaff=(p)=>names.find(s=>getC(p.id,s)>0)||null;

  const getPropSales=useCallback(p=>{
    const counts={};names.forEach(st=>counts[st]=getC(p.id,st));
    const base=calcStayStaffSales(p.unitPrice,counts,names);
    const extra=getExtra(p.id);
    const extraSt=getExtraStaff(p);
    return base.map((s,i)=>extraSt&&names[i]===extraSt?s+extra:s);
  },[month,stayProps,staffList,stayClean,stayExtra]);

  const stTotal=st=>(stayProps||[]).reduce((s,p)=>{
    const sales=getPropSales(p);
    return s+(sales[names.indexOf(st)]||0);
  },0);
  const grand=names.reduce((s,st)=>s+stTotal(st),0);
  const hasMemo=p=>p.address||p.note;

  // ⚠ 宿泊案件の「完了」件数と、このタブの回数が合わない物件（担当ごとに比較）
  const mismatches=useMemo(()=>{
    const m={};
    (stayProps||[]).forEach(p=>{
      const diffs=[];
      names.forEach(st=>{
        const jc=(jobs||[]).filter(j=>j.jobType==="stay"&&j.status==="完了"&&Number(j.stayPropId)===p.id&&j.staff===st&&(j.workDate||j.completedAt||"").slice(0,7)===month).length;
        const cnt=getC(p.id,st);
        if(jc!==cnt)diffs.push({st,jc,cnt});
      });
      if(diffs.length)m[p.id]=diffs;
    });
    return m;
  },[stayProps,jobs,month,stayClean,staffList]);
  const mismatchCount=Object.keys(mismatches).length;
  const fixCounts=async(p)=>{
    const d=mismatches[p.id];
    if(!confirm(`${p.name} の回数を、完了案件の件数に合わせます。\n${d.map(x=>`${x.st}：${x.cnt}→${x.jc}`).join("\n")}`))return;
    const next={...stayClean};d.forEach(x=>{next[cdKey(month,p.id,x.st)]=x.jc;});
    await saveStayClean(next);
  };

  if(!stayProps||stayProps.length===0){
    return <div style={{animation:"fadeUp .3s ease"}}>
      <div style={S.empty}>
        <div style={{fontSize:32,marginBottom:12}}>🏨</div>
        <div style={{fontWeight:700,color:"#aaa",marginBottom:8}}>宿泊清掃物件が未登録です</div>
        <div style={{fontSize:12,color:"#ccc"}}>⚙設定タブ →「🏨宿泊清掃物件マスタ」から物件を追加してください</div>
      </div>
    </div>;
  }

  return <div style={{animation:"fadeUp .3s ease"}}>
    {mismatchCount>0&&<div style={{background:"#fff7ed",border:"1.5px solid #fdba74",borderRadius:12,padding:"10px 14px",marginBottom:12}}>
      <div style={{fontSize:13,fontWeight:700,color:"#9a3412"}}>⚠ 回数と完了案件が合わない物件が {mismatchCount}件 あります</div>
      <div style={{fontSize:11,color:"#c2410c",marginTop:2}}>物件名の下に、担当ごとの「回数／完了案件」の違いを出しています。このタブで回数を手入力した分は、案件がないので出ますが、問題ありません。</div>
      {(stayProps||[]).filter(p=>mismatches[p.id]).map(p=><button key={p.id} onClick={()=>fixCounts(p)} style={{...S.chip,marginTop:6,marginRight:6}}>{p.name}を案件に合わせる</button>)}
    </div>}
    <div style={S.staffBar}>
      {dn.map(st=><div key={st} style={S.staffCell}><div style={S.staffLabel}>{st}</div><div style={S.staffAmt}>{yen(stTotal(st))}</div></div>)}
      <div style={{...S.staffCell,background:"#1e6091",border:"none"}}><div style={{...S.staffLabel,color:"rgba(255,255,255,0.7)"}}>合計</div><div style={{...S.staffAmt,color:"#fff"}}>{yen(grand)}</div></div>
    </div>
    <div style={S.tableWrap}><table className="fit">
      <thead><tr>
        <th style={{textAlign:"left"}}>物件名</th>
        {dn.map(st=><th key={st} style={{width:50}}>{st}</th>)}
        <th style={{width:54}}>追加</th><th style={{width:52}}>物件計</th>
      </tr></thead>
      <tbody>{(stayProps||[]).map(p=>{
        const sales=getPropSales(p);
        const extra=getExtra(p.id);
        const extraSt=getExtraStaff(p);
        const totalCnt=names.reduce((s,st)=>s+getC(p.id,st),0);
        const propTotal=sales.reduce((a,b)=>a+b,0);
        return <tr key={p.id}>
          <td style={{textAlign:"left",fontSize:11,fontWeight:500}}>
            <div style={{display:"flex",alignItems:"center",gap:4}}>
              <span>{p.name}</span>
              {hasMemo(p)&&<button onClick={()=>setMemoPopup(p)} style={{background:"none",border:"none",cursor:"pointer",fontSize:13,padding:"0 2px",lineHeight:1,color:"#1e6091",flexShrink:0}}>📍</button>}
            </div>
            <div style={{color:"#1e6091"}}>{p.type&&(p.type==="minpaku"?"民泊 ":"月 ")}{yen(p.unitPrice||0)}</div>
            {mismatches[p.id]&&<div style={{fontSize:9,color:"#c2410c",marginTop:2,lineHeight:1.4,fontWeight:700}}>⚠ {mismatches[p.id].map(d=>`${d.st}：回数${d.cnt}／完了案件${d.jc}`).join("、")}</div>}
          </td>
          {dn.map(st=><td key={st}><NumInput value={getC(p.id,st)} onCommit={num=>setC(p.id,st,num)} min={0} style={{textAlign:"center",padding:"4px 0"}}/><div style={{color:"#2d6a4f",fontWeight:600}}>{yen(sales[names.indexOf(st)])}</div></td>)}
          <td>
            <div style={{display:"flex",flexDirection:"column",alignItems:"center",gap:2}}>
              <NumInput value={extra} onCommit={num=>setExtra(p.id,num)} min={0} style={{width:"100%",textAlign:"center",padding:"4px 2px",borderColor:extra>0?"#f59e0b":"#e0d0d0"}}/>
              {extra>0&&extraSt&&<div style={{fontSize:9,color:"#b45309",whiteSpace:"nowrap"}}>→{extraSt}</div>}
            </div>
          </td>
          <td style={{fontWeight:700,color:totalCnt>0?"#2d6a4f":"#333"}}>{yen(propTotal)}</td>
        </tr>;
      })}</tbody>
      <tfoot><tr style={{background:"#f0f7ff"}}>
        <td style={{fontWeight:700}}>合計</td>
        {dn.map(st=><td key={st} style={{fontWeight:700,color:"#1e6091"}}>{yen(stTotal(st))}</td>)}
        <td style={{fontWeight:700,color:"#b45309"}}>{yen((stayProps||[]).reduce((s,p)=>s+getExtra(p.id),0))}</td>
        <td style={{fontWeight:700}}>{yen(grand)}</td>
      </tr></tfoot>
    </table></div>

    {memoPopup&&<div style={S.modalBg} onClick={()=>setMemoPopup(null)}>
      <div style={{...S.modal,paddingBottom:32}} onClick={e=>e.stopPropagation()}>
        <div style={{fontWeight:700,fontSize:16,color:"#1e6091",marginBottom:16}}>📍 {memoPopup.name}</div>
        {memoPopup.type&&<div style={{marginBottom:10}}>
          <span style={{background:"#dbeafe",color:"#1e40af",borderRadius:6,padding:"3px 10px",fontSize:12,fontWeight:700}}>
            {memoPopup.type==="minpaku"?"🏨 民泊":"🏢 マンスリー"}
          </span>
        </div>}
        {memoPopup.address&&<div style={{marginBottom:12}}>
          <div style={{fontSize:11,color:"#aaa",marginBottom:4}}>住所</div>
          <div style={{fontSize:14,fontWeight:500,color:"#333",background:"#faf8f5",borderRadius:8,padding:"10px 12px",lineHeight:1.6}}>{memoPopup.address}</div>
          <a href={`https://maps.google.com/?q=${encodeURIComponent(memoPopup.address)}`} target="_blank" rel="noreferrer"
            style={{display:"inline-block",marginTop:6,fontSize:12,color:"#1e40af",textDecoration:"none",background:"#dbeafe",borderRadius:6,padding:"4px 10px"}}>
            🗺 Googleマップで開く
          </a>
        </div>}
        {memoPopup.note&&<div style={{marginBottom:12}}>
          <div style={{fontSize:11,color:"#aaa",marginBottom:4}}>メモ</div>
          <div style={{fontSize:13,color:"#555",background:"#faf8f5",borderRadius:8,padding:"10px 12px",lineHeight:1.7,whiteSpace:"pre-wrap"}}>{memoPopup.note}</div>
        </div>}
        <button style={{...S.cancelBtn,width:"100%",marginTop:8}} onClick={()=>setMemoPopup(null)}>閉じる</button>
      </div>
    </div>}
  </div>;
}

// ══════════════════════════════════════════
// 🏘 物件一覧タブ（日常清掃・民泊・マンスリーを横断表示）
// ══════════════════════════════════════════
const CATEGORY_STYLE = {
  "日常清掃": {bg:"#ecfdf5",color:"#047857",border:"#6ee7b7",icon:"🏠"},
  "民泊":     {bg:"#eff6ff",color:"#1e6091",border:"#93c5fd",icon:"🏨"},
  "マンスリー":{bg:"#f5f3ff",color:"#7c3aed",border:"#c4b5fd",icon:"🏢"},
};
const PROP_FILTERS = ["すべて","日常清掃","民泊","マンスリー"];

function PropertyListTab({props,stayProps}){
  const [filter,setFilter]=useState("すべて");
  const [query,setQuery]=useState("");

  const allItems = useMemo(()=>{
    const daily=(props||[]).map(p=>({
      id:"d"+p.id, name:p.name, category:"日常清掃",
      price:p.fee||0, unit:"月額", address:p.address||"", note:p.callNo||"", noteLabel:"呼出番号",
    }));
    const stay=(stayProps||[]).map(p=>({
      id:"s"+p.id, name:p.name, category:p.type==="monthly"?"マンスリー":"民泊",
      price:p.unitPrice||0, unit:"1回", address:p.address||"", note:p.note||"", noteLabel:"備考",
    }));
    return [...daily,...stay];
  },[props,stayProps]);

  const counts=useMemo(()=>{
    const c={すべて:allItems.length,日常清掃:0,民泊:0,マンスリー:0};
    allItems.forEach(p=>{c[p.category]=(c[p.category]||0)+1;});
    return c;
  },[allItems]);

  const filtered=useMemo(()=>allItems.filter(p=>{
    const mF=filter==="すべて"||p.category===filter;
    const q=query.trim();
    const mQ=!q||p.name.includes(q)||p.address.includes(q)||p.note.includes(q);
    return mF&&mQ;
  }),[allItems,filter,query]);

  return <div style={{animation:"fadeUp .3s ease"}}>
    <input type="text" value={query} onChange={e=>setQuery(e.target.value)}
      placeholder="🔍 物件名・住所・備考で検索" style={{width:"100%",marginBottom:10,boxSizing:"border-box"}}/>

    <div style={{display:"flex",gap:6,marginBottom:12,flexWrap:"wrap"}}>
      {PROP_FILTERS.map(f=>{
        const active=filter===f;
        const st=CATEGORY_STYLE[f];
        return <button key={f} onClick={()=>setFilter(f)} style={{
          display:"inline-flex",alignItems:"center",gap:5,
          padding:"6px 14px",borderRadius:20,border:"1.5px solid",fontSize:12,cursor:"pointer",fontWeight:700,
          background:active?(f==="すべて"?"#c0392b":st.bg):"#fff",
          color:active?(f==="すべて"?"#fff":st.color):"#999",
          borderColor:active?(f==="すべて"?"#c0392b":st.border):"#e0d0d0",
        }}>
          {f!=="すべて"&&<span>{st.icon}</span>}
          <span>{f}</span>
          <span style={{opacity:0.7}}>{counts[f]||0}</span>
        </button>;
      })}
    </div>

    <div style={{background:"#fff",borderRadius:14,overflow:"hidden",boxShadow:"0 2px 8px rgba(180,0,0,0.07)"}}>
      {filtered.length===0?<div style={S.empty}>該当する物件がありません</div>:
      filtered.map(p=>{
        const st=CATEGORY_STYLE[p.category];
        return <div key={p.id} style={{padding:"14px 16px",borderBottom:"1px solid #f5eeee",display:"flex",alignItems:"flex-start",gap:12}}>
          <div style={{flex:1,minWidth:0}}>
            <div style={{display:"flex",alignItems:"center",gap:8,flexWrap:"wrap",marginBottom:6}}>
              <span style={{fontWeight:700,fontSize:14,color:"#333"}}>{p.name}</span>
              <span style={{display:"inline-flex",alignItems:"center",gap:4,background:st.bg,color:st.color,border:`1px solid ${st.border}`,borderRadius:20,padding:"2px 10px",fontSize:11,fontWeight:700,whiteSpace:"nowrap"}}>
                {st.icon} {p.category}
              </span>
            </div>
            {p.address&&<div style={{fontSize:12,color:"#777",lineHeight:1.6}}>📍 {p.address}</div>}
            {p.note&&<div style={{fontSize:12,color:"#aaa",lineHeight:1.6,marginTop:2}}>{p.noteLabel==="呼出番号"?"📞":"📝"} {p.noteLabel}：{p.note}</div>}
          </div>
          <div style={{textAlign:"right",flexShrink:0,paddingTop:2}}>
            <span style={{fontSize:11,color:"#bbb",fontWeight:600,whiteSpace:"nowrap"}}>
              ¥{Number(p.price||0).toLocaleString()}
              <span style={{fontSize:9}}>/{p.unit}</span>
            </span>
          </div>
        </div>;
      })}
    </div>
  </div>;
}

function JobsTab({daily,addStayCount,jobs,saveJobs,customers,saveCustomers,staffList,completeJob,addCompletedCase,revertCompletion,syncCompletedCase,showToast,stayProps,gcalCfg,gcalToken,connectGoogleCalendar,onGcalAuthError}){
  const [view,setView]=useState("table");
  const [filterStatus,setFilterStatus]=useState("全て");
  const [showForm,setShowForm]=useState(false);
  const [editJob,setEditJob]=useState(null);
  const [listMonth,setListMonth]=useState(toMonth());
  const names=stSelectNames(staffList);
  const blank=()=>({client:"",customerId:"",content:"",status:"見積済",workDate:"",startTime:"",endTime:"",staff:names[0]||"",address:"",phone:"",payment:"振込",amount:"",memo:"",jobType:"normal",stayPropId:""});
  const [form,setForm]=useState(blank());
  const calMonth=listMonth||toMonth();
  const setCalMonth=m=>setListMonth(m);
  const lt=localToday();
  // 📅 カレンダー連携が有効なのに、未接続・接続切れのとき
  const gcalIssue=()=>!!gcalCfg?.enabled&&(!gcalToken||gcalAuthFailed);
  const gcalNote=()=>gcalIssue()?"（⚠カレンダー未反映・接続してください）":"";
  const checkGcalExpired=()=>{if(gcalAuthFailed&&gcalToken&&onGcalAuthError)onGcalAuthError();};

  // 📅 カレンダー未登録の案件（今日以降の作業日・見込み〜完了・まだ予定IDが無いもの）
  const [bulkBusy,setBulkBusy]=useState(false);
  const unregistered=useMemo(()=>{
    if(!gcalCfg?.enabled)return [];
    return (jobs||[]).filter(j=>GCAL_SYNC_STATUSES.includes(j.status)&&j.workDate&&j.workDate>=toDay()&&!j.gcalEventId)
      .sort((a,b)=>a.workDate.localeCompare(b.workDate));
  },[jobs,gcalCfg]);
  const unregIds=useMemo(()=>new Set(unregistered.map(j=>j.id)),[unregistered]);
  const bulkRegister=async()=>{
    if(!gcalToken){connectGoogleCalendar&&connectGoogleCalendar();return;}
    const list=unregistered;
    if(!list.length)return;
    const preview=list.slice(0,8).map(j=>`・${j.workDate} ${j.client||j.content||""}`).join("\n")+(list.length>8?`\n…ほか${list.length-8}件`:"");
    if(!confirm(`${list.length}件をカレンダーに登録します。\n※すでにカレンダーへ手動で入れた予定がある場合は重複します。\n\n${preview}`))return;
    setBulkBusy(true);
    const idMap={};
    for(const j of list){
      const id=await syncJobToGCal(j,gcalToken,gcalCfg.calendarId);
      if(id)idMap[j.id]=id;
    }
    await saveJobs((jobs||[]).map(j=>idMap[j.id]?{...j,gcalEventId:idMap[j.id]}:j));
    setBulkBusy(false);
    const ok=Object.keys(idMap).length;
    showToast(ok===list.length?`✅ ${ok}件をカレンダーに登録しました`:`⚠ ${ok}/${list.length}件を登録（残りは接続が切れた可能性があります。再接続して再実行してください）`);
  };

  const filtered=useMemo(()=>{
    let r=expandJobs(jobs||[]).filter(j=>{
      if(!j.workDate)return true;
      if(listMonth)return j.workDate.startsWith(listMonth);
      return true;
    });
    if(filterStatus!=="全て")r=r.filter(j=>j.status===filterStatus);
    return [...r].sort((a,b)=>{
      if(a.workDate&&b.workDate)return a.workDate.localeCompare(b.workDate);
      if(a.workDate)return -1;
      if(b.workDate)return 1;
      return (b.createdAt||0)-(a.createdAt||0);
    });
  },[jobs,filterStatus,listMonth]);

  // 今日以降で最初の案件（開いたときにここまで自動で移動する）
  const anchorJob=useMemo(()=>filtered.find(j=>j.workDate&&j.workDate>=lt)||null,[filtered,lt]);
  const anchorJobId=anchorJob?anchorJob.id:null;
  const anchorDate=anchorJob?anchorJob.workDate:null;
  const todayMarkerOk=!listMonth||listMonth===lt.slice(0,7);
  const dateCounts=useMemo(()=>{const m={};filtered.forEach(j=>{const k=j.workDate||"";m[k]=(m[k]||0)+1;});return m;},[filtered]);
  const didScroll=useRef(false);
  useEffect(()=>{
    if(didScroll.current||(view!=="table"&&view!=="list"))return;
    const el=document.getElementById("jobs-today-anchor");
    if(el){didScroll.current=true;el.scrollIntoView({block:"start"});}
  },[filtered,view]);
  const scrollToToday=()=>{const el=document.getElementById("jobs-today-anchor");if(el)el.scrollIntoView({behavior:"smooth",block:"start"});else showToast("今日以降の案件はありません");};

  const openForm=(job=null)=>{
    if(job)job=(jobs||[]).find(x=>x.id===job.id)||job;
    if(job){setForm({...blank(),...job,amount:String(job.amount||"")});setEditJob(job.id);}
    else{setForm(blank());setEditJob(null);}
    setShowForm(true);
  };
  const selectCustomer=name=>{
    const c=(customers||[]).find(c=>c.name===name);
    setForm(f=>({...f,client:name,customerId:c?.id||"",address:c?.address||f.address,phone:c?.phone||f.phone}));
  };
  const selectStayProp=pid=>{
    const id=pid?Number(pid):"";
    const sp=(stayProps||[]).find(p=>p.id===id);
    setForm(f=>({...f,stayPropId:id,content:sp?`${sp.name} 清掃`:"",client:sp?sp.name:"",amount:sp?String(sp.unitPrice||0):f.amount}));
  };
  const saveJob=async()=>{
    if(form.jobType==="stay"){
      if(!form.stayPropId){showToast("⚠ 物件を選択してください");return;}
    }else{
      if(!form.client||!form.content){showToast("⚠ 依頼者・依頼内容は必須");return;}
    }
    const now=Date.now();
    const becomesDone=form.status==="完了"&&(jobs||[]).find(j=>j.id===editJob)?.status!=="完了";
    if(becomesDone&&form.jobType!=="stay"&&!(Number(form.amount)>0)){showToast("⚠ 金額を入力してから完了にしてください");return;}
    let customerId=form.customerId||"";
    if(form.jobType!=="stay"&&form.client){
      const ex=(customers||[]).find(c=>c.name===form.client);
      customerId=ex?ex.id:now;
    }
    let payload={...form,customerId,amount:Number(form.amount)||0};
    if(form.jobType==="stay")payload.workDates=[];
    if(form.jobType==="stay")payload.client=stayPropName(form.stayPropId)||form.client;
    if(gcalCfg?.enabled&&gcalToken){
      const existing=editJob?(jobs||[]).find(j=>j.id===editJob):null;
      const eventId=await syncJobToGCal({...payload,gcalEventId:existing?.gcalEventId},gcalToken,gcalCfg.calendarId);
      payload={...payload,gcalEventId:eventId||undefined};
    }
    if(becomesDone){
      if(form.jobType==="stay")payload.stayCountKey=await addStayCount(payload);
      else await addCompletedCase({...payload,id:editJob||now});
      payload.completedAt=toDay();
      payload.isNew=false;
    }
    if(editJob){
      const before=(jobs||[]).find(j=>j.id===editJob);
      if(before&&before.status==="完了"){
        if(form.status!=="完了"){
          await revertCompletion(before); // 完了を取り消す → 売上／回数も取り消す
          delete payload.stayCountKey;delete payload.completedAt;
        }else if(form.jobType!=="stay"){
          await syncCompletedCase({...payload,id:editJob}); // 完了のまま修正 → 売上の行も更新
        }
      }
      await saveJobs((jobs||[]).map(j=>j.id===editJob?{...payload,id:editJob,updatedAt:now}:j));
      checkGcalExpired();showToast(`✅ 更新しました${gcalNote()}`);
    }else{
      const nj={...payload,id:now,createdAt:now,isNew:!becomesDone};
      await saveJobs([nj,...(jobs||[])]);
      if(form.jobType!=="stay"&&form.client){
        const ex=(customers||[]).find(c=>c.name===form.client);
        if(!ex)await saveCustomers([...(customers||[]),{id:now,name:form.client,type:"個人",address:form.address,phone:form.phone}]);
        else if(form.address&&!ex.address)await saveCustomers((customers||[]).map(c=>c.name===form.client?{...c,address:form.address,phone:form.phone}:c));
      }
      checkGcalExpired();showToast((form.jobType==="stay"?"✅ 宿泊清掃の予定を追加しました！":"✅ 案件を追加しました！")+gcalNote());
    }
    setShowForm(false);setEditJob(null);setForm(blank());
  };
  const deleteJob=async id=>{
    if(!confirm("削除しますか？"))return;
    const job=(jobs||[]).find(j=>j.id===id);
    if(job?.jobType==="stay"&&job.status==="完了")await revertCompletion(job);
    gcalAuthFailed=false;
    if(gcalCfg?.enabled&&gcalToken&&job?.gcalEventId)await syncJobToGCal({...job,status:"キャンセル"},gcalToken,gcalCfg.calendarId);
    await saveJobs((jobs||[]).filter(j=>j.id!==id));
    checkGcalExpired();
    showToast("🗑 削除しました"+(job?.gcalEventId&&gcalIssue()?"（⚠カレンダーの予定は残っています・接続して手動で削除）":""));
  };
  const changeStatus=async(row,status)=>{
    const job=(jobs||[]).find(x=>x.id===row.id)||row;
    if(status==="完了"){
      const updated=await completeJob({...job,amount:Number(job.amount)||0});
      if(!updated)return; // 金額未入力・物件未選択などで拒否された場合は何もしない
      if(gcalCfg?.enabled&&gcalToken){
        const eventId=await syncJobToGCal({...job,status:"完了"},gcalToken,gcalCfg.calendarId);
        await saveJobs(updated.map(j=>j.id===job.id?{...j,gcalEventId:eventId||undefined}:j));
      }
      checkGcalExpired();
      if(gcalIssue())showToast("✅ 完了しました（⚠カレンダー未反映・接続してください）");
      return;
    }
    let gcalEventId=job.gcalEventId;
    if(gcalCfg?.enabled&&gcalToken){
      gcalEventId=await syncJobToGCal({...job,status},gcalToken,gcalCfg.calendarId);
    }
    await saveJobs((jobs||[]).map(j=>j.id===job.id?{...j,status,isNew:false,gcalEventId:gcalEventId||undefined}:j));
    checkGcalExpired();
    showToast(`✅ ${status} に変更しました${gcalNote()}`);
  };
  const stayPropName=pid=>(stayProps||[]).find(p=>p.id===Number(pid))?.name||"";
  const locked=editJob&&form.status==="完了"&&form.jobType==="stay";

  const byClient=useMemo(()=>{
    const map={};
    filtered.filter((j,i)=>filtered.findIndex(x=>x.id===j.id)===i).forEach(j=>{
      const key=j.client||"（依頼者未設定）";
      if(!map[key])map[key]=[];
      map[key].push(j);
    });
    return Object.entries(map).sort(([a],[b])=>a.localeCompare(b,"ja"));
  },[filtered]);

  return <div style={{animation:"fadeUp .3s ease"}}>
    <div style={{display:"flex",gap:6,marginBottom:8}}>
      <select value={filterStatus} onChange={e=>setFilterStatus(e.target.value)} style={{flex:1}}>
        {["全て",...STATUS_LIST].map(x=><option key={x} value={x}>{x==="全て"?"すべての状況":x}</option>)}
      </select>
      <input type="month" value={listMonth} onChange={e=>setListMonth(e.target.value)} style={{width:118,fontSize:12,border:"1.5px solid #e0d0d0",borderRadius:8,background:"#fff",height:36}}/>
      <button onClick={()=>setListMonth("")} style={{...S.chip,...(!listMonth?S.chipOn:{})}}>全期間</button>
      <button onClick={scrollToToday} style={{...S.chip,background:"#ffedd5",color:"#c2410c",borderColor:"#fdba74"}}>今日</button>
    </div>
    <div style={{display:"flex",background:"#f1e9e6",borderRadius:10,padding:3,marginBottom:12}}>
      {[["table","一覧"],["list","カード"],["client","顧客"],["calendar","カレンダー"]].map(([k,label])=>
        <button key={k} onClick={()=>setView(k)} style={{flex:1,border:"none",borderRadius:8,padding:"7px 0",fontSize:12,cursor:"pointer",background:view===k?"#fff":"transparent",color:view===k?"#c0392b":"#777",fontWeight:view===k?700:500}}>{label}</button>)}
    </div>
    {!showForm&&<button className="no-print" onClick={()=>openForm()} aria-label="案件を追加" style={S.fab}>＋</button>}

    {gcalCfg?.enabled&&!gcalToken&&<div style={{background:"#fef2f2",border:"1.5px solid #fca5a5",borderRadius:12,padding:"10px 14px",marginBottom:12,display:"flex",alignItems:"center",gap:10,flexWrap:"wrap"}}>
      <div style={{flex:1,minWidth:180}}>
        <div style={{fontSize:13,fontWeight:700,color:"#b91c1c"}}>⚠ Googleカレンダーに接続されていません</div>
        <div style={{fontSize:11,color:"#dc2626",marginTop:2}}>このまま案件を追加・更新しても、カレンダーには反映されません。</div>
      </div>
      <button onClick={connectGoogleCalendar} style={{...S.saveBtn,width:"auto",padding:"8px 16px",fontSize:12}}>Googleに接続</button>
    </div>}

    {unregistered.length>0&&<div style={{background:"#fff7ed",border:"1.5px solid #fdba74",borderRadius:12,padding:"10px 14px",marginBottom:12,display:"flex",alignItems:"center",gap:10,flexWrap:"wrap"}}>
      <div style={{flex:1,minWidth:180}}>
        <div style={{fontSize:13,fontWeight:700,color:"#9a3412"}}>📅 カレンダー未登録の案件が {unregistered.length}件 あります</div>
        <div style={{fontSize:11,color:"#c2410c",marginTop:2}}>{gcalToken?"ボタンで一括登録できます":"登録するにはGoogleへの接続が必要です"}</div>
      </div>
      <button onClick={bulkRegister} disabled={bulkBusy} style={{...S.saveBtn,width:"auto",padding:"8px 16px",fontSize:12,opacity:bulkBusy?0.6:1}}>{bulkBusy?"登録中…":gcalToken?"一括登録":"Googleに接続"}</button>
    </div>}

    {view==="calendar"&&<CalendarView daily={daily} jobs={expandJobs(jobs||[])} calMonth={calMonth} setCalMonth={setCalMonth} onClickJob={openForm}/>}
    {view==="table"&&<div style={{...S.tableWrap,marginBottom:12}}>
      {filtered.length===0?<div style={S.empty}>案件がありません</div>:
      <table className="fit">
        <thead><tr>
          <th style={{textAlign:"left"}}>依頼者</th><th style={{textAlign:"left"}}>内容</th>
          <th style={{width:26}}>担当</th><th style={{width:44}}>状況</th><th style={{width:26}}>支払</th>
          <th style={{textAlign:"right",width:52}}>金額</th><th style={{width:26}}></th>
        </tr></thead>
        <tbody>{filtered.map((job,idx)=>{
          const sc=STATUS_COLOR[job.status]||STATUS_COLOR["キャンセル"];
          const dk=dayStyle(job.workDate);
          const prevJob=filtered[idx-1];
          const newGroup=!prevJob||(prevJob.workDate||"")!==(job.workDate||"");
          const isAnchor=newGroup&&job.id===anchorJobId&&job.workDate===anchorDate;
          const showMarker=isAnchor&&anchorDate!==lt&&todayMarkerOk;
          return <Fragment key={job.id+job.workDate}>
          {showMarker&&<tr id="jobs-today-anchor" style={{scrollMarginTop:8}}><td colSpan={7} style={{background:"#f97316",color:"#fff",fontWeight:700,fontSize:12,textAlign:"left",padding:"6px 10px"}}>📍 今日 {fmtShortDate(lt)}　案件なし</td></tr>}
          {newGroup&&<tr id={isAnchor&&!showMarker?"jobs-today-anchor":undefined} style={{scrollMarginTop:8}}><td colSpan={7} style={{background:dk.headBg,color:dk.headColor,fontWeight:700,fontSize:12,textAlign:"left",padding:"6px 10px"}}>{dk.kind==="today"?"📍 ":""}{job.workDate?`${dk.label?dk.label+" ":""}${fmtShortDate(job.workDate)}`:dk.label}　<span style={{fontWeight:500,opacity:0.85}}>{dateCounts[job.workDate||""]}件</span></td></tr>}
          <tr style={{cursor:"pointer",background:dk.bg,opacity:dk.kind==="past"?0.65:1}} onClick={()=>openForm(job)}>
            <td style={{textAlign:"left",fontWeight:600,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap",borderLeft:`4px solid ${dk.bar}`}}>
              {job.isNew&&job.status!=="完了"&&job.status!=="キャンセル"&&<span style={{background:"#e03030",color:"#fff",fontSize:9,borderRadius:4,padding:"1px 4px",marginRight:4}}>NEW</span>}
              {unregIds.has(job.id)&&<span style={{background:"#fed7aa",color:"#9a3412",fontSize:9,borderRadius:4,padding:"1px 4px",marginRight:4}}>📅未</span>}
              {job.jobType==="stay"&&"🏨 "}{job.client}
            </td>
            <td style={{textAlign:"left",color:"#666",overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{job._n&&<b>{job._n} </b>}{job.content}</td>
            <td style={{textAlign:"center"}}><span style={{display:"inline-flex",alignItems:"center",justifyContent:"center",width:22,height:22,borderRadius:"50%",background:"#f5eeee",color:"#8b0000",fontSize:11,fontWeight:700}}>{job.staff?job.staff[0]:"?"}</span></td>
            <td><span style={{background:sc.bg,color:sc.color,border:`1px solid ${sc.border}`,borderRadius:6,padding:"1px 2px",fontSize:9,fontWeight:700,whiteSpace:"nowrap",display:"inline-block"}}>{job.status.slice(0,3)}</span></td>
            <td style={{textAlign:"center"}}>
              {job.jobType!=="stay"&&job.payment&&<span style={{display:"inline-flex",alignItems:"center",justifyContent:"center",width:22,height:22,borderRadius:"50%",fontSize:10,fontWeight:700,
                background:job.payment==="現金"?"#fef9c3":"#dbeafe",
                color:job.payment==="現金"?"#7a4f00":"#1e3a8a",
                border:job.payment==="現金"?"1.5px solid #f0b429":"1.5px solid #3b82f6"}}>{job.payment==="現金"?"現":"振"}</span>}
            </td>
            <td style={{textAlign:"right",fontWeight:600,color:"#2d6a4f"}}>{job.amount>0?yen(job.amount):"−"}</td>
            <td onClick={e=>e.stopPropagation()}>
              {job.status==="確定"&&(!job._n||job._last)&&<button onClick={()=>changeStatus(job,"完了")} style={{background:"#dcfce7",border:"1px solid #86efac",borderRadius:6,fontSize:10,cursor:"pointer",color:"#166534",padding:"2px 3px"}}>✅</button>}
            </td>
          </tr>
          </Fragment>;
        })}</tbody>
      </table>}
    </div>}

    {view==="client"&&<div style={{display:"flex",flexDirection:"column",gap:12}}>
      {byClient.length===0?<div style={S.empty}>案件がありません</div>:byClient.map(([client,cJobs])=>{
        const clientTotal=cJobs.reduce((s,j)=>s+(Number(j.amount)||0),0);
        return <div key={client} style={S.card}>
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:10}}>
            <div style={{fontWeight:700,fontSize:14}}>👤 {client}</div>
            <div style={{fontSize:11,color:"#888"}}>
              <span style={{background:"#f5eeee",color:"#888",borderRadius:10,padding:"1px 8px",marginRight:6}}>{cJobs.length}件</span>
              {clientTotal>0&&<span style={{color:"#2d6a4f",fontWeight:700}}>{yen(clientTotal)}</span>}
            </div>
          </div>
          <div style={S.tableWrap}><table className="fit f-client">
            <thead><tr>
              <th style={{textAlign:"left"}}>内容</th><th>作業日</th><th>状況</th><th style={{textAlign:"right"}}>金額</th>
            </tr></thead>
            <tbody>{cJobs.map(job=>{
              const sc=STATUS_COLOR[job.status]||STATUS_COLOR["キャンセル"];
              return <tr key={job.id} style={{cursor:"pointer"}} onClick={()=>openForm(job)}>
                <td style={{textAlign:"left",color:"#666",fontSize:11,maxWidth:110,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{job.jobType==="stay"&&"🏨 "}{job.content}</td>
                <td style={{whiteSpace:"nowrap",fontSize:11}}>{job.workDate||"未定"}</td>
                <td><span style={{background:sc.bg,color:sc.color,border:`1px solid ${sc.border}`,borderRadius:6,padding:"2px 6px",fontSize:10,fontWeight:700,whiteSpace:"nowrap",display:"inline-block"}}>{job.status}</span></td>
                <td style={{textAlign:"right",fontWeight:600,color:"#2d6a4f",fontSize:11}}>{job.amount>0?yen(job.amount):"−"}</td>
              </tr>;
            })}</tbody>
          </table></div>
        </div>;
      })}
    </div>}

    {view==="list"&&<div style={{display:"flex",flexDirection:"column",gap:10}}>
      {filtered.length===0?<div style={S.empty}>案件がありません</div>:filtered.map(job=>{
        const sc=STATUS_COLOR[job.status]||STATUS_COLOR["キャンセル"];
        const dk=dayStyle(job.workDate);
        return <div key={job.id+job.workDate} id={job.id===anchorJobId&&job.workDate===anchorDate?"jobs-today-anchor":undefined} style={{background:dk.kind==="past"?"#f5f5f5":dk.bg,borderRadius:14,padding:14,boxShadow:dk.kind==="today"?"0 2px 12px rgba(249,115,22,0.35)":"0 2px 8px rgba(180,0,0,0.07)",borderLeft:`6px solid ${dk.kind==="none"||dk.kind==="future"?sc.border:dk.bar}`,position:"relative",opacity:dk.kind==="past"?0.7:1,scrollMarginTop:8}}>
          {job.isNew&&job.status!=="完了"&&job.status!=="キャンセル"&&
            <span style={{position:"absolute",top:10,right:10,background:"#e03030",color:"#fff",fontSize:10,fontWeight:700,borderRadius:6,padding:"2px 6px"}}>🆕 NEW</span>}
          <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",marginBottom:8}}>
            <div>
              <div style={{fontWeight:700,fontSize:14}}>{job.jobType==="stay"&&"🏨 "}{job.client}</div>
              <div style={{fontSize:12,color:"#666",marginTop:2}}>{job._n&&<b>{job._n} </b>}{job.content}</div>
            </div>
            <span style={{background:sc.bg,color:sc.color,border:`1px solid ${sc.border}`,borderRadius:8,padding:"3px 10px",fontSize:11,fontWeight:700,flexShrink:0,marginLeft:8}}>{job.status}</span>
          </div>
          <div style={{display:"flex",gap:10,flexWrap:"wrap",fontSize:11,color:"#888",marginBottom:10}}>
            {job.workDate&&<span style={{fontWeight:700,color:dk.dateColor,fontSize:12}}>📅 {fmtShortDate(job.workDate)}{dk.label&&<span style={{marginLeft:6,background:dk.headBg,color:dk.headColor,borderRadius:6,padding:"1px 7px",fontSize:10}}>{dk.label}</span>}</span>}
            {job.staff&&<span>👤 {job.staff}</span>}
            {job.address&&<span>📍 {job.address.length>16?job.address.slice(0,16)+"…":job.address}</span>}
            {job.phone&&<a href={`tel:${job.phone}`} style={{color:"#c0392b",textDecoration:"none"}}>📞 {job.phone}</a>}
            {job.amount>0&&<span style={{color:"#2d6a4f",fontWeight:700}}>¥{Number(job.amount).toLocaleString()}</span>}
          </div>
          {job.memo&&<div style={{fontSize:11,color:"#999",background:"#faf8f5",borderRadius:8,padding:"6px 10px",marginBottom:10}}>{job.memo}</div>}
          <div style={{display:"flex",gap:6,flexWrap:"wrap"}}>
            <button onClick={()=>openForm(job)} style={{...S.cancelBtn,padding:"6px 12px",fontSize:11,flex:1}}>✏️ 編集</button>
            {job.status==="見積済"&&<button onClick={()=>changeStatus(job,"確定")} style={{flex:1,padding:"6px 0",background:"#dbeafe",border:"1.5px solid #93c5fd",borderRadius:8,fontSize:11,cursor:"pointer",color:"#1e40af",fontWeight:700}}>📋 確定にする</button>}
            {job.status==="確定"&&(!job._n||job._last)&&<button onClick={()=>changeStatus(job,"完了")} style={{flex:1,padding:"6px 0",background:"#dcfce7",border:"1.5px solid #86efac",borderRadius:8,fontSize:11,cursor:"pointer",color:"#166534",fontWeight:700}}>{job.jobType==="stay"?"✅ 完了→回数反映":"✅ 完了→売上反映"}</button>}
            {job.status==="完了"&&<div style={{flex:1,padding:"6px 0",background:"#f0fdf4",border:"1.5px solid #86efac",borderRadius:8,fontSize:11,color:"#166534",fontWeight:700,textAlign:"center"}}>{job.jobType==="stay"?"🏨 回数反映済":"💰 売上反映済"}</div>}
            <button onClick={()=>deleteJob(job.id)} style={{padding:"6px 10px",background:"none",border:"1.5px solid #eee",borderRadius:8,fontSize:11,cursor:"pointer",color:"#ccc"}}>✕</button>
          </div>
        </div>;
      })}
    </div>}

    {showForm&&<div style={S.modalBg} onClick={()=>setShowForm(false)}>
      <div style={S.modal} onClick={e=>e.stopPropagation()}>
        <div style={{fontWeight:700,fontSize:15,color:"#8b0000",marginBottom:14}}>{editJob?"✏️ 案件を編集":"➕ 案件を追加"}</div>

        <FR label="案件タイプ">
          <div style={{display:"flex",gap:8}}>
            <button type="button" disabled={locked} onClick={()=>setForm({...form,jobType:"normal"})}
              style={{...S.seg,...(form.jobType!=="stay"?{background:"#fff5f5",borderColor:"#c0392b",color:"#c0392b",fontWeight:700}:{}),opacity:locked?0.5:1}}>通常案件</button>
            <button type="button" disabled={locked} onClick={()=>setForm({...form,jobType:"stay",status:form.status==="見積済"?"確定":form.status})}
              style={{...S.seg,...(form.jobType==="stay"?{background:"#eff6ff",borderColor:"#1e6091",color:"#1e6091",fontWeight:700}:{}),opacity:locked?0.5:1}}>🏨宿泊清掃</button>
          </div>
        </FR>

        {form.jobType==="stay"?<>
          <FR label="物件（民泊・マンスリー）">
            <select value={form.stayPropId||""} disabled={locked} onChange={e=>selectStayProp(e.target.value)} style={{width:"100%",boxSizing:"border-box"}}>
              <option value="">選択してください</option>
              {(stayProps||[]).map(p=><option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </FR>
          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",columnGap:16,rowGap:0}}>
            <FR label="作業日"><input type="date" value={form.workDate} disabled={locked} onChange={e=>setForm({...form,workDate:e.target.value})} style={{width:"100%",boxSizing:"border-box"}}/></FR>
            <FR label="担当"><select value={form.staff} disabled={locked} onChange={e=>setForm({...form,staff:e.target.value})} style={{width:"100%",boxSizing:"border-box"}}>{names.map(n=><option key={n}>{n}</option>)}</select></FR>
          </div>
          <FR label="状況"><select value={form.status} onChange={e=>setForm({...form,status:e.target.value})} style={{width:"100%",boxSizing:"border-box"}}>{STATUS_LIST.map(s=><option key={s}>{s}</option>)}</select></FR>
          <FR label="メモ"><textarea value={form.memo} onChange={e=>setForm({...form,memo:e.target.value})} rows={2} style={{width:"100%",border:"1.5px solid #e0d0d0",borderRadius:8,padding:"7px 10px",fontSize:13,resize:"vertical",outline:"none"}}/></FR>
          {locked&&<div style={{fontSize:11,color:"#888",background:"#f5f5f5",borderRadius:8,padding:"8px 10px",marginBottom:10}}>🔒 完了済みのため物件・作業日・担当は変更できません（回数の反映済みです）</div>}
          {!locked&&form.stayPropId&&<div style={{fontSize:11,color:"#1e6091",background:"#eff6ff",borderRadius:8,padding:"8px 10px",marginBottom:4}}>
            💡「完了」にすると宿泊タブ（{stayPropName(form.stayPropId)}・{form.staff}）の回数に自動で+1されます。金額の入力は不要です。
          </div>}
        </>:<>
          <FR label="依頼者">
            <input type="text" value={form.client} onChange={e=>{setForm({...form,client:e.target.value,customerId:""});selectCustomer(e.target.value);}} placeholder="鳥井さん（登録済みは候補から選択できます）" list="clist"/>
            <datalist id="clist">{(customers||[]).map(c=><option key={c.id} value={c.name}/>)}</datalist>
            {form.customerId&&<div style={{fontSize:10,color:"#2d6a4f",marginTop:3}}>✓ 登録済み顧客と連携されました</div>}
          </FR>
          <FR label="依頼内容"><input type="text" value={form.content} onChange={e=>setForm({...form,content:e.target.value})} placeholder="ゴキブリ駆除・掃除"/></FR>
          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",columnGap:16,rowGap:0}}>
            <div style={{gridColumn:"1 / -1"}}><WorkDates key={editJob||"new"} dates={jobDates(form)} onChange={a=>setForm(f=>({...f,workDates:a.length>1?a:[],workDate:a[a.length-1]||""}))}/></div>
            <FR label="開始時刻"><input type="time" value={form.startTime||""} onChange={e=>setForm({...form,startTime:e.target.value})} style={{width:"100%",boxSizing:"border-box"}}/></FR>
            <FR label="終了時刻"><input type="time" value={form.endTime||""} onChange={e=>setForm({...form,endTime:e.target.value})} style={{width:"100%",boxSizing:"border-box"}}/></FR>
            <div style={{gridColumn:"1 / -1"}}><FR label="担当"><select value={form.staff} onChange={e=>setForm({...form,staff:e.target.value})} style={{width:"100%",boxSizing:"border-box"}}>{names.map(n=><option key={n}>{n}</option>)}</select></FR></div>
            <FR label="状況"><select value={form.status} onChange={e=>setForm({...form,status:e.target.value})} style={{width:"100%",boxSizing:"border-box"}}>{STATUS_LIST.map(s=><option key={s}>{s}</option>)}</select></FR>
            <FR label="支払"><select value={form.payment} onChange={e=>setForm({...form,payment:e.target.value})} style={{width:"100%",boxSizing:"border-box"}}><option>振込</option><option>現金</option></select></FR>
          </div>
          <FR label="金額（円）"><input type="text" inputMode="numeric" value={form.amount} onChange={e=>{if(/^\d*$/.test(e.target.value))setForm({...form,amount:e.target.value});}} onFocus={e=>e.target.select()} placeholder="確定後に入力"/></FR>
          <FR label="現場住所"><input type="text" value={form.address} onChange={e=>setForm({...form,address:e.target.value})} placeholder="福岡市中央区…"/></FR>
          <FR label="電話番号"><input type="tel" value={form.phone} onChange={e=>setForm({...form,phone:e.target.value})} placeholder="090-xxxx-xxxx"/></FR>
          <FR label="メモ"><textarea value={form.memo} onChange={e=>setForm({...form,memo:e.target.value})} rows={2} style={{width:"100%",border:"1.5px solid #e0d0d0",borderRadius:8,padding:"7px 10px",fontSize:13,resize:"vertical",outline:"none"}}/></FR>
        </>}

        <div style={{display:"flex",gap:8,marginTop:8}}>
          <button style={S.cancelBtn} onClick={()=>setShowForm(false)}>キャンセル</button>
          <button style={S.saveBtn} onClick={saveJob}>{editJob?"更新":"保存"}</button>
        </div>
      </div>
    </div>}
  </div>;
}

function WorkDates({dates,onChange}){
  const [open,setOpen]=useState(dates.length>1);
  const [from,setFrom]=useState("");const [to,setTo]=useState("");
  const box={width:"100%",minWidth:0};
  if(!open)return <FR label="作業日"><input type="date" value={dates[0]||""} onChange={e=>onChange(e.target.value?[e.target.value]:[])} style={box}/>
    <button type="button" onClick={()=>setOpen(true)} style={{background:"none",border:"none",color:"#1e40af",fontSize:12,marginTop:6,cursor:"pointer"}}>＋ 複数の日・期間にする</button></FR>;
  const add=()=>{
    if(!from)return;
    const set=new Set(dates);const d=new Date(from+"T00:00:00");const end=to&&to>from?to:from;
    for(let i=0;i<62&&ymdLocal(d)<=end;i++){set.add(ymdLocal(d));d.setDate(d.getDate()+1);}
    onChange([...set].sort());setFrom("");setTo("");
  };
  return <FR label={`作業日（${dates.length}日）`}>
    <div style={{display:"flex",gap:6,flexWrap:"wrap",marginBottom:8}}>
      {dates.map(d=><button type="button" key={d} onClick={()=>onChange(dates.filter(x=>x!==d))} style={{background:"#eff6ff",border:"1px solid #93c5fd",borderRadius:14,padding:"4px 10px",fontSize:12,color:"#1e40af"}}>{fmtShortDate(d)} ✕</button>)}
    </div>
    <div style={{display:"flex",gap:4,alignItems:"center"}}>
      <input type="date" value={from} onChange={e=>setFrom(e.target.value)} style={box}/>〜
      <input type="date" value={to} onChange={e=>setTo(e.target.value)} style={box}/>
      <button type="button" onClick={add} style={{...S.cancelBtn,padding:"8px 10px",whiteSpace:"nowrap"}}>追加</button>
    </div>
    <div style={{fontSize:10,color:"#999",marginTop:4}}>1日だけ足すときは左の欄のみ。連続なら終了日（右）も入れます（最大62日）。</div>
  </FR>;
}

function FutureTab({jobs,saveJobs,staffList,setTab,showToast}){
  const cur=toMonth();
  const futureJobs=useMemo(()=>{
    return (jobs||[]).filter(j=>{
      if(j.status==="完了"||j.status==="キャンセル")return false;
      if(j.workDate&&j.workDate>cur+"-31")return true;
      if(j.status==="見込み"&&(!j.workDate||j.workDate>cur+"-31"))return true;
      return false;
    }).sort((a,b)=>{
      if(a.workDate&&b.workDate)return a.workDate.localeCompare(b.workDate);
      if(a.workDate)return -1;if(b.workDate)return 1;return 0;
    });
  },[jobs,cur]);

  const movedToThisMonth=useMemo(()=>{
    return (jobs||[]).filter(j=>{
      if(j.status==="完了"||j.status==="キャンセル")return false;
      if(j.workDate&&j.workDate>=cur+"-01"&&j.workDate<=cur+"-31")return true;
      return false;
    });
  },[jobs,cur]);

  const grouped=useMemo(()=>{
    const m={};
    futureJobs.forEach(j=>{
      const key=j.workDate?j.workDate.slice(0,7):"未定";
      if(!m[key])m[key]=[];m[key].push(j);
    });
    return Object.entries(m).sort(([a],[b])=>{
      if(a==="未定")return 1;if(b==="未定")return -1;return a.localeCompare(b);
    });
  },[futureJobs]);

  const moveToJobs=(job)=>{setTab("jobs");showToast(`✅ 案件管理タブで ${job.client} を確認できます`);};

  return <div style={{animation:"fadeUp .3s ease"}}>
    {movedToThisMonth.length>0&&<div style={{background:"#dbeafe",borderRadius:12,padding:"10px 14px",marginBottom:12,fontSize:12,color:"#1e40af"}}>
      📋 当月に入った案件が {movedToThisMonth.length}件 あります →
      <button onClick={()=>setTab("jobs")} style={{background:"none",border:"none",color:"#1e40af",fontWeight:700,cursor:"pointer",textDecoration:"underline",fontSize:12}}>案件管理で確認</button>
    </div>}
    {futureJobs.length===0
      ?<div style={S.empty}>来月以降の案件・見込みがありません</div>
      :grouped.map(([month,mJobs])=><div key={month} style={{marginBottom:16}}>
        <div style={{fontWeight:700,fontSize:13,color:"#8b0000",marginBottom:8,display:"flex",alignItems:"center",gap:8}}>
          📅 {month==="未定"?"日程未定":month.replace("-","年")+"月"}
          <span style={{background:"#f5eeee",color:"#888",borderRadius:10,padding:"1px 8px",fontSize:11}}>{mJobs.length}件</span>
        </div>
        <div style={{...S.tableWrap}}>
          <table className="fit f-future">
            <thead><tr>
              <th style={{textAlign:"left"}}>依頼者</th><th style={{textAlign:"left"}}>内容</th>
              <th>作業日</th><th>担当</th><th>状況</th><th style={{textAlign:"right"}}>金額</th><th></th>
            </tr></thead>
            <tbody>{mJobs.map(job=>{
              const sc=STATUS_COLOR[job.status]||STATUS_COLOR["キャンセル"];
              return <tr key={job.id}>
                <td style={{textAlign:"left",fontWeight:600,maxWidth:80,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{job.jobType==="stay"&&"🏨 "}{job.client}</td>
                <td style={{textAlign:"left",color:"#666",fontSize:11,maxWidth:90,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{job.content}</td>
                <td style={{whiteSpace:"nowrap",fontSize:11}}>{job.workDate||"未定"}</td>
                <td style={{textAlign:"center"}}><span style={{display:"inline-flex",alignItems:"center",justifyContent:"center",width:22,height:22,borderRadius:"50%",background:"#f5eeee",color:"#8b0000",fontSize:11,fontWeight:700}}>{job.staff?job.staff[0]:"?"}</span></td>
                <td><span style={{background:sc.bg,color:sc.color,border:`1px solid ${sc.border}`,borderRadius:6,padding:"2px 6px",fontSize:10,fontWeight:700,whiteSpace:"nowrap",display:"inline-block"}}>{job.status}</span></td>
                <td style={{textAlign:"right",fontWeight:600,color:"#2d6a4f",fontSize:11}}>{job.amount>0?yen(job.amount):"−"}</td>
                <td><button onClick={()=>moveToJobs(job)} style={{background:"none",border:"1px solid #ddd",borderRadius:6,fontSize:10,cursor:"pointer",color:"#888",padding:"2px 6px",whiteSpace:"nowrap"}}>詳細→</button></td>
              </tr>;
            })}</tbody>
          </table>
        </div>
      </div>)
    }
  </div>;
}

// カレンダーの色は案件の種類で分ける（打合せ・予定＝黄、宿泊＝緑、単発＝赤。見積中は薄い赤＋点線）
const calColor=j=>{
  if(j.status==="キャンセル")return {bg:"#f3f4f6",color:"#6b7280",border:"#f3f4f6"};
  if(j.status==="打合せ"||j.status==="予定")return {bg:"#fde047",color:"#713f12",border:"#fde047"};
  if(j.jobType==="stay")return {bg:"#bbf7d0",color:"#166534",border:"#bbf7d0"};
  if(j.status==="見込み"||j.status==="見積済")return {bg:"#fff1f1",color:"#b91c1c",border:"#f87171",dashed:true};
  return {bg:"#fecaca",color:"#991b1b",border:"#fecaca"};
};
const CAL_LEGEND=[["単発（確定・完了）",{status:"確定"}],["見込み・見積済",{status:"見積済"}],["打合せ・予定",{status:"打合せ"}],["宿泊清掃",{jobType:"stay"}],["キャンセル",{status:"キャンセル"}]];

const dayDiff=(a,b)=>Math.round((new Date(a+"T00:00:00")-new Date(b+"T00:00:00"))/86400000);
// 何ヶ月ごとかの判定（start は対象になる月のひとつ）
const monthHits=(r,mo)=>{
  const n=r.months||1;if(n===1)return true;
  const [y,m]=mo.split("-").map(Number),[sy,sm]=(r.start||r.from||mo).split("-").map(Number);
  return ((y-sy)*12+m-sm)%n===0;
};
// 回数が少なく見落としやすい予定（紫で表示）
const isRare=(r,p,count)=>!!r&&(r.type==="b"||r.type==="m"||p.cycle==="3"||(r.type==="f"&&((r.months||1)>1||count<=2)));
const ruleHits=(r,d)=>{
  const k=ymdLocal(d);
  if(r.from&&k<r.from)return false;
  if(r.type==="w")return (r.days||[]).includes(d.getDay());
  if(r.type==="b")return !!r.base&&dayDiff(k,r.base)>=0&&dayDiff(k,r.base)%(7*(r.weeks||2))===0;
  if(r.type==="m"){
    if(!monthHits(r,k.slice(0,7)))return false;
    const last=new Date(d.getFullYear(),d.getMonth()+1,0).getDate();
    if(r.nth==="d")return d.getDate()===Math.min(Number(r.md)||1,last);
    if(d.getDay()!==Number(r.day))return false;
    return r.nth==="last"?d.getDate()+7>last:Math.ceil(d.getDate()/7)===Number(r.nth);
  }
  return false;
};
// 表示する月と前後の月の日常清掃を組み立てる。ov は「その回だけ」の移動・休み・担当変更
function buildDaily(daily,y,m){
  const {plan,props,isActive}=daily;const list=[];
  const start=new Date(y,m-2,1),end=new Date(y,m+1,0);
  const add=(p,key,date,staff,extra={})=>list.push({key,pid:p.id,name:p.name,date,staff,rare:isRare(plan.rules[p.id],p,daily.count(p,date.slice(0,7))),...extra});
  props.forEach(p=>{
    const r=plan.rules[p.id];if(!r)return;
    for(let d=new Date(start);d<=end;d.setDate(d.getDate()+1)){
      const k=ymdLocal(d);
      if(!ruleHits(r,d)||!isActive(p,k.slice(0,7)))continue;
      const key=`${p.id}_${k}`,o=plan.ov[key]||{};
      add(p,key,o.date||k,o.staff||r.staff||"ねこのて",{skip:!!o.skip,changed:!!plan.ov[key]});
    }
  });
  plan.extra.forEach(e=>{const p=props.find(x=>x.id===e.pid);if(p)add(p,e.id,e.date,e.staff,{isExtra:true});});
  return list;
}

const OFF_STYLE={background:"#475569",color:"#fff"};
function OffModal({daily,target,onClose}){
  const {plan,save}=daily;
  const fixed=["公文","広田"];
  const [who,setWho]=useState(target.who?(fixed.includes(target.who)?target.who:"その他"):"");
  const [other,setOther]=useState(target.who&&!fixed.includes(target.who)?target.who:"");
  const [from,setFrom]=useState(target.from||target.date);
  const [to,setTo]=useState(target.to||target.from||target.date);
  const [note,setNote]=useState(target.note||"");
  const name=who==="その他"?(other.trim()||"その他"):who;
  const ok=name&&from&&to&&to>=from;
  const rest=(plan.off||[]).filter(o=>o.id!==target.id);
  const done=off=>{save({...plan,off});onClose();};
  return <div onClick={onClose} style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.4)",zIndex:2000,display:"flex",alignItems:"center",justifyContent:"center",padding:16}}>
    <div onClick={e=>e.stopPropagation()} style={{background:"#fff",borderRadius:12,padding:16,width:"100%",maxWidth:340}}>
      <div style={{fontWeight:700,marginBottom:10}}>🌴 {target.id?"休みを編集":"休みを登録"}</div>
      <FR label="① だれが"><div style={{display:"flex",gap:6}}>{[...fixed,"その他"].map(n=><button key={n} onClick={()=>setWho(n)} style={{flex:1,padding:"9px 0",borderRadius:8,border:"1px solid #475569",background:who===n?"#475569":"#fff",color:who===n?"#fff":"#475569",fontWeight:700}}>{n}</button>)}</div></FR>
      {who==="その他"&&<FR label="名前"><input type="text" value={other} onChange={e=>setOther(e.target.value)} placeholder="名前を入力"/></FR>}
      <FR label="② いつから"><input type="date" value={from} onChange={e=>{setFrom(e.target.value);if(to<e.target.value||to===from)setTo(e.target.value);}}/></FR>
      <FR label="いつまで（1日だけならそのまま）"><input type="date" value={to} min={from} onChange={e=>setTo(e.target.value)}/></FR>
      <FR label="メモ（なくてもOK）"><input type="text" value={note} onChange={e=>setNote(e.target.value)} placeholder="午前のみ など"/></FR>
      <button disabled={!ok} onClick={()=>done([...rest,{id:target.id||`o${Date.now()}`,who:name,from,to,note:note.trim()}])} style={{...S.saveBtn,width:"100%",opacity:ok?1:0.4}}>{target.id?"更新":"登録"}</button>
      {target.id&&<button style={{...S.cancelBtn,width:"100%",marginTop:8}} onClick={()=>done(rest)}>削除</button>}
      <button style={{...S.cancelBtn,width:"100%",marginTop:8}} onClick={onClose}>閉じる</button>
    </div>
  </div>;
}

function DailyModal({daily,target,onClose,onOff}){
  const {plan,save,props,staff}=daily;
  const [date,setDate]=useState(target.date);
  const [who,setWho]=useState(target.staff||"ねこのて");
  const [pid,setPid]=useState("");
  const done=v=>{save(v);onClose();};
  const btn={...S.cancelBtn,width:"100%",marginTop:8};
  const apply=()=>{
    if(!date)return;
    if(!target.key){
      const p=props.find(x=>String(x.id)===pid);if(!p)return;
      done({...plan,extra:[...plan.extra,{id:`x${Date.now()}`,pid:p.id,date,staff:who}]});
    }else if(target.isExtra)done({...plan,extra:plan.extra.map(e=>e.id===target.key?{...e,date,staff:who}:e)});
    else done({...plan,ov:{...plan.ov,[target.key]:{date,staff:who,skip:false}}});
  };
  const reset=()=>{const ov={...plan.ov};delete ov[target.key];done({...plan,ov});};
  return <div onClick={onClose} style={{position:"fixed",inset:0,background:"rgba(0,0,0,0.4)",zIndex:2000,display:"flex",alignItems:"center",justifyContent:"center",padding:16}}>
    <div onClick={e=>e.stopPropagation()} style={{background:"#fff",borderRadius:12,padding:16,width:"100%",maxWidth:340}}>
      {!target.key&&<button onClick={onOff} style={{...OFF_STYLE,width:"100%",border:"none",borderRadius:8,padding:"10px 0",fontWeight:700,marginBottom:12}}>🌴 この日の休みを登録</button>}
      <div style={{fontWeight:700,marginBottom:10}}>{target.key?`🧹 ${target.name}`:"🧹 日常清掃を追加"}</div>
      {!target.key&&<FR label="物件"><select value={pid} onChange={e=>setPid(e.target.value)} style={{width:"100%"}}><option value="">選んでください</option>{props.map(p=><option key={p.id} value={String(p.id)}>{p.name}</option>)}</select></FR>}
      <FR label="日付"><input type="date" value={date} onChange={e=>setDate(e.target.value)}/></FR>
      <FR label="担当"><select value={who} onChange={e=>setWho(e.target.value)} style={{width:"100%"}}>{[...new Set(["ねこのて",...staff])].map(n=><option key={n}>{n}</option>)}</select></FR>
      <button onClick={apply} style={{...S.saveBtn,width:"100%"}}>{target.key?"この回を更新":"追加"}</button>
      {target.key&&!target.isExtra&&!target.skip&&<button style={btn} onClick={()=>done({...plan,ov:{...plan.ov,[target.key]:{date:target.date,staff:who,skip:true}}})}>この回は休み</button>}
      {target.changed&&<button style={btn} onClick={reset}>元の予定に戻す</button>}
      {target.isExtra&&<button style={btn} onClick={()=>done({...plan,extra:plan.extra.filter(e=>e.id!==target.key)})}>削除</button>}
      <button style={btn} onClick={onClose}>閉じる</button>
    </div>
  </div>;
}

function DailyRules({daily}){
  const {plan,save,props,staff,count}=daily;
  const set=(id,patch)=>{
    const rules={...plan.rules};
    const r={type:"",days:[],nth:1,day:1,base:"",staff:"ねこのて",from:ymdLocal(new Date()).slice(0,8)+"01",...rules[id],...patch};
    if(r.type)rules[id]=r;else delete rules[id];
    save({...plan,rules});
  };
  return <div style={{padding:"8px 6px"}}>
    {props.map(p=>{const r=plan.rules[p.id]||{};return <div key={p.id} style={{borderTop:"1px solid #eee",padding:"8px 0",fontSize:12}}>
      <div style={{fontWeight:700,marginBottom:4}}>{p.name}<span style={{color:"#888",fontWeight:400}}>（月{count(p,ymdLocal(new Date()).slice(0,7))}回）</span></div>
      <div style={{display:"flex",gap:6}}>
        <select value={r.type||""} onChange={e=>set(p.id,{type:e.target.value})} style={{flex:1}}>
          <option value="">表示しない</option><option value="w">毎週</option><option value="b">数週間に1回</option><option value="m">毎月・数ヶ月ごと</option><option value="f">曜日指定なし</option>
        </select>
        {r.type&&<select value={r.staff} onChange={e=>set(p.id,{staff:e.target.value})} style={{flex:1}}>{[...new Set(["ねこのて",...staff])].map(n=><option key={n}>{n}</option>)}</select>}
      </div>
      {r.type==="w"&&<div style={{display:"flex",gap:3,marginTop:6}}>{WEEKDAYS.map((w,i)=>{const on=(r.days||[]).includes(i);return <button key={w} onClick={()=>set(p.id,{days:on?r.days.filter(x=>x!==i):[...(r.days||[]),i]})} style={{flex:1,padding:"6px 0",borderRadius:6,border:"1px solid #93c5fd",background:on?"#bfdbfe":"#fff",fontSize:12}}>{w}</button>;})}</div>}
      {r.type==="b"&&<div style={{marginTop:6}}>
        <select value={r.weeks||2} onChange={e=>set(p.id,{weeks:Number(e.target.value)})} style={{width:"100%",marginBottom:6}}>{[2,3,4,5,6,8].map(n=><option key={n} value={n}>{n}週間に1回</option>)}</select>
        基準日（この日から数える）<input type="date" value={r.base||""} onChange={e=>set(p.id,{base:e.target.value})}/>
      </div>}
      {(r.type==="m"||r.type==="f")&&<div style={{display:"flex",gap:6,marginTop:6,alignItems:"center",flexWrap:"wrap"}}>
        <select value={r.months||1} onChange={e=>set(p.id,{months:Number(e.target.value),start:r.start||ymdLocal(new Date()).slice(0,7)})} style={{flex:1}}>{[1,2,3,4,6,12].map(n=><option key={n} value={n}>{n===1?"毎月":n===12?"年1回":`${n}ヶ月ごと`}</option>)}</select>
        {(r.months||1)>1&&<label style={{flex:1}}>対象の月<input type="month" value={r.start||""} onChange={e=>set(p.id,{start:e.target.value})}/></label>}
      </div>}
      {r.type==="m"&&<div style={{display:"flex",gap:6,marginTop:6}}>
        <select value={r.nth} onChange={e=>set(p.id,{nth:e.target.value==="d"||e.target.value==="last"?e.target.value:Number(e.target.value)})} style={{flex:1}}>{[1,2,3,4,5].map(n=><option key={n} value={n}>第{n}</option>)}<option value="last">最終</option><option value="d">日付で指定</option></select>
        {r.nth==="d"
          ?<select value={r.md||1} onChange={e=>set(p.id,{md:Number(e.target.value)})} style={{flex:1}}>{Array.from({length:31},(_,i)=>i+1).map(n=><option key={n} value={n}>{n}日</option>)}</select>
          :<select value={r.day} onChange={e=>set(p.id,{day:Number(e.target.value)})} style={{flex:1}}>{WEEKDAYS.map((w,i)=><option key={w} value={i}>{w}曜日</option>)}</select>}
      </div>}
    </div>;})}
  </div>;
}

function CalendarView({daily,jobs,calMonth,setCalMonth,onClickJob}){
  const [y,m]=calMonth.split("-").map(Number);
  const lead=new Date(y,m-1,1).getDay(); // 日曜はじまり
  const total=Math.ceil((lead+new Date(y,m,0).getDate())/7)*7;
  const prev=()=>setCalMonth(m===1?`${y-1}-12`:`${y}-${String(m-1).padStart(2,"0")}`);
  const next=()=>setCalMonth(m===12?`${y+1}-01`:`${y}-${String(m+1).padStart(2,"0")}`);
  const jobsByDate=useMemo(()=>{
    const map={};
    (jobs||[]).forEach(j=>{if(!j.workDate)return;(map[j.workDate]=map[j.workDate]||[]).push(j);});
    Object.values(map).forEach(l=>l.sort((a,b)=>(a.startTime||"").localeCompare(b.startTime||"")));
    return map;
  },[jobs]);
  const cells=Array.from({length:total},(_,i)=>new Date(y,m-1,1-lead+i));
  const today=ymdLocal(new Date());
  const [target,setTarget]=useState(null);
  const [showRules,setShowRules]=useState(false);
  const [mode,setMode]=useState("month");
  const [offTarget,setOffTarget]=useState(null);
  const offOn=key=>(daily.plan.off||[]).filter(o=>o.from<=key&&key<=o.to);
  useEffect(()=>{if(mode==="list")document.getElementById(`cal-${ymdLocal(new Date())}`)?.scrollIntoView({block:"start"});},[mode]);
  const dailyList=buildDaily(daily,y,m);
  // 曜日指定なしの物件：この月の残り回数
  const unplaced=daily.props.filter(p=>daily.plan.rules[p.id]?.type==="f"&&monthHits(daily.plan.rules[p.id],calMonth)&&daily.isActive(p,calMonth))
    .map(p=>({p,left:daily.count(p,calMonth)-dailyList.filter(x=>x.pid===p.id&&x.date.startsWith(calMonth)).length}))
    .filter(x=>x.left>0);
  const dayColor=w=>w===0?"#e03030":w===6?"#2563eb":"#333";
  return <div style={{background:"#fff",borderRadius:12,padding:"8px 2px",marginBottom:12}}>
    <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",padding:"0 6px 6px"}}>
      <button onClick={prev} style={{...S.cancelBtn,padding:"4px 14px"}}>＜</button>
      <span style={{fontWeight:700,fontSize:16}}>{y}年{m}月</span>
      <button onClick={next} style={{...S.cancelBtn,padding:"4px 14px"}}>＞</button>
    </div>
    <div style={{display:"flex",background:"#f0f0f0",borderRadius:10,padding:3,margin:"0 4px 8px"}}>
      {[["month","月"],["list","一覧"]].map(([k,label])=><button key={k} onClick={()=>setMode(k)} style={{flex:1,border:"none",borderRadius:8,padding:"7px 0",fontSize:12,cursor:"pointer",background:mode===k?"#fff":"transparent",color:mode===k?"#c0392b":"#777",fontWeight:mode===k?700:500}}>{label}</button>)}
    </div>
    {unplaced.length>0&&<div style={{fontSize:11,padding:"0 6px 6px",color:"#1e3a8a"}}>未配置：{unplaced.map(x=>`${x.p.name} あと${x.left}回`).join("、")}（日付をタップして追加）</div>}
    <div style={{padding:"0 4px 8px"}}><button onClick={()=>setOffTarget({date:today})} style={{...OFF_STYLE,width:"100%",border:"none",borderRadius:8,padding:"9px 0",fontSize:13,fontWeight:700,cursor:"pointer"}}>🌴 ＋ 休みを登録</button></div>
    {mode==="list"&&<div style={{padding:"0 6px"}}>
      {cells.filter(dt=>dt.getMonth()===m-1).map(dt=>{
        const key=ymdLocal(dt),isToday=key===today;
        const dayJobs=jobsByDate[key]||[],dayDaily=dailyList.filter(x=>x.date===key);
        const dayOff=offOn(key);
        if(!dayJobs.length&&!dayDaily.length&&!dayOff.length&&!isToday)return null;
        const bar={borderRadius:6,padding:"9px 10px",marginBottom:6,fontSize:13,fontWeight:700,cursor:"pointer"};
        return <div key={key} id={`cal-${key}`} style={{display:"flex",gap:8,padding:"10px 0 4px",borderTop:"1px solid #eee",scrollMarginTop:60}}>
          <div onClick={()=>setTarget({date:key})} style={{width:34,textAlign:"center",flexShrink:0,cursor:"pointer",color:dayColor(dt.getDay())}}>
            <div style={{fontSize:10}}>{WEEKDAYS[dt.getDay()]}</div>
            <div style={{fontSize:18,lineHeight:"30px",borderRadius:15,background:isToday?"#e03030":"transparent",color:isToday?"#fff":"inherit"}}>{dt.getDate()}</div>
          </div>
          <div style={{flex:1,minWidth:0}}>
            {dayOff.map(o=><div key={o.id} onClick={()=>setOffTarget(o)} style={{...bar,...OFF_STYLE}}>休み　{o.who}{o.note?`（${o.note}）`:""}</div>)}
            {dayJobs.map(j=>{const sc=calColor(j);return <div key={j.id} onClick={()=>onClickJob(j)} style={{...bar,background:sc.bg,color:sc.color,border:`1px ${sc.dashed?"dashed":"solid"} ${sc.border}`,textDecoration:j.status==="キャンセル"?"line-through":"none"}}>
              {GCAL_STAFF_PREFIX[j.staff]??""}{[j.client,j.content].filter(Boolean).join(" ")}
              {j.startTime&&<div style={{fontSize:11,fontWeight:500}}>{j.startTime}{j.endTime?` – ${j.endTime}`:""}</div>}
            </div>;})}
            {dayDaily.map(x=><div key={x.key} onClick={()=>setTarget(x)} style={{...bar,background:x.skip?"#f3f4f6":x.rare?"#7c3aed":"#bfdbfe",color:x.skip?"#9ca3af":x.rare?"#fff":"#1e3a8a",textDecoration:x.skip?"line-through":"none"}}>{GCAL_STAFF_PREFIX[x.staff]??x.staff?.slice(0,1)}{x.name} 日常清掃</div>)}
            {!dayJobs.length&&!dayDaily.length&&!dayOff.length&&<div style={{fontSize:12,color:"#999",padding:"8px 0"}}>予定なし</div>}
          </div>
        </div>;
      })}
    </div>}
    {mode==="month"&&<div style={{display:"grid",gridTemplateColumns:"repeat(7,minmax(0,1fr))"}}>
      {[0,1,2,3,4,5,6].map(w=><div key={w} style={{textAlign:"center",fontSize:10,color:dayColor(w),padding:"3px 0"}}>{WEEKDAYS[w]}</div>)}
      {cells.map(dt=>{
        const key=ymdLocal(dt);
        const inMonth=dt.getMonth()===m-1;
        const isToday=key===today;
        return <div key={key} onClick={()=>setTarget({date:key})} style={{minHeight:82,minWidth:0,padding:"3px 1px",borderTop:"1px solid #eee",background:isToday?"#fff1f1":"transparent",opacity:inMonth?1:0.4}}>
          <div style={{textAlign:"center",marginBottom:2}}>
            <span style={{display:"inline-block",minWidth:18,lineHeight:"18px",borderRadius:9,fontSize:11,fontWeight:700,background:isToday?"#e03030":"transparent",color:isToday?"#fff":dayColor(dt.getDay())}}>{dt.getDate()}</span>
          </div>
          {offOn(key).map(o=><div key={o.id} onClick={e=>{e.stopPropagation();setOffTarget(o);}} style={{...OFF_STYLE,fontSize:9,fontWeight:700,lineHeight:"16px",textAlign:"center",border:"1px solid transparent",borderRadius:3,marginBottom:2,cursor:"pointer",overflow:"hidden",whiteSpace:"nowrap"}}>休 {o.who}</div>)}
          {(jobsByDate[key]||[]).map(j=>{const sc=calColor(j);return <div key={j.id} onClick={e=>{e.stopPropagation();onClickJob(j);}} style={{fontSize:9,fontWeight:700,lineHeight:"16px",letterSpacing:"-0.3px",textAlign:"center",background:sc.bg,color:sc.color,border:`1px ${sc.dashed?"dashed":"solid"} ${sc.border}`,borderRadius:3,marginBottom:2,cursor:"pointer",overflow:"hidden",whiteSpace:"nowrap",textDecoration:j.status==="キャンセル"?"line-through":"none"}}>{j.client||j.content}</div>;})}
          {dailyList.filter(x=>x.date===key).map(x=><div key={x.key} onClick={e=>{e.stopPropagation();setTarget(x);}} style={{fontSize:9,fontWeight:700,lineHeight:"16px",letterSpacing:"-0.3px",textAlign:"center",background:x.skip?"#f3f4f6":x.rare?"#7c3aed":"#bfdbfe",color:x.skip?"#9ca3af":x.rare?"#fff":"#1e3a8a",textDecoration:x.skip?"line-through":"none",border:"1px solid transparent",borderRadius:3,marginBottom:2,cursor:"pointer",overflow:"hidden",whiteSpace:"nowrap"}}>{GCAL_STAFF_PREFIX[x.staff]??x.staff?.slice(0,1)}{x.name}</div>)}
        </div>;
      })}
    </div>}
    <div style={{display:"flex",gap:4,flexWrap:"wrap",padding:"8px 4px 0"}}>
      <span style={{background:"#bfdbfe",color:"#1e3a8a",borderRadius:4,padding:"1px 6px",fontSize:9}}>日常清掃</span>
      <span style={{background:"#7c3aed",color:"#fff",borderRadius:4,padding:"1px 6px",fontSize:9}}>日常（回数少）</span>
      <span style={{...OFF_STYLE,borderRadius:4,padding:"1px 6px",fontSize:9}}>休み</span>
      {CAL_LEGEND.map(([label,j])=>{const sc=calColor(j);return <span key={label} style={{background:sc.bg,color:sc.color,border:`1px ${sc.dashed?"dashed":"solid"} ${sc.border}`,borderRadius:4,padding:"1px 6px",fontSize:9}}>{label}</span>;})}
    </div>
    <button onClick={()=>setShowRules(!showRules)} style={{...S.cancelBtn,width:"100%",marginTop:10}}>⚙ 日常清掃の繰り返し設定{showRules?"を閉じる":""}</button>
    {showRules&&<DailyRules daily={daily}/>}
    {target&&<DailyModal daily={daily} target={target} onClose={()=>setTarget(null)} onOff={()=>{setOffTarget({date:target.date});setTarget(null);}}/>}
    {offTarget&&<OffModal daily={daily} target={offTarget} onClose={()=>setOffTarget(null)}/>}
  </div>;
}

// ══════════════════════════════════════════
// 👥 顧客タブ（メモ欄追加）
// ══════════════════════════════════════════
const CUSTOMER_TYPES = ["法人","個人"];
function CustomersTab({customers,saveCustomers,jobs,showToast}){
  const [selected,setSelected]=useState(null);
  const [editMode,setEditMode]=useState(false);
  const [typeFilter,setTypeFilter]=useState("すべて");
  const [form,setForm]=useState({name:"",type:"個人",address:"",phone:"",memo:""});
  const custJobs=useMemo(()=>{if(!selected)return[];return (jobs||[]).filter(j=>j.client===selected.name).sort((a,b)=>(b.createdAt||0)-(a.createdAt||0));},[selected,jobs]);
  const saveEdit=async()=>{
    if(!form.name){showToast("⚠ 顧客名は必須");return;}
    if(selected)await saveCustomers((customers||[]).map(c=>c.id===selected.id?{...c,...form}:c));
    else await saveCustomers([...(customers||[]),{id:Date.now(),...form}]);
    setEditMode(false);setSelected(null);showToast("✅ 保存しました");
  };
  const del=async id=>{if(!confirm("削除しますか？"))return;await saveCustomers((customers||[]).filter(c=>c.id!==id));setSelected(null);showToast("🗑 削除しました");};
  const visibleCustomers=useMemo(()=>(customers||[])
    .filter(c=>typeFilter==="すべて"||(c.type||"個人")===typeFilter)
    .sort((a,b)=>(a.name||"").localeCompare(b.name||"","ja")),
  [customers,typeFilter]);

  if(editMode)return <div style={{animation:"fadeUp .3s ease"}}>
    <div style={S.card}>
      <div style={{fontWeight:700,fontSize:15,color:"#8b0000",marginBottom:14}}>{selected?"✏️ 顧客を編集":"➕ 顧客を追加"}</div>
      <FR label="種別">
        <div style={{display:"flex",gap:8}}>
          {CUSTOMER_TYPES.map(t=><button key={t} type="button" onClick={()=>setForm({...form,type:t})}
            style={{...S.seg,...(form.type===t?{background:t==="法人"?"#eff6ff":"#fff5f5",borderColor:t==="法人"?"#1e6091":"#c0392b",color:t==="法人"?"#1e6091":"#c0392b",fontWeight:700}:{})}}>{t==="法人"?"🏢 法人":"🙋 個人"}</button>)}
        </div>
      </FR>
      <FR label="顧客名"><input type="text" value={form.name} onChange={e=>setForm({...form,name:e.target.value})} placeholder="鳥井さん／株式会社〇〇"/></FR>
      <FR label="住所"><input type="text" value={form.address} onChange={e=>setForm({...form,address:e.target.value})} placeholder="福岡市中央区…"/></FR>
      <FR label="電話番号"><input type="tel" value={form.phone} onChange={e=>setForm({...form,phone:e.target.value})} placeholder="090-xxxx-xxxx"/></FR>
      <FR label="メモ"><textarea value={form.memo||""} onChange={e=>setForm({...form,memo:e.target.value})} rows={3} placeholder="アレルギー・鍵の場所・注意事項など" style={{width:"100%",border:"1.5px solid #e0d0d0",borderRadius:8,padding:"7px 10px",fontSize:13,resize:"vertical",outline:"none"}}/></FR>
      <div style={{display:"flex",gap:8,marginTop:4}}><button style={S.cancelBtn} onClick={()=>setEditMode(false)}>キャンセル</button><button style={S.saveBtn} onClick={saveEdit}>保存</button></div>
    </div>
  </div>;

  if(selected)return <div style={{animation:"fadeUp .3s ease"}}>
    <button onClick={()=>setSelected(null)} style={{...S.cancelBtn,marginBottom:12,fontSize:12}}>← 一覧に戻る</button>
    <div style={{...S.card,marginBottom:12}}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start"}}>
        <div style={{flex:1,minWidth:0}}>
          <div style={{display:"flex",alignItems:"center",gap:8}}>
            <div style={{fontWeight:700,fontSize:18}}>{selected.name}</div>
            <span style={{fontSize:11,fontWeight:700,borderRadius:20,padding:"2px 10px",background:(selected.type||"個人")==="法人"?"#eff6ff":"#fff5f5",color:(selected.type||"個人")==="法人"?"#1e6091":"#c0392b"}}>{(selected.type||"個人")==="法人"?"🏢 法人":"🙋 個人"}</span>
          </div>
          {selected.address&&<div style={{fontSize:12,color:"#888",marginTop:4}}>📍 {selected.address}</div>}
          {selected.phone&&<a href={`tel:${selected.phone}`} style={{display:"block",fontSize:12,color:"#c0392b",marginTop:4,textDecoration:"none"}}>📞 {selected.phone}</a>}
          {selected.memo&&<div style={{marginTop:10,background:"#faf8f5",borderRadius:8,padding:"10px 12px"}}>
            <div style={{fontSize:10,color:"#aaa",marginBottom:4}}>📝 メモ</div>
            <div style={{fontSize:13,color:"#555",lineHeight:1.7,whiteSpace:"pre-wrap"}}>{selected.memo}</div>
          </div>}
        </div>
        <div style={{display:"flex",gap:8,marginLeft:8,flexShrink:0}}>
          <button onClick={()=>{setForm({name:selected.name,type:selected.type||"個人",address:selected.address||"",phone:selected.phone||"",memo:selected.memo||""});setEditMode(true);}} style={{...S.cancelBtn,padding:"6px 12px",fontSize:11}}>✏️</button>
          <button onClick={()=>del(selected.id)} style={{...S.cancelBtn,padding:"6px 12px",fontSize:11,color:"#e74c3c"}}>✕</button>
        </div>
      </div>
    </div>
    <div style={S.sTitle}>📋 案件履歴（{custJobs.length}件）</div>
    {custJobs.length===0?<div style={S.empty}>案件履歴がありません</div>:custJobs.map(j=>{
      const sc=STATUS_COLOR[j.status]||{};
      return <div key={j.id} style={{...S.card,marginBottom:8}}>
        <div style={{display:"flex",justifyContent:"space-between",marginBottom:6}}>
          <span style={{fontWeight:600,fontSize:13}}>{j.content}</span>
          <span style={{background:sc.bg,color:sc.color,border:`1px solid ${sc.border}`,borderRadius:6,padding:"2px 8px",fontSize:11,fontWeight:700}}>{j.status}</span>
        </div>
        <div style={{display:"flex",gap:10,fontSize:11,color:"#888",flexWrap:"wrap"}}>
          {j.workDate&&<span>📅 {j.workDate}</span>}
          {j.staff&&<span>👤 {j.staff}</span>}
          {j.amount>0&&<span style={{color:"#2d6a4f",fontWeight:700}}>¥{Number(j.amount).toLocaleString()}</span>}
        </div>
        {j.memo&&<div style={{fontSize:11,color:"#999",marginTop:6}}>{j.memo}</div>}
      </div>;
    })}
  </div>;

  return <div style={{animation:"fadeUp .3s ease"}}>
    <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:12,flexWrap:"wrap",gap:8}}>
      <div style={{display:"flex",gap:6,flexWrap:"wrap"}}>
        {["すべて",...CUSTOMER_TYPES].map(t=><button key={t} onClick={()=>setTypeFilter(t)} style={{
          padding:"5px 12px",borderRadius:20,border:"1.5px solid",fontSize:11,cursor:"pointer",fontWeight:600,
          background:typeFilter===t?"#c0392b":"#fff",color:typeFilter===t?"#fff":"#888",borderColor:typeFilter===t?"#c0392b":"#ddd"
        }}>{t}</button>)}
      </div>
      <button onClick={()=>{setSelected(null);setForm({name:"",type:"個人",address:"",phone:"",memo:""});setEditMode(true);}} style={{...S.saveBtn,width:"auto",padding:"8px 16px",fontSize:12}}>＋ 顧客を追加</button>
    </div>
    <div style={{fontSize:12,color:"#888",marginBottom:8}}>{visibleCustomers.length}件の顧客</div>
    {visibleCustomers.length===0?<div style={S.empty}>顧客データがありません<br/><span style={{fontSize:11}}>案件管理で案件を追加すると自動で登録されます</span></div>
    :visibleCustomers.map(c=>{
      const cj=(jobs||[]).filter(j=>j.client===c.name);
      const lj=cj.sort((a,b)=>(b.createdAt||0)-(a.createdAt||0))[0];
      return <div key={c.id} onClick={()=>setSelected(c)} style={{...S.card,cursor:"pointer",marginBottom:8}}>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"center"}}>
          <div style={{flex:1,minWidth:0}}>
            <div style={{display:"flex",alignItems:"center",gap:6}}>
              <div style={{fontWeight:700,fontSize:14}}>{c.name}</div>
              <span style={{fontSize:10,fontWeight:700,borderRadius:20,padding:"1px 8px",background:(c.type||"個人")==="法人"?"#eff6ff":"#fff5f5",color:(c.type||"個人")==="法人"?"#1e6091":"#c0392b"}}>{c.type||"個人"}</span>
            </div>
            {c.phone&&<a href={`tel:${c.phone}`} onClick={e=>e.stopPropagation()} style={{fontSize:11,color:"#c0392b",textDecoration:"none"}}>📞 {c.phone}</a>}
            {c.address&&<div style={{fontSize:11,color:"#888",marginTop:2}}>📍 {c.address.length>20?c.address.slice(0,20)+"…":c.address}</div>}
            {c.memo&&<div style={{fontSize:11,color:"#aaa",marginTop:2,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>📝 {c.memo.length>24?c.memo.slice(0,24)+"…":c.memo}</div>}
          </div>
          <div style={{textAlign:"right",fontSize:11,color:"#aaa",flexShrink:0,marginLeft:8}}>
            <div>案件 {cj.length}件</div>
            {lj&&<div>最終: {lj.workDate||"日付なし"}</div>}
          </div>
        </div>
      </div>;
    })}
  </div>;
}

function CleaningTab({month,props,staffList,cleanData,saveClean,monthCntData,saveMonthCnt,carryOver}){
  const names=stNames(staffList);
  const dn=stSelectNames(staffList);
  const [memoPopup,setMemoPopup]=useState(null);
  const getMc=pid=>monthCntData[mcKey(month,pid)]??(props.find(p=>p.id===pid)?.cnt||0);
  const getC=(pid,st)=>dailyCnt(cleanData,month,pid,st,getMc(pid),names);
  const setMc=useCallback(async(pid,num)=>{await saveMonthCnt({...monthCntData,[mcKey(month,pid)]:num});},[month,monthCntData,saveMonthCnt]);
  const setC=async(pid,st,num)=>{
    if(num===getC(pid,st))return;
    const k=cdKey(month,pid,st);
    await saveClean({...cleanData,[k]:num,...(st==="ねこのて"?{[k+"-manual"]:1}:{})});
  };
  const getPropSales=useCallback(p=>{const mc=getMc(p.id);const counts={};names.forEach(st=>counts[st]=getC(p.id,st));return calcStaffSales(p.fee,mc,counts,names);},[month,props,staffList,cleanData,monthCntData]);
  const stTotal=st=>props.reduce((s,p)=>{const sales=getPropSales(p);return s+(sales[names.indexOf(st)]||0);},0);
  const grand=names.reduce((s,st)=>s+stTotal(st),0);
  const hasMemo=p=>p.address||p.callNo||p.note;
  return <div style={{animation:"fadeUp .3s ease"}}>
    <div style={S.ctrlRow}><button style={S.redBtn} onClick={carryOver}>📋 翌月コピー</button></div>
    <div style={S.staffBar}>
      {dn.map(st=><div key={st} style={S.staffCell}><div style={S.staffLabel}>{st}</div><div style={S.staffAmt}>{yen(stTotal(st))}</div></div>)}
      <div style={{...S.staffCell,background:"#c0392b",border:"none"}}><div style={{...S.staffLabel,color:"rgba(255,255,255,0.7)"}}>合計</div><div style={{...S.staffAmt,color:"#fff"}}>{yen(grand)}</div></div>
    </div>
    <div style={S.tableWrap}><table className="fit">
      <thead><tr>
        <th style={{textAlign:"left"}}>物件名</th><th style={{width:34}}>月回</th>
        {dn.map(st=><th key={st} style={{width:52}}>{st}</th>)}
        <th style={{width:54}}>物件計</th>
      </tr></thead>
      <tbody>{props.map(p=>{
        const mc=getMc(p.id);const sales=getPropSales(p);
        const totalCnt=names.reduce((s,st)=>s+getC(p.id,st),0);
        const propTotal=sales.reduce((a,b)=>a+b,0);
        return <tr key={p.id}>
          <td style={{textAlign:"left"}} onClick={()=>hasMemo(p)&&setMemoPopup(p)}>{p.name}{hasMemo(p)&&"📍"}<div style={{color:"#999"}}>{yen(p.fee)}</div></td>
          <td><NumInput value={mc} onCommit={num=>setMc(p.id,num)} min={1} style={{textAlign:"center",padding:"4px 0"}}/></td>
          {dn.map(st=><td key={st}><NumInput value={getC(p.id,st)} onCommit={num=>setC(p.id,st,num)} min={0} style={{textAlign:"center",padding:"4px 0"}}/><div style={{color:"#2d6a4f",fontWeight:600}}>{yen(sales[names.indexOf(st)])}</div></td>)}
          <td style={{fontWeight:700,color:totalCnt===mc&&mc>0?"#2d6a4f":"#333"}}>{yen(propTotal)}</td>
        </tr>;
      })}</tbody>
      <tfoot><tr style={{background:"#fff5f5",fontWeight:700}}>
        <td colSpan={2}>合計</td>
        {dn.map(st=><td key={st}>{yen(stTotal(st))}</td>)}
        <td>{yen(grand)}</td>
      </tr></tfoot>
    </table></div>

    {memoPopup&&<div style={S.modalBg} onClick={()=>setMemoPopup(null)}>
      <div style={{...S.modal,paddingBottom:32}} onClick={e=>e.stopPropagation()}>
        <div style={{fontWeight:700,fontSize:16,color:"#8b0000",marginBottom:16}}>📍 {memoPopup.name}</div>
        {memoPopup.address&&<div style={{marginBottom:12}}>
          <div style={{fontSize:11,color:"#aaa",marginBottom:4}}>住所</div>
          <div style={{fontSize:14,fontWeight:500,color:"#333",background:"#faf8f5",borderRadius:8,padding:"10px 12px",lineHeight:1.6}}>{memoPopup.address}</div>
          <a href={`https://maps.google.com/?q=${encodeURIComponent(memoPopup.address)}`} target="_blank" rel="noreferrer"
            style={{display:"inline-block",marginTop:6,fontSize:12,color:"#1e40af",textDecoration:"none",background:"#dbeafe",borderRadius:6,padding:"4px 10px"}}>
            🗺 Googleマップで開く
          </a>
        </div>}
        {memoPopup.callNo&&<div style={{marginBottom:12}}>
          <div style={{fontSize:11,color:"#aaa",marginBottom:4}}>呼出番号</div>
          <div style={{fontSize:16,fontWeight:700,color:"#8b0000",background:"#fff5f5",borderRadius:8,padding:"10px 12px"}}>{memoPopup.callNo}</div>
        </div>}
        {memoPopup.note&&<div style={{marginBottom:12}}>
          <div style={{fontSize:11,color:"#aaa",marginBottom:4}}>メモ</div>
          <div style={{fontSize:13,color:"#555",background:"#faf8f5",borderRadius:8,padding:"10px 12px",lineHeight:1.7,whiteSpace:"pre-wrap"}}>{memoPopup.note}</div>
        </div>}
        <button style={{...S.cancelBtn,width:"100%",marginTop:8}} onClick={()=>setMemoPopup(null)}>閉じる</button>
      </div>
    </div>}
  </div>;
}

function CasesTab({month,cases,staffList,saveCases,showToast,customers,dailyProps,stayProps,stayClean,stayExtra,cleanData,monthCntData}){
  const names=stNames(staffList);
  const selNames=stSelectNames(staffList);
  const blank=()=>({date:toDay(),name:"",customerId:"",customerName:"",staff:selNames[0]||"",payment:"現金",amount:""});
  const [form,setForm]=useState(blank());const [editId,setEditId]=useState(null);
  const filtered=useMemo(()=>(cases||[]).filter(c=>c.date.startsWith(month)).sort((a,b)=>b.date.localeCompare(a.date)),[cases,month]);
  const total=filtered.reduce((s,c)=>s+c.amount,0);
  const cashT=filtered.filter(c=>c.payment==="現金").reduce((s,c)=>s+c.amount,0);
  const xferT=filtered.filter(c=>c.payment==="振込").reduce((s,c)=>s+c.amount,0);
  // 🔍 重複の疑い：案件名と日付が同じ行が2つ以上ある
  const dupIds=useMemo(()=>{
    const m={};
    filtered.forEach(c=>{const k=c.name+"|"+c.date;(m[k]=m[k]||[]).push(c.id);});
    const set=new Set();
    Object.values(m).forEach(ids=>{if(ids.length>1)ids.forEach(i=>set.add(i));});
    return set;
  },[filtered]);
  const dupExtra=useMemo(()=>{
    const m={};
    filtered.forEach(c=>{const k=c.name+"|"+c.date;(m[k]=m[k]||[]).push(c);});
    return Object.values(m).filter(a=>a.length>1).reduce((s,a)=>s+a.slice(1).reduce((x,c)=>x+c.amount,0),0);
  },[filtered]);

  const selectCustomerForCase=name=>{
    const c=(customers||[]).find(cu=>cu.name===name);
    setForm(f=>({...f,customerName:name,customerId:c?.id||""}));
  };

  const handleSave=async()=>{
    if(!form.date||!form.name||!form.amount){showToast("⚠ 日付・名前・金額は必須");return;}
    const amt=Number(form.amount);if(!amt){showToast("⚠ 金額を入力");return;}
    const {customerName,...rest}=form;
    if(editId){await saveCases((cases||[]).map(c=>c.id===editId?{...rest,id:editId,amount:amt}:c));setEditId(null);showToast("✅ 更新");}
    else{await saveCases([{...rest,id:Date.now(),amount:amt},...(cases||[])]);showToast("✅ 保存");}
    setForm(blank());
  };
  const startEdit=c=>{
    const cust=(customers||[]).find(cu=>cu.id===c.customerId);
    setForm({...c,customerId:c.customerId||"",customerName:cust?.name||"",amount:String(c.amount)});
    setEditId(c.id);
  };
  const del=async id=>{if(!confirm("削除しますか？"))return;await saveCases((cases||[]).filter(c=>c.id!==id));showToast("🗑 削除");};

  // 🏢 顧客（法人・個人）別集計：通常案件の売上 + 日常清掃の月額 + 宿泊清掃（民泊＋マンスリー合算）を合算
  const getStayPropMonthTotal=useCallback(p=>{
    const totalCnt=names.reduce((s,st)=>s+Number(stayClean?.[cdKey(month,p.id,st)]||0),0);
    const base=(p.unitPrice||0)*totalCnt;
    const extra=Number(stayExtra?.[exKey(month,p.id)]||0);
    return base+extra;
  },[month,stayClean,stayExtra,staffList]);

  const custTotals=useMemo(()=>{
    const map={};
    const ensure=(id,name,type)=>{if(!map[id])map[id]={id,name,type:type||"個人",caseTotal:0,dailyTotal:0,stayTotal:0};return map[id];};
    filtered.forEach(c=>{
      if(!c.customerId)return;
      const cust=(customers||[]).find(cu=>cu.id===c.customerId);
      const e=ensure(c.customerId,cust?.name||c.name,cust?.type);
      e.caseTotal+=c.amount;
    });
    (dailyProps||[]).forEach(p=>{
      if(!p.customerId)return;
      const cust=(customers||[]).find(cu=>cu.id===p.customerId);
      const e=ensure(p.customerId,cust?.name||p.name,cust?.type);
      e.dailyTotal+=Number(p.fee)||0;
    });
    (stayProps||[]).forEach(p=>{
      if(!p.customerId)return;
      const cust=(customers||[]).find(cu=>cu.id===p.customerId);
      const e=ensure(p.customerId,cust?.name||p.name,cust?.type);
      e.stayTotal+=getStayPropMonthTotal(p);
    });
    return Object.values(map).map(v=>({...v,grandTotal:v.caseTotal+v.dailyTotal+v.stayTotal})).sort((a,b)=>b.grandTotal-a.grandTotal);
  },[filtered,customers,dailyProps,stayProps,getStayPropMonthTotal]);
  const custTotalsSum=custTotals.reduce((s,v)=>s+v.grandTotal,0);

  // 🔍 顧客別集計の合計 → 締めの月売上合計 までの差額の内訳
  const reconItems=useMemo(()=>{
    const items=[];
    let aggSum=0,aggN=0;
    filtered.forEach(c=>{
      const inStaff=names.includes(c.staff);
      if(inStaff&&!c.customerId){aggSum+=c.amount;aggN++;return;} // 顧客未連携だけの案件は1行にまとめる
      const eff=(inStaff?c.amount:0)-(c.customerId?c.amount:0);
      if(eff!==0){
        const notes=[];
        if(!c.customerId)notes.push("顧客未連携");
        if(!inStaff)notes.push(`担当「${c.staff||"なし"}」がスタッフ一覧にないため締めに入らない`);
        items.push({key:"c"+c.id,label:`案件：${c.name}`,eff,note:notes.join("／")});
      }
    });
    (dailyProps||[]).forEach(p=>{
      const mc=monthCntData?.[mcKey(month,p.id)]??(p.cnt||0);
      const counts={};names.forEach(st=>counts[st]=dailyCnt(cleanData,month,p.id,st,mc,names));
      const closingAmt=calcStaffSales(p.fee,mc,counts,names).reduce((a,b)=>a+b,0);
      const totalCnt=names.reduce((s,st)=>s+counts[st],0);
      const eff=closingAmt-(p.customerId?(Number(p.fee)||0):0);
      if(eff!==0){
        const notes=[];
        if(!p.customerId)notes.push("顧客未連携");
        else if(totalCnt===0)notes.push("清掃回数が未入力（顧客別は月額満額で計上）");
        else if(totalCnt!==mc)notes.push(`回数 ${totalCnt}/${mc}（月回数と不一致）`);
        items.push({key:"d"+p.id,label:`日常清掃：${p.name}（月額 ${yen(p.fee)}）`,eff,note:notes.join("／")});
      }
    });
    (stayProps||[]).forEach(p=>{
      const totalCnt=names.reduce((s,st)=>s+Number(stayClean?.[cdKey(month,p.id,st)]||0),0);
      const extra=Number(stayExtra?.[exKey(month,p.id)]||0);
      const closingAmt=(p.unitPrice||0)*totalCnt+(totalCnt>0?extra:0);
      const eff=closingAmt-(p.customerId?getStayPropMonthTotal(p):0);
      if(eff!==0){
        const notes=[];
        if(!p.customerId)notes.push("顧客未連携");
        else if(totalCnt===0&&extra>0)notes.push("回数0なのに追加料金あり");
        items.push({key:"s"+p.id,label:`宿泊清掃：${p.name}`,eff,note:notes.join("／")});
      }
    });
    if(aggN>0)items.push({key:"agg",label:`案件：顧客未連携の案件 ${aggN}件`,eff:aggSum,note:"締めには入るが顧客別集計には入らない（正常。依頼者を顧客に紐付ければ顧客別にも入る）"});
    return items;
  },[filtered,dailyProps,stayProps,month,cleanData,monthCntData,stayClean,stayExtra,staffList,getStayPropMonthTotal]);
  const reconSum=reconItems.reduce((s,v)=>s+v.eff,0);

  return <div style={{animation:"fadeUp .3s ease"}}>
    <div style={S.pills}><Pill label="合計" val={yen(total)} red/><Pill label="💴現金" val={yen(cashT)}/><Pill label="🏦振込" val={yen(xferT)}/></div>
    {dupIds.size>0&&<div style={{background:"#fff7ed",border:"1.5px solid #fdba74",borderRadius:12,padding:"10px 14px",marginBottom:12}}>
      <div style={{fontSize:13,fontWeight:700,color:"#9a3412"}}>⚠ 重複の疑いが {dupIds.size}行 あります</div>
      <div style={{fontSize:11,color:"#c2410c",marginTop:2}}>案件名と日付が同じ行にオレンジの「重複?」が付いています。間違っている方を ✕ で消してください。重複分の金額は最大 {yen(dupExtra)} です。</div>
      <div style={{marginTop:8,display:"flex",flexDirection:"column",gap:6}}>
        {filtered.filter(c=>dupIds.has(c.id)).map(c=><div key={c.id} style={{display:"flex",alignItems:"center",gap:8,background:"#fff",borderRadius:8,padding:"6px 10px",fontSize:12}}>
          <span style={{color:"#999",fontSize:10,whiteSpace:"nowrap"}}>{c.date.slice(5).replace("-","/")}</span>
          <span style={{flex:1,minWidth:0,fontWeight:600,wordBreak:"break-all"}}>{c.name}</span>
          <span style={{color:"#8b0000",fontWeight:700,whiteSpace:"nowrap"}}>{c.staff||"?"}</span>
          <span style={{color:"#2d6a4f",fontWeight:700,whiteSpace:"nowrap"}}>{yen(c.amount)}</span>
          <button onClick={()=>del(c.id)} style={{...S.iconBtn,color:"#e74c3c",fontSize:14}}>✕</button>
        </div>)}
      </div>
    </div>}

    <div style={{...S.card,marginBottom:12}}>
      <div style={S.sTitle}>🏢 顧客別集計（{month}）</div>
      <p style={{fontSize:11,color:"#aaa",marginTop:-6,marginBottom:10}}>顧客に連携された通常案件・日常清掃・宿泊清掃（民泊＋マンスリー合算）の合計です。請求額・入金額の突合にご利用ください。</p>
      {custTotals.length===0?<div style={{textAlign:"center",color:"#ccc",padding:"14px 0",fontSize:12}}>この月は顧客連携済みの売上がありません<br/><span style={{fontSize:11}}>案件の依頼者欄で顧客を選択、または物件マスタで顧客を紐付けると集計されます</span></div>:
      <div style={S.tableWrap}><table className="fit f-cust">
        <thead><tr>
          <th style={{textAlign:"left"}}>顧客名</th><th>種別</th>
          <th style={{textAlign:"right"}}>通常案件</th><th style={{textAlign:"right"}}>日常清掃</th><th style={{textAlign:"right"}}>宿泊清掃</th><th style={{textAlign:"right"}}>合計</th>
        </tr></thead>
        <tbody>{custTotals.map(v=><tr key={v.id}>
          <td style={{textAlign:"left",fontWeight:600,maxWidth:120,overflow:"hidden",textOverflow:"ellipsis",whiteSpace:"nowrap"}}>{v.name}</td>
          <td><span style={{display:"inline-flex",alignItems:"center",justifyContent:"center",width:22,height:22,borderRadius:"50%",fontSize:10,fontWeight:700,background:v.type==="法人"?"#eff6ff":"#fff5f5",color:v.type==="法人"?"#1e6091":"#c0392b"}}>{v.type==="法人"?"法":"個"}</span></td>
          <td style={{textAlign:"right"}}>{yen(v.caseTotal)}</td>
          <td style={{textAlign:"right"}}>{yen(v.dailyTotal)}</td>
          <td style={{textAlign:"right"}}>{yen(v.stayTotal)}</td>
          <td style={{textAlign:"right",fontWeight:700,color:"#2d6a4f"}}>{yen(v.grandTotal)}</td>
        </tr>)}</tbody>
        <tfoot><tr style={{background:"#f0fdf4"}}>
          <td style={{textAlign:"left",fontWeight:700}} colSpan={5}>顧客連携分 合計</td>
          <td style={{textAlign:"right",fontWeight:700,color:"#166534"}}>{yen(custTotalsSum)}</td>
        </tr></tfoot>
      </table></div>}
    </div>

    {reconItems.length>0&&<div style={{...S.card,marginBottom:12}}>
      <div style={S.sTitle}>🔍 顧客別集計と締めの差額（{month}）</div>
      <p style={{fontSize:11,color:"#aaa",marginTop:-6,marginBottom:10}}>「顧客連携分 合計」から、締めタブの「月売上合計」になるまでの内訳です。ここに出た行が、数字がずれる原因です。</p>
      <div style={{display:"flex",justifyContent:"space-between",padding:"6px 0",borderBottom:"1px solid #f5eeee",fontSize:12}}><span style={{color:"#666"}}>顧客連携分 合計</span><b>{yen(custTotalsSum)}</b></div>
      {reconItems.map(v=><div key={v.key} style={{display:"flex",justifyContent:"space-between",gap:8,padding:"7px 0",borderBottom:"1px solid #f5eeee"}}>
        <div style={{minWidth:0}}>
          <div style={{fontSize:12,fontWeight:600,color:"#333"}}>{v.label}</div>
          {v.note&&<div style={{fontSize:10,color:"#c2410c",marginTop:2}}>{v.note}</div>}
        </div>
        <b style={{fontSize:12,whiteSpace:"nowrap",color:v.eff<0?"#c0392b":"#2d6a4f"}}>{v.eff>0?"+":"−"}{yen(Math.abs(v.eff))}</b>
      </div>)}
      <div style={{display:"flex",justifyContent:"space-between",padding:"8px 0 0",fontSize:13}}><b style={{color:"#166534"}}>締めの月売上合計（計算上）</b><b style={{color:"#166534"}}>{yen(custTotalsSum+reconSum)}</b></div>
    </div>}

    <div style={S.formCard}>
      <div style={S.formTitle}>{editId?"✏️ 編集":"➕ 案件売上を追加"}</div>
      <div style={{display:"flex",gap:16,marginBottom:10}}>
        <div style={{flex:1,minWidth:0}}><FR label="日付"><input type="date" value={form.date} onChange={e=>setForm({...form,date:e.target.value})} style={{width:"100%",boxSizing:"border-box"}}/></FR></div>
        <div style={{flex:1,minWidth:0}}><FR label="担当"><select value={form.staff} onChange={e=>setForm({...form,staff:e.target.value})} style={{width:"100%",boxSizing:"border-box"}}>{selNames.map(n=><option key={n}>{n}</option>)}</select></FR></div>
      </div>
      <FR label="案件名"><input type="text" value={form.name} onChange={e=>setForm({...form,name:e.target.value})} placeholder="林田様 カーテン設置"/></FR>
      <FR label="顧客（任意・集計に反映）">
        <input type="text" value={form.customerName||""} onChange={e=>selectCustomerForCase(e.target.value)} placeholder="登録済み顧客名を入力" list="caseClist"/>
        <datalist id="caseClist">{(customers||[]).map(c=><option key={c.id} value={c.name}/>)}</datalist>
      </FR>
      <FR label="支払"><div style={{display:"flex",gap:8}}>{["現金","振込"].map(p=><button key={p} style={{...S.seg,...(form.payment===p?(p==="現金"?S.segCash:S.segXfer):{})}} onClick={()=>setForm({...form,payment:p})}>{p==="現金"?"💴 現金":"🏦 振込"}</button>)}</div></FR>
      <FR label="金額（円）"><input type="text" inputMode="numeric" value={form.amount} onChange={e=>{if(/^\d*$/.test(e.target.value))setForm({...form,amount:e.target.value});}} onFocus={e=>e.target.select()} placeholder="15000" style={{width:"100%"}}/></FR>
      <div style={{display:"flex",gap:8,marginTop:4}}>
        {editId&&<button style={S.cancelBtn} onClick={()=>{setEditId(null);setForm(blank());}}>キャンセル</button>}
        <button style={S.saveBtn} onClick={handleSave}>{editId?"更新":"保存"}</button>
      </div>
    </div>
    <div style={S.tableWrap}>
      {filtered.length===0?<div style={S.empty}>この月の案件はありません</div>:
      <table style={{tableLayout:"fixed",width:"100%"}}>
        <thead><tr>
          <th style={{width:54}}>日付</th>
          <th style={{textAlign:"left",width:"auto"}}>案件名</th>
          <th style={{width:30}}>担当</th>
          <th style={{width:30}}>支払</th>
          <th style={{textAlign:"right",width:62}}>金額</th>
          <th style={{width:40}}></th>
        </tr></thead>
        <tbody>{filtered.map(c=><tr key={c.id} style={dupIds.has(c.id)?{background:"#fff7ed"}:undefined}>
          <td style={{fontSize:9,letterSpacing:"-0.5px",padding:"7px 2px"}}>{c.date.slice(5).replace("-","/")}</td>
          <td style={{textAlign:"left",wordBreak:"break-all",fontSize:11,padding:"7px 4px"}}>{dupIds.has(c.id)&&<span style={{background:"#fed7aa",color:"#9a3412",fontSize:9,borderRadius:4,padding:"1px 4px",marginRight:4,fontWeight:700}}>重複?</span>}{c.name}</td>
          <td style={{textAlign:"center",padding:"7px 2px"}}><span style={{display:"inline-flex",alignItems:"center",justifyContent:"center",width:20,height:20,borderRadius:"50%",background:"#f5eeee",color:"#8b0000",fontSize:10,fontWeight:700}}>{c.staff?c.staff[0]:"?"}</span></td>
          <td style={{padding:"7px 2px"}}><span style={{...S.badge,...(c.payment==="現金"?S.bCash:S.bXfer),padding:"1px 5px",fontSize:10}}>{c.payment==="現金"?"現":"振"}</span></td>
          <td style={{textAlign:"right",fontWeight:700,color:"#2d6a4f",fontSize:11,padding:"7px 2px"}}>{yen(c.amount)}</td>
          <td style={{padding:"7px 0"}}><button style={{...S.iconBtn,fontSize:11,padding:"2px 3px"}} onClick={()=>startEdit(c)}>✏</button><button style={{...S.iconBtn,color:"#ddd",fontSize:11,padding:"2px 3px"}} onClick={()=>del(c.id)}>✕</button></td>
        </tr>)}</tbody>
      </table>}
    </div>
  </div>;
}

// 💳 入金チェック：振込の案件・日常清掃・宿泊清掃を、月とお客様ごとにまとめる
const PAY_START="2026-11";
function PayTab({cleanData,cases,customers,dailyProps,stayProps,stayClean,stayExtra,staffList,payments,savePayments,showToast}){
  const [showPaid,setShowPaid]=useState(false);
  const now=toMonth(),names=stNames(staffList);
  const [sel,setSel]=useState("all");
  const months=[];for(let m=PAY_START;m<=now;m=nextMo(m))months.push(m);
  const rows=[];
  for(let m=PAY_START;m<=now;m=nextMo(m)){
    const map={};
    const add=(cid,fallback,amt,label)=>{
      if(!amt)return;
      const cust=(customers||[]).find(c=>c.id===cid);
      const key=`${m}|${cust?cust.id:fallback}`;
      const r=map[key]=map[key]||{key,month:m,name:cust?.name||fallback,amount:0,items:[]};
      r.amount+=amt;r.items.push(`${label} ${yen(amt)}`);
    };
    (cases||[]).filter(c=>c.payment==="振込"&&c.date.startsWith(m)).forEach(c=>add(c.customerId,c.name,c.amount,c.name));
    (dailyProps||[]).filter(p=>propActive(p,m,cleanData,names)).forEach(p=>add(p.customerId,p.name,Number(p.fee)||0,p.name));
    (stayProps||[]).forEach(p=>{
      const n=names.reduce((a,st)=>a+Number(stayClean?.[cdKey(m,p.id,st)]||0),0);
      if(n)add(p.customerId,p.name,(p.unitPrice||0)*n+Number(stayExtra?.[exKey(m,p.id)]||0),`${p.name}×${n}`);
    });
    rows.push(...Object.values(map));
  }
  // 入金済にした後で金額が増えた場合は、差額を未入金に出す
  const paidOf=k=>(payments||[]).filter(p=>p.k===k).reduce((a,p)=>a+p.amount,0);
  const open=rows.map(r=>({...r,rest:r.amount-paidOf(r.key)})).filter(r=>r.rest>0);
  const view=open.filter(r=>sel==="all"||r.month===sel);
  const late=view.filter(r=>r.month<now),current=view.filter(r=>r.month===now);
  const sum=a=>a.reduce((x,r)=>x+r.rest,0);
  const age=m=>{const [y,a]=now.split("-").map(Number),[z,b]=m.split("-").map(Number);return (y-z)*12+a-b;};
  const pay=async r=>{
    if(!confirm(`${r.name} ${r.month}分 ${yen(r.rest)} を入金済にしますか？`))return;
    await savePayments([{k:r.key,name:r.name,month:r.month,amount:r.rest,date:localToday()},...(payments||[])]);
    showToast("✅ 入金済にしました");
  };
  const undo=async i=>{if(!confirm("入金済を取り消しますか？"))return;await savePayments(payments.filter((_,x)=>x!==i));};
  const card=(r,red)=><div key={r.key} style={{...S.card,marginBottom:8,borderLeft:`5px solid ${red?"#dc2626":"#93c5fd"}`}}>
    <div style={{display:"flex",alignItems:"center",gap:8}}>
      <div style={{flex:1,minWidth:0}}>
        <div style={{fontWeight:700,fontSize:14}}>{r.name}</div>
        <div style={{fontSize:11,color:red?"#dc2626":"#888"}}>{r.month.replace("-","年")}月分{red?`・${age(r.month)}か月経過`:""}</div>
      </div>
      <b style={{fontSize:15,color:red?"#dc2626":"#166534"}}>{yen(r.rest)}</b>
      <button onClick={()=>pay(r)} style={{...S.chip,background:"#dcfce7",color:"#166534",borderColor:"#86efac"}}>入金済</button>
    </div>
    <details style={{fontSize:11,color:"#777",marginTop:4}}><summary>内訳 {r.items.length}件</summary>{r.items.map((t,i)=><div key={i}>{t}</div>)}</details>
  </div>;
  return <div style={{animation:"fadeUp .3s ease"}}>
    <div style={S.pills}><Pill label="前月までの未入金" val={yen(sum(late))} red/><Pill label="当月分" val={yen(sum(current))}/></div>
    <select value={sel} onChange={e=>setSel(e.target.value)} style={{marginBottom:12}}>
      <option value="all">すべての月</option>
      {[...months].reverse().map(m=><option key={m} value={m}>{m.replace("-","年")}月分</option>)}
    </select>
    {sel!=="all"&&view.length===0&&<div style={S.empty}>この月の未入金はありません</div>}
    {late.length>0&&<><div style={{...S.sTitle,color:"#dc2626"}}>⚠ 未入金（前月まで）</div>{late.map(r=>card(r,true))}</>}
    {(sel==="all"||sel===now)&&<><div style={{...S.sTitle,marginTop:12}}>当月分（{now}）</div>
    {current.length?current.map(r=>card(r,false)):<div style={S.empty}>当月分の未入金はありません</div>}</>}
    <button onClick={()=>setShowPaid(!showPaid)} style={{...S.cancelBtn,width:"100%",marginTop:12}}>入金済の履歴（{(payments||[]).length}件）{showPaid?"▲":"▼"}</button>
    {showPaid&&(payments||[]).map((p,i)=><div key={p.k+i} style={{display:"flex",gap:8,fontSize:12,padding:"8px 4px",borderBottom:"1px solid #f5eeee",alignItems:"center"}}>
      <span style={{flex:1,minWidth:0}}>{p.name}（{p.month}分）<br/><span style={{color:"#999",fontSize:10}}>{p.date} 確認</span></span><b>{yen(p.amount)}</b>
      <button onClick={()=>undo(i)} style={{...S.chip,height:28,fontSize:10}}>取消</button>
    </div>)}
  </div>;
}

function ClosingTab({month,props,staffList,cleanData,monthCntData,stayProps,stayClean,stayExtra,cases,cfg,saveCfg,showToast}){
  const [loc,setLoc]=useState(cfg);useEffect(()=>setLoc(cfg),[cfg]);
  const names=stNames(staffList);
  const getMc=pid=>monthCntData[mcKey(month,pid)]??(props.find(p=>p.id===pid)?.cnt||0);
  const getC=(pid,st)=>dailyCnt(cleanData,month,pid,st,getMc(pid),names);
  const getStayC=(pid,st)=>Number(stayClean[cdKey(month,pid,st)]||0);

  const cleanBySt=useMemo(()=>{const m={};names.forEach(st=>m[st]=0);props.forEach(p=>{const counts={};names.forEach(st=>counts[st]=getC(p.id,st));const sales=calcStaffSales(p.fee,getMc(p.id),counts,names);names.forEach((st,i)=>m[st]=(m[st]||0)+sales[i]);});return m;},[month,props,cleanData,monthCntData,staffList]);

  const stayBySt=useMemo(()=>{
    const m={};names.forEach(st=>m[st]=0);
    (stayProps||[]).forEach(p=>{
      const counts={};names.forEach(st=>counts[st]=getStayC(p.id,st));
      const sales=calcStayStaffSales(p.unitPrice,counts,names);
      const extra=Number(stayExtra?.[exKey(month,p.id)]||0);
      const extraSt=names.find(s=>counts[s]>0)||null;
      names.forEach((st,i)=>{
        m[st]=(m[st]||0)+sales[i]+(extraSt===st?extra:0);
      });
    });
    return m;
  },[month,stayProps,stayClean,stayExtra,staffList]);

  const caseBySt=useMemo(()=>{const filt=(cases||[]).filter(c=>c.date.startsWith(month));const m={};names.forEach(st=>m[st]={cash:0,xfer:0});filt.forEach(c=>{if(!m[c.staff])m[c.staff]={cash:0,xfer:0};if(c.payment==="現金")m[c.staff].cash+=c.amount;else m[c.staff].xfer+=c.amount;});return m;},[month,cases,staffList]);

  const stSales=useMemo(()=>{const m={};names.forEach(st=>m[st]=(cleanBySt[st]||0)+(stayBySt[st]||0)+(caseBySt[st]?.cash||0)+(caseBySt[st]?.xfer||0));return m;},[cleanBySt,stayBySt,caseBySt,staffList]);

  const total=names.reduce((s,st)=>s+(stSales[st]||0),0);
  const cleanTotal=names.reduce((s,st)=>s+(cleanBySt[st]||0),0);
  const stayTotal=names.reduce((s,st)=>s+(stayBySt[st]||0),0);
  const cashT=(cases||[]).filter(c=>c.date.startsWith(month)&&c.payment==="現金").reduce((s,c)=>s+c.amount,0);
  const caseXfer=(cases||[]).filter(c=>c.date.startsWith(month)&&c.payment==="振込").reduce((s,c)=>s+c.amount,0);
  const xferT=caseXfer+cleanTotal+stayTotal;

  const taxTargetNames=names.filter(st=>isTaxTarget(staffList.find(s=>toStaffObj(s).name===st)||st));
  const taxTargetTotal=taxTargetNames.reduce((s,st)=>s+(stSales[st]||0),0);
  const fixPct=total>0?(loc.fixedCost/total*100).toFixed(1):0;
  const taxAmt=Math.round(total*loc.taxRate/100);
  const deduct=loc.fixedCost+taxAmt;
  const remain=total-deduct;
  const remPct=total>0?(remain/total*100).toFixed(1):0;
  const salaries=useMemo(()=>{const m={};names.forEach(st=>{const isT=isTaxTarget(staffList.find(s=>toStaffObj(s).name===st)||st);m[st]=isT&&taxTargetTotal>0?Math.round(remain*(stSales[st]||0)/taxTargetTotal):null;});return m;},[remain,stSales,taxTargetTotal,staffList]);

  return <div style={{animation:"fadeUp .3s ease"}}>
    <div style={{...S.card,background:"linear-gradient(135deg,#7a0000,#c0392b)",color:"#fff",marginBottom:12}}>
      <div style={{fontWeight:700,fontSize:14,marginBottom:12}}>📊 月末締め計算表 — {month}</div>
      <div style={{display:"flex",gap:8,flexWrap:"wrap",marginBottom:12}}>
        {names.map(st=><div key={st} style={S.closingCard}>
          <div style={{fontSize:10,color:"rgba(255,255,255,0.6)",marginBottom:2}}>{st}売上</div>
          <div style={{fontWeight:700,fontSize:15}}>{yen(stSales[st]||0)}</div>
          <div style={{fontSize:10,color:"rgba(255,255,255,0.45)",marginTop:2}}>
            清掃 {yen(cleanBySt[st]||0)} / 宿泊 {yen(stayBySt[st]||0)} / 案件 {yen((caseBySt[st]?.cash||0)+(caseBySt[st]?.xfer||0))}
          </div>
        </div>)}
      </div>
      <div style={{display:"flex",gap:16,borderTop:"1px solid rgba(255,255,255,0.2)",paddingTop:10,flexWrap:"wrap"}}>
        <div><div style={{fontSize:10,color:"rgba(255,255,255,0.6)"}}>🏦 振込合計</div><b>{yen(xferT)}</b><div style={{fontSize:10,color:"rgba(255,255,255,0.45)"}}>清掃 {yen(cleanTotal)} + 宿泊 {yen(stayTotal)} + 案件 {yen(caseXfer)}</div></div>
        <div><div style={{fontSize:10,color:"rgba(255,255,255,0.6)"}}>💴 現金（案件）</div><b>{yen(cashT)}</b></div>
        <div style={{marginLeft:"auto"}}><div style={{fontSize:10,color:"rgba(255,255,255,0.6)"}}>月売上合計</div><b style={{fontSize:22}}>{yen(total)}</b></div>
      </div>
    </div>
    <div style={{...S.card,marginBottom:12}}>
      <div style={S.sTitle}>控除設定</div>
      <div style={{display:"flex",gap:12,flexWrap:"wrap",marginBottom:10}}>
        <FR label="固定費（円）"><NumInput value={loc.fixedCost} onCommit={v=>setLoc({...loc,fixedCost:v})} style={{width:130}}/></FR>
        <FR label="税貯金率（%）"><NumInput value={loc.taxRate} onCommit={v=>setLoc({...loc,taxRate:v})} style={{width:90}}/></FR>
      </div>
      <button style={{...S.saveBtn,width:"auto",padding:"8px 20px",fontSize:13}} onClick={async()=>{await saveCfg(loc);showToast("✅ 設定を保存しました");}}>保存</button>
    </div>
    <div style={{...S.card,marginBottom:12}}>
      <div style={S.sTitle}>控除内訳</div>
      <DRow label="固定費" note={fixPct+"%"} amt={loc.fixedCost}/>
      <DRow label="税貯金" note={loc.taxRate+"%"} amt={taxAmt}/>
      <div style={{borderTop:"2px solid #eee",marginTop:8,paddingTop:8,display:"flex",justifyContent:"space-between"}}><b>控除合計（{(Number(fixPct)+Number(loc.taxRate)).toFixed(1)}%）</b><span style={{color:"#c0392b",fontWeight:700}}>-{yen(deduct)}</span></div>
      <div style={{background:"#f0fdf4",borderRadius:10,padding:"10px 14px",marginTop:8,display:"flex",justifyContent:"space-between"}}><span style={{fontWeight:700,color:"#2d6a4f"}}>残額（{remPct}%）</span><span style={{fontWeight:700,color:"#2d6a4f",fontSize:18}}>{yen(remain)}</span></div>
    </div>
    <div style={S.card}>
      <div style={S.sTitle}>給与按分</div>
      {names.map(st=>{const isT=isTaxTarget(staffList.find(s=>toStaffObj(s).name===st)||st);const ratio=isT&&taxTargetTotal>0?((stSales[st]||0)/taxTargetTotal*100).toFixed(1):0;return <div key={st} style={{marginBottom:14,opacity:isT?1:0.75}}>
        <div style={{display:"flex",justifyContent:"space-between",marginBottom:4,alignItems:"center"}}>
          <div style={{display:"flex",alignItems:"center",gap:6}}><span style={{fontWeight:700}}>👤 {st}給与</span>{!isT&&<span style={{fontSize:10,background:"#f0ece4",color:"#888",borderRadius:4,padding:"1px 6px"}}>固定費に含む</span>}</div>
          <div style={{textAlign:"right"}}>{isT?<><span style={{fontSize:11,color:"#aaa",marginRight:8}}>売上比 {ratio}%</span><span style={{fontWeight:700,fontSize:16,color:"#2d6a4f"}}>{yen(salaries[st]||0)}</span></>:<span style={{fontSize:13,color:"#aaa"}}>按分対象外</span>}</div>
        </div>
        {isT&&<div style={S.barBg}><div style={{...S.bar,width:ratio+"%"}}/></div>}
        <div style={{fontSize:10,color:"#aaa",marginTop:3}}>清掃 {yen(cleanBySt[st]||0)} ／ 宿泊 {yen(stayBySt[st]||0)} ／ 案件現金 {yen(caseBySt[st]?.cash||0)} ／ 案件振込 {yen(caseBySt[st]?.xfer||0)}</div>
      </div>;})}
      <div style={{borderTop:"2px solid #eee",paddingTop:10,display:"flex",justifyContent:"space-between"}}><b>給与合計（按分対象）</b><b style={{color:"#2d6a4f"}}>{yen(taxTargetNames.reduce((s,st)=>s+(salaries[st]||0),0))}</b></div>
      <p style={{fontSize:10,color:"#bbb",marginTop:6}}>※荒牧さん給与は固定費に含む ※山辺ボーナスはねこのて給与から支払い</p>
    </div>
  </div>;
}

// ══════════════════════════════════════════
// 🧾 請求書タブ（宛名ごとに保存・修正が1か所だけで済む版）
// ・保存済みは宛名ごとにまとめて表示。開いて直した箇所だけ上書き保存できる
// ・税対象外の行（駐車場代など）／調整金の自動計算／請求書番号の自動採番
// ・猫のロゴ印（public/stamp.png があれば表示）／案件の複数選択／請求状況の管理
// ══════════════════════════════════════════
// ロゴ印の画像。名前が違って入ってしまった場合も探す（stamp.png → stamp.png.PNG → stamp.PNG の順）
const INV_STAMP_URLS = ["/stamp.png","/stamp.png.PNG","/stamp.PNG"];
const INV_STATUSES = ["未請求","請求済","入金済"];
const INV_STATUS_STYLE = {
  "未請求":{bg:"#fef9c3",color:"#854d0e",border:"#fde047"},
  "請求済":{bg:"#dbeafe",color:"#1e40af",border:"#93c5fd"},
  "入金済":{bg:"#dcfce7",color:"#166534",border:"#86efac"},
};
const invEndOfNextMonth=d=>{
  const [y,m]=d.split("-").map(Number);
  const e=new Date(y,m+1,0);
  return `${e.getFullYear()}-${String(e.getMonth()+1).padStart(2,"0")}-${String(e.getDate()).padStart(2,"0")}`;
};
const invNewLine=(o={})=>({id:Date.now()+Math.random(),desc:"",qty:1,unit:"式",unitPrice:0,nonTax:false,jobId:null,...o});

// 案件の「依頼内容」から、見積の頭の【見積】や絵文字を外して作業内容だけにする
const invCleanContent=c=>String(c||"").replace(/^【見積】\s*/,"").replace(/^\p{Extended_Pictographic}\uFE0F?\s*/u,"").trim();
const invFmtYmd=e=>`${e.getFullYear()}-${String(e.getMonth()+1).padStart(2,"0")}-${String(e.getDate()).padStart(2,"0")}`;
const invEndOfMonthAhead=(d,n)=>{const [y,m]=d.split("-").map(Number);return invFmtYmd(new Date(y,m-1+n+1,0));};
const invAddDays=(d,n)=>{const [y,m,day]=d.split("-").map(Number);return invFmtYmd(new Date(y,m-1,day+n));};
// PDF作成用ライブラリ（必要になったときだけ読み込む）
const invLoadScript=src=>new Promise((res,rej)=>{const sc=document.createElement("script");sc.src=src;sc.onload=res;sc.onerror=()=>rej(new Error("load failed"));document.head.appendChild(sc);});
const invEnsurePdfLibs=async()=>{
  if(!window.html2canvas)await invLoadScript("https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js");
  if(!window.jspdf)await invLoadScript("https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js");
};
function InvoiceTab({jobs,customers,dailyProps,stayProps,invoiceCfg,invoices,saveInvoices,showToast,consumptionTax=10}){
  const ic=invoiceCfg||DEFAULT_INVOICE_CFG;
  const [currentId,setCurrentId]=useState(null);
  const [client,setClient]=useState("");
  const [clientAddress,setClientAddress]=useState("");
  const [subject,setSubject]=useState("");
  const [honorific,setHonorific]=useState("御中");
  const [issueDate,setIssueDate]=useState(toDay());
  const [dueDate,setDueDate]=useState(invEndOfNextMonth(toDay()));
  const [dueAuto,setDueAuto]=useState(true);
  const [invoiceNo,setInvoiceNo]=useState("");
  const [noAuto,setNoAuto]=useState(true);
  const [note,setNote]=useState("");
  const [status,setStatus]=useState("未請求");
  const [lines,setLines]=useState([invNewLine()]);
  const [taxRate,setTaxRate]=useState(consumptionTax);
  const [docType,setDocType]=useState("invoice");
  const [proviso,setProviso]=useState("");
  const [payMethod,setPayMethod]=useState("現金");
  const [showDetail,setShowDetail]=useState(false);
  const isRc=docType==="receipt";
  const docName=isRc?"領収書":"請求書";
  // 切り替えると別の書類になる（保存済みの請求書を領収書で上書きしない）
  const switchDoc=t=>{if(t===docType)return;setDocType(t);setCurrentId(null);setNoAuto(true);setIssueDate(toDay());setDueAuto(true);};
  const [showPicker,setShowPicker]=useState(false);
  const [pickerTab,setPickerTab]=useState("jobs");
  const [pickSel,setPickSel]=useState([]);
  const [showList,setShowList]=useState(false);
  const [listFilter,setListFilter]=useState("全て");
  const [listQuery,setListQuery]=useState("");
  const [openGroups,setOpenGroups]=useState({});
  const [pdfBusy,setPdfBusy]=useState(false);
  // 画面のプレビューは「A4の幅(794px)で作って、画面の幅に合わせて縮小」して表示する（スマホでも崩れない）
  const wrapRef=useRef(null);const paperRef=useRef(null);
  const [prevScale,setPrevScale]=useState(1);const [paperH,setPaperH]=useState(0);
  useEffect(()=>{
    const upd=()=>{
      const w=wrapRef.current?wrapRef.current.clientWidth:794;
      if(w>0)setPrevScale(Math.min(1,w/794));
      if(paperRef.current)setPaperH(paperRef.current.offsetHeight);
    };
    upd();
    let ro=null;
    if(typeof ResizeObserver!=="undefined"){ro=new ResizeObserver(upd);if(wrapRef.current)ro.observe(wrapRef.current);if(paperRef.current)ro.observe(paperRef.current);}
    window.addEventListener("resize",upd);
    return()=>{if(ro)ro.disconnect();window.removeEventListener("resize",upd);};
  },[]);

  // 請求書番号の自動採番：発行日-連番（同じ日に保存済みの数+1）
  const autoNo=useMemo(()=>{
    const prefix=(isRc?"R":"")+issueDate.replace(/-/g,"");
    const used=(invoices||[]).filter(v=>v.id!==currentId&&(v.invoiceNo||"").startsWith(prefix+"-")).length;
    return `${prefix}-${used+1}`;
  },[issueDate,invoices,currentId,isRc]);
  useEffect(()=>{if(noAuto)setInvoiceNo(autoNo);},[autoNo,noAuto]);
  useEffect(()=>{if(dueAuto)setDueDate(invEndOfNextMonth(issueDate));},[issueDate,dueAuto]);

  const updLine=(id,patch)=>setLines(prev=>prev.map(l=>l.id===id?{...l,...patch}:l));
  const delLine=id=>setLines(prev=>prev.length<=1?prev:prev.filter(l=>l.id!==id));
  const moveLine=(id,dir)=>setLines(prev=>{
    const i=prev.findIndex(l=>l.id===id),j=i+dir;
    if(i<0||j<0||j>=prev.length)return prev;
    const next=[...prev];[next[i],next[j]]=[next[j],next[i]];return next;
  });
  const isBlank=arr=>arr.length===1&&!arr[0].desc&&!arr[0].unitPrice;
  const appendLines=add=>setLines(prev=>isBlank(prev)?add:[...prev,...add]);

  const selectCustomer=name=>{
    const c=(customers||[]).find(c=>c.name===name);
    setClient(name);
    if(c){
      if(c.address)setClientAddress(c.address);
      setHonorific((c.type||"個人")==="法人"?"御中":"様");
    }
  };

  // この宛名で保存済みの請求書（編集中のものは除く）
  const sameClientInvoices=useMemo(()=>{
    if(!client)return [];
    return (invoices||[]).filter(v=>v.client===client&&v.id!==currentId).sort((a,b)=>(b.savedAt||0)-(a.savedAt||0));
  },[invoices,client,currentId]);

  // ── 計算（入力額はすべて税込。「税対象外」の行は税をかけない）──
  const calc=useMemo(()=>{
    const r=(Number(taxRate)||0)/100;
    const rows=lines.filter(l=>l.desc||l.unitPrice).map(l=>{
      const gross=(Number(l.qty)||0)*(Number(l.unitPrice)||0);
      const ex=l.nonTax?gross:Math.round(gross/(1+r));
      const dispUnit=l.nonTax?(Number(l.unitPrice)||0):Math.round((Number(l.unitPrice)||0)/(1+r));
      return {...l,gross,ex,dispUnit};
    });
    const T=rows.reduce((s,l)=>s+l.gross,0);                      // 請求合計（入力した税込額の合計）
    const E=rows.filter(l=>!l.nonTax).reduce((s,l)=>s+l.ex,0);    // 課税対象（税抜）
    const N=rows.filter(l=>l.nonTax).reduce((s,l)=>s+l.ex,0);     // 税対象外
    const tax=Math.floor(E*r);
    const adj=T-(E+tax+N);                                        // 端数の調整金
    return {rows,total:T,taxable:E,nonTaxTotal:N,tax,adj,subtotal:E+N+adj};
  },[lines,taxRate]);

  // ── 案件の選択 ──
  const invoicedJobIds=useMemo(()=>{
    const s=new Set();
    (invoices||[]).filter(v=>v.id!==currentId&&v.type!=="receipt").forEach(v=>(v.lines||[]).forEach(l=>{if(l.jobId)s.add(l.jobId);}));
    return s;
  },[invoices,currentId]);
  const pickableJobs=useMemo(()=>(jobs||[])
    .filter(j=>j.jobType!=="stay"&&Number(j.amount)>0&&j.status!=="キャンセル")
    .sort((a,b)=>{
      const ai=invoicedJobIds.has(a.id)?1:0,bi=invoicedJobIds.has(b.id)?1:0;
      if(ai!==bi)return ai-bi;
      return (b.workDate||"").localeCompare(a.workDate||"");
    }),[jobs,invoicedJobIds]);
  const togglePick=id=>setPickSel(prev=>prev.includes(id)?prev.filter(x=>x!==id):[...prev,id]);
  const addPickedJobs=()=>{
    const picked=pickableJobs.filter(j=>pickSel.includes(j.id));
    if(!picked.length){showToast("⚠ 案件を選んでください");return;}
    appendLines(picked.map(j=>invNewLine({
      desc:invCleanContent(j.content),
      unitPrice:Number(j.amount)||0,jobId:j.id,
    })));
    if(!client&&picked[0].client)selectCustomer(picked[0].client);
    setPickSel([]);setShowPicker(false);
    showToast(`✅ ${picked.length}件を明細に追加しました`);
  };
  const addFromProp=p=>{appendLines([invNewLine({desc:`${p.name}　日常清掃`,unitPrice:Number(p.fee)||0})]);setShowPicker(false);showToast("✅ 追加しました");};
  const addFromStayProp=p=>{appendLines([invNewLine({desc:`${p.name}　${p.type==="monthly"?"マンスリー清掃":"民泊清掃"}`,unitPrice:Number(p.unitPrice)||0})]);setShowPicker(false);showToast("✅ 追加しました");};

  // ── 保存・読込（宛名ごとに残り、開いて直した箇所だけ上書きできる）──
  const buildRecord=(asNew)=>({
    id:asNew?Date.now():(currentId||Date.now()),invoiceNo,client,clientAddress,subject,honorific,
    issueDate,dueDate,note,lines,taxRate,status,total:calc.total,savedAt:Date.now(),type:docType,proviso,payMethod,showDetail,
  });
  const saveInvoice=async(asNew=false)=>{
    if(!client){showToast("⚠ 宛先を入力してから保存してください");return;}
    const rec=buildRecord(asNew);
    const exists=!asNew&&(invoices||[]).some(v=>v.id===rec.id);
    await saveInvoices(exists?(invoices||[]).map(v=>v.id===rec.id?rec:v):[rec,...(invoices||[])]);
    setCurrentId(rec.id);
    showToast(exists?"✅ 上書き保存しました":`✅ 新しい${docName}として保存しました`);
  };
  const loadInvoice=inv=>{
    setCurrentId(inv.id);
    setDocType(inv.type||"invoice");setProviso(inv.proviso||"");setPayMethod(inv.payMethod||"現金");setShowDetail(!!inv.showDetail);
    setNoAuto(false);setInvoiceNo(inv.invoiceNo||"");
    setClient(inv.client||"");setClientAddress(inv.clientAddress||"");
    setSubject(inv.subject||"");setHonorific(inv.honorific||"御中");
    setIssueDate(inv.issueDate||toDay());
    setDueAuto(false);setDueDate(inv.dueDate||"");
    setNote(inv.note||"");setStatus(inv.status||"未請求");
    setLines(inv.lines&&inv.lines.length?inv.lines.map(l=>({nonTax:false,jobId:null,...l})):[invNewLine()]);
    setTaxRate(inv.taxRate??consumptionTax);
    setShowList(false);
    showToast(`📂 ${inv.client}の${inv.type==="receipt"?"領収書":"請求書"}を開きました`);
  };
  // 前回の請求書をベースに新しく作る（番号・日付・状況だけ新しくする）
  const duplicateInvoice=inv=>{
    loadInvoice(inv);
    setCurrentId(null);setNoAuto(true);setStatus("未請求");
    setIssueDate(toDay());setDueAuto(true);
    showToast("📄 複製しました（保存すると新しい書類になります）");
  };
  const makeReceipt=inv=>{
    loadInvoice(inv);
    setDocType("receipt");setCurrentId(null);setNoAuto(true);setIssueDate(toDay());setPayMethod("振込");setShowDetail(false);setNote("");
    setProviso(inv.subject||(inv.lines||[]).map(l=>l.desc).filter(Boolean)[0]||"");
    showToast("🧾 請求書の内容で領収書を作りました（保存してください）");
  };
  const deleteInvoice=async id=>{
    if(!confirm("削除しますか？"))return;
    await saveInvoices((invoices||[]).filter(v=>v.id!==id));
    if(currentId===id)setCurrentId(null);
    showToast("🗑 削除しました");
  };
  const cycleStatus=async inv=>{
    const next=INV_STATUSES[(INV_STATUSES.indexOf(inv.status||"未請求")+1)%INV_STATUSES.length];
    await saveInvoices((invoices||[]).map(v=>v.id===inv.id?{...v,status:next}:v));
    if(currentId===inv.id)setStatus(next);
    showToast(`✅ ${next} にしました`);
  };
  const newInvoice=()=>{
    setCurrentId(null);setNoAuto(true);
    setClient("");setClientAddress("");setSubject("");setHonorific("御中");
    setIssueDate(toDay());setDueAuto(true);
    setNote("");setProviso("");setPayMethod("現金");setShowDetail(false);setStatus("未請求");setLines([invNewLine()]);setTaxRate(consumptionTax);
    showToast("📝 新規作成モードにしました");
  };
  const doPrint=()=>{
    if(!client){showToast("⚠ 宛先を入力してください");return;}
    try{window.print();}catch{showToast("⚠ このブラウザでは印刷できません。「PDFを作成」を使ってください");}
  };
  // 請求書をPDFにして、共有（LINE・メール・ファイルに保存など）または保存する
  const makePdf=async()=>{
    if(!client){showToast("⚠ 宛先を入力してください");return;}
    setPdfBusy(true);
    let clone=null;
    try{
      await invEnsurePdfLibs();
      const src=document.querySelector(".invoice-print-area");
      clone=src.cloneNode(true);
      Object.assign(clone.style,{width:"794px",maxWidth:"794px",transform:"none",position:"fixed",left:"-10000px",top:"0",borderRadius:"0",boxShadow:"none",margin:"0",boxSizing:"border-box",background:"#fff"});
      document.body.appendChild(clone);
      await Promise.all([...clone.querySelectorAll("img")].map(im=>im.complete?Promise.resolve():new Promise(r=>{im.onload=r;im.onerror=r;})));
      const canvas=await window.html2canvas(clone,{scale:2,backgroundColor:"#ffffff",useCORS:true});
      const {jsPDF}=window.jspdf;
      const pdf=new jsPDF({unit:"mm",format:"a4"});
      const pw=210,ph=297,imgH=canvas.height*pw/canvas.width;
      const data=canvas.toDataURL("image/jpeg",0.95);
      if(imgH<=ph){pdf.addImage(data,"JPEG",0,0,pw,imgH);}
      else{let y=0;while(y<imgH){pdf.addImage(data,"JPEG",0,-y,pw,imgH);y+=ph;if(y<imgH)pdf.addPage();}}
      const fileName=`${docName}_${client}_${invoiceNo}.pdf`.replace(/[\\/:*?"<>|\s]+/g,"_");
      const blob=pdf.output("blob");
      const file=new File([blob],fileName,{type:"application/pdf"});
      let shared=false;
      if(navigator.canShare&&navigator.canShare({files:[file]})){
        try{await navigator.share({files:[file],title:fileName});shared=true;showToast("✅ PDFを共有しました");}
        catch(e){if(e&&e.name==="AbortError"){shared=true;}}
      }
      if(!shared){
        const url=URL.createObjectURL(blob);
        const a=document.createElement("a");a.href=url;a.download=fileName;document.body.appendChild(a);a.click();document.body.removeChild(a);
        setTimeout(()=>URL.revokeObjectURL(url),10000);
        showToast("✅ PDFを保存しました");
      }
    }catch(e){
      showToast("⚠ PDFを作成できませんでした。通信を確認するか「🖨 印刷」を試してください");
    }finally{
      if(clone&&clone.parentNode)clone.parentNode.removeChild(clone);
      setPdfBusy(false);
    }
  };

  // 保存済み一覧：宛名ごとにまとめる
  const groups=useMemo(()=>{
    const q=listQuery.trim();
    const map={};
    (invoices||[]).forEach(v=>{
      if(listFilter==="領収書"?v.type!=="receipt":listFilter!=="全て"&&(v.type==="receipt"||(v.status||"未請求")!==listFilter))return;
      if(q&&!((v.client||"").includes(q)||(v.invoiceNo||"").includes(q)||(v.subject||"").includes(q)))return;
      const key=v.client||"（宛先なし）";
      (map[key]=map[key]||[]).push(v);
    });
    return Object.entries(map).map(([name,list])=>({
      name,
      list:[...list].sort((a,b)=>(b.issueDate||"").localeCompare(a.issueDate||"")||(b.savedAt||0)-(a.savedAt||0)),
      latest:Math.max(...list.map(v=>v.savedAt||0)),
    })).sort((a,b)=>b.latest-a.latest);
  },[invoices,listFilter,listQuery]);
  const unpaidTotal=useMemo(()=>(invoices||[]).filter(v=>v.type!=="receipt"&&v.status==="請求済").reduce((s,v)=>s+(Number(v.total)||0),0),[invoices]);
  const invTotalOf=inv=>inv.total!=null?inv.total:(inv.lines||[]).reduce((s,l)=>s+(Number(l.qty)||0)*(Number(l.unitPrice)||0),0);
  const exact={WebkitPrintColorAdjust:"exact",printColorAdjust:"exact"};
  const otherRate=Number(taxRate)===8?10:8;

  const stampImg=<img src={INV_STAMP_URLS[0]} data-i="0" alt="" onError={e=>{const t=e.currentTarget;const i=Number(t.dataset.i||0)+1;if(i<INV_STAMP_URLS.length){t.dataset.i=String(i);t.src=INV_STAMP_URLS[i];}else{t.style.display="none";}}}
            style={{position:"absolute",right:0,top:0,width:64,height:64,objectFit:"contain",opacity:0.9}}/>;

  return <div style={{animation:"fadeUp .3s ease"}}>
    <div className="no-print">
      <div style={{...S.card,marginBottom:12}}>
        <div style={{display:"flex",gap:8,marginBottom:12}}>
          {[["invoice","請求書"],["receipt","領収書"]].map(([k,label])=><button key={k} type="button" onClick={()=>switchDoc(k)}
            style={{...S.seg,...(docType===k?{background:"#eef8f0",borderColor:INV_GREEN,color:INV_GREEN,fontWeight:700}:{})}}>{label}</button>)}
        </div>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"center",marginBottom:12,flexWrap:"wrap",gap:6}}>
          <div style={S.sTitle}>🧾 {docName}を作成{currentId&&<span style={{fontSize:11,color:"#1e6091",fontWeight:500,marginLeft:8}}>（保存済みを編集中）</span>}</div>
          <div style={{display:"flex",gap:6}}>
            <button onClick={()=>setShowList(true)} style={{...S.cancelBtn,padding:"6px 12px",fontSize:11}}>📂 宛名ごとの保存一覧</button>
            {currentId&&<button onClick={newInvoice} style={{...S.cancelBtn,padding:"6px 12px",fontSize:11}}>📝 新規</button>}
          </div>
        </div>

        <FR label="宛先（お客様名）">
          <input type="text" value={client} onChange={e=>{setClient(e.target.value);selectCustomer(e.target.value);}} placeholder="インテリアエージェント香椎支店 武田" list="invclist"/>
          <datalist id="invclist">{(customers||[]).map(c=><option key={c.id} value={c.name}/>)}</datalist>
          {sameClientInvoices.length>0&&<div style={{marginTop:6,background:"#eff6ff",border:"1px solid #bfdbfe",borderRadius:8,padding:"8px 10px"}}>
            <div style={{fontSize:11,color:"#1e40af",fontWeight:700,marginBottom:6}}>💾 この宛名の保存済み {sameClientInvoices.length}件（開くと、直したい所だけ修正できます）</div>
            <div style={{display:"flex",gap:6,flexWrap:"wrap"}}>
              {sameClientInvoices.slice(0,4).map(v=><button key={v.id} onClick={()=>loadInvoice(v)} style={{background:"#fff",border:"1px solid #93c5fd",borderRadius:6,padding:"4px 8px",fontSize:10,color:"#1e40af",cursor:"pointer"}}>
                {(v.issueDate||"").slice(5).replace("-","/")}・{yen(invTotalOf(v))}・{v.type==="receipt"?"領収書":v.status||"未請求"}
              </button>)}
            </div>
          </div>}
        </FR>
        <FR label="敬称">
          <div style={{display:"flex",gap:8}}>
            {["御中","様"].map(h=><button key={h} type="button" onClick={()=>setHonorific(h)}
              style={{...S.seg,...(honorific===h?{background:"#eef8f0",borderColor:INV_GREEN,color:INV_GREEN,fontWeight:700}:{})}}>{h}</button>)}
          </div>
        </FR>
        <FR label="宛先住所（任意）"><input type="text" value={clientAddress} onChange={e=>setClientAddress(e.target.value)} placeholder="福岡市…"/></FR>
        {isRc?<>
          <FR label="但し書き（「〜として」は自動で付きます）"><input type="text" value={proviso} onChange={e=>setProviso(e.target.value)} placeholder="清掃作業代"/></FR>
          <FR label="支払方法"><select value={payMethod} onChange={e=>setPayMethod(e.target.value)}><option>現金</option><option>振込</option><option>その他</option></select></FR>
          <FR label="明細"><label style={{fontSize:12}}><input type="checkbox" checked={showDetail} onChange={e=>setShowDetail(e.target.checked)}/> 領収書に明細を載せる</label></FR>
          {calc.total-calc.tax>=50000&&<div style={{background:"#fff7ed",borderRadius:8,padding:"8px 10px",fontSize:11,color:"#9a3412",marginBottom:10}}>⚠ 税抜5万円以上です。紙で渡す場合は収入印紙が必要です（100万円以下なら200円が目安）。PDFをメールやLINEで送る場合は不要です。</div>}
        </>:<FR label="件名（任意）"><input type="text" value={subject} onChange={e=>setSubject(e.target.value)} placeholder="12月10日完工"/></FR>}

        <div style={{display:"flex",gap:16}}>
          <div style={{flex:1,minWidth:0}}><FR label={isRc?"領収日":"発行日"}><input type="date" value={issueDate} onChange={e=>setIssueDate(e.target.value)} style={{width:"100%",boxSizing:"border-box"}}/></FR></div>
          {!isRc&&<div style={{flex:1,minWidth:0}}><FR label={dueAuto?"支払期限（翌月末・自動）":"支払期限（手動で設定）"}><input type="date" value={dueDate} onChange={e=>{setDueAuto(false);setDueDate(e.target.value);}} style={{width:"100%",boxSizing:"border-box"}}/></FR></div>}
        </div>
        {!isRc&&<div style={{display:"flex",gap:6,flexWrap:"wrap",marginTop:-4,marginBottom:12}}>
          {[["翌月末",()=>invEndOfMonthAhead(issueDate,1)],["翌々月末",()=>invEndOfMonthAhead(issueDate,2)],["30日後",()=>invAddDays(issueDate,30)],["14日後",()=>invAddDays(issueDate,14)]].map(([label,fn])=>
            <button key={label} type="button" onClick={()=>{setDueAuto(false);setDueDate(fn());}} style={{padding:"5px 10px",borderRadius:20,border:"1.5px solid #ddd",background:"#fff",fontSize:11,cursor:"pointer",color:"#666",fontWeight:600}}>{label}</button>)}
          <button type="button" onClick={()=>{setDueAuto(false);setDueDate("");}} style={{padding:"5px 10px",borderRadius:20,border:"1.5px solid #ddd",background:"#fff",fontSize:11,cursor:"pointer",color:"#999"}}>期限なし</button>
          {!dueAuto&&<button type="button" onClick={()=>setDueAuto(true)} style={{padding:"5px 10px",borderRadius:20,border:"1.5px solid #93c5fd",background:"#eff6ff",fontSize:11,cursor:"pointer",color:"#1e40af",fontWeight:600}}>自動（翌月末）に戻す</button>}
        </div>}
        <FR label={noAuto?`${docName}番号（自動）`:`${docName}番号`}>
          <input type="text" value={invoiceNo} onChange={e=>{setNoAuto(false);setInvoiceNo(e.target.value);}}/>
        </FR>

        <button onClick={()=>{setPickSel([]);setShowPicker(true);}} style={{...S.cancelBtn,marginBottom:12}}>📋 案件・日常清掃・宿泊清掃から明細を追加</button>

        <div style={S.sTitle}>明細</div>
        <p style={{fontSize:11,color:"#aaa",marginTop:-4,marginBottom:8}}>単価は税込で入力します。駐車場代など消費税がかからない行は「税対象外」にしてください。</p>
        {lines.map((l,i)=><div key={l.id} style={{marginBottom:10,paddingBottom:8,borderBottom:"1px solid #f5eeee"}}>
          <div style={{display:"flex",gap:6,alignItems:"center",marginBottom:6}}>
            <div style={{display:"flex",flexDirection:"column",gap:1}}>
              <button onClick={()=>moveLine(l.id,-1)} disabled={i===0} style={{...S.iconBtn,padding:"0 4px",fontSize:10,opacity:i===0?0.3:1}}>▲</button>
              <button onClick={()=>moveLine(l.id,1)} disabled={i===lines.length-1} style={{...S.iconBtn,padding:"0 4px",fontSize:10,opacity:i===lines.length-1?0.3:1}}>▼</button>
            </div>
            <input type="text" value={l.desc} onChange={e=>updLine(l.id,{desc:e.target.value})} placeholder="品目（例：駐車場代）" style={{flex:1}}/>
            <button onClick={()=>delLine(l.id)} style={{...S.iconBtn,color:"#ccc",fontSize:16}}>✕</button>
          </div>
          <div style={{display:"flex",gap:6,alignItems:"center",paddingLeft:26}}>
            <NumInput value={l.qty} onCommit={v=>updLine(l.id,{qty:v})} min={1} style={{width:36,textAlign:"center"}}/>
            <input type="text" value={l.unit||"式"} onChange={e=>updLine(l.id,{unit:e.target.value})} style={{width:32,textAlign:"center",padding:"7px 2px"}}/>
            <span style={{fontSize:11,color:"#aaa"}}>×</span>
            <NumInput value={l.unitPrice} onCommit={v=>updLine(l.id,{unitPrice:v})} min={0} style={{width:90,textAlign:"center"}}/>
            <button onClick={()=>updLine(l.id,{nonTax:!l.nonTax})}
              style={{padding:"6px 8px",borderRadius:8,border:"1.5px solid",fontSize:11,cursor:"pointer",whiteSpace:"nowrap",fontWeight:700,
                background:l.nonTax?"#fff7ed":"#f5f5f5",color:l.nonTax?"#c2410c":"#999",borderColor:l.nonTax?"#fdba74":"#ddd"}}>
              {l.nonTax?"税対象外":"課税"}
            </button>
          </div>
        </div>)}
        <button onClick={()=>setLines([...lines,invNewLine()])} style={{...S.cancelBtn,marginBottom:12}}>＋ 品目を追加</button>
        <button onClick={()=>setLines([...lines,invNewLine({desc:"駐車場代",unitPrice:0,nonTax:true})])} style={{...S.cancelBtn,marginBottom:12,marginLeft:8}}>＋ 駐車場代（対象外）</button>

        <FR label="消費税率（%）"><NumInput value={taxRate} onCommit={setTaxRate} min={0} style={{width:80}}/></FR>
        <FR label="備考"><textarea value={note} onChange={e=>setNote(e.target.value)} rows={2} style={{width:"100%",border:"1.5px solid #e0d0d0",borderRadius:8,padding:"7px 10px",fontSize:13,resize:"vertical",outline:"none"}} placeholder="納品場所・支払方法など"/></FR>

        {!isRc&&<FR label="請求状況">
          <div style={{display:"flex",gap:6}}>
            {INV_STATUSES.map(s=>{const st=INV_STATUS_STYLE[s];const on=status===s;return <button key={s} type="button" onClick={()=>setStatus(s)}
              style={{...S.seg,...(on?{background:st.bg,borderColor:st.border,color:st.color,fontWeight:700}:{})}}>{s}</button>;})}
          </div>
        </FR>}

        <div style={{background:"#f0fdf4",borderRadius:10,padding:"10px 14px",marginBottom:12}}>
          <div style={{display:"flex",justifyContent:"space-between",fontSize:12,color:"#666"}}><span>小計{calc.adj!==0?"（調整金含む）":""}</span><span>{yen(calc.subtotal)}</span></div>
          <div style={{display:"flex",justifyContent:"space-between",fontSize:12,color:"#666"}}><span>消費税（{taxRate}%）</span><span>{yen(calc.tax)}</span></div>
          {calc.adj!==0&&<div style={{fontSize:10,color:"#c2410c",marginTop:2}}>端数の調整金 {calc.adj>0?"+":"−"}{Math.abs(calc.adj)}円 を自動で入れています</div>}
          <div style={{display:"flex",justifyContent:"space-between",fontWeight:700,fontSize:16,color:"#166534",marginTop:4,borderTop:"1px solid #d1fae5",paddingTop:4}}><span>合計</span><span>{yen(calc.total)}</span></div>
        </div>

        {currentId
          ?<div style={{display:"flex",gap:8,marginBottom:8}}>
            <button style={{...S.saveBtn,flex:2}} onClick={()=>saveInvoice(false)}>💾 上書き保存</button>
            <button style={{...S.cancelBtn,flex:1,fontSize:12}} onClick={()=>saveInvoice(true)}>別で保存</button>
          </div>
          :<button style={{...S.saveBtn,marginBottom:8}} onClick={()=>saveInvoice(false)}>💾 宛名「{client||"未入力"}」で保存</button>}
        <div style={{display:"flex",gap:8}}>
          <button style={{...S.saveBtn,flex:2,opacity:pdfBusy?0.6:1}} disabled={pdfBusy} onClick={makePdf}>{pdfBusy?"作成中…":"📄 PDFを作成（共有・保存）"}</button>
          <button style={{...S.cancelBtn,flex:1,fontSize:12}} onClick={doPrint}>🖨 印刷</button>
        </div>
        <p style={{fontSize:10,color:"#bbb",marginTop:8,textAlign:"center"}}>PDFは共有画面から、LINE・メール・「ファイルに保存」などに送れます（初回はPDF用の部品を読み込むため数秒かかります）</p>
      </div>

      {showPicker&&<div style={S.modalBg} onClick={()=>setShowPicker(false)}>
        <div style={{...S.modal,paddingBottom:32}} onClick={e=>e.stopPropagation()}>
          <div style={{fontWeight:700,fontSize:15,color:"#8b0000",marginBottom:10}}>📋 明細を選択</div>
          <div style={{display:"flex",gap:6,marginBottom:12,flexWrap:"wrap"}}>
            {[["jobs","案件","#c0392b","#fff5f5"],["daily","🏠日常清掃",INV_GREEN,"#ecfdf5"],["stay","🏨宿泊清掃","#1e6091","#eff6ff"]].map(([k,label,c,bg])=>
              <button key={k} onClick={()=>setPickerTab(k)} style={{...S.seg,...(pickerTab===k?{background:bg,borderColor:c,color:c,fontWeight:700}:{})}}>{label}</button>)}
          </div>
          {pickerTab==="jobs"?(pickableJobs.length===0?<div style={S.empty}>金額のある案件がありません</div>:<>
            <p style={{fontSize:11,color:"#aaa",marginBottom:8}}>複数選んで、まとめて追加できます。</p>
            <div style={{display:"flex",flexDirection:"column",gap:8,maxHeight:"42vh",overflowY:"auto"}}>
              {pickableJobs.map(job=>{
                const on=pickSel.includes(job.id);const inv=invoicedJobIds.has(job.id);
                return <div key={job.id} onClick={()=>togglePick(job.id)}
                  style={{padding:"10px 12px",borderRadius:10,border:`1.5px solid ${on?INV_GREEN:"#e0d0d0"}`,background:on?"#eef8f0":"#fff",cursor:"pointer",display:"flex",justifyContent:"space-between",alignItems:"center",gap:8}}>
                  <div style={{minWidth:0}}>
                    <div style={{fontWeight:700,fontSize:13}}>{on?"☑ ":"☐ "}{job.client}{inv&&<span style={{marginLeft:6,background:"#dbeafe",color:"#1e40af",fontSize:9,borderRadius:4,padding:"1px 5px"}}>請求書あり</span>}</div>
                    <div style={{fontSize:11,color:"#888"}}>{job.content}{job.workDate?`・${job.workDate}`:""}・{job.status}</div>
                  </div>
                  <div style={{fontWeight:700,color:"#2d6a4f",fontSize:13,whiteSpace:"nowrap"}}>{yen(job.amount)}</div>
                </div>;
              })}
            </div>
            <button style={{...S.saveBtn,marginTop:12}} onClick={addPickedJobs}>選んだ案件を追加（{pickSel.length}件）</button>
          </>):pickerTab==="daily"?((dailyProps||[]).length===0?<div style={S.empty}>日常清掃の物件が登録されていません</div>:
            <div style={{display:"flex",flexDirection:"column",gap:8,maxHeight:"45vh",overflowY:"auto"}}>
              {(dailyProps||[]).map(p=><div key={p.id} onClick={()=>addFromProp(p)} style={{padding:"10px 12px",borderRadius:10,border:"1.5px solid #e0d0d0",cursor:"pointer",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
                <div><div style={{fontWeight:700,fontSize:13}}>{p.name}</div><div style={{fontSize:11,color:"#888"}}>日常清掃・月額</div></div>
                <div style={{fontWeight:700,color:"#2d6a4f",fontSize:13}}>{yen(p.fee)}</div>
              </div>)}
            </div>):((stayProps||[]).length===0?<div style={S.empty}>宿泊清掃の物件が登録されていません</div>:
            <div style={{display:"flex",flexDirection:"column",gap:8,maxHeight:"45vh",overflowY:"auto"}}>
              {(stayProps||[]).map(p=><div key={p.id} onClick={()=>addFromStayProp(p)} style={{padding:"10px 12px",borderRadius:10,border:"1.5px solid #e0d0d0",cursor:"pointer",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
                <div><div style={{fontWeight:700,fontSize:13}}>{p.name}</div><div style={{fontSize:11,color:"#888"}}>{p.type==="monthly"?"マンスリー":"民泊"}・1回単価</div></div>
                <div style={{fontWeight:700,color:"#2d6a4f",fontSize:13}}>{yen(p.unitPrice)}</div>
              </div>)}
            </div>)}
          <button style={{...S.cancelBtn,width:"100%",marginTop:14}} onClick={()=>setShowPicker(false)}>閉じる</button>
        </div>
      </div>}

      {showList&&<div style={S.modalBg} onClick={()=>setShowList(false)}>
        <div style={{...S.modal,paddingBottom:32}} onClick={e=>e.stopPropagation()}>
          <div style={{fontWeight:700,fontSize:15,color:"#8b0000",marginBottom:6}}>📂 宛名ごとの保存一覧</div>
          <div style={{fontSize:12,color:"#1e40af",marginBottom:10}}>入金待ち（請求済）の合計：<b>{yen(unpaidTotal)}</b></div>
          <input type="text" value={listQuery} onChange={e=>setListQuery(e.target.value)} placeholder="🔍 宛名・請求書番号・件名で検索" style={{width:"100%",marginBottom:10,boxSizing:"border-box"}}/>
          <div style={{display:"flex",gap:6,marginBottom:12,flexWrap:"wrap"}}>
            {["全て",...INV_STATUSES,"領収書"].map(s=><button key={s} onClick={()=>setListFilter(s)} style={{padding:"5px 12px",borderRadius:20,border:"1.5px solid",fontSize:11,cursor:"pointer",fontWeight:600,background:listFilter===s?"#c0392b":"#fff",color:listFilter===s?"#fff":"#888",borderColor:listFilter===s?"#c0392b":"#ddd"}}>{s}</button>)}
          </div>
          {groups.length===0?<div style={S.empty}>該当する請求書がありません</div>:
            <div style={{display:"flex",flexDirection:"column",gap:10,maxHeight:"52vh",overflowY:"auto"}}>
              {groups.map(g=>{
                const open=openGroups[g.name]!==false; // 初期は開いた状態
                const gUnpaid=g.list.filter(v=>v.type!=="receipt"&&v.status==="請求済").reduce((s,v)=>s+invTotalOf(v),0);
                return <div key={g.name} style={{border:"1.5px solid #e0d0d0",borderRadius:12,overflow:"hidden"}}>
                  <div onClick={()=>setOpenGroups({...openGroups,[g.name]:!open})} style={{background:"#faf8f5",padding:"10px 12px",display:"flex",justifyContent:"space-between",alignItems:"center",cursor:"pointer",gap:8}}>
                    <div style={{minWidth:0}}>
                      <div style={{fontWeight:700,fontSize:13}}>{open?"▼":"▶"} 👤 {g.name}</div>
                      <div style={{fontSize:10,color:"#888",marginTop:2}}>{g.list.length}件{gUnpaid>0&&<span style={{color:"#1e40af",marginLeft:6}}>入金待ち {yen(gUnpaid)}</span>}</div>
                    </div>
                  </div>
                  {open&&g.list.map(inv=>{
                    const st=INV_STATUS_STYLE[inv.status||"未請求"];
                    return <div key={inv.id} style={{padding:"10px 12px",borderTop:"1px solid #f0e8e8",background:currentId===inv.id?"#eef8f0":"#fff"}}>
                      <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",marginBottom:6,gap:8}}>
                        <div style={{minWidth:0}}>
                          <div style={{fontSize:12,fontWeight:600}}>{inv.type==="receipt"&&<span style={{background:"#fef3c7",color:"#92400e",fontSize:9,borderRadius:4,padding:"1px 5px",marginRight:4}}>領収書</span>}{inv.invoiceNo}</div>
                          <div style={{fontSize:11,color:"#888"}}>{inv.issueDate}{inv.subject?`・${inv.subject}`:""}</div>
                        </div>
                        <div style={{textAlign:"right",flexShrink:0}}>
                          <div style={{fontWeight:700,color:"#2d6a4f",fontSize:13}}>{yen(invTotalOf(inv))}</div>
                          {inv.type!=="receipt"&&<button onClick={()=>cycleStatus(inv)} style={{marginTop:4,background:st.bg,color:st.color,border:`1px solid ${st.border}`,borderRadius:6,padding:"2px 8px",fontSize:10,fontWeight:700,cursor:"pointer"}}>{inv.status||"未請求"} ⟳</button>}
                        </div>
                      </div>
                      <div style={{display:"flex",gap:6}}>
                        <button onClick={()=>loadInvoice(inv)} style={{...S.cancelBtn,flex:1,padding:"6px 0",fontSize:11}}>✏️ 開いて修正</button>
                        <button onClick={()=>duplicateInvoice(inv)} style={{...S.cancelBtn,flex:1,padding:"6px 0",fontSize:11}}>📄 これをベースに新規</button>
                        <button onClick={()=>deleteInvoice(inv.id)} style={{...S.cancelBtn,padding:"6px 10px",fontSize:11,color:"#e74c3c"}}>✕</button>
                      </div>
                      {inv.type!=="receipt"&&<button onClick={()=>makeReceipt(inv)} style={{...S.cancelBtn,width:"100%",marginTop:6,padding:"6px 0",fontSize:11}}>🧾 領収書を作る</button>}
                    </div>;
                  })}
                </div>;
              })}
            </div>}
          <button style={{...S.cancelBtn,width:"100%",marginTop:14}} onClick={()=>setShowList(false)}>閉じる</button>
        </div>
      </div>}
    </div>

    {/* ───────── 印刷される請求書本体 ───────── */}
    <div ref={wrapRef} className="invoice-preview-wrap" style={{width:"100%",overflow:"hidden",height:paperH?Math.ceil(paperH*prevScale):"auto"}}>
    <div ref={paperRef} className="invoice-print-area" style={{width:794,boxSizing:"border-box",transformOrigin:"top left",transform:`scale(${prevScale})`,background:"#fff",borderRadius:14,padding:"32px 28px",boxShadow:"0 2px 8px rgba(0,0,0,0.07)",color:"#222"}}>
      <div style={{height:5,background:INV_GREEN,marginBottom:24,borderRadius:2,...exact}}/>
      {isRc?<>
        <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",marginBottom:28}}>
          <h1 style={{fontSize:26,fontWeight:700,letterSpacing:6}}>領収書</h1>
          <div style={{textAlign:"right",fontSize:12,color:"#555"}}><div>{fmtDateJp(issueDate)}</div><div>領収書番号: {invoiceNo}</div></div>
        </div>
        <div style={{fontSize:18,fontWeight:700,borderBottom:"1px solid #333",paddingBottom:6,width:420}}>{client||"（宛先未入力）"} {honorific}</div>
        <div style={{textAlign:"center",fontSize:32,fontWeight:700,background:"#eef8f0",borderBottom:`3px solid ${INV_GREEN}`,padding:"14px 0",margin:"24px 0 16px",...exact}}>¥ {Math.round(calc.total).toLocaleString()} －<span style={{fontSize:13,marginLeft:8}}>（税込）</span></div>
        <div style={{fontSize:14,marginBottom:6}}>但し　{proviso||"　　　　　　"}として</div>
        <div style={{fontSize:14,marginBottom:20}}>上記の金額を正に領収いたしました。（{payMethod}）</div>
        {showDetail&&<div style={{marginBottom:20}}>{calc.rows.map(l=><div key={l.id} style={{display:"flex",justifyContent:"space-between",fontSize:12,padding:"5px 8px",borderBottom:"1px solid #eee"}}><span>{l.desc} × {l.qty}{l.unit||"式"}{l.nonTax?"（対象外）":""}</span><span>{yen(l.gross)}（{l.nonTax?"対象外":"税込"}）</span></div>)}</div>}
        <div style={{display:"flex",justifyContent:"space-between",gap:16,alignItems:"flex-start"}}>
          <div style={{width:300,fontSize:12,lineHeight:2,borderTop:`2px solid ${INV_GREEN}`,...exact}}>
            <div style={{display:"flex",justifyContent:"space-between"}}><span>{taxRate}%対象（税抜）</span><span>{yen(calc.taxable+calc.adj)}</span></div>
            <div style={{display:"flex",justifyContent:"space-between"}}><span>消費税（{taxRate}%）</span><span>{yen(calc.tax)}</span></div>
            {calc.nonTaxTotal!==0&&<div style={{display:"flex",justifyContent:"space-between"}}><span>対象外</span><span>{yen(calc.nonTaxTotal)}</span></div>}
          </div>
          <div style={{position:"relative",fontSize:12,lineHeight:1.8,minWidth:230}}>
            {stampImg}
            <div style={{fontWeight:700,fontSize:14,paddingRight:70}}>{ic.companyName||"（屋号未設定）"}</div>
            {ic.companyRep&&<div style={{paddingRight:70}}>{ic.companyRep}</div>}
            {ic.registNo&&<div>登録番号: {ic.registNo}</div>}
            {ic.companyPostal&&<div>〒{ic.companyPostal}</div>}
            {ic.companyAddress&&<div>{ic.companyAddress}</div>}
            {ic.companyPhone&&<div>TEL:{ic.companyPhone}</div>}
          </div>
        </div>
        {note&&<div style={{fontSize:12,whiteSpace:"pre-wrap",marginTop:16}}>備考：{note}</div>}
      </>:<>

      <div style={{display:"flex",justifyContent:"space-between",alignItems:"flex-start",marginBottom:20}}>
        <h1 style={{fontSize:26,fontWeight:700,letterSpacing:6}}>請求書</h1>
        <div style={{textAlign:"right",fontSize:12,color:"#555"}}>
          <div>{fmtDateJp(issueDate)}</div>
          <div>請求書番号: {invoiceNo}</div>
        </div>
      </div>

      <div style={{display:"flex",justifyContent:"space-between",gap:16,marginBottom:16}}>
        <div style={{flex:1,minWidth:0}}>
          <div style={{fontSize:17,fontWeight:700,marginBottom:6}}>{client||"（宛先未入力）"} {honorific}</div>
          {clientAddress&&<div style={{fontSize:11,color:"#777"}}>{clientAddress}</div>}
          {subject&&<div style={{fontSize:12,color:"#555"}}>件名：{subject}</div>}
          <div style={{fontSize:12,color:"#555",marginTop:2}}>下記のとおりご請求申し上げます。</div>
          <div style={{marginTop:16}}>
            <div style={{display:"flex",justifyContent:"space-between",alignItems:"baseline",borderBottom:`3px solid ${INV_GREEN}`,paddingBottom:4,maxWidth:280,...exact}}>
              <span style={{fontSize:13}}>ご請求金額</span>
              <span style={{fontSize:20,fontWeight:700}}>¥ {Math.round(calc.total).toLocaleString()}</span>
            </div>
            {dueDate&&<div style={{fontSize:12,color:"#555",marginTop:8}}>お支払期限：{fmtDateJp(dueDate)}</div>}
          </div>
        </div>
        <div style={{position:"relative",fontSize:12,color:"#333",lineHeight:1.8,minWidth:190,maxWidth:260}}>
          {stampImg}
          <div style={{fontWeight:700,fontSize:14,paddingRight:70}}>{ic.companyName||"（屋号未設定）"}</div>
          {ic.companyRep&&<div style={{paddingRight:70}}>{ic.companyRep}</div>}
          {ic.registNo&&<div>登録番号: {ic.registNo}</div>}
          {(ic.companyPostal||ic.companyAddress)&&<div style={{marginTop:4,fontSize:11}}>
            {ic.companyPostal&&<>〒{ic.companyPostal}<br/></>}{ic.companyAddress}
          </div>}
          {ic.companyPhone&&<div style={{marginTop:4,fontSize:11}}>TEL:{ic.companyPhone}</div>}
          {ic.companyEmail&&<div style={{fontSize:11}}>{ic.companyEmail}</div>}
        </div>
      </div>

      <table style={{width:"100%",borderCollapse:"collapse",marginBottom:16}}>
        <thead><tr style={{background:INV_GREEN,color:"#fff",...exact}}>
          <th style={{textAlign:"center",padding:"8px 8px",fontSize:12,fontWeight:700,background:INV_GREEN,color:"#fff",position:"static",borderBottom:"none",...exact}}>品目</th>
          <th style={{textAlign:"center",padding:"8px 6px",fontSize:12,fontWeight:700,width:60,background:INV_GREEN,color:"#fff",position:"static",borderBottom:"none",...exact}}>数量</th>
          <th style={{textAlign:"right",padding:"8px 6px",fontSize:12,fontWeight:700,width:90,background:INV_GREEN,color:"#fff",position:"static",borderBottom:"none",...exact}}>単価</th>
          <th style={{textAlign:"right",padding:"8px 8px",fontSize:12,fontWeight:700,width:100,background:INV_GREEN,color:"#fff",position:"static",borderBottom:"none",...exact}}>金額</th>
        </tr></thead>
        <tbody>
          {calc.rows.map((l,i)=><tr key={l.id} style={{background:i%2===1?"#eef8f0":"#fff",borderBottom:"1px solid #eee",...exact}}>
            <td style={{textAlign:"left",padding:"8px 8px",fontSize:13}}>{l.desc||"（品目未入力）"}</td>
            <td style={{textAlign:"center",padding:"8px 6px",fontSize:13,whiteSpace:"nowrap"}}>{l.qty}{l.unit||"式"}</td>
            <td style={{textAlign:"right",padding:"8px 6px",fontSize:13}}>{Math.round(l.dispUnit).toLocaleString()}</td>
            <td style={{textAlign:"right",padding:"8px 8px",fontSize:13}}>{Math.round(l.ex).toLocaleString()}</td>
          </tr>)}
          {calc.adj!==0&&<tr style={{background:calc.rows.length%2===1?"#eef8f0":"#fff",...exact}}>
            <td style={{textAlign:"left",padding:"8px 8px",fontSize:13}}>調整金</td>
            <td style={{textAlign:"center",padding:"8px 6px",fontSize:13}}>1式</td>
            <td style={{textAlign:"right",padding:"8px 6px",fontSize:13}}>{calc.adj.toLocaleString()}</td>
            <td style={{textAlign:"right",padding:"8px 8px",fontSize:13}}>{calc.adj.toLocaleString()}</td>
          </tr>}
        </tbody>
      </table>

      <div style={{display:"flex",justifyContent:"flex-end",marginBottom:14}}>
        <div style={{width:260}}>
          <div style={{borderTop:`2px solid ${INV_GREEN}`,...exact}}/>
          <div style={{display:"flex",justifyContent:"space-between",fontSize:13,padding:"6px 8px"}}><span>小計</span><span>{Math.round(calc.subtotal).toLocaleString()}</span></div>
          <div style={{display:"flex",justifyContent:"space-between",fontSize:13,padding:"4px 8px"}}><span>消費税 ({taxRate}%)</span><span>{Math.round(calc.tax).toLocaleString()}</span></div>
          <div style={{display:"flex",justifyContent:"space-between",fontSize:15,fontWeight:700,padding:"6px 8px",borderBottom:`2px solid ${INV_GREEN}`,marginTop:2,...exact}}><span>合計</span><span>{Math.round(calc.total).toLocaleString()}</span></div>
        </div>
      </div>

      <div style={{display:"flex",justifyContent:"flex-end",marginBottom:20}}>
        <table style={{width:300,borderCollapse:"collapse",fontSize:12}}>
          <tbody>
            <tr style={{borderTop:`1.5px solid ${INV_GREEN}`,borderBottom:"1px solid #ddd",...exact}}>
              <td style={{padding:"4px 4px"}}>{taxRate}%対象</td>
              <td style={{padding:"4px 4px",textAlign:"right"}}>{Math.round(calc.taxable).toLocaleString()}</td>
              <td style={{padding:"4px 4px",color:"#888"}}>消費税</td>
              <td style={{padding:"4px 4px",textAlign:"right"}}>{Math.round(calc.tax).toLocaleString()}</td>
            </tr>
            <tr style={{borderBottom:"1px solid #ddd"}}>
              <td style={{padding:"4px 4px"}}>{otherRate}%対象</td>
              <td style={{padding:"4px 4px",textAlign:"right"}}>0</td>
              <td style={{padding:"4px 4px",color:"#888"}}>消費税</td>
              <td style={{padding:"4px 4px",textAlign:"right"}}>0</td>
            </tr>
          </tbody>
        </table>
      </div>

      {(ic.bankName||ic.accountNo)&&<div style={{marginBottom:8}}>
        <div style={{fontSize:12,color:"#333",marginBottom:2}}>振込先</div>
        <div style={{fontSize:12,color:"#333"}}>{ic.bankName} {ic.bankBranch} {ic.accountType} {ic.accountNo} {ic.accountHolder}</div>
        <div style={{fontSize:12,color:"#333",marginTop:8}}>振込手数料は御社のご負担にてお願い致します。</div>
      </div>}

      {note&&<div style={{marginBottom:8,marginTop:10}}>
        <div style={{fontSize:12,fontWeight:700,color:"#333",marginBottom:2}}>備考</div>
        <div style={{fontSize:12,color:"#333",whiteSpace:"pre-wrap",lineHeight:1.7}}>{note}</div>
      </div>}

      </>}
      <div style={{height:3,background:INV_GREEN,marginTop:16,borderRadius:2,...exact}}/>
    </div>
    </div>
  </div>;
}

function CfgTab({props,saveProps,staffList,saveStaff,cfg,saveCfg,password,savePassword,stayProps,saveStayProps,invoiceCfg,saveInvoiceCfg,showToast,customers,gcalCfg,saveGcalCfg,gcalToken,connectGoogleCalendar,disconnectGoogleCalendar}){
  const [lProps,setLProps]=useState(props);useEffect(()=>setLProps(props),[props]);
  const [lStaff,setLStaff]=useState(staffList.map(toStaffObj));useEffect(()=>setLStaff(staffList.map(toStaffObj)),[staffList]);
  const [lCfg,setLCfg]=useState(cfg);useEffect(()=>setLCfg(cfg),[cfg]);
  const [lStayProps,setLStayProps]=useState(stayProps||[]);useEffect(()=>setLStayProps(stayProps||[]),[stayProps]);
  const [lInvoiceCfg,setLInvoiceCfg]=useState(invoiceCfg||DEFAULT_INVOICE_CFG);useEffect(()=>setLInvoiceCfg(invoiceCfg||DEFAULT_INVOICE_CFG),[invoiceCfg]);
  const [lGcal,setLGcal]=useState(gcalCfg||DEFAULT_GCAL_CFG);useEffect(()=>setLGcal(gcalCfg||DEFAULT_GCAL_CFG),[gcalCfg]);

  const updPropStr=(id,k,v)=>setLProps(lProps.map(p=>p.id===id?{...p,[k]:v}:p));
  const updPropNum=(id,k,v)=>setLProps(lProps.map(p=>p.id===id?{...p,[k]:Number(v)}:p));
  const addProp=()=>setLProps([...lProps,{id:Date.now(),name:"",fee:0,cnt:1,address:"",callNo:"",note:"",customerId:""}]);
  const delProp=id=>{if(!confirm("削除しますか？"))return;setLProps(lProps.filter(p=>p.id!==id));};

  const updStayStr=(id,k,v)=>setLStayProps(lStayProps.map(p=>p.id===id?{...p,[k]:v}:p));
  const updStayNum=(id,k,v)=>setLStayProps(lStayProps.map(p=>p.id===id?{...p,[k]:Number(v)}:p));
  const addStayProp=()=>setLStayProps([...lStayProps,{id:Date.now(),name:"",unitPrice:0,type:"minpaku",address:"",note:""}]);
  const delStayProp=id=>{if(!confirm("削除しますか？"))return;setLStayProps(lStayProps.filter(p=>p.id!==id));};

  const toggleTax=i=>{const a=[...lStaff];a[i]={...a[i],taxTarget:!a[i].taxTarget};setLStaff(a);};
  const delStaff=i=>{if(!confirm("削除しますか？"))return;const a=[...lStaff];a.splice(i,1);setLStaff(a);};
  const saveAll=async()=>{
    await saveProps(lProps);
    await saveStaff(lStaff.filter(s=>s.name&&s.name.trim()));
    await saveCfg(lCfg);
    await saveStayProps(lStayProps);
    await saveInvoiceCfg(lInvoiceCfg);
    await saveGcalCfg(lGcal);
    showToast("✅ 保存しました");
  };

  return <div style={{animation:"fadeUp .3s ease"}}>
    <div style={{...S.card,marginBottom:12}}>
      <div style={S.sTitle}>👥 スタッフ管理</div>
      {lStaff.map((s,i)=><div key={i} style={{display:"flex",gap:8,marginBottom:10,alignItems:"center",background:"#faf8f5",borderRadius:10,padding:"8px 10px"}}>
        <input type="text" value={s.name||""} onChange={e=>{const a=[...lStaff];a[i]={...a[i],name:e.target.value};setLStaff(a);}} placeholder="スタッフ名" style={{flex:1}}/>
        <div style={{display:"flex",alignItems:"center",gap:6,whiteSpace:"nowrap"}}>
          <span style={{fontSize:11,color:"#888"}}>控除対象</span>
          <div onClick={()=>toggleTax(i)} style={{width:42,height:24,borderRadius:12,cursor:"pointer",position:"relative",background:s.taxTarget!==false?"#2d6a4f":"#ccc",transition:"background .2s"}}>
            <div style={{position:"absolute",top:3,left:s.taxTarget!==false?20:3,width:18,height:18,borderRadius:"50%",background:"#fff",transition:"left .2s"}}/>
          </div>
        </div>
        <button style={{...S.iconBtn,color:"#e74c3c",fontSize:16}} onClick={()=>delStaff(i)}>✕</button>
      </div>)}
      <button style={S.cancelBtn} onClick={()=>setLStaff([...lStaff,{name:"",taxTarget:true}])}>＋ スタッフを追加</button>
    </div>

    <div style={{...S.card,marginBottom:12}}>
      <div style={S.sTitle}>🏠 物件マスタ（日常清掃）</div>
      <p style={{fontSize:11,color:"#aaa",marginBottom:10}}>月ごとの回数は日常清掃タブで変更できます。顧客を紐付けると「📋売上」タブの顧客別集計に含まれます。</p>
      <div style={S.tableWrap}><table className="stack s-daily">
        <thead><tr>
          <th style={{textAlign:"left",minWidth:110}}>物件名</th>
          <th style={{minWidth:80}}>月額(円)</th>
          <th style={{minWidth:60}}>標準月回数</th>
          <th style={{textAlign:"left",minWidth:150}}>住所</th>
          <th style={{minWidth:70}}>呼出番号</th>
          <th style={{textAlign:"left",minWidth:100}}>備考</th>
          <th style={{textAlign:"left",minWidth:120}}>顧客（法人・個人）</th>
          <th></th>
        </tr></thead>
        <tbody>{lProps.map(p=><tr key={p.id}>
          <td><input type="text" value={p.name} onChange={e=>updPropStr(p.id,"name",e.target.value)} style={{width:"100%"}}/></td>
          <td><NumInput value={p.fee} onCommit={v=>updPropNum(p.id,"fee",v)} style={{width:90}}/></td>
          <td><NumInput value={p.cnt} onCommit={v=>updPropNum(p.id,"cnt",Math.max(1,v))} min={1} style={{width:60}}/>
            <select value={p.cycle||""} onChange={e=>updPropStr(p.id,"cycle",e.target.value)}><option value="">毎月</option><option value="3">3ヶ月ごと</option><option value="off">受けていない</option></select>
            {p.cycle==="3"&&<input type="month" value={p.base||""} onChange={e=>updPropStr(p.id,"base",e.target.value)} style={{width:120}}/>}
          </td>
          <td><input type="text" value={p.address||""} onChange={e=>updPropStr(p.id,"address",e.target.value)} style={{width:"100%",minWidth:140}} placeholder="福岡市…"/></td>
          <td><input type="text" value={p.callNo||""} onChange={e=>updPropStr(p.id,"callNo",e.target.value)} style={{width:80}} placeholder="#101"/></td>
          <td><input type="text" value={p.note||""} onChange={e=>updPropStr(p.id,"note",e.target.value)} style={{width:"100%",minWidth:100}} placeholder="メモ"/></td>
          <td>
            <select value={p.customerId||""} onChange={e=>updPropStr(p.id,"customerId",e.target.value?Number(e.target.value):"")} style={{width:"100%",minWidth:110}}>
              <option value="">未設定</option>
              {(customers||[]).map(c=><option key={c.id} value={c.id}>{c.name}（{c.type||"個人"}）</option>)}
            </select>
          </td>
          <td><button style={{...S.iconBtn,color:"#e74c3c"}} onClick={()=>delProp(p.id)}>✕</button></td>
        </tr>)}</tbody>
      </table></div>
      <button style={{...S.cancelBtn,marginTop:10}} onClick={addProp}>＋ 物件を追加</button>
    </div>

    <div style={{...S.card,marginBottom:12}}>
      <div style={S.sTitle}>🏨 宿泊清掃物件マスタ</div>
      <p style={{fontSize:11,color:"#aaa",marginBottom:10}}>民泊・マンスリーの物件を登録します。1回単価×回数で売上計算します。顧客を紐付けると「📋売上」タブの顧客別集計（民泊＋マンスリー合算）に含まれます。</p>
      {lStayProps.length===0
        ?<div style={{textAlign:"center",color:"#ccc",padding:"20px 0",fontSize:13}}>物件がありません。「＋ 物件を追加」から登録してください</div>
        :<div style={S.tableWrap}><table className="stack s-stay">
          <thead><tr>
            <th style={{textAlign:"left",minWidth:110}}>物件名</th>
            <th style={{minWidth:60}}>種別</th>
            <th style={{minWidth:90}}>1回単価(円)</th>
            <th style={{textAlign:"left",minWidth:150}}>住所</th>
            <th style={{textAlign:"left",minWidth:100}}>備考</th>
            <th style={{textAlign:"left",minWidth:120}}>顧客（法人・個人）</th>
            <th></th>
          </tr></thead>
          <tbody>{lStayProps.map(p=><tr key={p.id}>
            <td><input type="text" value={p.name||""} onChange={e=>updStayStr(p.id,"name",e.target.value)} style={{width:"100%"}} placeholder="ゲストハウス〇〇"/></td>
            <td>
              <select value={p.type||"minpaku"} onChange={e=>updStayStr(p.id,"type",e.target.value)} style={{width:90}}>
                <option value="minpaku">民泊</option>
                <option value="monthly">マンスリー</option>
              </select>
            </td>
            <td><NumInput value={p.unitPrice||0} onCommit={v=>updStayNum(p.id,"unitPrice",v)} style={{width:90}}/></td>
            <td><input type="text" value={p.address||""} onChange={e=>updStayStr(p.id,"address",e.target.value)} style={{width:"100%",minWidth:140}} placeholder="福岡市…"/></td>
            <td><input type="text" value={p.note||""} onChange={e=>updStayStr(p.id,"note",e.target.value)} style={{width:"100%",minWidth:100}} placeholder="メモ"/></td>
            <td>
              <select value={p.customerId||""} onChange={e=>updStayStr(p.id,"customerId",e.target.value?Number(e.target.value):"")} style={{width:"100%",minWidth:110}}>
                <option value="">未設定</option>
                {(customers||[]).map(c=><option key={c.id} value={c.id}>{c.name}（{c.type||"個人"}）</option>)}
              </select>
            </td>
            <td><button style={{...S.iconBtn,color:"#e74c3c"}} onClick={()=>delStayProp(p.id)}>✕</button></td>
          </tr>)}</tbody>
        </table></div>
      }
      <button style={{...S.cancelBtn,marginTop:10}} onClick={addStayProp}>＋ 物件を追加</button>
    </div>

    <div style={{...S.card,marginBottom:12}}>
      <div style={S.sTitle}>🧾 請求書情報（会社情報・振込先）</div>
      <p style={{fontSize:11,color:"#aaa",marginBottom:10}}>ここで登録した内容が請求書作成時に自動で反映されます</p>
      <FR label="屋号・会社名"><input type="text" value={lInvoiceCfg.companyName||""} onChange={e=>setLInvoiceCfg({...lInvoiceCfg,companyName:e.target.value})} placeholder="便利屋 ねこのて"/></FR>
      <FR label="代表者名"><input type="text" value={lInvoiceCfg.companyRep||""} onChange={e=>setLInvoiceCfg({...lInvoiceCfg,companyRep:e.target.value})} placeholder="代表 公文 辰彦"/></FR>
      <div style={{display:"flex",gap:16}}>
        <div style={{flex:1,minWidth:0}}><FR label="郵便番号"><input type="text" value={lInvoiceCfg.companyPostal||""} onChange={e=>setLInvoiceCfg({...lInvoiceCfg,companyPostal:e.target.value})} placeholder="819-0007" style={{width:"100%",boxSizing:"border-box"}}/></FR></div>
        <div style={{flex:2,minWidth:0}}><FR label="住所"><input type="text" value={lInvoiceCfg.companyAddress||""} onChange={e=>setLInvoiceCfg({...lInvoiceCfg,companyAddress:e.target.value})} placeholder="福岡市…" style={{width:"100%",boxSizing:"border-box"}}/></FR></div>
      </div>
      <div style={{display:"flex",gap:16}}>
        <div style={{flex:1,minWidth:0}}><FR label="電話番号"><input type="tel" value={lInvoiceCfg.companyPhone||""} onChange={e=>setLInvoiceCfg({...lInvoiceCfg,companyPhone:e.target.value})} placeholder="090-xxxx-xxxx" style={{width:"100%",boxSizing:"border-box"}}/></FR></div>
        <div style={{flex:1,minWidth:0}}><FR label="メールアドレス"><input type="text" value={lInvoiceCfg.companyEmail||""} onChange={e=>setLInvoiceCfg({...lInvoiceCfg,companyEmail:e.target.value})} placeholder="example@gmail.com" style={{width:"100%",boxSizing:"border-box"}}/></FR></div>
      </div>
      <FR label="登録番号（インボイス）"><input type="text" value={lInvoiceCfg.registNo||""} onChange={e=>setLInvoiceCfg({...lInvoiceCfg,registNo:e.target.value})} placeholder="T1234567890123"/></FR>
      <div style={{borderTop:"1px solid #f5eeee",margin:"10px 0",paddingTop:10}}>
        <div style={{fontSize:12,fontWeight:700,color:"#888",marginBottom:8}}>振込先</div>
        <div style={{display:"flex",gap:16}}>
          <div style={{flex:1,minWidth:0}}><FR label="銀行名"><input type="text" value={lInvoiceCfg.bankName||""} onChange={e=>setLInvoiceCfg({...lInvoiceCfg,bankName:e.target.value})} placeholder="〇〇銀行" style={{width:"100%",boxSizing:"border-box"}}/></FR></div>
          <div style={{flex:1,minWidth:0}}><FR label="支店名"><input type="text" value={lInvoiceCfg.bankBranch||""} onChange={e=>setLInvoiceCfg({...lInvoiceCfg,bankBranch:e.target.value})} placeholder="〇〇支店" style={{width:"100%",boxSizing:"border-box"}}/></FR></div>
        </div>
        <div style={{display:"flex",gap:16}}>
          <div style={{flex:1,minWidth:0}}><FR label="口座種別"><select value={lInvoiceCfg.accountType||"普通"} onChange={e=>setLInvoiceCfg({...lInvoiceCfg,accountType:e.target.value})} style={{width:"100%",boxSizing:"border-box"}}><option>普通</option><option>当座</option></select></FR></div>
          <div style={{flex:1,minWidth:0}}><FR label="口座番号"><input type="text" value={lInvoiceCfg.accountNo||""} onChange={e=>setLInvoiceCfg({...lInvoiceCfg,accountNo:e.target.value})} placeholder="1234567" style={{width:"100%",boxSizing:"border-box"}}/></FR></div>
        </div>
        <FR label="口座名義"><input type="text" value={lInvoiceCfg.accountHolder||""} onChange={e=>setLInvoiceCfg({...lInvoiceCfg,accountHolder:e.target.value})} placeholder="ベンリヤ）ネコノテ"/></FR>
      </div>
    </div>

    <div style={{...S.card,marginBottom:12}}>
      <div style={S.sTitle}>🗓 Googleカレンダー自動連携（β）</div>
      <p style={{fontSize:11,color:"#aaa",marginBottom:10}}>案件を保存すると、状況（見込み・見積済・確定・完了）に応じて自動でGoogleカレンダーに登録・更新します。キャンセルにすると自動で削除されます。宿泊清掃（民泊・マンスリー）も同様に自動登録されます。</p>
      <div style={{display:"flex",alignItems:"center",gap:10,marginBottom:12}}>
        <span style={{fontSize:12,fontWeight:700,color:gcalToken?"#2d6a4f":"#c0392b"}}>{gcalToken?"● 接続済み":"○ 未接続"}</span>
        {gcalToken
          ?<button style={{...S.cancelBtn,padding:"6px 12px",fontSize:11}} onClick={disconnectGoogleCalendar}>接続解除</button>
          :<button style={{...S.cancelBtn,padding:"6px 12px",fontSize:11}} onClick={connectGoogleCalendar}>Googleに接続</button>}
      </div>
      <FR label="対象カレンダーID">
        <input type="text" value={lGcal.calendarId||""} onChange={e=>setLGcal({...lGcal,calendarId:e.target.value})} placeholder="xxxx@group.calendar.google.com"/>
      </FR>
      <div style={{display:"flex",alignItems:"center",gap:8,marginBottom:4}}>
        <span style={{fontSize:12,color:"#888"}}>自動登録を有効にする</span>
        <div onClick={()=>setLGcal({...lGcal,enabled:!lGcal.enabled})} style={{width:42,height:24,borderRadius:12,cursor:"pointer",position:"relative",background:lGcal.enabled?"#2d6a4f":"#ccc",transition:"background .2s"}}>
          <div style={{position:"absolute",top:3,left:lGcal.enabled?20:3,width:18,height:18,borderRadius:"50%",background:"#fff",transition:"left .2s"}}/>
        </div>
      </div>
      <p style={{fontSize:10,color:"#bbb",marginTop:8}}>※「対象カレンダーID」「有効にする」の変更は下の「すべて保存」で反映されます。※Google接続はこのブラウザタブを開いている間のみ有効です（閉じたり時間が経つと切れるので、その場合は再度「Googleに接続」を押してください）。</p>
    </div>

    <div style={{...S.card,marginBottom:12}}>
      <div style={S.sTitle}>⚙️ 固定設定</div>
      <FR label="固定費（円）"><NumInput value={lCfg.fixedCost} onCommit={v=>setLCfg({...lCfg,fixedCost:v})} style={{width:140}}/></FR>
      <FR label="税貯金率（%）"><NumInput value={lCfg.taxRate} onCommit={v=>setLCfg({...lCfg,taxRate:v})} style={{width:100}}/></FR>
      <FR label="消費税率（%）"><NumInput value={lCfg.consumptionTax??10} onCommit={v=>setLCfg({...lCfg,consumptionTax:v})} style={{width:100}}/></FR>
      <p style={{fontSize:10,color:"#bbb",marginTop:-4}}>見積タブの税込・税抜表示と、請求書の初期の税率に使われます。変更したら下の「すべて保存」を押してください。</p>
    </div>
    <button style={S.saveBtn} onClick={saveAll}>💾 すべて保存</button>
    <PwCard password={password} savePassword={savePassword} showToast={showToast}/>
  </div>;
}

function PwCard({password,savePassword,showToast}){
  const [cur,setCur]=useState("");const [next,setNext]=useState("");const [conf,setConf]=useState("");
  const change=async()=>{if(cur!==password){showToast("⚠ 現在のパスワードが違います");return;}if(!next){showToast("⚠ 新しいパスワードを入力");return;}if(next!==conf){showToast("⚠ 確認用が一致しません");return;}await savePassword(next);setCur("");setNext("");setConf("");showToast("✅ パスワードを変更しました");};
  return <div style={{...S.card,marginTop:12,border:"1.5px solid #fcc"}}>
    <div style={S.sTitle}>🔑 パスワード変更</div>
    <FR label="現在のパスワード"><input type="password" value={cur} onChange={e=>setCur(e.target.value)} placeholder="現在のパスワード"/></FR>
    <FR label="新しいパスワード"><input type="password" value={next} onChange={e=>setNext(e.target.value)} placeholder="新しいパスワード"/></FR>
    <FR label="新しいパスワード（確認）"><input type="password" value={conf} onChange={e=>setConf(e.target.value)} placeholder="もう一度入力"/></FR>
    <button style={{...S.saveBtn,background:"linear-gradient(135deg,#1a3a6e,#4a6fa5)"}} onClick={change}>🔑 パスワードを変更</button>
  </div>;
}

function FR({label,children}){return <div style={{marginBottom:10}}><div style={{fontSize:11,color:"#999",marginBottom:4}}>{label}</div>{children}</div>;}
function Pill({label,val,red}){return <div style={{background:red?"#c0392b":"#f5eeee",color:red?"#fff":"#777",borderRadius:20,padding:"5px 14px",fontSize:12,fontWeight:600}}>{label}：{val}</div>;}
function DRow({label,note,amt}){return <div style={{display:"flex",justifyContent:"space-between",padding:"7px 0",borderBottom:"1px solid #f5eeee",fontSize:13}}><span style={{color:"#666"}}>{label} <span style={{color:"#bbb",fontSize:11}}>({note})</span></span><span style={{color:"#c0392b",fontWeight:600}}>-{yen(amt)}</span></div>;}

const css=`
@import url('https://fonts.googleapis.com/css2?family=Noto+Sans+JP:wght@400;500;700&display=swap');
*{box-sizing:border-box;margin:0;padding:0}
body{background:#fdf8f5;font-family:'Noto Sans JP',sans-serif;-webkit-tap-highlight-color:transparent}
input,select,button,textarea{font-family:'Noto Sans JP',sans-serif}
input[type=text],input[type=date],input[type=month],input[type=password],input[type=tel],select{
  border:1.5px solid #e0d0d0;border-radius:8px;padding:7px 10px;
  background:#fff;font-size:13px;color:#333;outline:none;transition:border-color .2s;width:100%}
input:focus,select:focus{border-color:#c0392b}
::-webkit-scrollbar{width:4px}::-webkit-scrollbar-thumb{background:#ddd;border-radius:4px}
table{border-collapse:collapse;width:100%}
table.fit{table-layout:fixed}
table.fit th,table.fit td{padding:5px 1px;font-size:10px;overflow:hidden;word-break:break-all}
th{background:#fff5f5;font-size:11px;font-weight:700;color:#c44;padding:8px 6px;text-align:center;white-space:nowrap;position:sticky;top:0;z-index:2;border-bottom:2px solid #fcc}
td{padding:7px 6px;border-bottom:1px solid #f5eeee;font-size:12px;text-align:center}
tr:hover td{background:#fff8f8}
table.f-client th:nth-child(2){width:70px}
table.f-client th:nth-child(3){width:48px}
table.f-client th:nth-child(4){width:58px}
table.f-future th:nth-child(3){width:58px}
table.f-future th:nth-child(4){width:26px}
table.f-future th:nth-child(5){width:44px}
table.f-future th:nth-child(6){width:50px}
table.f-future th:nth-child(7){width:40px}
table.f-cust th:nth-child(2){width:24px}
table.f-cust th:nth-child(3){width:56px}
table.f-cust th:nth-child(4){width:56px}
table.f-cust th:nth-child(5){width:56px}
table.f-cust th:nth-child(6){width:60px}
table.stack,table.stack tbody,table.stack tr,table.stack td{display:block;width:100%}
table.stack thead{display:none}
table.stack tr{padding:8px 0;border-bottom:2px solid #fcc}
table.stack td{display:flex;align-items:center;gap:8px;text-align:left;border:none;padding:3px 0}
table.stack td::before{width:76px;flex-shrink:0;font-size:11px;color:#999}
table.stack td>input,table.stack td>select{flex:1;width:auto !important;min-width:0 !important}
table.s-daily td:nth-child(1)::before{content:"物件名"}
table.s-daily td:nth-child(2)::before{content:"月額(円)"}
table.s-daily td:nth-child(3)::before{content:"回数・実施"}
table.s-daily td:nth-child(4)::before{content:"住所"}
table.s-daily td:nth-child(5)::before{content:"呼出番号"}
table.s-daily td:nth-child(6)::before{content:"備考"}
table.s-daily td:nth-child(7)::before{content:"顧客"}
table.s-daily td:nth-child(8)::before{content:""}
table.s-stay td:nth-child(1)::before{content:"物件名"}
table.s-stay td:nth-child(2)::before{content:"種別"}
table.s-stay td:nth-child(3)::before{content:"1回単価"}
table.s-stay td:nth-child(4)::before{content:"住所"}
table.s-stay td:nth-child(5)::before{content:"備考"}
table.s-stay td:nth-child(6)::before{content:"顧客"}
table.s-stay td:nth-child(7)::before{content:""}
html,body{overflow-x:hidden}
input,select,textarea{min-width:0;max-width:100%}
input[type=date],input[type=time]{-webkit-appearance:none;appearance:none;display:block;width:100%;min-width:0;height:38px;border:1.5px solid #e0d0d0;border-radius:8px;padding:7px 10px;background:#fff;font-size:13px;color:#333;text-align:left}
input::-webkit-date-and-time-value{text-align:left}
@keyframes fadeUp{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:translateY(0)}}
@keyframes rise{from{opacity:0;transform:translateY(24px)}to{opacity:1;transform:translateY(0)}}
@keyframes shake{0%,100%{transform:translateX(0)}20%{transform:translateX(-8px)}40%{transform:translateX(8px)}60%{transform:translateX(-5px)}80%{transform:translateX(5px)}}
@keyframes toastAnim{0%{opacity:0;transform:translateX(-50%) translateY(10px)}15%{opacity:1;transform:translateX(-50%) translateY(0)}85%{opacity:1}100%{opacity:0}}
@keyframes iconBounce{0%,100%{transform:translateY(0)}50%{transform:translateY(-10px)}}
@keyframes iconSway{0%,100%{transform:rotate(-8deg)}50%{transform:rotate(8deg)}}
@keyframes iconPulse{0%,100%{transform:scale(1)}50%{transform:scale(1.15)}}
@keyframes iconSwim{0%,100%{transform:translateX(-10px)}50%{transform:translateX(10px)}}
@keyframes iconSpin{to{transform:rotate(360deg)}}
@keyframes fxUp{0%{transform:translateY(0) scale(.8);opacity:0}15%{opacity:.75}100%{transform:translateY(-110vh) scale(1.1);opacity:0}}
@keyframes fxDown{0%{transform:translateY(0) rotate(0);opacity:0}15%{opacity:.75}100%{transform:translateY(110vh) rotate(360deg);opacity:0}}
@media (prefers-reduced-motion:reduce){.login-fx,.login-icon{animation:none !important}.login-fx{display:none}}
@media print{
  body *{visibility:hidden}
  .invoice-print-area,.invoice-print-area *{visibility:visible}
  .invoice-print-area{position:absolute;left:0;top:0;width:100% !important;transform:none !important;padding:0;margin:0}
  .invoice-preview-wrap{height:auto !important;overflow:visible !important}
  .no-print{display:none !important}
}
`;

const S={
  loginBg:{minHeight:"100vh",background:"radial-gradient(ellipse at 50% 40%,#3a0808,#1a0505)",display:"flex",alignItems:"center",justifyContent:"center"},
  loginCard:{background:"rgba(28,8,8,0.95)",border:"1px solid #551111",borderRadius:20,padding:"44px 36px",display:"flex",flexDirection:"column",alignItems:"center",gap:12,minWidth:300},
  loginIcon:{fontSize:56,marginBottom:4},loginTitle:{fontSize:20,fontWeight:700,color:"#fff",letterSpacing:2},loginSub:{fontSize:11,color:"#884444",marginBottom:8},
  loginInput:{width:"100%",padding:"12px 16px",borderRadius:10,border:"1.5px solid #441111",background:"rgba(80,20,20,0.5)",color:"#fff",fontSize:15,outline:"none",textAlign:"center",letterSpacing:4},
  loginBtn:{width:"100%",padding:"13px 0",background:"linear-gradient(135deg,#a00,#e03)",color:"#fff",border:"none",borderRadius:10,fontSize:15,fontWeight:700,cursor:"pointer",marginTop:4},
  app:{minHeight:"100vh",background:"#fdf8f5"},
  header:{background:"linear-gradient(135deg,#7a0000,#c0392b)",color:"#fff",padding:"8px 12px",display:"flex",alignItems:"center",gap:8},
  hTitle:{fontWeight:700,fontSize:15,color:"#fff"},hSub:{fontSize:10,color:"rgba(255,255,255,0.6)"},
  logoutBtn:{background:"rgba(255,255,255,0.15)",border:"none",color:"rgba(255,255,255,0.7)",borderRadius:8,padding:"5px 12px",fontSize:11,cursor:"pointer"},
  tabs:{display:"flex",background:"#fff",borderBottom:"2px solid #fde8e8",overflowX:"auto"},
  tab:{padding:"10px 8px",background:"none",border:"none",fontSize:12,color:"#bbb",cursor:"pointer",fontWeight:500,whiteSpace:"nowrap",flexShrink:0},
  tabOn:{color:"#c0392b",borderBottom:"3px solid #e03030",fontWeight:700,background:"#fff8f8",padding:"10px 8px"},
  body:{padding:"12px 12px calc(140px + env(safe-area-inset-bottom, 0px))",maxWidth:860,margin:"0 auto"},
  nav:{position:"fixed",left:0,right:0,bottom:0,display:"flex",background:"#fff",borderTop:"1px solid #f0dede",paddingBottom:"env(safe-area-inset-bottom, 0px)",zIndex:800},
  navBtn:{flex:1,display:"flex",flexDirection:"column",alignItems:"center",gap:2,padding:"6px 0 8px",background:"none",border:"none",fontSize:11,cursor:"pointer"},
  fab:{position:"fixed",right:16,bottom:"calc(76px + env(safe-area-inset-bottom, 0px))",width:56,height:56,borderRadius:"50%",border:"none",background:"linear-gradient(135deg,#7a0000,#c0392b)",color:"#fff",fontSize:28,boxShadow:"0 4px 14px rgba(120,0,0,0.4)",cursor:"pointer",zIndex:801},
  chip:{padding:"0 10px",height:36,borderRadius:8,border:"1.5px solid #ddd",background:"#fff",color:"#666",fontSize:12,fontWeight:600,whiteSpace:"nowrap",cursor:"pointer"},
  chipOn:{background:"#c0392b",color:"#fff",borderColor:"#c0392b"},
  ctrlRow:{display:"flex",gap:10,alignItems:"center",marginBottom:12,flexWrap:"wrap"},
  pills:{display:"flex",gap:8,marginBottom:12,flexWrap:"wrap"},
  staffBar:{display:"flex",gap:8,marginBottom:12,flexWrap:"wrap"},
  staffCell:{flex:1,minWidth:100,background:"#fff5f5",borderRadius:10,padding:"10px 12px",border:"1px solid #fcc"},
  staffLabel:{fontSize:11,color:"#c44",marginBottom:3},staffAmt:{fontWeight:700,color:"#8b0000",fontSize:14},
  tableWrap:{background:"#fff",borderRadius:12,overflow:"auto",boxShadow:"0 2px 8px rgba(180,0,0,0.07)"},
  card:{background:"#fff",borderRadius:14,padding:16,boxShadow:"0 2px 8px rgba(180,0,0,0.07)",marginBottom:4},
  formCard:{background:"#fff",borderRadius:14,padding:"16px 16px",boxShadow:"0 2px 8px rgba(180,0,0,0.07)",marginBottom:12},
  formTitle:{fontWeight:700,fontSize:14,color:"#8b0000",marginBottom:12},
  seg:{flex:1,padding:"8px 0",background:"#f5f5f5",border:"1.5px solid #ddd",borderRadius:8,fontSize:12,cursor:"pointer",color:"#888"},
  segCash:{background:"#fef9c3",borderColor:"#f0b429",color:"#7a4f00",fontWeight:700},
  segXfer:{background:"#dbeafe",borderColor:"#3b82f6",color:"#1e3a8a",fontWeight:700},
  saveBtn:{width:"100%",padding:"12px 0",background:"linear-gradient(135deg,#7a0000,#c0392b)",color:"#fff",border:"none",borderRadius:10,fontSize:14,fontWeight:700,cursor:"pointer"},
  cancelBtn:{padding:"10px 18px",background:"#f5f5f5",border:"1.5px solid #ddd",borderRadius:10,fontSize:13,cursor:"pointer",color:"#666"},
  redBtn:{padding:"8px 16px",background:"#fff0f0",border:"1.5px solid #f9a8a8",borderRadius:8,fontSize:12,cursor:"pointer",color:"#c0392b",fontWeight:600},
  badge:{display:"inline-block",borderRadius:6,padding:"2px 8px",fontSize:11,fontWeight:700},
  bCash:{background:"#fef9c3",color:"#7a4f00",borderRadius:"50%",width:26,height:26,display:"inline-flex",alignItems:"center",justifyContent:"center",fontSize:10,fontWeight:700,border:"1.5px solid #f0b429"},bXfer:{background:"#dbeafe",color:"#1e3a8a"},
  iconBtn:{background:"none",border:"none",cursor:"pointer",fontSize:13,padding:"2px 5px",color:"#c88"},
  empty:{textAlign:"center",color:"#ccc",padding:40,fontSize:13},
  sTitle:{fontWeight:700,fontSize:14,color:"#8b0000",marginBottom:12},
  closingCard:{flex:1,minWidth:110,background:"rgba(255,255,255,0.15)",borderRadius:10,padding:"10px 12px"},
  barBg:{height:8,background:"#fee",borderRadius:8,overflow:"hidden"},
  bar:{height:"100%",borderRadius:8,background:"linear-gradient(90deg,#c0392b,#e74c3c)",transition:"width .5s"},
  toast:{position:"fixed",bottom:84,left:"50%",transform:"translateX(-50%)",background:"#7a0000",color:"#fff",borderRadius:12,padding:"12px 24px",fontSize:13,fontWeight:600,zIndex:999,animation:"toastAnim 2.5s ease forwards",whiteSpace:"normal",maxWidth:"88vw",textAlign:"center",boxShadow:"0 4px 20px rgba(180,0,0,0.4)"},
  modalBg:{position:"fixed",inset:0,background:"rgba(0,0,0,0.5)",display:"flex",alignItems:"flex-end",justifyContent:"center",zIndex:900},
  modal:{background:"#fff",borderRadius:"16px 16px 0 0",padding:"24px 20px",width:"100%",maxWidth:600,maxHeight:"90vh",overflowY:"auto"},
};

// ══════════════════════════════════════════
// 見積もりタブ
// ══════════════════════════════════════════
const PRICE_DATA = {
  house: {
    label:"🏠 ハウスクリーニング",
    items:[
      {key:"1R", label:"1R", price:13000},
      {key:"1DK", label:"1DK", price:14000},
      {key:"1LDK", label:"1LDK/2K", price:18000},
      {key:"2DK", label:"2DK", price:19000},
      {key:"2LDK", label:"2LDK/3K", price:21000},
      {key:"3DK", label:"3DK", price:22000},
      {key:"3LDK", label:"3LDK", price:27000},
      {key:"4DK", label:"4DK", price:28000},
      {key:"4LDK", label:"4LDK", price:33000},
      {key:"detached", label:"戸建（要相談）", price:null},
    ],
    options:[
      {key:"extra_room", label:"部屋追加（+1部屋）", price:6000, perUnit:true, unitLabel:"部屋"},
      {key:"detached_add", label:"分譲・戸建て追加", price:13000},
      {key:"travel", label:"出張費（1名あたり）", price:2200, perUnit:true, unitLabel:"名"},
      {key:"travel_far", label:"遠方出張費（移動時間・15分ごと）", price:550, perUnit:true, unitLabel:"15分"},
    ]
  },
  bee: {
    label:"🐝 蜂の巣駆除",
    items:[
      {key:"ashinaga", label:"アシナガバチ", price:10000},
      {key:"suzume", label:"スズメバチ全般", price:15000},
      {key:"keiro", label:"キイロスズメバチ", price:20000},
    ],
    options:[
      {key:"size_10_15", label:"巣サイズ 10-15cm", price:3000},
      {key:"size_15_20", label:"巣サイズ 15-20cm〜", price:6000},
      {key:"height", label:"高所・難所追加", price:3000},
      {key:"travel", label:"出張費（1名あたり）", price:2200, perUnit:true, unitLabel:"名"},
      {key:"travel_far", label:"遠方出張費（移動時間・15分ごと）", price:550, perUnit:true, unitLabel:"15分"},
    ]
  },
  hourly: {
    label:"⏰ 時間工賃",
    workers:true, rate:3300,
    items:[],
    options:[
      {key:"travel", label:"出張費（1名あたり）", price:2200, perUnit:true, unitLabel:"名"},
      {key:"travel_far", label:"遠方出張費（移動時間・15分ごと）", price:550, perUnit:true, unitLabel:"15分"},
      {key:"material", label:"薬剤資材費（1,650円〜）", price:1650, perUnit:true, unitLabel:"回"},
      {key:"spray", label:"薬剤散布費（3,300円〜）", price:3300, perUnit:true, unitLabel:"回"},
      {key:"disposal", label:"処分費（不用品回収・草刈り等）", price:15, perUnit:true, unitLabel:"kg", step:10, input:true},
    ]
  },
};

const makeWorker=()=>({id:Date.now()+Math.random(),name:"",hours:""});
const makeFree=()=>({id:Date.now()+Math.random(),label:"",amount:0});
function EstimateTab({jobs,saveJobs,staffList,setTab,showToast,consumptionTax=10}){
  const names = stSelectNames(staffList);
  const [category,setCategory]=useState("house");
  const [selectedItem,setSelectedItem]=useState(null);
  const [optionCounts,setOptionCounts]=useState({});
  const [memo,setMemo]=useState("");
  const [client,setClient]=useState("");
  const [staff,setStaff]=useState(names[0]||"");
  const [workDate,setWorkDate]=useState("");
  const [workers,setWorkers]=useState(()=>[makeWorker()]);
  const [freeItems,setFreeItems]=useState(()=>[makeFree()]);

  const cat = PRICE_DATA[category];
  const workerAmt=w=>Math.round((Number(w.hours)||0)*(cat.rate||0));
  const workerLabel=(w,i)=>w.name||`スタッフ${i+1}`;
  const updWorker=(id,patch)=>setWorkers(prev=>prev.map(w=>w.id===id?{...w,...patch}:w));
  const stepWorker=(id,d)=>setWorkers(prev=>prev.map(w=>w.id===id?{...w,hours:String(Math.max(0,(Number(w.hours)||0)+d))}:w));
  const addWorker=()=>setWorkers(prev=>[...prev,makeWorker()]);
  const delWorker=id=>setWorkers(prev=>prev.length>1?prev.filter(w=>w.id!==id):prev);
  const updFree=(id,patch)=>setFreeItems(prev=>prev.map(f=>f.id===id?{...f,...patch}:f));
  const addFree=()=>setFreeItems(prev=>[...prev,makeFree()]);
  const delFree=id=>setFreeItems(prev=>prev.length>1?prev.filter(f=>f.id!==id):prev);
  const freeTotal=freeItems.reduce((sum,f)=>sum+(Number(f.amount)||0),0);
  const workersTotal=cat.workers?workers.reduce((sum,w)=>sum+workerAmt(w),0):0;
  const totalHours=cat.workers?workers.reduce((sum,w)=>sum+(Number(w.hours)||0),0):0;
  const resetForm=()=>{setSelectedItem(null);setOptionCounts({});setMemo("");setWorkers([makeWorker()]);setFreeItems([makeFree()]);};
  const changeCategory=(k)=>{setCategory(k);resetForm();};

  const basePrice = selectedItem?.price||0;
  const optTotal = Object.entries(optionCounts).reduce((sum,[key,cnt])=>{
    const opt=cat.options.find(o=>o.key===key);
    if(!opt||!cnt)return sum;
    return sum+(opt.perUnit?opt.price*cnt:opt.price);
  },0);
  const grandTotal = basePrice+optTotal+workersTotal+freeTotal; // 税込
  const totalExTax = Math.round(grandTotal/(1+consumptionTax/100)); // 税抜（逆算）
  const taxPart = grandTotal-totalExTax;

  // 📋 コピー（clipboardが使えない環境でもコピーできるようにする）
  const copyText=async(text,msg)=>{
    try{await navigator.clipboard.writeText(text);}
    catch{
      const ta=document.createElement("textarea");ta.value=text;ta.style.position="fixed";ta.style.opacity="0";
      document.body.appendChild(ta);ta.select();try{document.execCommand("copy");}catch{}document.body.removeChild(ta);
    }
    showToast(msg||"📋 コピーしました");
  };
  const copyBtn={padding:"6px 10px",background:"#fff",border:"1.5px solid #86efac",borderRadius:8,fontSize:11,cursor:"pointer",color:"#166534",fontWeight:700};
  const detailLines=()=>{
    const out=[];
    if(selectedItem)out.push(`${selectedItem.label}：${yen(selectedItem.price||0)}`);
    if(cat.workers)workers.forEach((w,i)=>{if(Number(w.hours)>0)out.push(`${workerLabel(w,i)}：${Number(w.hours)}時間 ${yen(workerAmt(w))}`);});
    cat.options.forEach(o=>{
      const cnt=optionCounts[o.key]||0;
      if(!cnt)return;
      out.push(`${o.label}${o.perUnit?` ×${cnt}${o.unitLabel==="kg"?"kg":""}`:""}：${yen(o.perUnit?o.price*cnt:o.price)}`);
    });
    freeItems.forEach(f=>{if(Number(f.amount))out.push(`${f.label||"その他"}：${yen(f.amount)}`);});
    return out;
  };
  const fullText=()=>[`【見積】${cat.label.replace(/^\S+\s*/,"")}`,...detailLines(),`合計（税込）：${yen(grandTotal)}`,`税抜：${yen(totalExTax)}／消費税（${consumptionTax}%）：${yen(taxPart)}`].join("\n");

  const setOptCount=(key,delta)=>{
    setOptionCounts(prev=>{
      const cur=prev[key]||0;
      const next=Math.max(0,cur+delta);
      return {...prev,[key]:next};
    });
  };
  const toggleOption=(key)=>{
    setOptionCounts(prev=>{
      if(prev[key])return {...prev,[key]:0};
      return {...prev,[key]:1};
    });
  };

  const saveAsJob=async()=>{
    if(!client){showToast("⚠ 依頼者を入力してください");return;}
    const lines=[`【見積】${cat.label}`];
    if(selectedItem)lines.push(`  ${selectedItem.label}：${yen(selectedItem.price||0)}`);
    if(cat.workers)workers.forEach((w,i)=>{if(Number(w.hours)>0)lines.push(`  ${workerLabel(w,i)}：${Number(w.hours)}時間 ${yen(workerAmt(w))}`);});
    cat.options.forEach(o=>{
      const cnt=optionCounts[o.key]||0;
      if(!cnt)return;
      lines.push(`  ${o.label}${o.perUnit?` ×${cnt}${o.unitLabel==="kg"?"kg":""}`:""}：${yen(o.perUnit?o.price*cnt:o.price)}`);
    });
    freeItems.forEach(f=>{if(Number(f.amount))lines.push(`  ${f.label||"その他"}：${yen(f.amount)}`);});
    lines.push(`  合計（税込）：${yen(grandTotal)}／税抜：${yen(totalExTax)}`);
    if(memo)lines.push(`  メモ：${memo}`);
    const nj={
      id:Date.now(),client,content:lines[0],
      status:"見積済",workDate,staff,address:"",phone:"",payment:"振込",
      amount:grandTotal,memo:lines.slice(1).join("\n"),
      createdAt:Date.now(),isNew:true
    };
    await saveJobs([nj,...(jobs||[])]);
    showToast("✅ 案件タブに見積を追加しました");
    setTab("jobs");
  };

  return <div style={{animation:"fadeUp .3s ease"}}>
    <div style={{display:"flex",gap:6,marginBottom:14,flexWrap:"wrap"}}>
      {Object.entries(PRICE_DATA).map(([k,v])=>(
        <button key={k} onClick={()=>changeCategory(k)} style={{
          padding:"7px 14px",borderRadius:20,border:"1.5px solid",fontSize:12,cursor:"pointer",fontWeight:600,
          background:category===k?"#c0392b":"#fff",color:category===k?"#fff":"#888",borderColor:category===k?"#c0392b":"#ddd"
        }}>{v.label}</button>
      ))}
    </div>

    {cat.items.length>0&&<div style={{...S.card,marginBottom:12}}>
      <div style={S.sTitle}>基本料金を選択</div>
      <div style={{display:"flex",flexDirection:"column",gap:6}}>
        {cat.items.map(item=>(
          <div key={item.key} onClick={()=>setSelectedItem(selectedItem?.key===item.key?null:item)}
            style={{padding:"10px 14px",borderRadius:10,border:`1.5px solid ${selectedItem?.key===item.key?"#c0392b":"#e0d0d0"}`,
              background:selectedItem?.key===item.key?"#fff5f5":"#fff",cursor:"pointer",
              display:"flex",justifyContent:"space-between",alignItems:"center"}}>
            <span style={{fontWeight:600,fontSize:13}}>{item.label}</span>
            <span style={{color:item.price?"#2d6a4f":"#aaa",fontWeight:700,fontSize:13}}>
              {item.price?yen(item.price):"要相談"}
            </span>
          </div>
        ))}
      </div>
    </div>}

    {cat.workers&&<div style={{...S.card,marginBottom:12}}>
      <div style={S.sTitle}>作業スタッフ（1人ずつの時間）</div>
      <p style={{fontSize:11,color:"#aaa",marginTop:-6,marginBottom:6}}>1時間 {yen(cat.rate)}／人。人によって作業時間が違うときは、それぞれ入力してください。</p>
      {workers.map((w,i)=><div key={w.id} style={{padding:"10px 0",borderBottom:"1px solid #f5eeee"}}>
        <div style={{display:"flex",gap:8,alignItems:"center",marginBottom:8}}>
          <input type="text" value={w.name} onChange={e=>updWorker(w.id,{name:e.target.value})} placeholder={`スタッフ${i+1}`} style={{flex:1}}/>
          {workers.length>1&&<button onClick={()=>delWorker(w.id)} style={{...S.iconBtn,color:"#ccc",fontSize:16}}>✕</button>}
        </div>
        <div style={{display:"flex",alignItems:"center",justifyContent:"space-between",gap:8}}>
          <div style={{display:"flex",alignItems:"center",gap:8}}>
            <button onClick={()=>stepWorker(w.id,-0.5)} style={{...S.cancelBtn,padding:"4px 10px",fontSize:14}}>－</button>
            <input type="text" inputMode="decimal" value={w.hours} placeholder="0" onChange={e=>{if(/^\d*\.?\d*$/.test(e.target.value))updWorker(w.id,{hours:e.target.value});}} onFocus={e=>e.target.select()} style={{width:64,textAlign:"center",padding:"4px 2px",fontWeight:700}}/>
            <span style={{fontSize:12,color:"#888"}}>時間</span>
            <button onClick={()=>stepWorker(w.id,0.5)} style={{...S.cancelBtn,padding:"4px 10px",fontSize:14}}>＋</button>
          </div>
          <div style={{fontWeight:700,color:"#2d6a4f",fontSize:14,whiteSpace:"nowrap"}}>{yen(workerAmt(w))}</div>
        </div>
      </div>)}
      <button style={{...S.cancelBtn,marginTop:10}} onClick={addWorker}>＋ スタッフを追加</button>
      <div style={{display:"flex",justifyContent:"space-between",marginTop:10,fontSize:12,color:"#666"}}>
        <span>合計 {totalHours}時間・{workers.filter(w=>Number(w.hours)>0).length}名</span>
        <b style={{color:"#166534"}}>{yen(workersTotal)}</b>
      </div>
    </div>}

    {cat.options.length>0&&<div style={{...S.card,marginBottom:12}}>
      <div style={S.sTitle}>オプション</div>
      <div style={{display:"flex",flexDirection:"column",gap:8}}>
        {cat.options.map(opt=>{
          const cnt=optionCounts[opt.key]||0;
          return <div key={opt.key} style={{display:"flex",justifyContent:"space-between",alignItems:"center",padding:"8px 0",borderBottom:"1px solid #f5eeee"}}>
            <div>
              <div style={{fontSize:13,fontWeight:500}}>{opt.label}</div>
              <div style={{fontSize:11,color:"#aaa"}}>{yen(opt.price)}{opt.perUnit?"/"+opt.unitLabel:""}</div>
            </div>
            {opt.perUnit
              ?<div style={{display:"flex",alignItems:"center",gap:8}}>
                <button onClick={()=>setOptCount(opt.key,-(opt.step||1))} style={{...S.cancelBtn,padding:"4px 10px",fontSize:14}}>－</button>
                {opt.input
                  ?<input type="text" inputMode="numeric" value={cnt?String(cnt):""} placeholder="0" onChange={e=>{if(/^\d*$/.test(e.target.value))setOptionCounts(prev=>({...prev,[opt.key]:Number(e.target.value)||0}));}} onFocus={e=>e.target.select()} style={{width:72,textAlign:"center",padding:"4px 2px",fontWeight:700}}/>
                  :<span style={{minWidth:24,textAlign:"center",fontWeight:700}}>{cnt}</span>}
                <button onClick={()=>setOptCount(opt.key,(opt.step||1))} style={{...S.cancelBtn,padding:"4px 10px",fontSize:14}}>＋</button>
              </div>
              :<div onClick={()=>toggleOption(opt.key)} style={{width:42,height:24,borderRadius:12,cursor:"pointer",position:"relative",background:cnt?"#c0392b":"#ccc",transition:"background .2s",flexShrink:0}}>
                <div style={{position:"absolute",top:3,left:cnt?20:3,width:18,height:18,borderRadius:"50%",background:"#fff",transition:"left .2s"}}/>
              </div>
            }
          </div>;
        })}
      </div>
    </div>}

    <div style={{...S.card,marginBottom:12}}>
      <div style={S.sTitle}>自由入力（その他の項目）</div>
      <p style={{fontSize:11,color:"#aaa",marginTop:-6,marginBottom:8}}>項目名と金額（税込）を自由に入れられます。値引きは「＋」を押して「−」に切り替えてください。</p>
      {freeItems.map(f=><div key={f.id} style={{display:"flex",gap:6,alignItems:"center",marginBottom:8}}>
        <input type="text" value={f.label} onChange={e=>updFree(f.id,{label:e.target.value})} placeholder="項目名（例：特殊清掃）" style={{flex:1,minWidth:0}}/>
        <button onClick={()=>updFree(f.id,{amount:-(Number(f.amount)||0)})} style={{...S.cancelBtn,padding:"6px 10px",fontSize:14,color:Number(f.amount)<0?"#c0392b":"#2d6a4f",fontWeight:700}}>{Number(f.amount)<0?"−":"＋"}</button>
        <NumInput value={Math.abs(Number(f.amount)||0)} onCommit={v=>updFree(f.id,{amount:Number(f.amount)<0?-v:v})} min={0} style={{width:90,textAlign:"center"}}/>
        {freeItems.length>1&&<button onClick={()=>delFree(f.id)} style={{...S.iconBtn,color:"#ccc",fontSize:16}}>✕</button>}
      </div>)}
      <button style={S.cancelBtn} onClick={addFree}>＋ 項目を追加</button>
    </div>

    <div style={{...S.card,marginBottom:12,background:"linear-gradient(135deg,#f0fdf4,#dcfce7)"}}>
      <div style={{display:"flex",justifyContent:"space-between",alignItems:"center"}}>
        <span style={{fontWeight:700,fontSize:15,color:"#166534"}}>見積合計（税込）</span>
        <span style={{fontWeight:700,fontSize:24,color:"#166534"}}>{yen(grandTotal)}</span>
      </div>
      <div style={{display:"flex",justifyContent:"space-between",marginTop:6,fontSize:12,color:"#166534"}}><span>税抜金額</span><b>{yen(totalExTax)}</b></div>
      <div style={{display:"flex",justifyContent:"space-between",marginTop:2,fontSize:12,color:"#166534"}}><span>消費税（{consumptionTax}%）</span><b>{yen(taxPart)}</b></div>
      <div style={{display:"flex",gap:6,marginTop:10,flexWrap:"wrap"}}>
        <button onClick={()=>copyText(`${grandTotal.toLocaleString()}円`,"📋 税込金額をコピーしました")} style={copyBtn}>📋 税込をコピー</button>
        <button onClick={()=>copyText(`${totalExTax.toLocaleString()}円`,"📋 税抜金額をコピーしました")} style={copyBtn}>📋 税抜をコピー</button>
        <button onClick={()=>copyText(fullText(),"📋 内訳つきでコピーしました")} style={copyBtn}>📋 内訳つきコピー</button>
      </div>
      {grandTotal>0&&<div style={{marginTop:8,fontSize:11,color:"#4ade80"}}>
        {selectedItem&&<div>{selectedItem.label}：{yen(selectedItem.price||0)}</div>}
        {cat.workers&&workers.map((w,i)=>Number(w.hours)>0&&<div key={w.id}>{workerLabel(w,i)}：{Number(w.hours)}時間 {yen(workerAmt(w))}</div>)}
        {freeItems.filter(f=>Number(f.amount)).map(f=><div key={f.id}>{f.label||"その他"}：{yen(f.amount)}</div>)}
        {cat.options.filter(o=>optionCounts[o.key]>0).map(o=>(
          <div key={o.key}>{o.label}{o.perUnit?` ×${optionCounts[o.key]}${o.unitLabel==="kg"?"kg":""}`:""}：{yen(o.perUnit?o.price*(optionCounts[o.key]||0):o.price)}</div>
        ))}
      </div>}
    </div>

    <div style={{...S.card,marginBottom:12}}>
      <div style={S.sTitle}>案件として保存</div>
      <FR label="依頼者"><input type="text" value={client} onChange={e=>setClient(e.target.value)} placeholder="鳥井さん"/></FR>
      <div style={{display:"flex",gap:16}}>
        <div style={{flex:1,minWidth:0}}><FR label="作業日"><input type="date" value={workDate} onChange={e=>setWorkDate(e.target.value)} style={{width:"100%",boxSizing:"border-box"}}/></FR></div>
        <div style={{flex:1,minWidth:0}}><FR label="担当"><select value={staff} onChange={e=>setStaff(e.target.value)} style={{width:"100%",boxSizing:"border-box"}}>{names.map(n=><option key={n}>{n}</option>)}</select></FR></div>
      </div>
      <FR label="メモ"><textarea value={memo} onChange={e=>setMemo(e.target.value)} rows={2} style={{width:"100%",border:"1.5px solid #e0d0d0",borderRadius:8,padding:"7px 10px",fontSize:13,resize:"vertical",outline:"none"}} placeholder="備考・注意事項など"/></FR>
      <button style={S.saveBtn} onClick={saveAsJob}>📋 案件タブに見積を追加</button>
    </div>
  </div>;
}
