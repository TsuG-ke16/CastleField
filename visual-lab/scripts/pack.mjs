import sharp from 'sharp';import fs from 'node:fs/promises';
for(const name of ['knight','fx','costume']){
const src=`public/art/${name}-source.png`;const meta=await sharp(src).metadata();console.log(name,meta.width,meta.height,'alpha',meta.hasAlpha);
const frames={},parts=[];
for(let i=0;i<16;i++){
const cw=Math.floor(meta.width/4),ch=Math.floor(meta.height/4);
const xs=name==='knight'?[0,315,632,944,1261]:[0,cw,cw*2,cw*3,meta.width],ys=name==='knight'?[0,306,600,889,1247]:[0,ch,ch*2,ch*3,meta.height],col=i%4,row=Math.floor(i/4);
let pipe=sharp(src).extract({left:xs[col]+6,top:ys[row]+6,width:xs[col+1]-xs[col]-12,height:ys[row+1]-ys[row]-12});
if(name==='knight'){const {data,info}=await pipe.ensureAlpha().raw().toBuffer({resolveWithObject:true});for(let p=0;p<data.length;p+=4)if(data[p+3]<145)data[p+3]=0;pipe=sharp(data,{raw:info});}
if(name==='costume'){
const {data,info}=await pipe.ensureAlpha().raw().toBuffer({resolveWithObject:true});
const seen=new Uint8Array(info.width*info.height),queue=[];
function push(x,y){if(x<0||y<0||x>=info.width||y>=info.height)return;const k=y*info.width+x;if(seen[k])return;const p=k*4;if(Math.min(data[p],data[p+1],data[p+2])<210)return;seen[k]=1;queue.push(k);}
for(let x=0;x<info.width;x++){push(x,0);push(x,info.height-1);}for(let y=0;y<info.height;y++){push(0,y);push(info.width-1,y);}for(let j=0;j<queue.length;j++){const k=queue[j],x=k%info.width,y=Math.floor(k/info.width);data[k*4+3]=0;push(x-1,y);push(x+1,y);push(x,y-1);push(x,y+1);}pipe=sharp(data,{raw:info});
}
if(name==='fx'){const {data,info}=await pipe.ensureAlpha().raw().toBuffer({resolveWithObject:true});for(let p=0;p<data.length;p+=4){const lo=Math.min(data[p],data[p+1],data[p+2]),hi=Math.max(data[p],data[p+1],data[p+2]);const a=lo>190&&hi-lo<25?0:Math.min(255,(255-lo)*3);data[p+3]=Math.min(data[p+3],a);}pipe=sharp(data,{raw:info});}
const b=await pipe.trim({threshold:15}).resize({width:244,height:244,fit:'inside'}).png().toBuffer();const m=await sharp(b).metadata();const x=i%4*256+6,y=Math.floor(i/4)*256+6;parts.push({input:b,left:x,top:y});frames[i]={frame:{x,y,w:m.width,h:m.height}};
await fs.mkdir(`public/art/${name}-parts`,{recursive:true});await fs.writeFile(`public/art/${name}-parts/${i}.png`,b);
}
await sharp({create:{width:1024,height:1024,channels:4,background:'#00000000'}}).composite(parts).webp({lossless:true}).toFile(`public/art/${name}-atlas.webp`);
await fs.writeFile(`public/art/${name}-atlas.json`,JSON.stringify({frames,meta:{image:`${name}-atlas.webp`,scale:1}},null,2));
}
await sharp('public/art/directions.png').resize({width:1536,withoutEnlargement:true}).webp({quality:90}).toFile('public/art/directions.webp');
