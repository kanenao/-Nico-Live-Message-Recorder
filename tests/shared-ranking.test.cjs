"use strict";
const {test}=require("node:test"),assert=require("node:assert/strict");
const {createSharedRankingService,parseSharedSnapshot,HOME_URL,CLOUD_URL}=require("../electron/shared-ranking.cjs");
const {createRankingImageProxy}=require("../electron/ranking-image-proxy.cjs");
const now=Date.parse("2026-11-29T00:00:00Z"),stamp=at=>new Date(at).toISOString();
const id="lv123456",other="lv123457";
const row={id,title:"番組",name:"配信者",providerKind:"user",userId:"123456",overallScore:78.5,overallUsed:4,overallTotal:5,visitors:100,comments:0,active10m:0,advertising:0,gift:9,previousRank:2,thumbnail:"https://live.simg.jp/live/sample.jpg"};
const home=(at=now,entries=[row])=>({status:"ok",frames:{nico:{status:"ok",home:true,stale:false,snapshotAt:stamp(at),fetchedAt:stamp(at),entries}}});
const cloud=(at=now)=>({status:"ok",directNico:true,fromSnapshot:true,stale:false,fetchedAt:stamp(at),entries:[row]});
const json=v=>Response.json(v);
const fallback=()=>({stale:false,rows:[{liveId:other}],dataAt:stamp(now),checkedAt:stamp(now)});
test("home adapter keeps server order, score, zero and missing metrics distinct",()=>{
 const p=home(now,[row,{...row,id:other,providerKind:"channel",channelId:"ch1234",userId:"123456",overallScore:99,active10m:null,thumbnailFallback:true,thumbnail:"https://evil.example/x"}]);
 const s=parseSharedSnapshot(p,"home",now);
 assert.equal(s.rows.length,2);assert.equal(s.rows[0].rank,1);assert.equal(s.rows[0].compositeScore,78.5);
 assert.equal(s.rows[0].scoreCoverage,80);assert.equal(s.rows[0].publicActive10m,0);assert.equal(s.rows[0].adPoints,0);assert.equal(s.rows[0].giftPoints,9);
 assert.equal(s.rows[1].rank,2);assert.equal(s.rows[1].channelOwner,"1234");assert.equal(s.rows[1].broadcasterId,"");
 assert.equal(s.rows[1].publicActive10m,null);assert.equal(s.rows[1].thumbnailUrl,"");
 assert.equal(s.rows[0].rankChange,1);
});
test("stale, invalid, future, wrong provider snapshots cannot be treated as fresh",()=>{
 assert.equal(parseSharedSnapshot(home(now-181000),"home",now),null);
 assert.equal(parseSharedSnapshot(home(now+1000),"home",now),null);
 assert.equal(parseSharedSnapshot(home(now,[{...row,id:"https://evil.example/"}]),"home",now),null);
 assert.equal(parseSharedSnapshot({...cloud(),directNico:false},"cloud",now),null);
});
test("concurrent refresh and 10-second UI polling share one fixed public request per minute",async()=>{
 let at=now,calls=0;
 const get=createSharedRankingService({now:()=>at,jitter:()=>0,local:()=>{throw Error("unexpected local");},fetchImpl:async(url,opts)=>{
  assert.equal(url,HOME_URL);assert.equal(opts.credentials,"omit");assert.equal(opts.redirect,"error");assert.deepEqual(Object.keys(opts.headers),["accept"]);calls++;return json(home(at));
 }});
 const [a,b]=await Promise.all([get(),get()]);assert.deepEqual(a,b);assert.equal(calls,1);
 at+=10000;await get();assert.equal(calls,1);
 at+=50000;await get();assert.equal(calls,2);
});
test("home failure switches to Cloudflare shared snapshot with independent fallback score",async()=>{
 const calls=[];
 const get=createSharedRankingService({now:()=>now,jitter:()=>0,local:fallback,fetchImpl:async url=>{calls.push(url);return url===HOME_URL?json({status:"unavailable"}):json(cloud());}});
 const s=await get();assert.deepEqual(calls,[HOME_URL,CLOUD_URL]);assert.equal(s.sharedRankingMode,"cloud");
 assert.equal(s.rows[0].scoreMethod,"shared-cloud-local");assert.equal(s.rows[0].publicActive10m,0);
});
test("rate limit stops second Worker request, falls back locally and backs off",async()=>{
 let at=now,calls=0,locals=0;
 const get=createSharedRankingService({now:()=>at,jitter:()=>0,local:()=>{locals++;return fallback();},fetchImpl:async url=>{assert.equal(url,HOME_URL);calls++;return new Response(null,{status:429});}});
 const s=await get();assert.equal(s.sharedRankingMode,"local");assert.equal(s.sharedLimited,true);
 at+=60000;await get();assert.equal(calls,1);assert.equal(locals,1);
 at+=240000;await get();assert.equal(calls,2);
});
test("short shared outage retains last known timestamp marked stale instead of fan-out",async()=>{
 let at=now,fail=false;
 const get=createSharedRankingService({now:()=>at,jitter:()=>0,local:()=>{throw Error("unexpected fallback");},fetchImpl:async()=>fail?new Response(null,{status:503}):json(home(at))});
 const good=await get();fail=true;at+=60000;
 const stale=await get();assert.equal(stale.stale,true);assert.equal(stale.dataAt,good.dataAt);assert.equal(stale.sharedRankingMode,"home");
});
const jpeg=()=>new Response(new Uint8Array([255,216,255,217]),{headers:{"Content-Type":"image/jpeg"}});
test("shared thumbnail requests are bounded and use fixed cached public endpoint only",async()=>{
 const calls=[],rows=Array.from({length:13},(_,i)=>({liveId:"lv"+(123456+i),sharedRankingMode:"home"}));
 const proxy=createRankingImageProxy({websiteFallback:true,now:()=>now,fetchImpl:async(url,opts)=>{
  calls.push(url);assert.equal(opts.credentials,"omit");assert.equal(opts.cache,undefined);return jpeg();
 }});
 proxy.update(rows);
 for(const r of rows)await proxy.get(r.liveId,"");
 assert.equal(calls.length,12);
 assert.equal(calls[0],"https://kanachin-app-collection.kanenao0224.workers.dev/api/home-ranking-thumbnail?service=nico&id="+id);
 assert.match(await proxy.get(id,"preview"),/^data:image\/jpeg;base64,/);assert.equal(calls.length,12);
 assert.equal(await proxy.get("lv999999",""),null);
});
test("shared image 429 pauses Worker thumbnails; direct official URLs remain usable",async()=>{
 const calls=[],url="https://live.simg.jp/live/sample.jpg";
 const proxy=createRankingImageProxy({websiteFallback:true,now:()=>now,fetchImpl:async value=>{calls.push(value);return value===url?jpeg():new Response(null,{status:429});}});
 proxy.update([{liveId:id,sharedRankingMode:"home"},{liveId:other,sharedRankingMode:"home",thumbnailUrl:url},{liveId:"lv123458",sharedRankingMode:"home"}]);
 assert.equal(await proxy.get(id,""),null);
 assert.match(await proxy.get(other,""),/^data:image\/jpeg;base64,/);
 assert.equal(await proxy.get("lv123458",""),null);assert.equal(calls.length,2);
});
