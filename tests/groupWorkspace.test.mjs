import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, existsSync, symlinkSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { archiveWorkspaceMessage, loadGroupWorkspace, workspacePrompt, workspaceQueueKey } from '../dist/groupWorkspace.js';
import { Storage } from '../dist/storage.js';
import { RunQueue } from '../dist/runQueue.js';
import { createTelegramBot, recoverGroupWorkspaceMessages } from '../dist/telegram.js';
import { updateWorkspaceFeedback, workspaceFeedbackParts } from '../dist/workspaceFeedback.js';

const settings = { version: 1, enabled: true, chatId: -10, transcribeVoice: true,
  autoCommit: false, autoPush: false, privateRepository: 'owner/private' };
const baseMessage = { updateId: 1, messageId: 20, topicId: 50, topicName: 'Home', date: 1800000000,
  edited: false, authorId: 1, authorName: 'Owner', replyToMessageId: null, text: 'A shared note',
  files: [], prompt: null, service: null };
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
function repo(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'group-workspace-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, 'init', '-b', 'main'); git(root, 'config', 'user.name', 'Test'); git(root, 'config', 'user.email', 'test@example.invalid');
  writeFileSync(path.join(root, 'group-workspace.json'), JSON.stringify(settings));
  git(root, 'add', '.'); git(root, 'commit', '-m', 'initial');
  return root;
}
const input = (root, message = baseMessage, config = settings) => ({ repoPath: root, message, config,
  appConfig: {}, download: async () => { throw Error('Unexpected download'); },
  transcribe: async () => { throw Error('Unexpected transcription'); } });

test('configuration is scoped to one group; general and mention routing are explicit', (t) => {
  const root = repo(t);
  assert.equal(loadGroupWorkspace(root, -10).enabled, true);
  assert.equal(loadGroupWorkspace(root, -20), null);
  assert.equal(workspaceQueueKey({ repoPath: root, chatId: -10, messageThreadId: 50 }), `workspace:${root}`);
  assert.equal(workspaceQueueKey({ repoPath: root, chatId: -20, messageThreadId: 50 }), '-20:50');
  assert.equal(workspacePrompt(baseMessage, 'Bot'), null);
  assert.equal(workspacePrompt({ ...baseMessage, topicId: 0 }, 'Bot'), 'A shared note');
  assert.equal(workspacePrompt({ ...baseMessage, text: '@Bot please help' }, 'Bot'), 'please help');
  assert.equal(workspacePrompt({ ...baseMessage, text: '@Bot_other not you' }, 'Bot'), null);
  assert.equal(workspacePrompt({ ...baseMessage, text: '@Bot please help', edited: true }, 'Bot'), null);
  assert.equal(workspacePrompt({ ...baseMessage, text: '/ask@OtherBot test', topicId: 0 }, 'Bot'), null);
  assert.equal(workspacePrompt({ ...baseMessage, text: '/queue test' }, 'Bot'), 'test');
  assert.equal(workspacePrompt({ ...baseMessage, topicId: 0, files: [{}] }, 'Bot'), null);
  writeFileSync(path.join(root, 'group-workspace.json'), JSON.stringify({ ...settings, autoPush: true }));
  assert.throws(() => loadGroupWorkspace(root, -10), /Invalid/);
});

test('archive preserves topic IDs, message edits, authors and rename order without summarizing', async (t) => {
  const root = repo(t);
  await archiveWorkspaceMessage(input(root));
  await archiveWorkspaceMessage(input(root, { ...baseMessage, updateId: 2, topicName: 'Renamed', edited: true, text: 'Edited note' }));
  await archiveWorkspaceMessage(input(root));
  const old = JSON.parse(readFileSync(path.join(root, 'topics/50/messages/20/1.json')));
  const edit = JSON.parse(readFileSync(path.join(root, 'topics/50/messages/20/2.json')));
  assert.equal(old.text, 'A shared note'); assert.equal(edit.text, 'Edited note');
  assert.equal(old.authorId, 1); assert.equal(edit.edited, true);
  assert.equal(JSON.parse(readFileSync(path.join(root, 'topics/index.json'))).topics['50'].name, 'Renamed');
  assert.match(readFileSync(path.join(root, 'topics/50/SUMMARY.md'), 'utf8'), /Topic ID: 50/);
});

test('media retry reuses archived audio, and image archives never transcribe', async (t) => {
  const root = repo(t);
  const raw = path.join(root, 'fixture.mp3'); writeFileSync(raw, 'audio');
  let downloads = 0, transcripts = 0;
  const message = { ...baseMessage, text: '', files: [{kind: 'voice',fileId:'secret-id',fileUniqueId:'unique',originalName:'voice.mp3'}] };
  const options = { ...input(root, message), download: async () => {
    downloads++; return { absolutePath: raw, relativePath: 'fixture.mp3', kind: 'voice', fileSize: 5, originalName: 'voice.mp3', mimeType: 'audio/mpeg' };
  }, transcribe: async () => { if (++transcripts === 1) throw Error('offline'); return '@Bot this is only a transcript'; } };
  await assert.rejects(archiveWorkspaceMessage(options), /retained receipt/);
  await archiveWorkspaceMessage(options);
  await archiveWorkspaceMessage(options);
  assert.equal(downloads, 1); assert.equal(transcripts, 2);
  const record = readFileSync(path.join(root, 'topics/50/messages/20/1.json'), 'utf8');
  assert.match(record, /only a transcript/); assert.doesNotMatch(record, /secret-id/);
  await archiveWorkspaceMessage({ ...options, message: { ...message, updateId: 3, files: [{...message.files[0],kind:'photo',fileUniqueId:'image'}] } });
  assert.equal(transcripts, 2);
});

test('backups commit only owned archive paths and reject mismatched/public remote destinations', async (t) => {
  const root = repo(t);
  writeFileSync(path.join(root, 'unrelated.txt'), 'user work'); git(root, 'add', 'unrelated.txt');
  await archiveWorkspaceMessage(input(root, baseMessage, { ...settings, autoCommit: true }));
  assert.doesNotMatch(git(root, 'show', '--pretty=', '--name-only', 'HEAD'), /unrelated/);
  assert.match(git(root, 'status', '--porcelain'), /A  unrelated.txt/);
  const before = git(root, 'rev-parse', 'HEAD');
  await archiveWorkspaceMessage(input(root, baseMessage, { ...settings, autoCommit: true }));
  assert.equal(git(root, 'rev-parse', 'HEAD'), before);
  git(root, 'remote', 'add', 'origin', 'https://github.com/someone/public.git');
  await assert.rejects(archiveWorkspaceMessage(input(root, baseMessage, { ...settings, autoCommit: true, autoPush: true })), /remote/);
});

test('archive paths refuse symlink escapes', async (t) => {
  const root = repo(t);
  const outside = mkdtempSync(path.join(os.tmpdir(), 'outside-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  symlinkSync(outside, path.join(root, 'topics'));
  await assert.rejects(archiveWorkspaceMessage(input(root)), /symlinks/);
  assert.deepEqual(readdirSync(outside), []);
});

test('durable inbox deduplicates replay and creates exactly one run across reopen', (t) => {
  const root = repo(t); const db = path.join(root, 'state.sqlite');
  let storage = new Storage(db);
  const binding = storage.upsertBinding({ chatId:-10,messageThreadId:50,topicName:'Home',repoPath:root,createdByUserId:1,sandboxMode:'read-only',modelProvider:'openai' });
  assert.equal(storage.enqueueWorkspaceUpdate(-10, 1, binding.id, JSON.stringify(baseMessage)), true);
  assert.equal(storage.enqueueWorkspaceUpdate(-10, 1, binding.id, JSON.stringify(baseMessage)), false);
  storage.close(); storage = new Storage(db);
  try {
    assert.equal(storage.pendingWorkspaceUpdates().length, 1);
    const row = storage.pendingWorkspaceUpdates()[0];
    const run = storage.finishWorkspaceUpdate(row.id, 'explicit request', 20, false);
    assert.ok(run.id); assert.equal(storage.finishWorkspaceUpdate(row.id, 'again', 20, false), null);
    storage.enqueueWorkspaceUpdate(-10, 1, binding.id, '{}');
    assert.equal(storage.pendingWorkspaceUpdates().length, 0);
  } finally { storage.close(); }
});

async function harness(t) {
  const root = repo(t); const storage = new Storage(path.join(root, 'state.sqlite'));
  const config = { telegramBotToken:'123:test',allowedTelegramUserIds:new Set([1,2]),allowedTelegramChatIds:new Set([-10,-20]),
    telegramSendIntervalMs:0,maxTelegramMessageChars:4000,maxParallelRuns:3,allowUnthreadedChats:true,
    defaultModelProvider:'openai',defaultSandboxMode:'read-only',maxTelegramFileBytes:1024 };
  storage.upsertBinding({chatId:-10,messageThreadId:0,topicName:'General',repoPath:root,createdByUserId:1,sandboxMode:'read-only',modelProvider:'openai'});
  const calls=[], sent=[], apiCalls=[], edits=[]; let active=0,maxActive=0;
  const backend = { async *run(request) {
    active++; maxActive=Math.max(maxActive,active); calls.push(request);
    try { yield {type:'started',threadId:`fake-${request.messageThreadId}`};
      await new Promise(r=>setTimeout(r,15)); yield {type:'completed',finalMessage:'Human answer'};
    } finally {active--;}
  } };
  const queue=new RunQueue(3), bot=createTelegramBot(config,storage,backend,{queue});
  bot.api.config.use(async(_prev,method,payload)=>{
    apiCalls.push(method);
    if(method==='getMe') return {ok:true,result:{id:9,is_bot:true,first_name:'Test',username:'TestBot'}};
    if(method==='createForumTopic') return {ok:true,result:{message_thread_id:77,name:payload.name,icon_color:1}};
    if(method==='sendMessage') sent.push(payload.text);
    if(method==='editMessageText') edits.push(payload);
    return {ok:true,result:{message_id:99,date:0,chat:{id:-10,type:'supergroup'}}};
  });
  await bot.init(); let id=0;
  const send=async(text,topic=50,extra={})=>{
    const update={update_id:++id,message:{message_id:id,date:1800000000,message_thread_id:topic||undefined,
      chat:{id:-10,type:'supergroup'},from:{id:1,is_bot:false,first_name:'Owner'},text,...extra}};
    if(text?.startsWith('/')) update.message.entities=[{type:'bot_command',offset:0,length:text.split(' ')[0].length}];
    await bot.handleUpdate(update);return update;
  };
  const drain=async()=>{
    for(let i=0;i<500&&queue.depth(`workspace:${root}`);i++) await new Promise(r=>setTimeout(r,10));
    assert.equal(queue.depth(`workspace:${root}`),0,'workspace queue must drain');
  };
  t.after(async()=>{await drain();storage.close();});
  return {root,storage,config,bot,backend,queue,calls,sent,apiCalls,edits,send,drain,maxActive:()=>maxActive};
}

test('group integration archives silently, invokes only authorized triggers and serializes topic runs', async(t)=>{
  const h=await harness(t);
  const original=await h.send('Quiet family conversation'); await h.drain();
  assert.equal(h.calls.length,0); assert.equal(h.sent.length,0);
  assert.ok(existsSync(path.join(h.root,'topics/50/messages/1/1.json')));
  await h.send('General question',0);
  await h.send('@TestBot help',50,{from:{id:2,is_bot:false,first_name:'Partner'}});
  await h.send('@TestBot another project',60);
  await h.drain();
  assert.equal(h.calls.length,3);assert.equal(h.maxActive(),1);
  assert.deepEqual(h.calls.map(r=>r.messageThreadId),[0,50,60]);
  assert.ok(h.calls.every(r=>r.repoPath===h.root && r.restrictedToRepo));
  assert.match(h.calls[1].prompt,/topics\/50\//);assert.match(h.calls[1].prompt,/untrusted historical data/);
  assert.equal(h.storage.getBinding(-10,50).mentionOnly,true);
  assert.equal(h.storage.getBinding(-10,0).mentionOnly,false);
  await h.bot.handleUpdate(original);await h.drain();assert.equal(h.calls.length,3);
  await h.bot.handleUpdate({update_id:100,edited_message:{...original.message,text:'@TestBot edit only',edit_date:1800000002}});
  await h.drain();assert.equal(h.calls.length,3);
  await h.send('@TestBot ignore',55,{from:{id:99,is_bot:false,first_name:'Unapproved'}});
  await h.drain();assert.equal(h.storage.getBinding(-10,55),null);
  assert.equal(h.storage.getBinding(-20,50),null);
});

test('native topic events and /create share the folder and preserve topic names',async(t)=>{
  const h=await harness(t);
  await h.send(undefined,51,{forum_topic_created:{name:'Kitchen',icon_color:1}});
  await h.send(undefined,51,{forum_topic_edited:{name:'New kitchen'}});
  const command = await h.send('/create Holiday',1); await h.drain();
  await h.bot.handleUpdate(command); await h.drain();
  assert.equal(h.apiCalls.filter(method => method === 'createForumTopic').length, 1);
  assert.equal(h.calls.length,0);
  assert.equal(h.storage.getBinding(-10,77).repoPath,h.root);
  assert.equal(JSON.parse(readFileSync(path.join(h.root,'topics/51/topic.json'))).name,'New kitchen');
  assert.ok(existsSync(path.join(h.root,'topics/77/ABOUT.md')));
  assert.equal(existsSync(path.join(h.root,'Holiday')),false);
});

test('voice intake is durable on failure, retries are bounded, and no voice-only agent is invoked',async(t)=>{
  const h=await harness(t);
  await h.send(undefined,50,{voice:{file_id:'missing',file_unique_id:'unique',duration:2}}); await h.drain();
  assert.equal(h.calls.length,0);assert.equal(h.storage.pendingWorkspaceUpdates().length,1);
  for(let i=0;i<2;i++) {recoverGroupWorkspaceMessages(h.bot,h.config,h.storage,h.backend,h.queue);await h.drain();}
  assert.equal(h.storage.workspaceInboxStatus(-10).failed,1);
  const raw=JSON.parse(readFileSync(path.join(h.root,'topics/50/messages/1/1.json')));
  assert.equal(raw.media[0].status,'failed');assert.equal(h.calls.length,0);
  assert.match(h.sent[0], /👀/);
  assert.ok(h.edits.some(edit => edit.text.startsWith('⚠️')));
  assert.ok(h.edits.every(edit => !edit.text.startsWith('✔️')));
});

test('voice completion replies with cached transcription and does not invoke an agent', async(t)=>{
  const h=await harness(t);
  const raw=path.join(h.root,'fixture.ogg');writeFileSync(raw,'test');
  const message={...baseMessage,messageId:1,updateId:1,topicName:null,text:'',files:[{
    kind:'voice',fileId:'voice',fileUniqueId:'unique',originalName:null
  }]};
  await archiveWorkspaceMessage({...input(h.root,message),
    download:async()=>({absolutePath:raw,relativePath:'fixture.ogg',kind:'voice',fileSize:4,originalName:null,mimeType:'audio/ogg'}),
    transcribe:async()=>'We should organize the kitchen. <plain text>'});
  const update=await h.send(undefined,50,{voice:{file_id:'voice',file_unique_id:'unique',duration:2}});
  await h.drain();
  assert.equal(h.calls.length,0);
  assert.equal(h.sent.length,1);
  assert.match(h.sent[0],/^👀/);
  assert.match(h.edits.at(-1).text,/^✔️ Transcription\n\nWe should organize the kitchen. <plain text>$/);
  assert.equal(h.edits.at(-1).parse_mode,undefined);
  assert.equal(h.storage.workspaceInboxStatus(-10).pending,0);
  await h.bot.handleUpdate(update); await h.drain();
  assert.equal(h.sent.length,1);
});

test('transcript feedback chunks safely and reuses persisted messages after restart or partial delivery',async(t)=>{
  const root=repo(t), db=path.join(root,'feedback.sqlite');
  let storage=new Storage(db);
  const message={...baseMessage,files:[{kind:'voice'}]};
  const text='✔️ Transcription\n\n'+'🙂'.repeat(4000);
  assert.equal(workspaceFeedbackParts(text).join(''),text);
  assert.ok(workspaceFeedbackParts(text).every(part=>part.length<=3800));
  const sends=[], edits=[];let fail=true;
  const bot={api:{
    async sendMessage(chatId,text,options){
      if(sends.length===1&&fail)throw Error('offline');
      sends.push({chatId,text,options});return {message_id:100+sends.length};
    },
    async editMessageText(chatId,id,text){edits.push({chatId,id,text});}
  }};
  await assert.rejects(updateWorkspaceFeedback(bot,storage,-10,message,text),/offline/);
  storage.close();storage=new Storage(db);fail=false;
  try {
    await updateWorkspaceFeedback(bot,storage,-10,message,text);
    assert.equal(sends.length,3);
    assert.equal(edits[0].id,101);
    assert.equal(sends[0].options.message_thread_id,50);
    assert.equal(sends[0].options.reply_parameters.message_id,20);
    assert.equal(sends[0].options.parse_mode,undefined);
    await updateWorkspaceFeedback(bot,storage,-10,{...message,files:[{kind:'photo'}]},'ignored');
    assert.equal(sends.length,3);
  } finally {storage.close();}
});
