const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const path=require('node:path');
const read=name=>fs.readFileSync(path.join(__dirname,'..',name),'utf8');
function mailbox(address='mine@1sec.email',rows=[],loading=false){
 const visible={getClientRects:()=>[1]};
 const inbox={...visible,textContent:loading?'Loading inbox...':'Inbox',querySelectorAll:()=>rows};
 const env={location:{origin:'https://1sec.email'},getComputedStyle:()=>({visibility:'visible'}),fetch:()=>{throw Error('Unexpected API request');},document:{querySelectorAll:()=>[{...visible,textContent:address}],querySelector:()=>inbox}};
 vm.runInNewContext(read('temp-mail.js'),env);return env;
}
function row(subject,text,disabled=false){
 return {getClientRects:()=>[1],getAttribute:()=>disabled?'true':'false',textContent:subject+' '+text,querySelector:()=>({textContent:subject}),querySelectorAll:()=>[{textContent:text}]};
}
test('reads rendered message preview without an API request',async()=>{
 const env=mailbox('mine@1sec.email',[row('Email verification','Verification code: 012345')]);
 const result=await env.readMailboxPage('mine@1sec.email');
 assert.equal(result.emails.length,1);assert.equal(result.emails[0].text,'Verification code: 012345');
});
test('another mailbox is never read',async()=>{
 const result=await mailbox().readMailboxPage('other@1sec.email');assert.equal(result.mismatch,true);
});
test('blank address and loading inbox are treated as pending',async()=>{
 const blank=await mailbox('').readMailboxPage('mine@1sec.email');assert.equal(blank.pending,true);
 const loading=await mailbox('mine@1sec.email',[],true).readMailboxPage('mine@1sec.email');assert.equal(loading.pending,true);assert.equal(loading.emails.length,0);
});
test('empty inbox placeholder is excluded from messages',async()=>{
 const result=await mailbox('mine@1sec.email',[row('Awaiting Emails','Your mailbox is live',true)]).readMailboxPage('mine@1sec.email');assert.equal(result.emails.length,0);
});
test('message identity stays stable for baseline exclusion',async()=>{
 const env=mailbox('mine@1sec.email',[row('Verification','OTP: 123456')]);
 assert.equal((await env.readMailboxPage('mine@1sec.email')).emails[0].id,(await env.readMailboxPage('mine@1sec.email')).emails[0].id);
});
test('rendered preview can feed the existing OTP extractor',async()=>{
 const env=mailbox('mine@1sec.email',[row('Verification','Verification code: 012345')]);vm.runInNewContext(read('verification.js'),env);
 const result=await env.readMailboxPage('mine@1sec.email');assert.equal(env.extractVerificationCode(result.emails),'012345');
});
test('worker uses only DOM inspection of the existing tab',async()=>{
 let request;const env={importScripts(){},readMailboxPage(){},chrome:{runtime:{onMessage:{addListener(){}}},tabs:{query:async()=>[{id:2}]},scripting:{executeScript:async value=>{request=value;return [{result:{emails:[]}}];}}}};
 vm.runInNewContext(read('background.js'),env);assert.equal((await env.readInbox('mine@1sec.email')).length,0);assert.equal(request.world,undefined);assert.equal(request.target.tabId,2);
});
