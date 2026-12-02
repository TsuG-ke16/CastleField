import sharp from 'sharp';import fs from 'node:fs/promises';
const base='public/art/phase2';
for(const [name,cols,rows,size]of [['parts',4,4,320],['sequence',8,4,224],['elements',6,6,224],['face',2,2,192]]){
try{await fs.access(`${base}/${name}-source.png`);}catch{continue;}
const meta=await sharp(`${base}/${name}-source.png`).metadata(),parts=[],frames={};
// Generated knight rows are not exactly equally spaced; measured boundaries.
const ys=name==='parts'?[0,310,615,899,1247]:Array.from({length:rows+1},(_,i)=>Math.round(i*meta.height/rows));
for(let i=0;i<cols*rows;i++){const x=Math.round(i%cols*meta.width/cols),x2=Math.round((i%cols+1)*meta.width/cols),row=Math.floor(i/cols);let pipe=sharp(`${base}/${name}-source.png`).extract({left:x+5,top:ys[row]+5,width:x2-x-10,height:ys[row+1]-ys[row]-10});
if(name==='parts'||name==='face'){const {data,info}=await pipe.ensureAlpha().raw().toBuffer({resolveWithObject:true});for(let p=0;p<data.length;p+=4){if(data[p+3]<150||(data[p]>180&&data[p+2]>180&&data[p+1]<90))data[p+3]=0;}pipe=sharp(data,{raw:info});}
if(name==='parts'||name==='face')pipe=pipe.trim({threshold:12});
const buffer=await pipe.resize({width:size-12,height:size-12,fit:'inside'}).png().toBuffer();const m=await sharp(buffer).metadata();const left=i%cols*size+6,top=Math.floor(i/cols)*size+6;parts.push({input:buffer,left,top});frames[i]={frame:{x:left,y:top,w:m.width,h:m.height}};await fs.mkdir(`${base}/${name}-parts`,{recursive:true});await fs.writeFile(`${base}/${name}-parts/${i}.png`,buffer);
}
await sharp({create:{width:cols*size,height:rows*size,channels:4,background:'#00000000'}}).composite(parts).webp({lossless:true}).toFile(`${base}/${name}-atlas.webp`);await fs.writeFile(`${base}/${name}-atlas.json`,JSON.stringify({frames,meta:{image:`${name}-atlas.webp`,scale:1}},null,2));
}
await sharp(`${base}/reference.png`).resize({height:900}).webp({quality:90}).toFile(`${base}/reference.webp`);
