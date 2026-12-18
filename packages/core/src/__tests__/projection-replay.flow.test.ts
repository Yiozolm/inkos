import {mkdtemp, mkdir, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect,it} from 'vitest';
import {withExecutionEvidence} from '../harness/execution-evidence.js';
import {retrieveMemorySelection} from '../utils/memory-retrieval.js';
import type {ChapterMeta} from '../models/chapter.js';
import type {RuntimeStateSnapshot} from '../state/state-reducer.js';
import {applyRuntimeStateDelta} from '../state/state-reducer.js';
import {StateManager} from '../state/manager.js';
import {createWorkManifest,loadWorkManifest,saveWorkManifest} from '../harness/work-store.js';
import {syncWorkSourceArtifacts} from '../harness/source-sync.js';
import {PipelineRunner} from '../pipeline/runner.js';
import {firstPendingChapterProjection,replayChapterProjections} from '../pipeline/chapter-projection-replay.js';
import {createBuiltInWorkProfileRegistry} from '../harness/builtin-profiles.js';
import {createProductionCapabilityRegistry} from '../harness/production-capabilities.js';
import {createCapabilityPiTools} from '../harness/pi-tools.js';
import {actionResultFacts} from '../harness/action-observation.js';
import {createWriteChaptersTool} from '../harness/tools/longform-production.js';
import {buildRuntimeStateArtifactsFromSnapshot,createInitialRuntimeState,loadRuntimeStateSnapshot,loadRuntimeStateSnapshotAtChapter,runtimeProjectionWrites} from '../state/runtime-state-store.js';
import {commitAtomicFileSet} from '../utils/atomic-file-set.js';

it('recovers an unprojected middle chapter and its descendants from the last sound checkpoint in one state-only commit',async()=>{
  const root=await mkdtemp(join(tmpdir(),'inkos-projection-replay-')),bookId='marsh',state=new StateManager(root),bookDir=state.bookDir(bookId);
  try {
    await saveWorkManifest(root,createWorkManifest({id:bookId,title:'Tide watch',profileId:'longform-novel',language:'en'}));
    const now=new Date().toISOString();
    await state.saveBookConfig(bookId,{id:bookId,title:'Tide watch',genre:'general',platform:'other',status:'active',language:'en',
      targetChapters:4,chapterWordCount:1000,createdAt:now,updatedAt:now});
    await mkdir(join(bookDir,'chapters'),{recursive:true});
    const initial=await createInitialRuntimeState({bookDir,language:'en'});
    await state.snapshotState(bookId,0);
    const delta=(n:number,body:string)=>({chapter:n,factOps:{upsert:[],expire:[]},hookOps:{upsert:[],mention:[],resolve:[],defer:[]},newHookCandidates:[],
      chapterSummary:{chapter:n,title:'Log '+n,characters:'Ada',events:body,stateChanges:'',hookActivity:'',mood:'calm',chapterType:'log'}});
    const next=(snapshot:RuntimeStateSnapshot,n:number,body:string)=>buildRuntimeStateArtifactsFromSnapshot({snapshot,delta:delta(n,body),language:'en'});
    const bodies=['The reed bends.','The marker floats.','The tide turns.'];
    const paths=bodies.map((_,i)=>'chapters/'+String(i+1).padStart(4,'0')+'_Log.md');
    const index:ChapterMeta[]=bodies.map((_,i)=>({number:i+1,title:'Log '+(i+1),wordCount:3,createdAt:now,updatedAt:now,provenance:'generated',
      observations:[{code:'writer-choice',assessment:'observation',category:'quality',summary:'A scene decision.',evidence:[]}]}));
    const first=next(initial,1,bodies[0]!);
    // Previous releases could jump from one to three, leaving the second checkpoint at one.
    const legacy={...next({...first.snapshot,manifest:{...first.snapshot.manifest,lastAppliedChapter:2}},3,bodies[2]!)};
    await commitAtomicFileSet({rootDir:bookDir,writes:[
      ...paths.map((relativePath,i)=>({relativePath,content:bodies[i]+'\n\n'})),
      {relativePath:'chapters/index.json',content:JSON.stringify(index)},
      ...['story/book_rules.md','story/outline/story_frame.md','story/outline/volume_map.md'].map(relativePath=>({relativePath,content:'Tide watch.'})),
      ...runtimeProjectionWrites('story/snapshots/1',first),...runtimeProjectionWrites('story/snapshots/2',first),
      ...runtimeProjectionWrites('story/snapshots/3',legacy),...runtimeProjectionWrites('story',legacy),
    ]});
    const before=await syncWorkSourceArtifacts({projectRoot:root,workId:bookId,accept:true});
    expect(await firstPendingChapterProjection(bookDir,index,await loadRuntimeStateSnapshot(bookDir))).toBe(2);
    expect(()=>applyRuntimeStateDelta({snapshot:first.snapshot,delta:delta(3,bodies[2]!)})).toThrow(expect.objectContaining({code:'STATE_PROJECTION_GAP',firstPendingChapter:2}));
    const runner=new PipelineRunner({projectRoot:root,model:'unused',client:{} as never});
    await expect(runner.writeNextChapter(bookId)).rejects.toMatchObject({code:'STATE_PROJECTION_GAP',recovery:{action:'longform__resync_chapter_state',parameters:{chapterNumber:2}}});
    let interrupt=true;const calls:number[]=[];
    const records: Array<{type:string;payload:Record<string,unknown>}> = [];
    const inEpisode = <T>(task:()=>T)=>withExecutionEvidence((type,payload)=>records.push({type,payload}),task,undefined,undefined,undefined,undefined,
      type=>records.filter(event=>event.type===type).map(event=>event.payload));
    const repair=(start=2)=>replayChapterProjections({projectRoot:root,bookDir,bookId,chapters:index,first:start,language:'en',project:async(c,baseline)=>{
      calls.push(c.number);expect(baseline.manifest.lastAppliedChapter).toBe(c.number-1);
      if(interrupt&&c.number===3)throw Object.assign(new Error('validator interrupted'),{code:'MODEL_EMPTY_RESPONSE'});
      const body=(await readFile(join(bookDir,paths[c.number-1]!),'utf8')).trimEnd();
      return next(baseline,c.number,body);
    }});
    await expect(repair()).rejects.toMatchObject({code:'MODEL_EMPTY_RESPONSE'});
    expect(await loadWorkManifest(root,bookId)).toEqual(before);
    expect((await loadRuntimeStateSnapshotAtChapter({bookDir,chapterNumber:2,language:'en'})).manifest.lastAppliedChapter).toBe(1);
    interrupt=false;expect(await inEpisode(()=>repair())).toEqual({rebuiltChapters:[2,3],reusedChapters:[]});expect(calls).toEqual([2,3,2,3]);
    const after=await loadWorkManifest(root,bookId);
    const authored=(m:typeof before)=>m.artifacts.filter(a=>a.revisions.some(r=>paths.some(path=>'source/'+path===r.path)));
    expect(authored(after)).toEqual(authored(before));
    const live=await loadRuntimeStateSnapshot(bookDir);
    expect(live.chapterSummaries.rows.map(r=>r.events)).toEqual(bodies);
    expect(await firstPendingChapterProjection(bookDir,index,live)).toBeUndefined();
    expect((await loadRuntimeStateSnapshotAtChapter({bookDir,chapterNumber:2,language:'en'})).manifest.lastAppliedChapter).toBe(2);
    expect((await state.loadChapterIndex(bookId)).map(c=>c.observations)).toEqual(index.map(c=>c.observations));
    const earlier=await retrieveMemorySelection({bookDir,chapterNumber:2,checkpointChapter:2,goal:'the tide',semanticSelector:async r=>r.candidates.map(c=>c.id)});
    expect(earlier.lookupSummaries.map(row=>row.chapter)).toEqual([1,2]);
    expect(await inEpisode(()=>repair(3))).toEqual({rebuiltChapters:[],reusedChapters:[3]});
    expect(calls).toEqual([2,3,2,3]);
    expect(await loadWorkManifest(root,bookId)).toEqual(after);
    await syncWorkSourceArtifacts({projectRoot:root,workId:bookId,accept:true,writes:[{relativePath:'works/'+bookId+'/source/'+paths[2],content:'The tide recedes.'}]});
    expect(await inEpisode(()=>repair(3))).toEqual({rebuiltChapters:[3],reusedChapters:[]});
    expect((await loadRuntimeStateSnapshot(bookDir)).chapterSummaries.rows.at(-1)?.events).toBe('The tide recedes.');
    expect(await repair(3)).toEqual({rebuiltChapters:[3],reusedChapters:[]});
  } finally {await rm(root,{recursive:true,force:true});}
});

it('exposes resync_chapter_state in unbound workspace-default sessions and resolves STATE_PROJECTION_GAP recovery to the callable tool',async()=>{
  const root=await mkdtemp(join(tmpdir(),'inkos-unbound-resync-')),bookId='bodyshop2047',state=new StateManager(root),bookDir=state.bookDir(bookId);
  try{
    await saveWorkManifest(root,createWorkManifest({id:bookId,title:'BodyShop2047',profileId:'longform-novel',language:'zh'}));
    const now=new Date().toISOString();
    await state.saveBookConfig(bookId,{id:bookId,title:'BodyShop2047',genre:'sci-fi',platform:'other',status:'active',language:'zh',
      targetChapters:20,chapterWordCount:5000,createdAt:now,updatedAt:now});
    await mkdir(join(bookDir,'chapters'),{recursive:true});
    const initial=await createInitialRuntimeState({bookDir,language:'zh'});
    await state.snapshotState(bookId,0);
    const ch1=buildRuntimeStateArtifactsFromSnapshot({snapshot:initial,language:'zh',delta:{
      chapter:1,factOps:{upsert:[],expire:[]},hookOps:{upsert:[],mention:[],resolve:[],defer:[]},newHookCandidates:[],
      chapterSummary:{chapter:1,title:'一',characters:'林恩',events:'到达',stateChanges:'',hookActivity:'',mood:'稳',chapterType:'叙事'},
    }});
    const index:ChapterMeta[]=[
      {number:1,title:'一',wordCount:10,createdAt:now,updatedAt:now,provenance:'generated',observations:[]},
      {number:2,title:'二',wordCount:12,createdAt:now,updatedAt:now,provenance:'generated',observations:[],
        pendingStateProjection:{status:'degraded',lastAppliedChapter:1,missingStages:['state-projection'],code:'STATE_PROJECTION_UNRESOLVED'}},
    ];
    await commitAtomicFileSet({rootDir:bookDir,writes:[
      {relativePath:'chapters/0001_一.md',content:'# 第1章 一\n\n到达。\n'},
      {relativePath:'chapters/0002_二.md',content:'# 第2章 二\n\n填表。\n'},
      {relativePath:'chapters/index.json',content:JSON.stringify(index,null,2)},
      ...['story/book_rules.md','story/outline/story_frame.md','story/outline/volume_map.md'].map(relativePath=>({relativePath,content:'BodyShop2047'})),
      ...runtimeProjectionWrites('story/snapshots/1',ch1),
      ...runtimeProjectionWrites('story/snapshots/2',ch1),
      ...runtimeProjectionWrites('story',ch1),
    ]});
    await syncWorkSourceArtifacts({projectRoot:root,workId:bookId,accept:true});
    const runner=new PipelineRunner({projectRoot:root,model:'unused',client:{} as never});
    const profile=createBuiltInWorkProfileRegistry(root).require('workspace-default');
    const registry=createProductionCapabilityRegistry({
      pipeline:runner,projectRoot:root,sessionId:'chat-1',profileId:'workspace-default',
      work:null,language:'zh',playWorldExists:false,sameSessionProposal:false,allowSystemFileRead:false,
    });
    const tools=createCapabilityPiTools({
      registry,profile,
      executeAction:async(capabilityId,actionId,parameters)=>registry.resolve(capabilityId,actionId).action.execute({
        projectRoot:root,episodeId:'ep-1',work:null,profile,
      },parameters),
    });
    const toolNames=tools.map(tool=>tool.name);
    expect(toolNames).toContain('adaptation__write_chapters');
    expect(toolNames).toContain('adaptation__resync_chapter_state');
    expect(toolNames).not.toContain('longform__resync_chapter_state');

    const writeTool=tools.find(tool=>tool.name==='adaptation__write_chapters')!;
    let caught:unknown;
    try{await writeTool.execute('call-1',{bookId,startChapterNumber:3,instruction:'继续写第3章'});}catch(error){caught=error;}
    expect(caught).toMatchObject({
      code:'STATE_PROJECTION_GAP',
      recovery:{action:'adaptation__resync_chapter_state',workId:bookId,parameters:{bookId,chapterNumber:2}},
    });

    // Also verify write_chapters exposes degraded pendingStateProjection + recovery through actionResultFacts.
    const degradedPipeline={
      runWithAgentContext:async<T>(_ctx:unknown,task:()=>Promise<T>)=>task(),
      writeChapters:async()=>[{
        chapterNumber:2,title:'二',wordCount:12,
        review:{summary:'ok',observations:[{code:'state-reconciliation:fact-96',category:'execution' as const,assessment:'issue' as const,summary:'Expire blank field',evidence:[]}]},
        pendingStateProjection:{status:'degraded' as const,lastAppliedChapter:1,missingStages:['state-projection' as const],code:'STATE_PROJECTION_UNRESOLVED'},
      }],
    } as unknown as PipelineRunner;
    const rawWrite=await createWriteChaptersTool(degradedPipeline,bookId).execute('call-2',{startChapterNumber:2,instruction:'写第2章'});
    expect(rawWrite.content[0]).toMatchObject({type:'text',text:expect.stringContaining('resync_chapter_state')});
    expect(actionResultFacts(rawWrite.details)).toMatchObject({
      pendingStateProjection:{status:'degraded',lastAppliedChapter:1,missingStages:['state-projection'],code:'STATE_PROJECTION_UNRESOLVED'},
      recovery:{action:'longform__resync_chapter_state',workId:bookId,parameters:{bookId,chapterNumber:2}},
    });
  }finally{await rm(root,{recursive:true,force:true});}
});
