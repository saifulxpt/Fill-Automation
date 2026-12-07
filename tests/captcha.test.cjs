const {test}=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const path=require('node:path');
const source=fs.readFileSync(path.join(__dirname,'../captcha.js'),'utf8');
test('locates checkbox center without clicking JavaScript',()=>{
 let clicks=0;
 const checkbox={getClientRects:()=>[1],getAttribute:()=>null,getBoundingClientRect:()=>({left:10,top:20,width:28,height:28}),click:()=>clicks++};
 const env={location:{href:'https://www.google.com/recaptcha/api2/anchor?k=test'},window:{},document:{querySelector:()=>checkbox,elementFromPoint:()=>checkbox}};
 vm.runInNewContext(source,env);
 const point=env.locateRobotButton();assert.equal(point.x,24);assert.equal(point.y,34);assert.equal(clicks,0);
});
// The anchor frame getAllFrames reports; its status call confirms the checkbox is now checked.
const ANCHOR_FRAME={url:'https://www.google.com/recaptcha/api2/anchor?k=test',frameId:2};
function routeExecuteScript(opts,onBframe){
 const fn=opts.func,str=typeof fn==='function'?fn.toString():'';
 if(fn.name==='locateBusterFrame') return [{result:onBframe()}];
 if(/recaptcha-anchor/.test(str)) return [{result:true}];              // checkbox cleared / now checked
 if(/sign/i.test(str)&&/complete/i.test(str)) return [{result:true}];  // "Sign up complete" was clicked
 return [{result:null}];
}
test('challenge present: goes straight to Buster (no checkbox click), then auto-clicks Sign up complete',async()=>{
 let robot=0,buster=0;
 const env={locateBusterFrame(){},chrome:{
  scripting:{executeScript:async(opts)=>routeExecuteScript(opts,()=>({url:'challenge'}))},
  webNavigation:{getAllFrames:async()=>[ANCHOR_FRAME]}
 },tryWidgetMouseClick:async()=>{robot++;return 'Sent one browser mouse click to the robot checkbox.';},tryBusterClick:async()=>{buster++;return 'Sent one browser mouse click to Buster';}};
 vm.runInNewContext(source,env);
 assert.match(await env.tryRobotCheckbox(1),/Sign up complete/);assert.equal(robot,0);assert.equal(buster,1);
});
test('no challenge yet: clicks the checkbox, waits for the challenge, then Buster and Sign up complete',async()=>{
 let bframe=0,robot=0,buster=0;
 const env={locateBusterFrame(){},chrome:{
  scripting:{executeScript:async(opts)=>routeExecuteScript(opts,()=>(++bframe===1?null:{url:'challenge'}))},
  webNavigation:{getAllFrames:async()=>[ANCHOR_FRAME]}
 },tryWidgetMouseClick:async()=>{robot++;return 'Sent one browser mouse click to the robot checkbox.';},tryBusterClick:async()=>{buster++;return 'Sent one browser mouse click to Buster';}};
 vm.runInNewContext(source,env);
 assert.match(await env.tryRobotCheckbox(1),/Sign up complete/);assert.equal(robot,1);assert.equal(buster,1);
});
test('failed mouse click stops without trying Buster',async()=>{
 let buster=0;
 const env={locateBusterFrame(){},chrome:{scripting:{executeScript:async()=>[{result:null}]}},tryWidgetMouseClick:async()=> 'Robot checkbox click stopped: permission missing',tryBusterClick:async()=>{buster++;}};
 vm.runInNewContext(source,env);
 assert.match(await env.tryRobotCheckbox(1),/stopped/);assert.equal(buster,0);
});
