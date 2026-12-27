"use strict";
const {rankingImageUrl,isRankingBrandImage,buildRanking}=require("./live-ranking.cjs");
const ORIGIN="https://kanachin-app-collection.kanenao0224.workers.dev";
const HOME_URL=ORIGIN+"/api/home-ranking-data";
const CLOUD_URL=ORIGIN+"/api/nico-snapshot";
const MAX_BYTES=2*1024*1024,MIN_POLL=60000,MAX_AGE=180000;
const count=v=>Number.isSafeInteger(v)&&v>=0?v:null;
const signed=v=>Number.isSafeInteger(v)?v:null;
const text=(v,n=240)=>typeof v==="string"?v.replace(/[\u0000-\u001f\u007f]/g," ").trim().slice(0,n):"";
const owner=v=>/^[1-9]\d{0,14}$/.test(String(v??""))?String(v):"";
const timestamp=v=>typeof v==="string"&&Number.isFinite(Date.parse(v))?Date.parse(v):NaN;
function rowOf(r,mode,now,index){
  if(!r||!/^lv\d{5,15}$/.test(r.id||"")||!text(r.title))return null;
  const kind=String(r.providerKind||"").toLowerCase();
  const broadcasterId=kind==="user"?owner(r.userId):"";
  const channelOwner=kind==="channel"?owner(String(r.channelId??"").replace(/^ch/i,"")):"";
  const thumbnailCandidates=[...new Set([...(Array.isArray(r.programThumbnails)?r.programThumbnails.slice(0,8):[]),...(r.thumbnailFallback===true?[]:[r.thumbnail]),...(Array.isArray(r.thumbnailCandidates)?r.thumbnailCandidates.slice(0,8):[])].map(rankingImageUrl).filter(u=>u&&!isRankingBrandImage(u)))].slice(0,8);
  const rank=index+1,prev=Number.isInteger(r.previousRank)&&r.previousRank>=1&&r.previousRank<=100?r.previousRank:null;
  const history=(Array.isArray(r.recentRankHistory)?r.recentRankHistory.slice(-61):[]).filter(p=>Number.isFinite(p?.at)&&p.at<=now&&p.at>=now-600000&&Number.isInteger(p.rank)&&p.rank>=1&&p.rank<=100&&p.break!==true).map(p=>({at:p.at,rank:p.rank}));
  const score=typeof r.overallScore==="number"&&Number.isFinite(r.overallScore)&&r.overallScore>=0&&r.overallScore<=100?r.overallScore:null;
  const used=count(r.overallUsed),total=count(r.overallTotal);
  return {liveId:r.id,title:text(r.title),name:text(r.name,100),broadcasterId,channelOwner,startedAt:Number.isFinite(timestamp(r.startedAt))?new Date(timestamp(r.startedAt)).toISOString():"",
    thumbnailUrl:thumbnailCandidates[0]||"",thumbnailCandidates,iconUrl:"",sharedRankingMode:mode,
    visitors:count(r.visitors),comments:count(r.comments),adPoints:count(r.advertising),giftPoints:count(r.gift),publicActive10m:count(r.active10m),
    rank,previousRank:prev,rankChange:prev===null?null:prev-rank,rankNew:false,rankHistory:history,
    points:count(r.momentum),pointDelta:signed(r.momentumDelta),visitorDelta:signed(r.visitorDelta),commentDelta:signed(r.commentDelta),
    compositeScore:score,scoreCoverage:used!==null&&total>0?Math.min(100,Math.round(used/total*100)):null,scoreMethod:"shared-"+mode,scorePolicy:"shared-"+mode,scoreProvisional:r.scoreProvisional===true};
}
function parseSharedSnapshot(payload,mode,now=Date.now()){
  const frame=mode==="home"?payload?.frames?.nico:payload;
  if(payload?.status!=="ok"||frame?.status!=="ok"||frame.stale!==false||!Array.isArray(frame.entries))return null;
  if(mode==="home"&&(frame.home!==true||!Number.isFinite(timestamp(frame.snapshotAt))||now-timestamp(frame.snapshotAt)<0||now-timestamp(frame.snapshotAt)>90000))return null;
  if(mode==="cloud"&&(frame.directNico!==true||frame.fromSnapshot!==true))return null;
  const at=timestamp(frame.fetchedAt);
  if(!Number.isFinite(at)||now<at||now-at>MAX_AGE)return null;
  const seen=new Set(),rows=[];
  for(const entry of frame.entries.slice(0,100)){
    if(seen.has(entry?.id))continue;
    const row=rowOf(entry,mode,now,rows.length);
    if(row){seen.add(row.liveId);rows.push(row);}
  }
  if(!rows.length)return null;
  // The home server supplies the authoritative order and score (0–100).
  // Cloudflare's normal snapshot may contain candidates, not a score.
  let normalized=rows;
  if(mode==="cloud"){
    const ranked=buildRanking([{id:"shared-cloud",ok:true,rows}],[],at);
    normalized=ranked.map(r=>({...r,sharedRankingMode:"cloud",scoreMethod:"shared-cloud-local",scorePolicy:"shared-cloud-local"}));
  }
  return {rows:normalized,sharedRankingMode:mode,checkedAt:new Date(now).toISOString(),dataAt:new Date(at).toISOString(),stale:false,
    partial:frame.fallback===true||rows.length<100,sources:[{id:"shared-"+mode,name:mode==="home"?"自宅サーバー（Cloudflare経由）":"Cloudflare共有通常",ok:true,count:rows.length}]};
}
async function readShared(url,fetchImpl){
  const response=await fetchImpl(url,{method:"GET",redirect:"error",credentials:"omit",headers:{accept:"application/json"},signal:AbortSignal.timeout(8000)});
  if(response.status===429||response.status===503){await response.body?.cancel();return {limited:true};}
  if(!response.ok||!/^application\/json(?:;|$)/i.test(response.headers.get("content-type")||"")||Number(response.headers.get("content-length")||0)>MAX_BYTES){await response.body?.cancel();return {};}
  if(!response.body?.getReader)return {};
  const reader=response.body.getReader(),chunks=[];let size=0;
  try{while(true){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>MAX_BYTES){await reader.cancel();return {};}chunks.push(Buffer.from(value));}}finally{reader.releaseLock();}
  try{return {payload:JSON.parse(Buffer.concat(chunks).toString("utf8"))};}catch{return {};}
}
function createSharedRankingService({local,fetchImpl=globalThis.fetch,now=Date.now,jitter=()=>Math.floor(Math.random()*15000)}={}){
  if(typeof local!=="function")throw Error("local fallback required");
  let snapshot=null,lastGood=null,pending=null,nextAt=0,failures=0,lastAt=0;
  return async function get(){
    const at=now();
    if(pending)return pending;
    if(snapshot&&at>=lastAt&&at<nextAt)return snapshot;
    lastAt=at;
    pending=(async()=>{
      let limited=false;
      for(const [url,mode] of [[HOME_URL,"home"],[CLOUD_URL,"cloud"]]){
        try{
          const result=await readShared(url,fetchImpl);
          if(result.limited){limited=true;break;}
          const next=parseSharedSnapshot(result.payload,mode,now());
          if(next){failures=0;nextAt=now()+MIN_POLL+Math.max(0,Math.min(15000,Number(jitter())||0));lastGood=snapshot=next;return next;}
        }catch{}
      }
      failures=Math.min(4,failures+1);
      nextAt=now()+Math.max(limited?300000:MIN_POLL,MIN_POLL*2**(failures-1))+Math.max(0,Math.min(15000,Number(jitter())||0));
      // Do not fan out to local sources during a short shared-service outage.
      if(lastGood&&["home","cloud"].includes(lastGood.sharedRankingMode)&&now()-Date.parse(lastGood.dataAt)<=MAX_AGE){
        snapshot={...lastGood,checkedAt:new Date(now()).toISOString(),stale:true,sharedUnavailable:true,sharedLimited:limited};return snapshot;
      }
      try{
        const fallback=await local();
        if(!fallback?.stale&&fallback?.rows?.length){
          lastGood=snapshot={...fallback,sharedRankingMode:"local",sharedUnavailable:true,sharedLimited:limited};return snapshot;
        }
      }catch{}
      snapshot=lastGood?{...lastGood,checkedAt:new Date(now()).toISOString(),stale:true,sharedUnavailable:true,sharedLimited:limited}:{rows:[],sources:[],dataAt:"",checkedAt:new Date(now()).toISOString(),stale:true,partial:false,sharedRankingMode:"local",sharedUnavailable:true,sharedLimited:limited};
      return snapshot;
    })().finally(()=>{pending=null;});
    return pending;
  };
}
module.exports={createSharedRankingService,parseSharedSnapshot,HOME_URL,CLOUD_URL,MIN_POLL};
