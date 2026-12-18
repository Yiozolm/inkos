import {expect,it,vi} from 'vitest';
import {mkdtemp,mkdir,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {validateChapterTruthPersistence} from '../pipeline/chapter-truth-validation.js';
import {createSettlementTools} from '../agents/settler-tool.js';
import {WriterAgent, type WriteChapterOutput} from '../agents/writer.js';
import type {ValidationResult} from '../agents/state-validator.js';
import {StateValidatorAgent} from '../agents/state-validator.js';
import {createLLMClient} from '../llm/provider.js';
import {createServer} from 'node:http';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import {withExecutionEvidence} from '../harness/execution-evidence.js';
import {createWorkManifest} from '../harness/work-store.js';
import {prepareWorkerMessages} from '../agents/base.js';
import {applyRuntimeStateDelta, type RuntimeStateSnapshot} from '../state/state-reducer.js';
import type {RuntimeStateDelta} from '../models/runtime-state.js';
import {renderCurrentStateProjection,renderHooksProjection} from '../state/state-projections.js';

it('binds reconciliation to proposed records and rechecks the repaired snapshot against the same baseline',async()=>{
  const baseline:RuntimeStateSnapshot={manifest:{schemaVersion:2,language:'en',lastAppliedChapter:1,projectionVersion:1},
    currentState:{chapter:1,facts:[{subject:'Nina',predicate:'location',object:'gallery',validFromChapter:1,validUntilChapter:null,sourceChapter:1},
      {subject:'key',predicate:'location',object:'pocket',validFromChapter:1,validUntilChapter:null,sourceChapter:1}]},hooks:{hooks:[]},chapterSummaries:{rows:[]}};
  const chapter='Nina leaves the key on the desk and enters the hall.';
  const unchanged={...baseline,currentState:{...baseline.currentState,chapter:2},manifest:{...baseline.manifest,lastAppliedChapter:2}};
  const corrected=applyRuntimeStateDelta({snapshot:baseline,delta:{chapter:2,factOps:{upsert:[{subject:'Nina',predicate:'location',object:'hall'},{subject:'key',predicate:'location',object:'desk'}],expire:[]},hookOps:{upsert:[],mention:[],resolve:[],defer:[]},newHookCandidates:[]}});
  const output=(snapshot:RuntimeStateSnapshot)=>({chapterNumber:2,title:'Move',content:chapter,runtimeStateSnapshot:snapshot,
    updatedState:renderCurrentStateProjection(snapshot.currentState,'en'),updatedHooks:renderHooksProjection(snapshot.hooks,'en')} as WriteChapterOutput);
  const requests:any[]=[],validationInputs:any[]=[];
  const server=createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);const body=JSON.parse(Buffer.concat(chunks).toString());requests.push(body);
    const input=JSON.parse(body.messages.find((m:any)=>m.role==='user').content);
    validationInputs.push(input);
    const call=(name:string,args:unknown,i:number)=>({id:`state-${requests.length}-${i}`,type:'function',function:{name,arguments:JSON.stringify(args)}});
    const correction=(targetId:string,reason:string,i:number)=>call('record_state_correction',
      {targetId,reason,sourceRefs:[{sourceId:'chapter',startLine:1,endLine:1}]},i);
    const receipts=body.messages.filter((m:any)=>m.role==='tool').map((m:any)=>JSON.parse(m.content))
      .filter((m:any)=>typeof m.correctionId==='number');
    const calls=requests.length===1?[correction('previous-fact-0','Nina has moved.',1)]
      :requests.length===2?[correction('fact-0','Nina has moved to the hall.',1),correction('fact-1','The key is on the desk.',2)]
      :[call('submit_state_validation',{correctionIds:receipts.map((r:any)=>r.correctionId),
        observations:receipts.length?'The outline omits the room color; that is not a projection correction.':''},1)];
    res.writeHead(200,{'Content-Type':'application/json'});res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{tool_calls:calls}}]}));
  });server.listen(0,'127.0.0.1');await once(server,'listening');
  try{
    const client=createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'fixture',apiKey:'fixture',baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:false,thinkingBudget:0});
    const settleChapterState=vi.fn().mockResolvedValue(output(corrected));
    const result=await validateChapterTruthPersistence({writer:{settleChapterState},validator:new StateValidatorAgent({client,model:'fixture',projectRoot:'/tmp'}),book:{} as never,bookDir:'/unused',chapterNumber:2,title:'Move',content:chapter,persistenceOutput:output(unchanged),previousTruth:{oldState:renderCurrentStateProjection(baseline.currentState,'en'),oldHooks:renderHooksProjection(baseline.hooks,'en'),snapshot:baseline},authorityContext:{storyFrame:'A future scene will end at the garden.',bookRules:'Build dramatic scenes.'},reducedControlInput:{chapterIntent:'Record the current scene.',contextPackage:{chapter:2,selectedContext:[]}},language:'en',logWarn:()=>{}});
    expect(requests).toHaveLength(4);
    expect(validationInputs.map(input=>input.sources.map((source:any)=>source.sourceId))).toEqual([['chapter'],['chapter'],['chapter'],['chapter']]);
    expect(validationInputs.map(input=>Object.fromEntries(input.targets.filter((t:any)=>t.active).map((t:any)=>[t.after.subject,t.after.object])))).toEqual([
      {Nina:'gallery',key:'pocket'},{Nina:'gallery',key:'pocket'},{Nina:'gallery',key:'pocket'},{Nina:'hall',key:'desk'},
    ]);
    expect(JSON.parse(requests[1].messages.find((m:any)=>m.role==='tool').content)).toMatchObject({code:'STATE_CORRECTION_TARGET_INVALID'});
    expect(settleChapterState).toHaveBeenCalledTimes(1);
    const feedback=settleChapterState.mock.calls[0]![0].validationFeedback;
    expect(feedback).toContain('[state-reconciliation:fact-0]');expect(feedback).toContain('[state-reconciliation:fact-1]');expect(feedback).not.toContain('[state-projection-review]');
    expect(result.validation).toMatchObject({consistent:true,reconciliationRequired:false});expect(result.persistenceOutput.runtimeStateSnapshot).toEqual(corrected);
  }finally{server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}
},15000);

it('retains the same authority context through initial validation and settlement reconciliation',async()=>{
  const authority={storyFrame:'Current author-approved setting',bookRules:'Current professional boundary',chapterSummaries:'Earlier chapters only'};
  const initial={updatedState:'Initial projection',updatedHooks:'Prior hooks'} as WriteChapterOutput;
  const corrected={...initial,updatedState:'Reconciled projection'};
  const validate=vi.fn<(...args:unknown[])=>Promise<ValidationResult>>()
    .mockResolvedValueOnce({consistent:false,reconciliationRequired:true,observations:[]})
    .mockResolvedValueOnce({consistent:true,reconciliationRequired:false,observations:[]});
  const settleChapterState=vi.fn().mockResolvedValue(corrected);
  const result=await validateChapterTruthPersistence({writer:{settleChapterState},validator:{validate},book:{} as never,bookDir:'/unused',chapterNumber:1,title:'Chapter',content:'Current chapter',persistenceOutput:initial,previousTruth:{oldState:'Baseline',oldHooks:'Prior hooks'},authorityContext:authority,reducedControlInput:{chapterIntent:'Current intent',contextPackage:{} as never},language:'en',logWarn:()=>{}});
  expect(validate).toHaveBeenCalledTimes(2);
  expect(validate.mock.calls.map(args=>args[7])).toEqual([authority,authority]);
  expect(settleChapterState).toHaveBeenCalledTimes(1);
  expect(result.persistenceOutput).toBe(corrected);
  expect(result.validation).toMatchObject({consistent:true,reconciliationRequired:false});
});

it('checks an unchanged projection against new chapter facts and requires a concrete reconciliation report',async()=>{
  const requests:Array<{messages:Array<{role:string,content:string}>}>=[];
  const report='## Projection mismatch\nThe declared workshop location must remain attached to the character.';
  const server=createServer(async(req,res)=>{
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    const args={reconciliationRequired:true,reportMarkdown:requests.length===1?'':report};
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    res.write(`data: ${JSON.stringify({id:'state',object:'chat.completion.chunk',choices:[{index:0,delta:{role:'assistant',tool_calls:[{index:0,id:'state-'+requests.length,type:'function',function:{name:'submit_state_validation',arguments:JSON.stringify(args)}}]},finish_reason:null}]})}\n\n`);
    res.end(`data: ${JSON.stringify({id:'state',object:'chat.completion.chunk',choices:[{index:0,delta:{},finish_reason:'tool_calls'}]})}\n\ndata: [DONE]\n\n`);
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  try{
    const client=createLLMClient({service:'custom',provider:'openai',configSource:'studio',model:'fixture',apiKey:'fixture',baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:true,temperature:0,thinkingBudget:0});
    const methods:unknown[]=[];
    const work=createWorkManifest({id:'work',title:'Work',profileId:'longform-novel',language:'en'});
    const inputs=[{role:'user' as const,content:JSON.stringify({previous:{location:'hall'},proposed:{location:'gallery'}})}];
    const prepared=await withExecutionEvidence(()=>{},()=>prepareWorkerMessages({client,projectRoot:'/tmp'},inputs,8192,'state-validator',false),undefined,work,'Revise the chapter ending.');
    expect(prepared).toEqual(inputs);
    const state='Mara is in the gallery.';
    const result=await withExecutionEvidence((type,payload)=>{if(type==='skills-applied')methods.push(payload.skills);},()=>new StateValidatorAgent({client,model:'fixture',projectRoot:'/tmp'}).validate('Mara leaves the gallery and enters the workshop.',1,state,state,'No pending hooks','No pending hooks','en',{storyFrame:'Mara is the curator.'}),undefined,work);
    expect(result).toMatchObject({consistent:false,reconciliationRequired:true,observations:[{code:'state-reconciliation',category:'execution',assessment:'issue'}]});
    expect(methods).toEqual([[]]);
    const sha=(value:string)=>createHash('sha256').update(value).digest('hex');
    expect(sha(result.observations[0].summary)).toBe(sha(report));
    expect(requests).toHaveLength(2);
    expect(JSON.parse(requests[1].messages.find(m=>m.role==='tool')!.content)).toMatchObject({code:'STATE_RECONCILIATION_REASON_REQUIRED'});
  }finally{server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));}
},15000);

it('rejects unmatched expire_chapter_fact selectors with exact active baseline candidates',async()=>{
  const settlement=createSettlementTools(new Set(),true,[
    {subject:'入职核实表',predicate:'前主管联系人一栏',object:'空白'},
    {subject:'林恩',predicate:'工位',object:'第5格'},
  ]);
  const expire=settlement.tools.find(tool=>tool.name==='expire_chapter_fact')!;
  await expect(expire.execute('miss',{subject:'入职核实表',predicate:'前主管联系人'})).rejects.toMatchObject({
    code:'STATE_FACT_SELECTOR_UNMATCHED',
    candidates:[{subject:'入职核实表',predicate:'前主管联系人一栏',object:'空白'}],
  });
  const receipt=await expire.execute('hit',{subject:'入职核实表',predicate:'前主管联系人一栏',object:'空白'});
  const {changeId}=receipt.details as {changeId:number};
  expect(settlement.selectedChanges([changeId]).factOps.expire).toEqual([
    {subject:'入职核实表',predicate:'前主管联系人一栏',object:'空白'},
  ]);
});

it('passes previousDelta and converges across a second reconciliation retry',async()=>{
  const delta1:RuntimeStateDelta={chapter:9,factOps:{upsert:[{subject:'desk',predicate:'count',object:'wrong'}],expire:[]},hookOps:{upsert:[],mention:[],resolve:[],defer:[]},newHookCandidates:[]};
  const delta2:RuntimeStateDelta={chapter:9,factOps:{upsert:[{subject:'desk',predicate:'count',object:'2 occupied'}],expire:[]},hookOps:{upsert:[],mention:[],resolve:[],defer:[]},newHookCandidates:[]};
  const delta3:RuntimeStateDelta={chapter:9,factOps:{upsert:[{subject:'desk',predicate:'count',object:'2 occupied'}],expire:[{subject:'form',predicate:'supervisor_blank'}]},hookOps:{upsert:[],mention:[],resolve:[],defer:[]},newHookCandidates:[]};
  const makeOutput=(delta:RuntimeStateDelta)=>({chapterNumber:9,title:'Cubicle 5',content:'Body',runtimeStateDelta:delta,updatedState:'s',updatedHooks:'h'} as unknown as WriteChapterOutput);
  const validate=vi.fn<(...args:unknown[])=>Promise<ValidationResult>>()
    .mockResolvedValueOnce({consistent:false,reconciliationRequired:true,observations:[{code:'state-reconciliation:fact-83',category:'execution',assessment:'issue',summary:'Fix desk count.',evidence:[]}]})
    .mockResolvedValueOnce({consistent:false,reconciliationRequired:true,observations:[{code:'state-reconciliation:fact-96',category:'execution',assessment:'issue',summary:'Expire blank supervisor field.',evidence:[]}]})
    .mockResolvedValueOnce({consistent:true,reconciliationRequired:false,observations:[]});
  const settleChapterState=vi.fn()
    .mockResolvedValueOnce(makeOutput(delta2))
    .mockResolvedValueOnce(makeOutput(delta3));
  const result=await validateChapterTruthPersistence({
    writer:{settleChapterState},validator:{validate},book:{} as never,bookDir:'/unused',
    chapterNumber:9,title:'Cubicle 5',content:'Body',persistenceOutput:makeOutput(delta1),
    previousTruth:{oldState:'prev',oldHooks:'prev-hooks'},
    reducedControlInput:{chapterIntent:'Settle',contextPackage:{chapter:9,selectedContext:[]}},
    language:'en',logWarn:()=>{},
  });
  expect(settleChapterState).toHaveBeenCalledTimes(2);
  expect(settleChapterState.mock.calls[0]![0]).toMatchObject({previousDelta:delta1});
  expect(settleChapterState.mock.calls[0]![0].validationFeedback).toContain('fact-83');
  expect(settleChapterState.mock.calls[1]![0]).toMatchObject({previousDelta:delta2});
  expect(settleChapterState.mock.calls[1]![0].validationFeedback).toContain('fact-96');
  expect(result.validation).toMatchObject({consistent:true,reconciliationRequired:false});
  expect(result.persistenceOutput.runtimeStateDelta).toEqual(delta3);
});

it('keeps settler prompts focused on active baseline facts and canonical rules without duplicating contextPackage or historical facts',async()=>{
  const bookDir=await mkdtemp(join(tmpdir(),'inkos-settler-scope-'));
  const requests:Array<{max_tokens?:number;messages:Array<{role:string;content:string}>}>=[];
  const server=createServer(async(req,res)=>{
    const chunks:Buffer[]=[];for await(const chunk of req)chunks.push(Buffer.from(chunk));
    const body=JSON.parse(Buffer.concat(chunks).toString('utf8'));
    requests.push(body);
    const call=requests.length===1
      ? {id:'f1',type:'function',function:{name:'record_chapter_fact',arguments:JSON.stringify({subject:'Lynn',predicate:'location',object:'Cubicle 5'})}}
      : {id:'s1',type:'function',function:{name:'submit_runtime_state_delta',arguments:JSON.stringify({
          postSettlement:'Settled.',title:'Cubicle 5',characters:'Lynn',events:'Entered cubicle 5.',
          stateChanges:'Location updated.',hookActivity:'',mood:'focused',chapterType:'scene',changeIds:[1],
        })}};
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({choices:[{finish_reason:'tool_calls',message:{tool_calls:[call]}}]}));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  try{
    await mkdir(join(bookDir,'story'),{recursive:true});
    await writeFile(join(bookDir,'story/book_rules.md'),'# Rules\nCANON_RULE_KEEP\n');
    await writeFile(join(bookDir,'story/book_rules.json'),JSON.stringify({version:'2',prohibitions:[],enableFullCastTracking:false,allowedDeviations:[]}));
    const client=createLLMClient({
      service:'custom',provider:'openai',configSource:'studio',model:'deepseek-flash',apiKey:'fixture',
      baseUrl:`http://127.0.0.1:${(server.address() as {port:number}).port}/v1`,apiFormat:'chat',stream:false,thinkingBudget:0,
    });
    const baseline:RuntimeStateSnapshot={
      manifest:{schemaVersion:2,language:'en',lastAppliedChapter:8,projectionVersion:1},
      currentState:{chapter:8,facts:[
        {subject:'Lynn',predicate:'location',object:'Lobby',validFromChapter:8,validUntilChapter:null,sourceChapter:8},
        {subject:'OldProp',predicate:'status',object:'EXPIRED_HISTORICAL_DO_NOT_SEND',validFromChapter:1,validUntilChapter:3,sourceChapter:1},
      ]},
      hooks:{hooks:[]},chapterSummaries:{rows:[]},
    };
    const writer=new WriterAgent({client,model:'deepseek-flash',projectRoot:bookDir});
    await writer.settleChapterState({
      book:{id:'b',title:'BodyShop2047',genre:'sci-fi',platform:'other',status:'active',targetChapters:20,chapterWordCount:5000,language:'en',createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()},
      bookDir,chapterNumber:9,title:'Cubicle 5',content:'Lynn walked into Cubicle 5.',
      baselineSnapshot:baseline,
      chapterIntent:'LONG_REVISION_INSTRUCTION_SHOULD_NOT_LEAK',
      contextPackage:{chapter:9,selectedContext:[
        {source:'story/book_rules.md',reason:'rules',excerpt:'CANON_RULE_KEEP',protection:'protected'},
        {source:'runtime/current_state#1-dup',reason:'dup',excerpt:'DUPLICATE_STATE_DO_NOT_SEND',protection:'protected'},
        {source:'story/outline/volume_map.md',reason:'outline',excerpt:'OUTLINE_PLAN_DO_NOT_SEND',protection:'compressible'},
        {source:'story/author_intent.md',reason:'intent',excerpt:'AUTHOR_INTENT_DO_NOT_SEND',protection:'protected'},
      ]},
    });
    expect(requests).toHaveLength(2);
    const turn1User=requests[0]!.messages.find(m=>m.role==='user')!.content;
    expect(turn1User).toContain('CANON_RULE_KEEP');
    expect(turn1User).toContain('Lobby');
    expect(turn1User).not.toContain('EXPIRED_HISTORICAL_DO_NOT_SEND');
    expect(turn1User).not.toContain('DUPLICATE_STATE_DO_NOT_SEND');
    expect(turn1User).not.toContain('OUTLINE_PLAN_DO_NOT_SEND');
    expect(turn1User).not.toContain('AUTHOR_INTENT_DO_NOT_SEND');
    expect(turn1User).not.toContain('LONG_REVISION_INSTRUCTION_SHOULD_NOT_LEAK');
    expect(requests[0]!.max_tokens).toBeLessThanOrEqual(8192);
    // Compact wire receipt in turn 2 must not echo full fact payload back
    const turn2Tool=requests[1]!.messages.find(m=>m.role==='tool')!;
    expect(JSON.parse(turn2Tool.content)).toEqual({changeId:1,operation:'record_chapter_fact',status:'recorded'});
  }finally{
    server.closeAllConnections();
    await new Promise<void>((resolve,reject)=>server.close(err=>err?reject(err):resolve()));
    await rm(bookDir,{recursive:true,force:true});
  }
},15000);
