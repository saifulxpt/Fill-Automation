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
test('challenge goes directly to Buster without clicking checkbox again',async()=>{
 let robot=0,buster=0;
 const env={locateBusterFrame(){},chrome:{scripting:{executeScript:async()=>[{result:{url:'challenge'}}]}},tryWidgetMouseClick:async()=>{robot++;},tryBusterClick:async()=>{buster++;return 'Sent one browser mouse click to Buster';}};
 vm.runInNewContext(source,env);
 assert.match(await env.tryRobotCheckbox(1),/Buster/);assert.equal(robot,0);assert.equal(buster,1);
});
test('checkbox click waits for challenge before triggering Buster',async()=>{
 let calls=0,robot=0,buster=0;
 const env={locateBusterFrame(){},chrome:{scripting:{executeScript:async()=>[{result:++calls===1?null:{url:'challenge'}}]}},tryWidgetMouseClick:async()=>{robot++;return 'Sent one browser mouse click to the robot checkbox.';},tryBusterClick:async()=>{buster++;return 'Sent one browser mouse click to Buster';}};
 vm.runInNewContext(source,env);
 assert.match(await env.tryRobotCheckbox(1),/Buster/);assert.equal(robot,1);assert.equal(buster,1);
});
test('failed mouse click stops without trying Buster',async()=>{
 let buster=0;
 const env={locateBusterFrame(){},chrome:{scripting:{executeScript:async()=>[{result:null}]}},tryWidgetMouseClick:async()=> 'Robot checkbox click stopped: permission missing',tryBusterClick:async()=>{buster++;}};
 vm.runInNewContext(source,env);
 assert.match(await env.tryRobotCheckbox(1),/stopped/);assert.equal(buster,0);
});
