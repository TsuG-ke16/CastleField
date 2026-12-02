// Pure animation evaluation. No audio, clocks, renderer, or mutable simulation state.
export const clamp=(x,a,b)=>Math.max(a,Math.min(b,x));
export const ease={linear:x=>x,smooth:x=>x*x*(3-2*x),in:x=>x*x*x,out:x=>1-(1-x)**3,hold:()=>0};
export function track(keys,t,fallback=0){if(!keys?.length)return fallback;if(t<=keys[0][0])return keys[0][1];for(let i=1;i<keys.length;i++){const a=keys[i-1],b=keys[i];if(t<=b[0]){const u=clamp((t-a[0])/(b[0]-a[0]),0,1);return a[1]+(b[1]-a[1])*(ease[a[2]]||ease.smooth)(u);}}return keys.at(-1)[1];}
export function segment(motions,motion,time,demo=false){if(!demo)return {name:motion,t:time,start:0,motion:motions[motion]};const steps=[['summon',0],['heavy',1.6],['victory',1.6+motions.heavy.duration]];let step=steps[0];for(const s of steps)if(time>=s[1])step=s;return{name:step[0],t:time-step[1],start:step[1],motion:motions[step[0]]};}
export function eventsFor(motions,motion,demo){if(!demo)return(motions[motion].events||[]).map((e,i)=>({...e,id:`${motion}:${i}`}));return['summon','heavy','victory'].flatMap((n,i)=>{const start=[0,1.6,1.6+motions.heavy.duration][i];return(motions[n].events||[]).map((e,j)=>({...e,time:e.time+start,id:`${n}:${j}`}));});}
export function crossed(events,a,b){return b>a?events.filter(e=>e.time>a&&e.time<=b):[];}
export class Transport{
constructor(){this.time=0;this.playing=true;this.freeze=0;this.fired=0;}
seek(t,duration){this.time=clamp(t,0,duration);this.freeze=0;this.playing=false;return [];}
advance(dt,duration,speed,loop,events){if(!this.playing||dt<=0)return[];if(this.freeze>0){const used=Math.min(dt,this.freeze);this.freeze-=used;dt-=used;if(dt<=0)return[];}const end=this.time+dt*speed;let next=Math.min(end,duration);const hits=crossed(events,this.time,next);const stop=hits.find(e=>e.type==='hit');if(stop){next=stop.time;this.freeze=stop.stop||.065;}const result=hits.filter(e=>e.time<=next);this.time=next;this.fired+=result.length;if(!stop&&end>=duration){if(loop){const overflow=end-duration;this.time=overflow%duration;result.push(...crossed(events,-Number.EPSILON,this.time));}else this.playing=false;}return result;}
}
export function ik2(x,y,l1,l2,bend=1,limits={shoulder:[-Math.PI,Math.PI],elbow:[-3,3]}){const d=clamp(Math.hypot(x,y),.001,l1+l2-.001);const elbow=clamp(bend*Math.acos(clamp((d*d-l1*l1-l2*l2)/(2*l1*l2),-1,1)),...limits.elbow);const shoulder=clamp(wrap(Math.atan2(y,x)-Math.atan2(l2*Math.sin(elbow),l1+l2*Math.cos(elbow))-Math.PI/2),...limits.shoulder);return{shoulder,elbow,x:-l1*Math.sin(shoulder)-l2*Math.sin(shoulder+elbow),y:l1*Math.cos(shoulder)+l2*Math.cos(shoulder+elbow)};}
export const wrap=a=>Math.atan2(Math.sin(a),Math.cos(a));
export function blendAngle(a,b,u){return a+wrap(b-a)*u;}
// Analytic damped impulse response sampled from authored acceleration. Same t always same result.
export function secondary(keys,t){let y=0;for(let s=Math.max(0,t-1.2);s<t;s+=1/120){const h=1/120,v=(track(keys,s+h)-2*track(keys,s)+track(keys,s-h))/(h*h),age=t-s;y+=-v*Math.exp(-5*age)*Math.sin(9*age)/9*h;}return clamp(y,-.8,.8);}
export function footAt(t,duration,side,speed,stride){const q=t/duration+(side? .5:0),cycle=Math.floor(q),u=q-cycle;const stance=.62;const anchor=(cycle+.5)*stride-(side?.5*stride:0);if(u<stance)return{x:anchor,y:0,grounded:true};const v=(u-stance)/(1-stance);return{x:anchor+stride*(v*v*(3-2*v)),y:-Math.sin(v*Math.PI)*(speed>100?34:19),grounded:false};}
export function evaluate(motions,selection,time,demo=false,ikWeight=1){const seg=segment(motions,selection,time,demo),m=seg.motion,t=seg.t,read=(id,v=0)=>track(m.tracks[id],t,v);const pose={name:seg.name,t,rootX:read('root.x'),rootY:read('root.y'),body:read('body'),head:read('head'),hand:{x:read('hand.x',3),y:read('hand.y',-173)},blade:read('blade',0),frontFoot:{x:read('foot.front.x',-20),y:read('foot.front.y')},backFoot:{x:read('foot.back.x',26),y:read('foot.back.y')},joints:{},ikWeight,alpha:1};
if(seg.name==='walk'||seg.name==='run'){const stride=seg.name==='run'?135:65,speed=stride/m.duration;pose.rootX=t*speed;pose.rootY=-Math.abs(Math.sin(t/m.duration*2*Math.PI))*(seg.name==='run'?9:3);for(const [key,side]of [['frontFoot',0],['backFoot',1]]){const foot=footAt(t,m.duration,side,speed,stride);pose[key]={x:foot.x-pose.rootX,y:foot.y};}pose.body+=seg.name==='run'?.13:.025;}
if(['attack','heavy','thrust'].includes(seg.name)){
 const hit=m.events.find(e=>e.type==='hit')?.time??.6,stepEnd=seg.name==='heavy'?100:seg.name==='thrust'?90:72;
 const frontWorld=track([[0,-20],[hit-.22,-20,'smooth'],[hit,stepEnd,'smooth'],[m.duration*.66,stepEnd,'smooth'],[m.duration,-20]],t);
 pose.frontFoot.x=frontWorld-pose.rootX;pose.backFoot.x=26-pose.rootX;
}
// Lower the pelvis before solving so planted feet remain within limb reach.
for(const [foot,hipX]of [[pose.frontFoot,-16],[pose.backFoot,19]]){const dx=foot.x-hipX,reach=133.5;pose.rootY=Math.max(pose.rootY,133-Math.sqrt(Math.max(1,reach*reach-dx*dx))+foot.y);}
for(const [id,keys]of Object.entries(m.tracks))if(!id.includes('.'))pose.joints[id]=track(keys,t);
if(seg.name==='summon')pose.alpha=clamp(t*1.3,0,1);if(seg.name==='death')pose.alpha=clamp(1-(t-1.1)/.8,0,1);
pose.secondary=secondary(m.tracks.body,t);pose.breath=Math.sin(t*Math.PI*2/3)*1.2;pose.blink=Math.abs((t%3.7)-3.45)<.07;
const evt=(m.events||[]).find(e=>e.type==='hit');pose.hitAge=evt?t-evt.time:-100;pose.absoluteHit=evt?evt.time+seg.start:undefined;return pose;}
