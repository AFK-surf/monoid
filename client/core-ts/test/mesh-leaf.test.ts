import assert from "node:assert/strict";
import { test } from "node:test";
import { Deferred, Effect, Fiber, Queue } from "effect";
import { CoreError } from "../src/error.ts";
import { ATTACH_TIMEOUT_MS, LeafLinks } from "../src/station/mesh-leaf.ts";
import type { IrohEndpoint, IrohLeafAttachment, IrohMeshDescriptor, IrohMeshScope } from "../src/iroh.ts";
import type { Link, Reply } from "../src/mesh.ts";
import { formatPrepareTrace, type PrepareTrace } from "../src/record.ts";
import { Runner } from "../src/runtime.ts";
import { run } from "./run.ts";
import { SimTime } from "./sim-iroh.ts";

const scope="13".repeat(32), ingress="14".repeat(32), target="15".repeat(32);
const bytes=(n:number)=>Array(32).fill(n);
const binding=(n:number,transit:boolean)=>({scope:bytes(19),policy:bytes(0),endpoint:bytes(n),neighbor:bytes(n+1),generation:1,transit,signature:Array(64).fill(0)});
const issuer={binding:binding(20,true),address:{id:ingress,addrs:[]}};
const destination={binding:binding(21,true),address:{id:target,addrs:[]}};
const refusing={binding:binding(25,true),address:{id:"19".repeat(32),addrs:[]}};
const leaf={binding:binding(22,false),address:{id:"16".repeat(32),addrs:[]}} satisfies IrohMeshDescriptor;

async function lifecycle() {
  const events=await run(Queue.unbounded<Uint8Array|null>()),reading=await run(Queue.unbounded<void>());
  const configured:IrohMeshScope[]=[],removed:string[]=[],attached:IrohLeafAttachment[]=[];
  let closed:string|null=null;
  const endpoint={
    meshConfigure:(config:IrohMeshScope)=>Effect.sync(()=>{configured.push(config);return leaf;}),
    meshRemove:(scope:string)=>Effect.sync(()=>{removed.push(scope);}),
    meshUseLeaf:({attachment}:{attachment:IrohLeafAttachment})=>Effect.sync(()=>{attached.push(attachment);}),
    meshDetachLeaf:()=>Effect.void,
  } as unknown as IrohEndpoint;
  const link={answer:{meshLeaf:true},closed:()=>closed,conn:{remoteId:()=>ingress},request:(head:{method:string})=>Effect.gen(function*(){
    if(head.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading,undefined);return Queue.take(events);})},cancel:()=>{}} as unknown as Reply;
    const attachment={scope:bytes(19),policy:bytes(0),issuer:issuer.binding,leaf:leaf.binding,target:bytes(21),id:bytes(attached.length+1),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
    const response=yield* Queue.unbounded<Uint8Array|null>();
    Queue.offerUnsafe(response,new TextEncoder().encode(JSON.stringify({attachment})));Queue.offerUnsafe(response,null);
    return {status:200,body:{take:Queue.take(response)},cancel:()=>{}} as unknown as Reply;
  })} as unknown as Link;
  const manager=new LeafLinks();
  const following=Effect.runFork(manager.linked(`workspace/${ingress}`,link,endpoint));
  await run(Queue.take(reading));
  return {configured,removed,attached,
    update:async(config:IrohMeshScope)=>{Queue.offerUnsafe(events,new TextEncoder().encode(JSON.stringify(config)+"\n"));await run(Queue.take(reading));},
    prepare:()=>run(manager.prepare(`workspace/${target}`,endpoint)),
    close:async()=>{closed="closed";Queue.offerUnsafe(events,null);await run(Fiber.await(following));},
    interrupt:()=>run(Fiber.interrupt(following)),
  };
}

test("an unused leaf scope never binds or removes an endpoint, including updates and scope changes",async()=>{
  const f=await lifecycle();
  try {
    await f.update({scope,transit:true,relayUrls:[],peers:[issuer]});
    assert.equal(f.configured.length,0,"one connected station needs no inner endpoint");
    await f.update({scope,transit:true,relayUrls:["https://relay.invalid/"],peers:[issuer]});
    await f.update({scope:"23".repeat(32),transit:true,relayUrls:[],peers:[issuer]});
    await f.close();
    assert.deepEqual(f.configured,[]);
    assert.deepEqual(f.removed,[]);
  } finally {await f.interrupt();}
});

test("the first descriptor peer binds once and attaches; updates, scope changes and close release built scopes",async()=>{
  const f=await lifecycle();
  try {
    const config={scope,transit:true,relayUrls:[],peers:[issuer,destination]};
    await f.update(config);
    assert.equal(f.configured.length,0);
    assert.equal(await f.prepare(),scope);
    assert.equal(await f.prepare(),scope);
    assert.equal(f.configured.length,1);
    assert.equal(f.configured[0].transit,false,"a browser cannot become a transit peer");
    assert.equal(f.attached.length,1);
    await f.update({...config,relayUrls:["https://relay.invalid/"]});
    assert.equal(f.configured.length,2);
    assert.equal(f.attached.length,1,"an address update keeps the attachment");
    assert.deepEqual(f.removed,[]);
    const next="23".repeat(32);
    await f.update({...config,scope:next});
    assert.equal(f.configured.length,3);
    assert.equal(f.attached.length,2);
    assert.deepEqual(f.removed,[scope]);
    await f.close();
    assert.deepEqual(f.removed,[scope,next]);
  } finally {await f.interrupt();}
});

test("unrelated address updates preserve a live attachment; issuer generation change replaces it",async()=>{
  const events=await run(Queue.unbounded<Uint8Array|null>()), reading=await run(Queue.unbounded<void>());
  const legacy="17".repeat(32);
  let current:IrohMeshScope & {stations?:string[]}={scope,transit:false,relayUrls:[],peers:[issuer,destination,refusing],stations:[ingress,target,legacy]};
  let signed=0,detached=0,refused=0;
  const endpoint={
    meshConfigure:(config:IrohMeshScope)=>Effect.sync(()=>{current=config;return leaf;}),
    meshRemove:()=>Effect.void,
    meshUseLeaf:()=>Effect.void,
    meshDetachLeaf:()=>Effect.sync(()=>{detached++;}),
  } as unknown as IrohEndpoint;
  const link={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress},request:(head:{method:string},body?:Uint8Array)=>Effect.gen(function*(){
    if(head.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading,undefined);return Queue.take(events);})},cancel:()=>{}} as unknown as Reply;
    if((JSON.parse(new TextDecoder().decode(body)) as {target:string}).target==="19".repeat(32)){
      refused++;const none=yield* Queue.unbounded<Uint8Array|null>();Queue.offerUnsafe(none,null);
      return {status:403,body:{take:Queue.take(none)},cancel:()=>{}} as unknown as Reply;
    }
    signed++;
    const attachment={scope:bytes(19),policy:bytes(0),issuer:current.peers[0].binding,leaf:leaf.binding,target:bytes(21),id:bytes(signed),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
    const response=yield* Queue.unbounded<Uint8Array|null>();
    Queue.offerUnsafe(response,new TextEncoder().encode(JSON.stringify({attachment})));Queue.offerUnsafe(response,null);
    return {status:200,body:{take:Queue.take(response)},cancel:()=>{}} as unknown as Reply;
  })} as unknown as Link;
  const manager=new LeafLinks();
  const following=Effect.runFork(manager.linked(`workspace/${ingress}`,link,endpoint));
  const update=async(config:IrohMeshScope)=>{
    Queue.offerUnsafe(events,new TextEncoder().encode(JSON.stringify(config)+"\n"));
    await run(Queue.take(reading));
    await run(manager.prepare(`workspace/${target}`,endpoint));
  };
  try {
    await run(Queue.take(reading));
    await update(current);assert.deepEqual([signed,detached],[1,0]);
    assert.equal(await run(manager.prepare(`workspace/${legacy}`,endpoint)),undefined,"admitted old station without descriptor retains legacy dial");
    assert.deepEqual([signed,detached],[1,0],"legacy compatibility asks for no attachment");
    assert.equal(await run(manager.prepare(`workspace/${"18".repeat(32)}`,endpoint)),undefined,"a station without a descriptor here (not yet in the lock, not protected, not yet synced) is dialled as before");
    assert.deepEqual([signed,detached,refused],[1,0,0],"dialling it as before asks this station for no attachment");
    await assert.rejects(run(manager.prepare(`workspace/${"19".repeat(32)}`,endpoint)),/leaf admission refused \(403\)/,"a refused descriptor-bearing peer is never downgraded");
    assert.deepEqual([signed,detached,refused],[1,0,1]);
    await update({...current,peers:[{...issuer,address:{id:ingress,addrs:[{Ip:"127.0.0.1:99"}]}},destination]});
    assert.deepEqual([signed,detached],[1,0],"ordinary address update neither revokes nor asks for a new attachment");
    await update({...current,peers:[{...issuer,binding:{...issuer.binding,generation:2}},destination]});
    assert.deepEqual([signed,detached],[2,1],"issuer generation change withdraws the old attachment");
  }finally{await run(Fiber.interrupt(following));}
});

test("prepare trace records substages, cached hits, and exact stuck stage on lock or hanging POST",async()=>{
  const events=await run(Queue.unbounded<Uint8Array|null>()),reading=await run(Queue.unbounded<void>());
  let now=0;
  let holdPost:Deferred.Deferred<Reply>|null=null;
  let postEntered:Deferred.Deferred<void>|null=null;
  const makeTrace=():PrepareTrace=>({now:()=>now,stage:"enter",doneMs:-1});
  const endpoint={
    meshConfigure:()=>Effect.sync(()=>{now+=15;return leaf;}),
    meshRemove:()=>Effect.void,
    meshUseLeaf:()=>Effect.sync(()=>{now+=5;}),
    meshDetachLeaf:()=>Effect.void,
  } as unknown as IrohEndpoint;
  const link={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress},request:(head:{method:string})=>Effect.gen(function*(){
    if(head.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading,undefined);return Queue.take(events);})},cancel:()=>{}} as unknown as Reply;
    if(holdPost){
      if(postEntered)Deferred.doneUnsafe(postEntered,Effect.void);
      return yield* Deferred.await(holdPost);
    }
    now+=40;
    const attachment={scope:bytes(19),policy:bytes(0),issuer:issuer.binding,leaf:leaf.binding,target:bytes(21),id:bytes(1),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
    const response=yield* Queue.unbounded<Uint8Array|null>();
    Queue.offerUnsafe(response,new TextEncoder().encode(JSON.stringify({attachment})));Queue.offerUnsafe(response,null);
    return {status:200,body:{take:Effect.suspend(()=>{now+=10;return Queue.take(response);})},cancel:()=>{}} as unknown as Reply;
  })} as unknown as Link;
  const manager=new LeafLinks();
  const following=Effect.runFork(manager.linked(`workspace/${ingress}`,link,endpoint));
  try {
    await run(Queue.take(reading));
    const tNoCfg=makeTrace();
    assert.equal(await run(manager.prepare(`workspace/${target}`,endpoint,tNoCfg)),undefined);
    assert.equal(formatPrepareTrace(tNoCfg),`skip:no-config@${ingress.slice(0,8)}`);

    // First attach records configure, post-head, post-body, use, done
    const config={scope,transit:false,relayUrls:[],peers:[issuer,destination,refusing]};
    Queue.offerUnsafe(events,new TextEncoder().encode(JSON.stringify(config)+"\n"));
    await run(Queue.take(reading));

    const tSelf=makeTrace();
    assert.equal(await run(manager.prepare(`workspace/${ingress}`,endpoint,tSelf)),undefined);
    assert.equal(formatPrepareTrace(tSelf),`skip:self@${ingress.slice(0,8)}`);

    const tNoPeer=makeTrace();
    assert.equal(await run(manager.prepare(`workspace/${"18".repeat(32)}`,endpoint,tNoPeer)),undefined);
    assert.equal(formatPrepareTrace(tNoPeer),`skip:no-peer@${ingress.slice(0,8)}`);

    now=0;
    const tFirst=makeTrace();
    assert.equal(await run(manager.prepare(`workspace/${target}`,endpoint,tFirst)),scope);
    assert.equal(tFirst.stage,"done");
    assert.equal(tFirst.configureMs,15);
    assert.equal(tFirst.postHeadMs,40);
    assert.equal(tFirst.useMs,5);
    assert.equal(tFirst.ingress,ingress.slice(0,8));

    // Second attach hits cache
    now=0;
    const tCached=makeTrace();
    assert.equal(await run(manager.prepare(`workspace/${target}`,endpoint,tCached)),scope);
    assert.equal(tCached.stage,"cached");
    assert.equal(tCached.doneMs,0);

    // Trigger #follow re-attach with a hanging POST so #follow holds state.lock
    holdPost=Deferred.makeUnsafe<Reply>();
    postEntered=Deferred.makeUnsafe<void>();
    Queue.offerUnsafe(events,new TextEncoder().encode(JSON.stringify({...config,peers:[{...issuer,binding:{...issuer.binding,generation:2}},destination,refusing]})+"\n"));
    await run(Deferred.await(postEntered));

    // Concurrent prepare interrupted while waiting on state.lock reports stuck:lock + heldBy
    now=10003;
    const tLock=makeTrace();
    const lockFiber=Effect.runFork(manager.prepare(`workspace/${target}`,endpoint,tLock));
    await new Promise((r)=>setTimeout(r,10));
    await run(Fiber.interrupt(lockFiber));
    assert.equal(tLock.stage,"lock");
    assert.equal(tLock.doneMs,-1);
    assert.equal(tLock.heldBy,`follow:attach:${target.slice(0,8)}`);
    assert.equal(formatPrepareTrace(tLock),`stuck:lock(10003ms:held=follow:attach:${target.slice(0,8)})@${ingress.slice(0,8)}`);

    // Release #follow's POST cleanly with a 200 attachment so #follow finishes and releases state.lock
    const okAttachment={scope:bytes(19),policy:bytes(0),issuer:{...issuer.binding,generation:2},leaf:leaf.binding,target:bytes(21),id:bytes(2),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
    const okBody=await run(Queue.unbounded<Uint8Array|null>());
    Queue.offerUnsafe(okBody,new TextEncoder().encode(JSON.stringify({attachment:okAttachment})));
    Queue.offerUnsafe(okBody,null);
    Deferred.doneUnsafe(holdPost,Effect.succeed({status:200,body:{take:Queue.take(okBody)},cancel:()=>{}} as unknown as Reply));
    await run(Queue.take(reading));

    // Now hang prepare's own POST on an uncached peer (`refusing` target id) and interrupt it
    holdPost=Deferred.makeUnsafe<Reply>();
    postEntered=Deferred.makeUnsafe<void>();
    now=0;
    const tPost=makeTrace();
    const postFiber=Effect.runFork(manager.prepare(`workspace/${"19".repeat(32)}`,endpoint,tPost));
    await run(Deferred.await(postEntered));
    now=10004;
    await run(Fiber.interrupt(postFiber));
    assert.equal(tPost.stage,"post-head");
    assert.equal(tPost.doneMs,-1);
    assert.equal(tPost.ingress,ingress.slice(0,8));
    assert.equal(formatPrepareTrace(tPost),`stuck:post-head(10004ms:lock=0)@${ingress.slice(0,8)}`);
  } finally {await run(Fiber.interrupt(following));}
});

test("coexisting old-lane peers skip inner attachment without blocking active-lane targets or policy rollouts",async()=>{
  const events=await run(Queue.unbounded<Uint8Array|null>()),reading=await run(Queue.unbounded<void>());
  const staleTarget="1a".repeat(32);
  const oldPolicy=bytes(1),newPolicy=bytes(2);
  const withPolicy=(d:IrohMeshDescriptor,policy:number[]):IrohMeshDescriptor=>({...d,binding:{...d.binding,policy}});
  const stalePeer={binding:{...binding(26,true),policy:oldPolicy},address:{id:staleTarget,addrs:[]}};
  let activePolicy=newPolicy;
  let configured=0,signed=0,detached=0;
  const makeTrace=():PrepareTrace=>({now:()=>0,stage:"enter",doneMs:-1});
  const endpoint={
    meshConfigure:()=>Effect.sync(()=>{configured++;return withPolicy(leaf,activePolicy);}),
    meshRemove:()=>Effect.void,
    meshUseLeaf:()=>Effect.void,
    meshDetachLeaf:()=>Effect.sync(()=>{detached++;}),
  } as unknown as IrohEndpoint;
  const link={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress},request:(head:{method:string})=>Effect.gen(function*(){
    if(head.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading,undefined);return Queue.take(events);})},cancel:()=>{}} as unknown as Reply;
    signed++;
    const attachment={scope:bytes(19),policy:activePolicy,issuer:{...issuer.binding,policy:activePolicy},leaf:{...leaf.binding,policy:activePolicy},target:bytes(21),id:bytes(signed),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
    const response=yield* Queue.unbounded<Uint8Array|null>();
    Queue.offerUnsafe(response,new TextEncoder().encode(JSON.stringify({attachment})));Queue.offerUnsafe(response,null);
    return {status:200,body:{take:Queue.take(response)},cancel:()=>{}} as unknown as Reply;
  })} as unknown as Link;
  const manager=new LeafLinks();
  const following=Effect.runFork(manager.linked(`workspace/${ingress}`,link,endpoint));
  const push=async(config:IrohMeshScope)=>{
    Queue.offerUnsafe(events,new TextEncoder().encode(JSON.stringify(config)+"\n"));
    await run(Queue.take(reading));
  };
  try {
    await run(Queue.take(reading));
    await push({scope,transit:false,relayUrls:["https://new.invalid/"],peers:[withPolicy(issuer,newPolicy),withPolicy(destination,newPolicy),stalePeer]});

    // Stale-lane peer skips before configuring an inner endpoint or asking ingress for an attachment
    const tStale=makeTrace();
    assert.equal(await run(manager.prepare(`workspace/${staleTarget}`,endpoint,tStale)),undefined);
    assert.equal(formatPrepareTrace(tStale),`skip:policy-lane@${ingress.slice(0,8)}`);
    assert.deepEqual([configured,signed,detached],[0,0,0]);

    // Active-lane target configures once and attaches despite stalePeer in config.peers
    assert.equal(await run(manager.prepare(`workspace/${target}`,endpoint)),scope);
    assert.deepEqual([configured,signed,detached],[1,1,0]);

    // Policy rolls to lane 3 before issuer and destination publish lane-3 bindings:
    // detach the lane-2 attachment without posting a doomed lane-3 attach to a lane-2 issuer
    const nextPolicy=bytes(3);
    activePolicy=nextPolicy;
    await push({scope,transit:false,relayUrls:["https://next.invalid/"],peers:[withPolicy(issuer,newPolicy),withPolicy(destination,newPolicy),stalePeer]});
    assert.deepEqual([configured,signed,detached],[2,1,1]);

    const tMidRollout=makeTrace();
    assert.equal(await run(manager.prepare(`workspace/${target}`,endpoint,tMidRollout)),undefined);
    assert.equal(formatPrepareTrace(tMidRollout),`skip:policy-lane@${ingress.slice(0,8)}`);
    assert.deepEqual([configured,signed,detached],[2,1,1]);

    // Once issuer and destination publish lane-3 bindings, prepare attaches cleanly on lane 3
    await push({scope,transit:false,relayUrls:["https://next.invalid/"],peers:[withPolicy(issuer,nextPolicy),withPolicy(destination,nextPolicy),stalePeer]});
    assert.equal(await run(manager.prepare(`workspace/${target}`,endpoint)),scope);
    assert.deepEqual([configured,signed,detached],[3,2,1]);
  } finally {await run(Fiber.interrupt(following));}
});

test("stalled POST times out retryably without downgrading, yields ownership, and lets queued peers attach on replacement link",async()=>{
  const time=new SimTime();
  const runner=new Runner(time.clock);
  const started=time.now();
  const peer2="1b".repeat(32), peer3="1c".repeat(32);
  const p2={binding:binding(27,true),address:{id:peer2,addrs:[]}};
  const p3={binding:binding(28,true),address:{id:peer3,addrs:[]}};
  const config:IrohMeshScope={scope,transit:false,relayUrls:[],peers:[issuer,destination,p2,p3]};
  const events1=await runner.run(Queue.unbounded<Uint8Array|null>()), reading1=await runner.run(Queue.unbounded<void>());
  const events2=await runner.run(Queue.unbounded<Uint8Array|null>()), reading2=await runner.run(Queue.unbounded<void>());
  const postEntered=Deferred.makeUnsafe<void>();
  const holdPost=Deferred.makeUnsafe<Reply>();
  let removed=0, signedOn2=0;
  const endpoint={
    meshConfigure:()=>Effect.succeed(leaf),
    meshRemove:()=>Effect.sync(()=>{removed++;}),
    meshUseLeaf:()=>Effect.void,
    meshDetachLeaf:()=>Effect.void,
  } as unknown as IrohEndpoint;
  const link1={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress},request:(h:{method:string})=>Effect.gen(function*(){
    if(h.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading1,undefined);return Queue.take(events1);})},cancel:()=>{}} as unknown as Reply;
    Deferred.doneUnsafe(postEntered,Effect.void);
    return yield* Deferred.await(holdPost);
  })} as unknown as Link;
  const link2={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress},request:(h:{method:string},body?:Uint8Array)=>Effect.gen(function*(){
    if(h.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading2,undefined);return Queue.take(events2);})},cancel:()=>{}} as unknown as Reply;
    signedOn2++;
    const reqTarget=(JSON.parse(new TextDecoder().decode(body)) as {target:string}).target;
    const tByte=parseInt(reqTarget.slice(0,2),16);
    const attachment={scope:bytes(19),policy:bytes(0),issuer:issuer.binding,leaf:leaf.binding,target:bytes(tByte),id:bytes(signedOn2),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
    const response=yield* Queue.unbounded<Uint8Array|null>();
    Queue.offerUnsafe(response,new TextEncoder().encode(JSON.stringify({attachment})));Queue.offerUnsafe(response,null);
    return {status:200,body:{take:Queue.take(response)},cancel:()=>{}} as unknown as Reply;
  })} as unknown as Link;
  const manager=new LeafLinks();
  const f1=runner.fork(manager.linked(`workspace/${ingress}`,link1,endpoint));
  const f2=runner.fork(manager.linked(`workspace/${ingress}`,link2,endpoint));
  try {
    await runner.run(Queue.take(reading1));
    Queue.offerUnsafe(events1,new TextEncoder().encode(JSON.stringify(config)+"\n"));
    await runner.run(Queue.take(reading1));

    const t1:PrepareTrace={now:()=>time.now()-started,stage:"enter",doneMs:-1};
    const t2:PrepareTrace={now:()=>time.now()-started,stage:"enter",doneMs:-1};
    const t3:PrepareTrace={now:()=>time.now()-started,stage:"enter",doneMs:-1};
    const p1Fiber=runner.fork(manager.prepare(`workspace/${target}`,endpoint,t1));
    await runner.run(Deferred.await(postEntered));
    // Queued peers arrive 1s later so they still have budget left to attach via link2 after link1 times out.
    await time.pass(1_000);
    const p2Fiber=runner.fork(manager.prepare(`workspace/${peer2}`,endpoint,t2));
    const p3Fiber=runner.fork(manager.prepare(`workspace/${peer3}`,endpoint,t3));
    await time.pass(10);

    // Advance TestClock across p1's ATTACH_TIMEOUT_MS: p1 fails retryably (never downgrades to undefined),
    // link1 yields to waiting link2 without tearing down the shared scope runtime.
    await time.pass(ATTACH_TIMEOUT_MS - 1_000);
    await assert.rejects(()=>runner.run(Fiber.join(p1Fiber)),/leaf attach timed out/);
    assert.equal(removed,0,"handover to waiting replacement link must preserve the live scope runtime");

    // link2 takes over immediately and serves both queued prepares + retried target on the active policy lane.
    await runner.run(Queue.take(reading2));
    Queue.offerUnsafe(events2,new TextEncoder().encode(JSON.stringify(config)+"\n"));
    await runner.run(Queue.take(reading2));
    assert.equal(await runner.run(Fiber.join(p2Fiber)),scope);
    assert.equal(await runner.run(Fiber.join(p3Fiber)),scope);
    assert.equal(await runner.run(manager.prepare(`workspace/${target}`,endpoint)),scope);
    assert.equal(signedOn2,3);
  } finally {
    await runner.run(Fiber.interrupt(f1));
    await runner.run(Fiber.interrupt(f2));
  }
});

test("retiring ingress preserves scope runtime across handover; mid-POST disconnect without replacement fails retryably instead of downgrading",async()=>{
  const peer2="1d".repeat(32);
  const p2={binding:binding(29,true),address:{id:peer2,addrs:[]}};
  const config:IrohMeshScope={scope,transit:false,relayUrls:[],peers:[issuer,destination,p2]};
  const events1=await run(Queue.unbounded<Uint8Array|null>()), reading1=await run(Queue.unbounded<void>());
  const events2=await run(Queue.unbounded<Uint8Array|null>()), reading2=await run(Queue.unbounded<void>());
  const postEntered=Deferred.makeUnsafe<void>();
  const holdPost=Deferred.makeUnsafe<Reply>();
  let removed=0, signedOn1=0, signedOn2=0;
  const endpoint={
    meshConfigure:()=>Effect.succeed(leaf),
    meshRemove:()=>Effect.sync(()=>{removed++;}),
    meshUseLeaf:()=>Effect.void,
    meshDetachLeaf:()=>Effect.void,
  } as unknown as IrohEndpoint;
  // link1 stays open (closed() === null) as during Mesh.#retire's 10s RETIRE_MS window.
  const link1={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress},request:(h:{method:string},body?:Uint8Array)=>Effect.gen(function*(){
    if(h.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading1,undefined);return Queue.take(events1);})},cancel:()=>{}} as unknown as Reply;
    const reqTarget=(JSON.parse(new TextDecoder().decode(body)) as {target:string}).target;
    if(reqTarget===target){
      signedOn1++;
      const attachment={scope:bytes(19),policy:bytes(0),issuer:issuer.binding,leaf:leaf.binding,target:bytes(21),id:bytes(10),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
      const response=yield* Queue.unbounded<Uint8Array|null>();
      Queue.offerUnsafe(response,new TextEncoder().encode(JSON.stringify({attachment})));Queue.offerUnsafe(response,null);
      return {status:200,body:{take:Queue.take(response)},cancel:()=>{}} as unknown as Reply;
    }
    Deferred.doneUnsafe(postEntered,Effect.void);
    return yield* Deferred.await(holdPost);
  })} as unknown as Link;
  const link2={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress},request:(h:{method:string},body?:Uint8Array)=>Effect.gen(function*(){
    if(h.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading2,undefined);return Queue.take(events2);})},cancel:()=>{}} as unknown as Reply;
    signedOn2++;
    const reqTarget=(JSON.parse(new TextDecoder().decode(body)) as {target:string}).target;
    const tByte=parseInt(reqTarget.slice(0,2),16);
    const attachment={scope:bytes(19),policy:bytes(0),issuer:issuer.binding,leaf:leaf.binding,target:bytes(tByte),id:bytes(20+signedOn2),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
    const response=yield* Queue.unbounded<Uint8Array|null>();
    Queue.offerUnsafe(response,new TextEncoder().encode(JSON.stringify({attachment})));Queue.offerUnsafe(response,null);
    return {status:200,body:{take:Queue.take(response)},cancel:()=>{}} as unknown as Reply;
  })} as unknown as Link;

  const manager=new LeafLinks();
  const f1=Effect.runFork(manager.linked(`workspace/${ingress}`,link1,endpoint));
  const f2=Effect.runFork(manager.linked(`workspace/${ingress}`,link2,endpoint));
  try {
    await run(Queue.take(reading1));
    Queue.offerUnsafe(events1,new TextEncoder().encode(JSON.stringify(config)+"\n"));
    await run(Queue.take(reading1));

    // Attach target on link1 first, then hang peer2 mid-POST.
    assert.equal(await run(manager.prepare(`workspace/${target}`,endpoint)),scope);
    assert.equal(signedOn1,1);
    const t2:PrepareTrace={now:()=>0,stage:"enter",doneMs:-1};
    const p2f=Effect.runFork(manager.prepare(`workspace/${peer2}`,endpoint,t2));
    await run(Deferred.await(postEntered));

    // Interrupting f1 (as Mesh.#retire does before RETIRE_MS) aborts peer2's hanging POST, preserves the live scope,
    // hands over to link2 immediately, and retries peer2 on link2 without ever downgrading to undefined.
    await run(Fiber.interrupt(f1));
    assert.equal(removed,0,"same-scope handover must not call meshRemove");

    await run(Queue.take(reading2));
    Queue.offerUnsafe(events2,new TextEncoder().encode(JSON.stringify(config)+"\n"));
    await run(Queue.take(reading2));
    assert.equal(await run(Fiber.join(p2f)),scope);
    // target stayed attached across same-issuer handover; only peer2 needed signing on link2.
    assert.equal(await run(manager.prepare(`workspace/${target}`,endpoint)),scope);
    assert.equal(signedOn2,1);
  } finally {
    await run(Fiber.interrupt(f1));
    await run(Fiber.interrupt(f2));
  }
  assert.equal(removed,1,"final ingress leaving must call meshRemove");

  // Mid-POST connection drop with no replacement fails retryably instead of downgrading an active-lane peer to unscoped dial.
  const events3=await run(Queue.unbounded<Uint8Array|null>()), reading3=await run(Queue.unbounded<void>());
  let closed3:string|null=null;
  const link3={answer:{meshLeaf:true},closed:()=>closed3,conn:{remoteId:()=>ingress},request:(h:{method:string})=>Effect.gen(function*(){
    if(h.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading3,undefined);return Queue.take(events3);})},cancel:()=>{}} as unknown as Reply;
    closed3="Lost connection to this station";
    return yield* Effect.fail(new CoreError("mesh",closed3));
  })} as unknown as Link;
  const f3=Effect.runFork(manager.linked(`workspace/${ingress}`,link3,endpoint));
  try {
    await run(Queue.take(reading3));
    Queue.offerUnsafe(events3,new TextEncoder().encode(JSON.stringify(config)+"\n"));
    await run(Queue.take(reading3));
    const tDrop:PrepareTrace={now:()=>0,stage:"enter",doneMs:-1};
    await assert.rejects(()=>run(manager.prepare(`workspace/${target}`,endpoint,tDrop)),/leaf ingress unavailable/);
    assert.equal(tDrop.stage,"no-ingress");
  } finally {await run(Fiber.interrupt(f3));}
});

test("three-link handover serializes behind cleanup barrier, reconciles issuer/scope changes, and blocks late link during async meshRemove",async()=>{
  const ingress2="1e".repeat(32);
  const peer2="1f".repeat(32);
  const issuer2={binding:binding(30,true),address:{id:ingress2,addrs:[]}};
  const p2={binding:binding(31,true),address:{id:peer2,addrs:[]}};
  const scope2="33".repeat(32);
  const config1:IrohMeshScope={scope,transit:false,relayUrls:[],peers:[issuer,issuer2,destination,p2]};
  const config2:IrohMeshScope={scope:scope2,transit:false,relayUrls:[],peers:[issuer,issuer2,destination,p2]};
  const detachedIds:number[]=[];
  const ops:string[]=[];
  let holdRemove:Deferred.Deferred<void>|null=null;
  const removeEntered=Deferred.makeUnsafe<void>();

  const endpoint={
    meshConfigure:(c:IrohMeshScope)=>Effect.sync(()=>{ops.push(`configure:${c.scope.slice(0,4)}`);return {...leaf,binding:{...leaf.binding}}; }),
    meshRemove:(s:string)=>Effect.gen(function*(){
      ops.push(`remove:start:${s.slice(0,4)}`);
      if(holdRemove){Deferred.doneUnsafe(removeEntered,Effect.void);yield* Deferred.await(holdRemove);}
      ops.push(`remove:end:${s.slice(0,4)}`);
    }),
    meshUseLeaf:()=>Effect.void,
    meshDetachLeaf:(req:{scope:string;attachmentId:number[]})=>Effect.sync(()=>{detachedIds.push(req.attachmentId[0]!);ops.push(`detach:${req.attachmentId[0]}`);}),
  } as unknown as IrohEndpoint;

  let nextId=1;
  const makeLink=(name:string,stationId:string)=>{
    const events=Queue.unbounded<Uint8Array|null>();
    const reading=Queue.unbounded<void>();
    const signed:string[]=[];
    let openedEvents=0;
    const eq=Effect.runSync(events), rq=Effect.runSync(reading);
    const link={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>stationId},request:(h:{method:string},body?:Uint8Array)=>Effect.gen(function*(){
      if(h.method==="GET"){
        openedEvents++;
        ops.push(`events:${name}`);
        return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(rq,undefined);return Queue.take(eq);})},cancel:()=>{}} as unknown as Reply;
      }
      const reqTarget=(JSON.parse(new TextDecoder().decode(body)) as {target:string}).target;
      signed.push(reqTarget);
      const tByte=parseInt(reqTarget.slice(0,2),16);
      const iss=stationId===ingress?issuer.binding:issuer2.binding;
      const idByte=nextId++;
      const attachment={scope:bytes(19),policy:bytes(0),issuer:iss,leaf:leaf.binding,target:bytes(tByte),id:bytes(idByte),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
      const response=yield* Queue.unbounded<Uint8Array|null>();
      Queue.offerUnsafe(response,new TextEncoder().encode(JSON.stringify({attachment})));Queue.offerUnsafe(response,null);
      return {status:200,body:{take:Queue.take(response)},cancel:()=>{}} as unknown as Reply;
    })} as unknown as Link;
    return {link,events:eq,reading:rq,signed,opened:()=>openedEvents};
  };

  const l1=makeLink("l1",ingress);
  const l2=makeLink("l2",ingress2);
  const l3=makeLink("l3",ingress2);
  const manager=new LeafLinks();
  const f1=Effect.runFork(manager.linked(`workspace/${ingress}`,l1.link,endpoint));
  const f2=Effect.runFork(manager.linked(`workspace/${ingress2}`,l2.link,endpoint));
  const f3=Effect.runFork(manager.linked(`workspace/${ingress2}`,l3.link,endpoint));
  try {
    await run(Queue.take(l1.reading));
    Queue.offerUnsafe(l1.events,new TextEncoder().encode(JSON.stringify(config1)+"\n"));
    await run(Queue.take(l1.reading));
    // Attach both target and ingress2 via l1.
    assert.equal(await run(manager.prepare(`workspace/${target}`,endpoint)),scope);
    assert.equal(await run(manager.prepare(`workspace/${ingress2}`,endpoint)),scope);
    assert.deepEqual(l1.signed,[target,ingress2]);

    // Retire l1 while l2 and l3 are both waiting: only ONE replacement takes over, no meshRemove is called.
    await run(Fiber.interrupt(f1));
    await run(Queue.take(l2.reading));
    assert.equal(l2.opened(),1);
    assert.equal(l3.opened(),0,"3rd link must remain blocked behind 2nd link");
    assert.ok(!ops.some((o)=>o.startsWith("remove:")),`handover must not call meshRemove: ${ops.join(",")}`);

    // l2 (on station ingress2) pushes same-scope config: detaches old issuer's attachments by exact id,
    // re-attaches target via ingress2, and skips re-attaching ingress2 to itself.
    Queue.offerUnsafe(l2.events,new TextEncoder().encode(JSON.stringify(config1)+"\n"));
    await run(Queue.take(l2.reading));
    assert.deepEqual(detachedIds,[1,2]);
    assert.deepEqual(l2.signed,[target],"must re-attach target on new issuer and never self-attach ingress2");
    assert.ok(!ops.some((o)=>o.startsWith("remove:")),`same-scope issuer switch must not call meshRemove: ${ops.join(",")}`);

    // Scope change triggers meshRemove(oldScope) then meshConfigure(newScope).
    Queue.offerUnsafe(l2.events,new TextEncoder().encode(JSON.stringify(config2)+"\n"));
    await run(Queue.take(l2.reading));
    assert.ok(ops.includes(`remove:end:${scope.slice(0,4)}`),ops.join(","));
    assert.ok(ops.includes(`configure:${scope2.slice(0,4)}`),ops.join(","));

    // Retire l2 -> l3 takes over without meshRemove.
    await run(Fiber.interrupt(f2));
    await run(Queue.take(l3.reading));
    Queue.offerUnsafe(l3.events,new TextEncoder().encode(JSON.stringify(config2)+"\n"));
    await run(Queue.take(l3.reading));
    assert.equal(await run(manager.prepare(`workspace/${peer2}`,endpoint)),scope2);
  } finally {
    await run(Fiber.interrupt(f1));
    await run(Fiber.interrupt(f2));
  }

  // Final link (f3) leaves while its async meshRemove is suspended; a late 4th link (l4) arrives mid-remove
  // and MUST wait for remove:end before opening /events or configuring. Meanwhile, a prepare() for a known
  // active-lane target arriving during async meshRemove MUST NOT downgrade to undefined — it waits for l4 and attaches!
  holdRemove=Deferred.makeUnsafe<void>();
  const f3Stop=Effect.runFork(Fiber.interrupt(f3));
  await run(Deferred.await(removeEntered));
  const l4=makeLink("l4",ingress);
  const f4=Effect.runFork(manager.linked(`workspace/${ingress}`,l4.link,endpoint));
  const pDuringRemove=Effect.runFork(manager.prepare(`workspace/${target}`,endpoint));
  try {
    await run(Effect.yieldNow);
    await run(Effect.yieldNow);
    assert.equal(l4.opened(),0,"late link must wait behind in-flight meshRemove barrier");
    Deferred.doneUnsafe(holdRemove,Effect.void);
    await run(Fiber.join(f3Stop));
    await run(Queue.take(l4.reading));
    Queue.offerUnsafe(l4.events,new TextEncoder().encode(JSON.stringify(config2)+"\n"));
    await run(Queue.take(l4.reading));
    assert.equal(await run(Fiber.join(pDuringRemove)),scope2,"prepare during async meshRemove with waiting link must attach on replacement, never downgrade");
    const removeEndIdx=ops.lastIndexOf(`remove:end:${scope2.slice(0,4)}`);
    const l4EventsIdx=ops.indexOf("events:l4");
    assert.ok(removeEndIdx>=0 && l4EventsIdx>removeEndIdx,`expected l4 events after remove:end, saw ${ops.join(",")}`);
  } finally {
    Deferred.doneUnsafe(holdRemove,Effect.void);
    await run(Fiber.interrupt(pDuringRemove));
    await run(Fiber.interrupt(f4));
  }
});

test("single-ingress POST timeout keeps live scope for other targets, never downgrades retry, and hands over when replacement arrives",async()=>{
  const time=new SimTime();
  const runner=new Runner(time.clock);
  const peer2="2a".repeat(32);
  const p2={binding:binding(42,true),address:{id:peer2,addrs:[]}};
  const config:IrohMeshScope={scope,transit:false,relayUrls:[],peers:[issuer,destination,p2]};
  const events1=await runner.run(Queue.unbounded<Uint8Array|null>()), reading1=await runner.run(Queue.unbounded<void>());
  const events2=await runner.run(Queue.unbounded<Uint8Array|null>()), reading2=await runner.run(Queue.unbounded<void>());
  const post2Entered=Deferred.makeUnsafe<void>();
  const holdPost2=Deferred.makeUnsafe<Reply>();
  let removed=0, signedOn1=0, signedOn2=0;
  const endpoint={
    meshConfigure:()=>Effect.succeed(leaf),
    meshRemove:()=>Effect.sync(()=>{removed++;}),
    meshUseLeaf:()=>Effect.void,
    meshDetachLeaf:()=>Effect.void,
  } as unknown as IrohEndpoint;
  const link1={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress},request:(h:{method:string},body?:Uint8Array)=>Effect.gen(function*(){
    if(h.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading1,undefined);return Queue.take(events1);})},cancel:()=>{}} as unknown as Reply;
    const reqTarget=(JSON.parse(new TextDecoder().decode(body)) as {target:string}).target;
    if(reqTarget===target){
      signedOn1++;
      const attachment={scope:bytes(19),policy:bytes(0),issuer:issuer.binding,leaf:leaf.binding,target:bytes(21),id:bytes(1),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
      const response=yield* Queue.unbounded<Uint8Array|null>();
      Queue.offerUnsafe(response,new TextEncoder().encode(JSON.stringify({attachment})));Queue.offerUnsafe(response,null);
      return {status:200,body:{take:Queue.take(response)},cancel:()=>{}} as unknown as Reply;
    }
    Deferred.doneUnsafe(post2Entered,Effect.void);
    return yield* Deferred.await(holdPost2);
  })} as unknown as Link;
  const link2={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress},request:(h:{method:string},body?:Uint8Array)=>Effect.gen(function*(){
    if(h.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading2,undefined);return Queue.take(events2);})},cancel:()=>{}} as unknown as Reply;
    signedOn2++;
    const reqTarget=(JSON.parse(new TextDecoder().decode(body)) as {target:string}).target;
    const tByte=parseInt(reqTarget.slice(0,2),16);
    const attachment={scope:bytes(19),policy:bytes(0),issuer:issuer.binding,leaf:leaf.binding,target:bytes(tByte),id:bytes(10+signedOn2),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
    const response=yield* Queue.unbounded<Uint8Array|null>();
    Queue.offerUnsafe(response,new TextEncoder().encode(JSON.stringify({attachment})));Queue.offerUnsafe(response,null);
    return {status:200,body:{take:Queue.take(response)},cancel:()=>{}} as unknown as Reply;
  })} as unknown as Link;

  const manager=new LeafLinks();
  const f1=runner.fork(manager.linked(`workspace/${ingress}`,link1,endpoint));
  let f2:Fiber.Fiber<void,CoreError>|null=null;
  try {
    await runner.run(Queue.take(reading1));
    Queue.offerUnsafe(events1,new TextEncoder().encode(JSON.stringify(config)+"\n"));
    await runner.run(Queue.take(reading1));
    // target is live and cached on scope.
    assert.equal(await runner.run(manager.prepare(`workspace/${target}`,endpoint)),scope);
    assert.equal(signedOn1,1);

    // peer2 POST stalls on the only ingress link (waiters === 0) and times out after ATTACH_TIMEOUT_MS.
    const p2f=runner.fork(manager.prepare(`workspace/${peer2}`,endpoint));
    await runner.run(Deferred.await(post2Entered));
    await time.pass(ATTACH_TIMEOUT_MS);
    await assert.rejects(()=>runner.run(Fiber.join(p2f)),/leaf attach timed out/);

    // Must NOT tear down the live scope runtime used by target, and target remains cached!
    assert.equal(removed,0,"POST timeout with no replacement must not call meshRemove while live targets use the scope");
    assert.equal(await runner.run(manager.prepare(`workspace/${target}`,endpoint)),scope);

    // A retry of peer2 on the same endpoint must NOT downgrade to undefined; when link2 arrives later,
    // link2 immediately aborts stalled link1 and serves peer2 without calling meshRemove.
    const p2Retry=runner.fork(manager.prepare(`workspace/${peer2}`,endpoint));
    await time.pass(100);
    f2=runner.fork(manager.linked(`workspace/${ingress}`,link2,endpoint));
    await runner.run(Queue.take(reading2));
    Queue.offerUnsafe(events2,new TextEncoder().encode(JSON.stringify(config)+"\n"));
    await runner.run(Queue.take(reading2));
    assert.equal(await runner.run(Fiber.join(p2Retry)),scope);
    assert.equal(removed,0);
    assert.equal(signedOn2,1);

    // Retire f1 so link2 is the sole ingress, then verify stream retry gap (link2 /events ends while link2.closed() === null):
    // prepare for peer2 during the 2s retry sleep must wait/retry and never downgrade to undefined.
    await runner.run(Fiber.interrupt(f1));
    Queue.offerUnsafe(events2,null);
    await time.pass(50);
    assert.equal(removed,0,"transient stream retry while link is open must preserve scope runtime");
    const pRetryGap=runner.fork(manager.prepare(`workspace/${peer2}`,endpoint));
    await time.pass(2_000);
    await runner.run(Queue.take(reading2));
    Queue.offerUnsafe(events2,new TextEncoder().encode(JSON.stringify(config)+"\n"));
    await runner.run(Queue.take(reading2));
    assert.equal(await runner.run(Fiber.join(pRetryGap)),scope);
  } finally {
    await runner.run(Fiber.interrupt(f1));
    if(f2)await runner.run(Fiber.interrupt(f2));
  }
  assert.equal(removed,1,"final close removes scope once");
});

test("queue wait exhausting a prepare budget fails only that request without aborting a healthy ingress owner",async()=>{
  const time=new SimTime();
  const runner=new Runner(time.clock);
  const peer2="2b".repeat(32), peer3="2c".repeat(32);
  const p2={binding:binding(43,true),address:{id:peer2,addrs:[]}};
  const p3={binding:binding(44,true),address:{id:peer3,addrs:[]}};
  const config:IrohMeshScope={scope,transit:false,relayUrls:[],peers:[issuer,destination,p2,p3]};
  const events=await runner.run(Queue.unbounded<Uint8Array|null>()), reading=await runner.run(Queue.unbounded<void>());
  const p1Started=Deferred.makeUnsafe<void>();
  const p1Release=Deferred.makeUnsafe<void>();
  const p2Started=Deferred.makeUnsafe<void>();
  const p2Release=Deferred.makeUnsafe<void>();
  let removed=0, signed=0;
  const endpoint={
    meshConfigure:()=>Effect.succeed(leaf),
    meshRemove:()=>Effect.sync(()=>{removed++;}),
    meshUseLeaf:()=>Effect.void,
    meshDetachLeaf:()=>Effect.void,
  } as unknown as IrohEndpoint;
  const link={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress},request:(h:{method:string},body?:Uint8Array)=>Effect.gen(function*(){
    if(h.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading,undefined);return Queue.take(events);})},cancel:()=>{}} as unknown as Reply;
    const reqTarget=(JSON.parse(new TextDecoder().decode(body)) as {target:string}).target;
    if(reqTarget===target){Deferred.doneUnsafe(p1Started,Effect.void);yield* Deferred.await(p1Release);}
    if(reqTarget===peer2){Deferred.doneUnsafe(p2Started,Effect.void);yield* Deferred.await(p2Release);}
    signed++;
    const tByte=parseInt(reqTarget.slice(0,2),16);
    const attachment={scope:bytes(19),policy:bytes(0),issuer:issuer.binding,leaf:leaf.binding,target:bytes(tByte),id:bytes(signed),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
    const response=yield* Queue.unbounded<Uint8Array|null>();
    Queue.offerUnsafe(response,new TextEncoder().encode(JSON.stringify({attachment})));Queue.offerUnsafe(response,null);
    return {status:200,body:{take:Queue.take(response)},cancel:()=>{}} as unknown as Reply;
  })} as unknown as Link;

  const manager=new LeafLinks();
  const f1=runner.fork(manager.linked(`workspace/${ingress}`,link,endpoint));
  try {
    await runner.run(Queue.take(reading));
    Queue.offerUnsafe(events,new TextEncoder().encode(JSON.stringify(config)+"\n"));
    await runner.run(Queue.take(reading));

    // p1 holds lock for ATTACH_TIMEOUT_MS - 100ms then succeeds; p2 queued at t=0 only has 100ms left.
    const p1f=runner.fork(manager.prepare(`workspace/${target}`,endpoint));
    await runner.run(Deferred.await(p1Started));
    const p2f=runner.fork(manager.prepare(`workspace/${peer2}`,endpoint));
    await time.pass(ATTACH_TIMEOUT_MS - 100);
    Deferred.doneUnsafe(p1Release,Effect.void);
    assert.equal(await runner.run(Fiber.join(p1f)),scope);

    // p2 enters POST with 100ms remaining and times out on its own queue budget (postElapsed = 100 < ATTACH_TIMEOUT_MS).
    await runner.run(Deferred.await(p2Started));
    await time.pass(100);
    await assert.rejects(()=>runner.run(Fiber.join(p2f)),/leaf attach timed out/);

    // Healthy ingress owner must NOT have been aborted or removed; p3 succeeds immediately on it.
    assert.equal(removed,0);
    assert.equal(await runner.run(manager.prepare(`workspace/${peer3}`,endpoint)),scope);
    assert.equal(signed,2);
  } finally {
    Deferred.doneUnsafe(p1Release,Effect.void);
    Deferred.doneUnsafe(p2Release,Effect.void);
    await runner.run(Fiber.interrupt(f1));
  }
});

test("scope rotation and generation rotation invalidate all stale cached targets before any re-attach POST",async()=>{
  const time=new SimTime();
  const runner=new Runner(time.clock);
  const peer2="2d".repeat(32);
  const p2={binding:binding(45,true),address:{id:peer2,addrs:[]}};
  const scope2="44".repeat(32);
  const config1:IrohMeshScope={scope,transit:false,relayUrls:[],peers:[issuer,destination,p2]};
  const config2:IrohMeshScope={scope:scope2,transit:false,relayUrls:[],peers:[issuer,destination,p2]};
  const issuerGen2={...issuer,binding:{...issuer.binding,generation:2}};
  const config2Gen2:IrohMeshScope={scope:scope2,transit:false,relayUrls:[],peers:[issuerGen2,destination,p2]};
  const events=await runner.run(Queue.unbounded<Uint8Array|null>()), reading=await runner.run(Queue.unbounded<void>());
  const used:{scope:string;target:string}[]=[];
  const detachedIds:number[]=[];
  let hangWhich:string|null=null;
  let targetHung=Deferred.makeUnsafe<void>();
  let nextId=1;
  let currentIssuer=issuer.binding;
  const endpoint={
    meshConfigure:(c:IrohMeshScope)=>Effect.sync(()=>{currentIssuer=c.peers[0]!.binding;return leaf;}),
    meshRemove:()=>Effect.void,
    meshUseLeaf:(req:{scope:string;attachment:IrohLeafAttachment})=>Effect.sync(()=>{
      used.push({scope:req.scope,target:Array.from(req.attachment.target,(b)=>b.toString(16).padStart(2,"0")).join("")});
    }),
    meshDetachLeaf:(req:{scope:string;attachmentId:number[]})=>Effect.sync(()=>{detachedIds.push(req.attachmentId[0]!);}),
  } as unknown as IrohEndpoint;
  const link={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>ingress},request:(h:{method:string},body?:Uint8Array)=>Effect.gen(function*(){
    if(h.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading,undefined);return Queue.take(events);})},cancel:()=>{}} as unknown as Reply;
    const reqTarget=(JSON.parse(new TextDecoder().decode(body)) as {target:string}).target;
    if(hangWhich===reqTarget){
      Deferred.doneUnsafe(targetHung,Effect.void);
      return yield* Effect.never;
    }
    const tByte=parseInt(reqTarget.slice(0,2),16);
    const idByte=nextId++;
    const attachment={scope:bytes(19),policy:bytes(0),issuer:currentIssuer,leaf:leaf.binding,target:bytes(tByte),id:bytes(idByte),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
    const response=yield* Queue.unbounded<Uint8Array|null>();
    Queue.offerUnsafe(response,new TextEncoder().encode(JSON.stringify({attachment})));Queue.offerUnsafe(response,null);
    return {status:200,body:{take:Queue.take(response)},cancel:()=>{}} as unknown as Reply;
  })} as unknown as Link;

  const manager=new LeafLinks();
  const f=runner.fork(manager.linked(`workspace/${ingress}`,link,endpoint));
  try {
    await runner.run(Queue.take(reading));
    Queue.offerUnsafe(events,new TextEncoder().encode(JSON.stringify(config1)+"\n"));
    await runner.run(Queue.take(reading));

    // Cache two targets on scope1 (insertion order: target, peer2).
    assert.equal(await runner.run(manager.prepare(`workspace/${target}`,endpoint)),scope);
    assert.equal(await runner.run(manager.prepare(`workspace/${peer2}`,endpoint)),scope);
    assert.deepEqual(used,[{scope,target},{scope,target:peer2}]);

    // Rotate to scope2 while the first target's re-attach POST hangs and times out.
    hangWhich=target;
    Queue.offerUnsafe(events,new TextEncoder().encode(JSON.stringify(config2)+"\n"));
    await runner.run(Deferred.await(targetHung));
    await time.pass(ATTACH_TIMEOUT_MS);
    await runner.run(Queue.take(reading));

    // Dialing the second target MUST perform a fresh POST + meshUseLeaf on scope2 (never report "cached").
    const t2:PrepareTrace={now:()=>0,stage:"enter",doneMs:-1};
    assert.equal(await runner.run(manager.prepare(`workspace/${peer2}`,endpoint,t2)),scope2);
    assert.equal(t2.stage,"done","second target after scope rotation + first timeout must not hit stale cache");
    assert.ok(used.some((u)=>u.scope===scope2 && u.target===peer2),JSON.stringify(used));

    // Also attach target on scope2 (insertion order now: peer2=id3, target=id4), then rotate issuer generation
    // on the SAME scope while peer2's re-attach hangs: BOTH old ids must be detached before any POST,
    // and target (the second entry) must perform a fresh POST + meshUseLeaf (never report "cached").
    hangWhich=null;
    assert.equal(await runner.run(manager.prepare(`workspace/${target}`,endpoint)),scope2);
    const usedBeforeGen=used.length;
    targetHung=Deferred.makeUnsafe<void>();
    hangWhich=peer2;
    Queue.offerUnsafe(events,new TextEncoder().encode(JSON.stringify(config2Gen2)+"\n"));
    await runner.run(Deferred.await(targetHung));
    await time.pass(ATTACH_TIMEOUT_MS);
    await runner.run(Queue.take(reading));
    assert.deepEqual(detachedIds,[3,4],"both stale same-scope attachments must be detached before any re-attach POST");
    const tTargetGen:PrepareTrace={now:()=>0,stage:"enter",doneMs:-1};
    assert.equal(await runner.run(manager.prepare(`workspace/${target}`,endpoint,tTargetGen)),scope2);
    assert.equal(tTargetGen.stage,"done","second target after generation rotation + first timeout must not hit stale cache");
    assert.equal(used.length,usedBeforeGen+1);
  } finally {
    await runner.run(Fiber.interrupt(f));
  }
});

test("handover interrupting mid-batch detach preserves pending detaches on slot so next owner completes all detaches before POST",async()=>{
  const ingress2="2e".repeat(32);
  const peer2="2f".repeat(32);
  const issuer2={binding:binding(46,true),address:{id:ingress2,addrs:[]}};
  const p2={binding:binding(47,true),address:{id:peer2,addrs:[]}};
  const configGen1:IrohMeshScope={scope,transit:false,relayUrls:[],peers:[issuer,issuer2,destination,p2]};
  const issuerGen2={...issuer,binding:{...issuer.binding,generation:2}};
  const configGen2:IrohMeshScope={scope,transit:false,relayUrls:[],peers:[issuerGen2,issuer2,destination,p2]};

  const events1=await run(Queue.unbounded<Uint8Array|null>()), reading1=await run(Queue.unbounded<void>());
  const events2=await run(Queue.unbounded<Uint8Array|null>()), reading2=await run(Queue.unbounded<void>());
  const firstDetachEntered=Deferred.makeUnsafe<void>();
  const releaseFirstDetach=Deferred.makeUnsafe<void>();
  let holdFirstDetach=true;
  const ops:string[]=[];
  const completedDetaches:number[]=[];
  let nextId=1;

  const endpoint={
    meshConfigure:()=>Effect.succeed(leaf),
    meshRemove:()=>Effect.sync(()=>{ops.push("remove");}),
    meshUseLeaf:()=>Effect.void,
    meshDetachLeaf:(req:{scope:string;attachmentId:number[]})=>Effect.gen(function*(){
      const id=req.attachmentId[0]!;
      ops.push(`detach:start:${id}`);
      if(holdFirstDetach){
        holdFirstDetach=false;
        Deferred.doneUnsafe(firstDetachEntered,Effect.void);
        yield* Deferred.await(releaseFirstDetach);
      }
      completedDetaches.push(id);
      ops.push(`detach:done:${id}`);
    }),
  } as unknown as IrohEndpoint;

  const makeLink=(name:string,stationId:string,events:Queue.Queue<Uint8Array|null>,reading:Queue.Queue<void>)=>{
    const iss=stationId===ingress?issuer.binding:issuer2.binding;
    return {answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>stationId},request:(h:{method:string},body?:Uint8Array)=>Effect.gen(function*(){
      if(h.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading,undefined);return Queue.take(events);})},cancel:()=>{}} as unknown as Reply;
      const reqTarget=(JSON.parse(new TextDecoder().decode(body)) as {target:string}).target;
      ops.push(`post:${name}:${reqTarget.slice(0,2)}`);
      const tByte=parseInt(reqTarget.slice(0,2),16);
      const idByte=nextId++;
      const attachment={scope:bytes(19),policy:bytes(0),issuer:iss,leaf:leaf.binding,target:bytes(tByte),id:bytes(idByte),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
      const response=yield* Queue.unbounded<Uint8Array|null>();
      Queue.offerUnsafe(response,new TextEncoder().encode(JSON.stringify({attachment})));Queue.offerUnsafe(response,null);
      return {status:200,body:{take:Queue.take(response)},cancel:()=>{}} as unknown as Reply;
    })} as unknown as Link;
  };

  const link1=makeLink("l1",ingress,events1,reading1);
  const link2=makeLink("l2",ingress2,events2,reading2);
  const manager=new LeafLinks();
  const f1=Effect.runFork(manager.linked(`workspace/${ingress}`,link1,endpoint));
  const f2=Effect.runFork(manager.linked(`workspace/${ingress2}`,link2,endpoint));
  try {
    await run(Queue.take(reading1));
    Queue.offerUnsafe(events1,new TextEncoder().encode(JSON.stringify(configGen1)+"\n"));
    await run(Queue.take(reading1));

    // Attach two targets (id=1 for target, id=2 for peer2) on link1.
    assert.equal(await run(manager.prepare(`workspace/${target}`,endpoint)),scope);
    assert.equal(await run(manager.prepare(`workspace/${peer2}`,endpoint)),scope);

    // Push a generation change on link1 so both id=1 and id=2 need detach; suspend inside id=1's detach.
    Queue.offerUnsafe(events1,new TextEncoder().encode(JSON.stringify(configGen2)+"\n"));
    await run(Deferred.await(firstDetachEntered));

    // Retire link1 mid-detach before id=2's detach or any re-attach POST runs, handing over to link2.
    await run(Fiber.interrupt(f1));
    assert.ok(!ops.includes("remove"),`same-scope handover must preserve runtime: ${ops.join(",")}`);
    assert.deepEqual(completedDetaches,[],"neither detach finished before f1 was retired");

    // link2 takes over on the same scope: its first /events frame MUST drain BOTH pending detaches (1 and 2)
    // before any new POST on link2 is sent.
    await run(Queue.take(reading2));
    Queue.offerUnsafe(events2,new TextEncoder().encode(JSON.stringify(configGen2)+"\n"));
    await run(Queue.take(reading2));
    assert.deepEqual(completedDetaches,[1,2],"replacement owner must complete both interrupted pending detaches");

    // Now prepare target and peer2 on link2: both attach cleanly after detaches completed.
    assert.equal(await run(manager.prepare(`workspace/${target}`,endpoint)),scope);
    assert.equal(await run(manager.prepare(`workspace/${peer2}`,endpoint)),scope);
    const detach2Done=ops.indexOf("detach:done:2");
    const firstL2Post=ops.findIndex((o)=>o.startsWith("post:l2:"));
    assert.ok(detach2Done>=0 && firstL2Post>detach2Done,`expected all detaches before l2 POSTs, saw ${ops.join(",")}`);
  } finally {
    Deferred.doneUnsafe(releaseFirstDetach,Effect.void);
    await run(Fiber.interrupt(f1));
    await run(Fiber.interrupt(f2));
  }
});

test("failed async meshRemove preserves cleanup ledger so successor completes detach/removal before any POST",async()=>{
  const ingress2="3a".repeat(32);
  const issuer2={binding:binding(58,true),address:{id:ingress2,addrs:[]}};
  const scope2="55".repeat(32);
  const config1:IrohMeshScope={scope,transit:false,relayUrls:[],peers:[issuer,issuer2,destination]};
  const config2:IrohMeshScope={scope:scope2,transit:false,relayUrls:[],peers:[issuer,issuer2,destination]};

  // Case 1: same-scope successor arrives during suspended meshRemove -> remove fails -> successor inherits
  // un-removed scope/attachment and detaches old issuer's attachment before sending any POST.
  const removeEntered1=Deferred.makeUnsafe<void>();
  const failRemove1=Deferred.makeUnsafe<void>();
  const ops1:string[]=[];
  let removeCalls1=0, nextId1=1;
  const endpoint1={
    meshConfigure:(c:IrohMeshScope)=>Effect.sync(()=>{ops1.push(`configure:${c.scope.slice(0,4)}`);return leaf;}),
    meshRemove:(s:string)=>Effect.gen(function*(){
      removeCalls1++;
      ops1.push(`remove:start:${removeCalls1}:${s.slice(0,4)}`);
      if(removeCalls1===1){
        Deferred.doneUnsafe(removeEntered1,Effect.void);
        yield* Deferred.await(failRemove1);
        ops1.push("remove:fail:1");
        return yield* Effect.fail(new CoreError("mesh","transient remove error"));
      }
      ops1.push(`remove:ok:${removeCalls1}:${s.slice(0,4)}`);
    }),
    meshUseLeaf:()=>Effect.void,
    meshDetachLeaf:(req:{scope:string;attachmentId:number[]})=>Effect.sync(()=>{ops1.push(`detach:${req.attachmentId[0]}`);}),
  } as unknown as IrohEndpoint;

  const makeLink=(name:string,stationId:string,ops:string[],nextId:()=>number)=>{
    const events=Effect.runSync(Queue.unbounded<Uint8Array|null>());
    const reading=Effect.runSync(Queue.unbounded<void>());
    const iss=stationId===ingress?issuer.binding:issuer2.binding;
    const link={answer:{meshLeaf:true},closed:()=>null,conn:{remoteId:()=>stationId},request:(h:{method:string},body?:Uint8Array)=>Effect.gen(function*(){
      if(h.method==="GET")return {status:200,body:{take:Effect.suspend(()=>{Queue.offerUnsafe(reading,undefined);return Queue.take(events);})},cancel:()=>{}} as unknown as Reply;
      const reqTarget=(JSON.parse(new TextDecoder().decode(body)) as {target:string}).target;
      ops.push(`post:${name}:${reqTarget.slice(0,2)}`);
      const tByte=parseInt(reqTarget.slice(0,2),16);
      const attachment={scope:bytes(19),policy:bytes(0),issuer:iss,leaf:leaf.binding,target:bytes(tByte),id:bytes(nextId()),expires_unix_ms:9000,signature:[]} satisfies IrohLeafAttachment;
      const response=yield* Queue.unbounded<Uint8Array|null>();
      Queue.offerUnsafe(response,new TextEncoder().encode(JSON.stringify({attachment})));Queue.offerUnsafe(response,null);
      return {status:200,body:{take:Queue.take(response)},cancel:()=>{}} as unknown as Reply;
    })} as unknown as Link;
    return {link,events,reading};
  };

  const m1=new LeafLinks();
  const l1=makeLink("l1",ingress,ops1,()=>nextId1++);
  const f1=Effect.runFork(m1.linked(`workspace/${ingress}`,l1.link,endpoint1));
  await run(Queue.take(l1.reading));
  Queue.offerUnsafe(l1.events,new TextEncoder().encode(JSON.stringify(config1)+"\n"));
  await run(Queue.take(l1.reading));
  assert.equal(await run(m1.prepare(`workspace/${target}`,endpoint1)),scope);

  // Stop sole link -> enters async meshRemove; l2 (different issuer, same scope) arrives mid-remove; remove fails.
  const f1Stop=Effect.runFork(Fiber.interrupt(f1));
  await run(Deferred.await(removeEntered1));
  const l2=makeLink("l2",ingress2,ops1,()=>nextId1++);
  const f2=Effect.runFork(m1.linked(`workspace/${ingress2}`,l2.link,endpoint1));
  try {
    Deferred.doneUnsafe(failRemove1,Effect.void);
    await run(Fiber.join(f1Stop));
    await run(Queue.take(l2.reading));
    Queue.offerUnsafe(l2.events,new TextEncoder().encode(JSON.stringify(config1)+"\n"));
    await run(Queue.take(l2.reading));
    const detachIdx=ops1.indexOf("detach:1");
    const l2PostIdx=ops1.findIndex((o)=>o.startsWith("post:l2:"));
    assert.ok(detachIdx>=0 && l2PostIdx>detachIdx,`expected old attachment detach before l2 POST after failed remove, saw ${ops1.join(",")}`);
  } finally {
    Deferred.doneUnsafe(failRemove1,Effect.void);
    await run(Fiber.interrupt(f2));
  }

  // Case 2: new-scope successor arrives during suspended meshRemove -> remove fails -> successor MUST retry
  // meshRemove(oldScope) and succeed before configuring scope2 or sending any POST.
  const removeEntered2=Deferred.makeUnsafe<void>();
  const failRemove2=Deferred.makeUnsafe<void>();
  const ops2:string[]=[];
  let removeCalls2=0, nextId2=1;
  const endpoint2={
    meshConfigure:(c:IrohMeshScope)=>Effect.sync(()=>{ops2.push(`configure:${c.scope.slice(0,4)}`);return leaf;}),
    meshRemove:(s:string)=>Effect.gen(function*(){
      removeCalls2++;
      ops2.push(`remove:start:${removeCalls2}:${s.slice(0,4)}`);
      if(removeCalls2===1){
        Deferred.doneUnsafe(removeEntered2,Effect.void);
        yield* Deferred.await(failRemove2);
        ops2.push("remove:fail:1");
        return yield* Effect.fail(new CoreError("mesh","transient remove error"));
      }
      ops2.push(`remove:ok:${removeCalls2}:${s.slice(0,4)}`);
    }),
    meshUseLeaf:()=>Effect.void,
    meshDetachLeaf:()=>Effect.void,
  } as unknown as IrohEndpoint;

  const m2=new LeafLinks();
  const l3=makeLink("l3",ingress,ops2,()=>nextId2++);
  const f3=Effect.runFork(m2.linked(`workspace/${ingress}`,l3.link,endpoint2));
  await run(Queue.take(l3.reading));
  Queue.offerUnsafe(l3.events,new TextEncoder().encode(JSON.stringify(config1)+"\n"));
  await run(Queue.take(l3.reading));
  assert.equal(await run(m2.prepare(`workspace/${target}`,endpoint2)),scope);

  const f3Stop=Effect.runFork(Fiber.interrupt(f3));
  await run(Deferred.await(removeEntered2));
  const l4=makeLink("l4",ingress2,ops2,()=>nextId2++);
  const f4=Effect.runFork(m2.linked(`workspace/${ingress2}`,l4.link,endpoint2));
  try {
    Deferred.doneUnsafe(failRemove2,Effect.void);
    await run(Fiber.join(f3Stop));
    await run(Queue.take(l4.reading));
    Queue.offerUnsafe(l4.events,new TextEncoder().encode(JSON.stringify(config2)+"\n"));
    await run(Queue.take(l4.reading));
    const removeOkIdx=ops2.indexOf(`remove:ok:2:${scope.slice(0,4)}`);
    const cfg2Idx=ops2.indexOf(`configure:${scope2.slice(0,4)}`);
    const l4PostIdx=ops2.findIndex((o)=>o.startsWith("post:l4:"));
    assert.ok(removeOkIdx>=0 && cfg2Idx>removeOkIdx && l4PostIdx>cfg2Idx,`expected retried meshRemove before configure(scope2) and l4 POST, saw ${ops2.join(",")}`);
  } finally {
    Deferred.doneUnsafe(failRemove2,Effect.void);
    await run(Fiber.interrupt(f4));
  }
});
