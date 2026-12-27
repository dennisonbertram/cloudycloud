const Q=new URLSearchParams(location.search),PH=Q.get('shape')==='phone',SC=+(Q.get('s')||1);
const W=Math.round((PH?1080:1920)*SC),H=Math.round((PH?1920:1080)*SC),A=W/H,U=(PH?W/1080:W/1920);
const cv=document.getElementById('c');cv.width=W;cv.height=H;const gl=cv.getContext('webgl2',{preserveDrawingBuffer:true,antialias:false,alpha:false});gl.getExtension('EXT_color_buffer_float');gl.getExtension('OES_texture_float_linear');
const clamp=(x,a=0,b=1)=>Math.min(b,Math.max(a,x)),ss=(a,b,t)=>{const x=clamp((t-a)/(b-a));return x*x*(3-2*x)},mix=(a,b,p)=>a+(b-a)*p,rnd=(i,k=0)=>{const x=Math.sin(i*127.1+k*311.7+7.7)*43758.5453;return x-Math.floor(x)};
const smoother=(a,b,t)=>{const x=clamp((t-a)/(b-a));return x*x*x*(x*(x*6-15)+10)},outBack=x=>{x=clamp(x);const c=1.25;return 1+(c+1)*(x-1)**3+c*(x-1)**2};
// ---- where things are in the picture (0..1, y down)
const quadPx=(w,h,q)=>q.map(([x,y])=>[x/w,y/h]);
// sky: still picture = o + s * footage (measured by align.py); desk: the sharp desk picture's place in the footage
const G=PH?{dir:'p',quad:quadPx(1080,1920,[[475.4,1103.7],[511.6,1101.5],[517.2,1135.6],[481,1138.1]]),hor:.548,desk:[.27889,.53501,.3599,.11605],sky:[-.0005,.001,1.0318,1.0167]}
:{dir:'',quad:quadPx(1920,1080,[[896.9,646.5],[934.4,645.3],[940.3,677.8],[903.5,680.6]]),hor:.547,desk:[.4008,.57488,.16855,.16571],sky:[.0023,-.0013,1.0153,1.0322]};
const LAP=G.quad.reduce((a,p)=>[a[0]+p[0]/4,a[1]+p[1]/4],[0,0]),F=1/Math.tan((PH?46:34)*Math.PI/360),SH=(1-2*G.hor); // SH: horizon shift in ndc
// ---- times
const START=7,T0=15,T={pop:[6,7.3,7.75,8.15,8.5,8.8,9.05,9.3,9.5,9.7,9.9,10.05],freeze:10.9,ask:12.5,enter:14.35,dusk:[19.6,23.7],dive:24,on:i=>25.39+i*.3333,hundred:30.72,mass:32.06,leave:35.2,back:37.3,home:i=>36.72+i*.16667,dawn:[40.4,44],end:42.5,len:50};
const lag=t=>t<9.4?t:t<10?9.4+Math.floor((t-9.4)*12)/12:t<10.5?10+Math.floor((t-10)*6)/6:t<T.freeze?10.5+Math.floor((t-10.5)*4)/4:T.freeze;
// ---- gl helpers
const VS=`#version 300 es
in vec2 p;out vec2 uv;void main(){uv=p*.5+.5;gl_Position=vec4(p,0,1);}`;
const sh=(t,s)=>{const o=gl.createShader(t);gl.shaderSource(o,s);gl.compileShader(o);if(!gl.getShaderParameter(o,gl.COMPILE_STATUS))throw Error(gl.getShaderInfoLog(o)+s.split('\n').map((l,i)=>i+1+' '+l).slice(0,140).join('\n'));return o};
const prog=(v,f)=>{const o=gl.createProgram();gl.attachShader(o,sh(gl.VERTEX_SHADER,v));gl.attachShader(o,sh(gl.FRAGMENT_SHADER,'#version 300 es\nprecision highp float;precision highp sampler3D;\n'+f));gl.bindAttribLocation(o,0,'p');gl.linkProgram(o);if(!gl.getProgramParameter(o,gl.LINK_STATUS))throw Error(gl.getProgramInfoLog(o));const u={};return{o,use(){gl.useProgram(o);return this},s(n,...v){const l=u[n]??=gl.getUniformLocation(o,n);if(l==null)return this;const x=v[0];if(typeof x==='object'&&x.tex!==undefined){gl.activeTexture(gl.TEXTURE0+x.unit);gl.bindTexture(x.kind||gl.TEXTURE_2D,x.tex);gl.uniform1i(l,x.unit)}else if(x instanceof Float32Array){x.length===9&&n[0]==='m'?gl.uniformMatrix3fv(l,false,x):x.length===16?gl.uniformMatrix4fv(l,false,x):gl.uniform4fv(l,x)}else gl['uniform'+v.length+'f'](l,...v);return this}}};
const vb=gl.createBuffer();gl.bindBuffer(gl.ARRAY_BUFFER,vb);gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([-1,-1,1,-1,-1,1,1,1]),gl.STATIC_DRAW);gl.enableVertexAttribArray(0);gl.vertexAttribPointer(0,2,gl.FLOAT,false,0,0);
const quad=()=>gl.drawArrays(gl.TRIANGLE_STRIP,0,4);
const tex=(mip)=>{const t=gl.createTexture();gl.bindTexture(gl.TEXTURE_2D,t);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,mip?gl.LINEAR_MIPMAP_LINEAR:gl.LINEAR);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);const e=gl.getExtension('EXT_texture_filter_anisotropic');if(mip&&e)gl.texParameterf(gl.TEXTURE_2D,e.TEXTURE_MAX_ANISOTROPY_EXT,16);return t};
const up=(t,src,mip,pre)=>{gl.bindTexture(gl.TEXTURE_2D,t);gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL,!!pre);gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,src);if(mip)gl.generateMipmap(gl.TEXTURE_2D)};
const fbo=(w,h)=>{const t=tex();gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA16F,w,h,0,gl.RGBA,gl.HALF_FLOAT,null);const f=gl.createFramebuffer();gl.bindFramebuffer(gl.FRAMEBUFFER,f);gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.TEXTURE_2D,t,0);return{t,f,w,h}};
const to=(b)=>{gl.bindFramebuffer(gl.FRAMEBUFFER,b?b.f:null);gl.viewport(0,0,b?b.w:W,b?b.h:H)};
const tx=(t,unit)=>({tex:t,unit}),tx3=(t,unit)=>({tex:t,unit,kind:gl.TEXTURE_3D});
// ---- 3D noise: r = billows (perlin-ish minus worley), g = fine worley
const NS=96;function noise3(){const d=new Uint8Array(NS**3*2),w=(n,seed)=>{const p=new Float32Array(n**3*3);for(let i=0;i<p.length;i++)p[i]=rnd(i,seed);return(x,y,z)=>{x*=n;y*=n;z*=n;const X=Math.floor(x),Y=Math.floor(y),Z=Math.floor(z);let m=9;for(let k=-1;k<2;k++)for(let j=-1;j<2;j++)for(let i=-1;i<2;i++){const a=((X+i+n)%n+((Y+j+n)%n)*n+((Z+k+n)%n)*n*n)*3,dx=X+i+p[a]-x,dy=Y+j+p[a+1]-y,dz=Z+k+p[a+2]-z,q=dx*dx+dy*dy+dz*dz;if(q<m)m=q}return 1-Math.min(1,Math.sqrt(m))}};
const a=w(4,1),b=w(8,2),c=w(16,3),e=w(32,4);let i=0;for(let z=0;z<NS;z++)for(let y=0;y<NS;y++)for(let x=0;x<NS;x++){const X=(x+.5)/NS,Y=(y+.5)/NS,Z=(z+.5)/NS,B=b(X,Y,Z),C=c(X,Y,Z);d[i++]=255*clamp(a(X,Y,Z)*.58+B*.28+C*.14);d[i++]=255*clamp(B*.5+C*.32+e(X,Y,Z)*.18)}
const t=gl.createTexture();gl.bindTexture(gl.TEXTURE_3D,t);gl.pixelStorei(gl.UNPACK_ALIGNMENT,1);gl.texImage3D(gl.TEXTURE_3D,0,gl.RG8,NS,NS,NS,0,gl.RG,gl.UNSIGNED_BYTE,d);gl.generateMipmap(gl.TEXTURE_3D);gl.texParameteri(gl.TEXTURE_3D,gl.TEXTURE_MIN_FILTER,gl.LINEAR_MIPMAP_LINEAR);gl.texParameteri(gl.TEXTURE_3D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);return t}
// ---- shaders
const pBack=prog(VS,`in vec2 uv;out vec4 o;uniform float heat,dim,asp,t;void main(){vec2 q=uv-vec2(.5,.45);q.x*=asp;float r=length(q);vec3 cool=mix(vec3(.085,.095,.21),vec3(.02,.022,.06),smoothstep(.1,1.1,r)),hot=mix(vec3(.42,.075,.06),vec3(.07,.012,.03),smoothstep(.05,1.15,r+.04*sin(t*9.)));o=vec4(mix(cool,hot,heat)*dim,1.);}`);
const pSky=prog(VS,`in vec2 uv;out vec4 o;uniform sampler2D a,b,desk;uniform float f,z,blur,deskOn,scrOn,fogA;uniform vec2 c,scr;uniform vec4 dr;uniform mat3 mH;uniform vec3 scrC;
vec3 im(vec2 p){vec2 e=clamp(p,vec2(.001),vec2(.999));vec3 k=mix(texture(a,e).rgb,texture(b,e).rgb,f);
 vec2 d=(p-dr.xy)/dr.zw;if(deskOn>0.&&d.x>0.&&d.y>0.&&d.x<1.&&d.y<1.){vec2 g=smoothstep(vec2(0.),vec2(.08),d)*smoothstep(vec2(0.),vec2(.08),1.-d);k=mix(k,texture(desk,d).rgb,g.x*g.y*deskOn);}
 if(scrOn>0.){vec3 h=mH*vec3(p,1.);vec2 s=h.xy/h.z;vec2 w=fwidth(s)*.8;vec2 m=smoothstep(-w,w,s)*smoothstep(-w,w,1.-s);k=mix(k,scrC,m.x*m.y*scrOn);}return k;}
void main(){vec2 u=vec2(uv.x,1.-uv.y);vec3 s=vec3(0);for(int i=0;i<14;i++){float zz=z*(1.+blur*(float(i)/13.-.5));s+=im(c+(u-c)/zz);}o=vec4(s/14.,1.);}`);
const pCloud=prog(VS,`in vec2 uv;out vec4 o;uniform sampler3D N;uniform sampler2D sky;uniform vec3 cam;uniform float t,asp,F,sh,hor;uniform vec4 L[12],sk4;uniform sampler2D LM;
const vec3 MD=normalize(vec3(.30,.16,-1.));
float den(vec3 p,bool fine,float s){float lo=clamp(log2(s*.05+.3),0.,4.);vec3 w=vec3(t*.05,0.,t*.02);float b=textureLod(N,vec3(p.x,p.y*.7,p.z)*.055+w*.05,0.).r,b2=textureLod(N,vec3(p.xz*.017,.37).xzy+.13,0.).r;
 float top=.12+1.15*smoothstep(.40,.78,b)+.75*smoothstep(.45,.72,b2);float gm=textureLod(N,p*.135+w*.08,lo*.5).r;top+=(gm-.52)*1.5;float d=(top-p.y)*2.4;if(fine&&d<1.6){float g=textureLod(N,p*.24+w*.12,lo).g,g2=textureLod(N,p*.62+w*.3,lo+.4).g;float g3=textureLod(N,p*1.5+w*.5,lo+1.).g;d-=(1.-g)*1.15*(1.-.25*p.y)+(1.-g2)*.62+(1.-g3)*.22-.62;}return clamp(d,0.,1.);}
float h1(vec2 p){return fract(52.9829189*fract(dot(p,vec2(.06711056,.00583715))));}
void main(){vec2 n=uv*2.-1.;vec3 rd=normalize(vec3(n.x*asp/F,(n.y-sh)/F,-1.));
 vec2 su=vec2(uv.x,1.-uv.y);vec3 sk=texture(sky,1.-abs(1.-abs(sk4.xy+sk4.zw*vec2(su.x,min(su.y,hor-.012))))).rgb;vec3 haze=vec3(.20,.31,.58);
 float md=max(dot(rd,MD),0.);sk+=vec3(.5,.6,.9)*pow(md,60.)*.12;
 vec3 col=vec3(0);float tr=1.;float ymax=2.1;float t0=rd.y<0.?max(0.,(ymax-cam.y)/rd.y):0.,t1=rd.y<0.?min(70.,(-.1-cam.y)/rd.y):-1.;if(cam.y<ymax){t0=0.;if(rd.y>=0.)t1=min(24.,(ymax-cam.y)/max(rd.y,1e-3));}
 if(t1>t0){float s=t0,j=h1(gl_FragCoord.xy);const int M=340;float k=pow((t1+1.)/(t0+1.),1./float(M));s=(t0+1.)*pow(k,j)-1.;
  for(int i=0;i<M;i++){float ds=(s+1.)*(k-1.);vec3 p=cam+rd*s;float d=den(p,s<45.,s);if(d>.01){
    float sd=0.;for(int q=1;q<5;q++)sd+=den(p+MD*(.16*float(q*q)),false,s)*.26*float(q);
    float hg=clamp(p.y/1.5,0.,1.);float lit=exp(-sd*1.35);vec3 e=mix(vec3(.030,.055,.17),vec3(.16,.26,.55),hg*hg)+vec3(.55,.70,1.05)*lit*(.34+.75*pow(md,5.))*(1.-exp(-d*3.5));
    for(int q=0;q<12;q++){if(L[q].w<=0.)continue;vec3 v=L[q].xyz-p;float r2=dot(v,v);e+=vec3(1.9,.78,.24)*L[q].w*exp(-sqrt(r2)*.8)/(.42+r2)*.8*(.55+.45*(1.-d));}
    e+=vec3(1.9,.78,.24)*textureLod(LM,vec2(p.x/128.+.5,-p.z/72.),0.).r*exp(-abs(p.y-1.)*.9);
    float fog=1.-exp(-s*.033);e=mix(e,haze,fog);float al=1.-exp(-d*ds*8.);col+=tr*al*e;tr*=1.-al;if(tr<.01)break;}
   s+=ds;if(s>t1)break;}}
 float hz=smoothstep(-.10,.0,rd.y);vec3 under=mix(vec3(.12,.2,.42),haze,hz);vec3 bg=rd.y<0.?under:mix(haze,sk,smoothstep(.0,.05,rd.y));
 o=vec4(col+tr*bg,1.);}`);
const pHill=prog(VS,`in vec2 uv;out vec4 o;uniform sampler2D a,b;uniform float f,shift,cross_,hor;uniform vec4 lap;vec3 im(vec2 p){return mix(texture(a,p).rgb,texture(b,p).rgb,f);}
void main(){vec2 u=vec2(uv.x,1.-uv.y),v=u-vec2(0.,shift);vec3 c=im(clamp(v,0.,1.));vec2 q=1./vec2(textureSize(a,0))*3.;float bl=(c.b*2.+im(v+vec2(q.x,0.)).b+im(v-vec2(q.x,0.)).b+im(v+vec2(0.,q.y)).b+im(v-vec2(0.,q.y)).b)/6.;
 float m=(1.-smoothstep(.22,.36,bl))*smoothstep(hor+.05,hor+.075,v.y);m=max(m,smoothstep(.84,.90,v.y));vec2 lq=abs(v-lap.xy)/lap.zw;m=max(m,1.-smoothstep(.85,1.,max(lq.x,lq.y)));m*=step(v.y,1.);float w=.13*smoothstep(0.,.10,shift);float low=smoothstep(hor-.004,hor+.004+w,v.y),sky=1.-smoothstep(hor-.004-w,hor+.004,u.y);float g=max(low,sky)*cross_;vec3 bg=mix(c,im(u),sky);m*=low;o=vec4(c*m+bg*g*(1.-m),m+g*(1.-m));}`);
const pPane=prog(`#version 300 es
in vec2 p;out vec2 uv;uniform mat4 M;void main(){uv=vec2(p.x*.5+.5,.5-p.y*.5);gl_Position=M*vec4(p,0,1);}`,`in vec2 uv;out vec4 o;uniform sampler2D a;uniform float al,glow,br;void main(){vec4 c=texture(a,uv);o=vec4(c.rgb*br+c.a*vec3(1.,.62,.32)*glow*.06,c.a)*al;}`);
const pDot=prog(`#version 300 es
in vec2 p;out vec2 q;uniform vec4 r;void main(){q=p;gl_Position=vec4(r.xy+p*r.zw,0,1);}`,`in vec2 q;out vec4 o;uniform vec4 col;uniform float soft;void main(){float d=length(q);float a=pow(max(0.,1.-d),soft);o=vec4(col.rgb*a*col.a,0.);}`);
const pDown=prog(VS,`in vec2 uv;out vec4 o;uniform sampler2D a;uniform vec2 px;uniform float th;void main(){vec3 s=vec3(0);for(int j=-1;j<2;j++)for(int i=-1;i<2;i++){vec3 c=min(texture(a,uv+vec2(i,j)*px).rgb,vec3(6.));float w=(i==0?2.:1.)*(j==0?2.:1.)/16.;if(th>0.){float l=max(c.r,max(c.g,c.b));c*=smoothstep(th,th+.5,l);}s+=c*w;}o=vec4(s,1.);}`);
const pUp=prog(VS,`in vec2 uv;out vec4 o;uniform sampler2D a;uniform vec2 px;uniform float k;void main(){vec3 s=vec3(0);for(int j=-1;j<2;j++)for(int i=-1;i<2;i++)s+=texture(a,uv+vec2(i,j)*px).rgb*(i==0?2.:1.)*(j==0?2.:1.)/16.;o=vec4(s*k,0.);}`);
const pEnd=prog(VS,`in vec2 uv;out vec4 o;uniform sampler2D a,bl,tx;uniform float bloom,vig,white,t,shadeTop,shadeBot,ca,dark;uniform vec3 wc;uniform sampler3D N;uniform float asp,fz,flat_;float h(vec2 p){vec3 q=fract(vec3(p.xyx)*.1031);q+=dot(q,q.yzx+33.33);return fract((q.x+q.y)*q.z);}
void main(){vec2 d=uv-.5;vec3 c=vec3(texture(a,uv+d*ca).r,texture(a,uv).g,texture(a,uv-d*ca).b)+texture(bl,uv).rgb*bloom;c=mix(c,.78+.22*(1.-exp(-(c-.78)/.22)),step(.78,c));
 float y=1.-uv.y;c*=mix(vec3(1.),vec3(.16,.17,.42),shadeTop*(1.-smoothstep(0.,.6,y)));c*=1.-shadeBot*smoothstep(.58,1.,y);c*=1.-vig*dot(d,d)*1.5;c*=dark;if(white>0.){vec2 e=d*vec2(asp,1.);float n=texture(N,vec3(e*(.42-fz*.38)+.5,fz*.3)).r*.8+texture(N,vec3(e*(1.1-fz*.95)+.3,fz*.5)).r*.2;float w=mix(smoothstep(0.,.45,white*1.5-(1.-n)*1.05),white,flat_);c=mix(c,wc*mix(.55+.95*n*n,1.,flat_),w);}
 vec4 k=texture(tx,vec2(uv.x,1.-uv.y));c=c*(1.-k.a)+k.rgb;c+=(h(gl_FragCoord.xy+floor(t*60.)*1.7)-.5)*.016;o=vec4(c,1.);}`);
// ---- targets
const main=fbo(W,H),chain=[];{let w=W,h=H;for(let i=0;i<6;i++){w=Math.max(2,w>>1);h=Math.max(2,h>>1);chain.push(fbo(w,h))}}
const N3=noise3(),tDesk=tex(),tA=tex(),tB=tex(),tSky=tex(),tText=tex(),panes=[...Array(12)].map(()=>{const c=document.createElement('canvas');c.width=1024;c.height=640;return{c,x:c.getContext('2d'),t:tex(true),k:''}});
const oc=document.createElement('canvas');oc.width=W;oc.height=H;const X=oc.getContext('2d');
// ---- footage
const cache=new Map(),frame=async(k,i)=>{const n=k==='day'?120:192;i=clamp(Math.round(i),0,n);const u=`fr${G.dir}/${k}/${String(i).padStart(4,'0')}.jpg`;if(!cache.has(u)){cache.set(u,fetch(u).then(r=>r.blob()).then(b=>createImageBitmap(b)));}const v=cache.get(u);cache.delete(u);cache.set(u,v);return v};
let bound=['',''];async function foot(k,f){const i=Math.floor(f),[a,b]=await Promise.all([frame(k,i),frame(k,i+1)]);if(bound[0]!==k+i){up(tA,a);up(tB,b);bound=[k+i,'']}while(cache.size>12){const[u,v]=cache.entries().next().value;cache.delete(u);(await v).close()}return f-i} // drop the oldest only after both are used
// ---- screen quad homography: image uv -> unit square
function homo([a,b,c,d]){const dx1=b[0]-c[0],dx2=d[0]-c[0],sx=a[0]-b[0]+c[0]-d[0],dy1=b[1]-c[1],dy2=d[1]-c[1],sy=a[1]-b[1]+c[1]-d[1],D=dx1*dy2-dx2*dy1,g=(sx*dy2-dx2*sy)/D,h=(dx1*sy-sx*dy1)/D;
const m=[b[0]-a[0]+g*b[0],d[0]-a[0]+h*d[0],a[0],b[1]-a[1]+g*b[1],d[1]-a[1]+h*d[1],a[1],g,h,1],[A1,B1,C1,D1,E1,F1,G1,H1,I1]=m;const inv=[E1*I1-F1*H1,C1*H1-B1*I1,B1*F1-C1*E1,F1*G1-D1*I1,A1*I1-C1*G1,C1*D1-A1*F1,D1*H1-E1*G1,B1*G1-A1*H1,A1*E1-B1*D1];return new Float32Array([inv[0],inv[3],inv[6],inv[1],inv[4],inv[7],inv[2],inv[5],inv[8]])}
const HM=homo(G.quad);
// ---- panes
const MONO='"JetBrains Mono"',SANS='"Inter Tight"';
const LOCAL=[
['agent 1',['› Fix the login bug','','● Reading src/auth/session.ts','● Found it: the token expires early','● Editing src/auth/session.ts','  +  const ttl = 60 * 60','  -  const ttl = 60','● Running npm test','  ✔ signs in','  ✔ keeps you signed in','  ✔ signs out','● Done.']],
['agent 2',['› Upgrade the database client','● npm install','● Running npm test','! Error: listen EADDRINUSE:','!   address already in use :::3000','● Retrying','! Error: listen EADDRINUSE']],
['agent 3',['› Build the Docker image','● docker build .','  [ 3/14] RUN npm ci','  [ 9/14] RUN npm run build','! no space left on device']],
['agent 4',['› Rewrite the search page','● git commit','! fatal: Unable to create','!   .git/index.lock: File exists.','● git commit','! fatal: Unable to create']],
['agent 5',['› Run the whole test suite','● npm test','  ✔ 212 passing','! FATAL ERROR: Reached heap limit','!   JavaScript heap out of memory']],
['agent 6',['› Fix the flaky tests','● npm test','! Timeout of 5000ms exceeded','! Timeout of 5000ms exceeded','! Timeout of 5000ms exceeded']],
['agent 7',['› Update the docs','● Editing README.md','! File changed by another process','● Reading README.md','! File changed by another process']],
['agent 8',['› Add dark mode','● npm run dev','! Port 3000 is in use','! Port 3001 is in use','! Port 3002 is in use']],
['agent 9',['› Review the pull request','● git checkout feature','! error: Your local changes would','!   be overwritten by checkout']],
['agent 10',['› Profile the build','● npm run build','! Killed: 9']],
['agent 11',['› Migrate to the new API','● npx tsc','! JavaScript heap out of memory']],
['agent 12',['› Clean up the types','● npx tsc --watch','! spawn EAGAIN']]];
function drawPane(i,mode,k){const P=panes[i],key=mode+k;if(P.k===key)return;P.k=key;const c=P.x;c.clearRect(0,0,1024,640);c.save();c.beginPath();c.roundRect(4,4,1016,632,30);c.clip();
 const cloud=mode==='c',L=cloud?null:LOCAL[i],n=Math.floor(k),bad=!cloud&&L[1].slice(0,n).some(s=>s[0]==='!');
 const g=c.createLinearGradient(0,0,0,640);g.addColorStop(0,bad?'#2a1020':'#171a3c');g.addColorStop(1,bad?'#1a0a18':'#0d0f28');c.fillStyle=g;c.fillRect(0,0,1024,640);c.fillStyle=bad?'#8f2430':cloud?'#2b2f63':'#262a57';c.fillRect(0,0,1024,78);
 c.textBaseline='middle';c.fillStyle='#fff';c.font=`600 ${cloud?40:34}px ${MONO}`;c.fillText(cloud?RUN[i][0]+'.mjs':L[0],44,42);
 if(cloud){const R=RUN[i],rows=[['● Writing the test','#aab2ea'],['$ node --test','#e3e7ff'],['✔ '+R[2]+'…','#8dffd0'],['↑ pushed '+R[1],'#ffd9a0']];c.font=`600 58px ${MONO}`;rows.slice(0,n).forEach((r,j)=>{c.fillStyle=r[1];c.fillText(r[0],44,168+j*118)});if(n<4){c.fillStyle='#ffd9a0';c.fillRect(44,142+n*118,32,58)}}
 else{const full=L[1],show=[];if(i===0){let r=k;full.forEach((s,j)=>{if(j===0)show.push(s.slice(0,Math.floor(clamp(r/1)*s.length)));else if(n>j)show.push(s)})}else{for(let j=0;j<n;j++)show.push(full[j<full.length?j:1+(j-1)%(full.length-1)])}
  const v=show.slice(-10);c.font=`400 36px ${MONO}`;v.forEach((s,j)=>{c.fillStyle=s[0]==='!'?'#ff8d85':s[0]==='›'?'#fff':s.includes('✔')?'#8dffd0':'#aab2ea';c.fillText(s[0]==='!'?s.slice(2):s,44,128+j*52)});const l=v.length-1;if(l>=0){c.fillStyle='#87ffff';const s=v[l][0]==='!'?v[l].slice(2):v[l];c.fillRect(50+c.measureText(s).width,106+l*52,18,42)}}
 c.restore();c.strokeStyle=bad?'rgba(255,140,130,.7)':cloud?'rgba(255,214,160,.75)':'rgba(150,165,255,.45)';c.lineWidth=4;c.beginPath();c.roundRect(4,4,1016,632,30);c.stroke();up(P.t,P.c,true,true)}
const mat=(x,y,z,w,h,ry,rx,rz)=>{const cy=Math.cos(ry),sy=Math.sin(ry),cx=Math.cos(rx),sx=Math.sin(rx),cz=Math.cos(rz),sz=Math.sin(rz);
 const r=[cy*cz+sy*sx*sz,cx*sz,-sy*cz+cy*sx*sz,-cy*sz+sy*sx*cz,cx*cz,sy*sz+cy*sx*cz];const a=[r[0]*w/2,r[1]*w/2,r[2]*w/2],b=[r[3]*h/2,r[4]*h/2,r[5]*h/2],p=(v,k)=>[v[0]*F/A,v[1]*F+(-SH_)*(v[2]),0,-v[2]];
 const q=v=>[v[0]*F/A,v[1]*F-SH_*v[2],-v[2]*.01,-v[2]];return new Float32Array([...q(a),...q(b),0,0,0,0,...q([x,y,z])])};let SH_=0;
const HOME=PH?[[0,.25,-4.3],[-.35,1.15,-4.7],[.4,-.75,-4.5],[.45,1.0,-4.0],[-.45,-.2,-3.8],[.35,.35,-3.5],[-.3,1.25,-3.5],[.2,-.95,-3.5],[-.4,.55,-3.1],[.35,-.35,-3.0],[-.1,1.0,-2.8],[.05,.1,-2.6]]:
[[0,.12,-3.5],[-1.35,.55,-4.3],[1.4,.42,-4.2],[-1.25,-.55,-3.8],[1.25,-.52,-3.7],[-.15,.8,-3.7],[.7,.62,-3.2],[-.85,.35,-3.0],[.95,-.1,-2.9],[-.75,-.45,-2.75],[.25,.42,-2.6],[-.05,-.12,-2.35]];
// where each window settles over the clouds: screen x, screen y, depth
const SLOT=PH?[[.18,.53,17],[.84,.535,16],[.10,.50,24],[.90,.495,25],[.30,.505,30],[.70,.51,29],[.45,.49,40],[.58,.475,44],[.20,.47,36],[.80,.465,38],[.36,.46,50],[.66,.45,52]]:
[[.10,.60,13],[.86,.615,13],[.27,.565,18],[.70,.575,18],[.035,.525,24],[.955,.53,24],[.375,.535,28],[.60,.53,28],[.19,.50,34],[.80,.505,36],[.31,.485,44],[.52,.49,46]];
const slot=i=>{const[sx,sy,d]=SLOT[i];return[(sx*2-1)*A*d/F,((1-2*sy)-SH)*d/F,-d]};
const dot=(x,y,rx,ry,col,a,soft=2.2)=>{if(a<=.002)return;pDot.use().s('r',x*2-1,1-2*y,rx*2,ry*2*A).s('col',...col,a).s('soft',soft);quad()};
const KW=PH?1.5:1,glowOn=(x,y,k,a,b,t,i)=>{const f=.9+.1*Math.sin(t*2.3+i*2);dot(x,y,.085*k*KW,.034*k*KW/(PH?1.8:1),[1,.50,.17],a*.50*f,1.7);dot(x+.012*k,y+.004*k,.05*k*KW,.016*k*KW/(PH?1.8:1),[1,.58,.25],a*.35*f,1.8);dot(x,y,.011*k*KW,.007*k*KW/(PH?1.8:1),[1,.8,.5],b*.75*f,1.6)};const add=()=>{gl.enable(gl.BLEND);gl.blendFunc(gl.ONE,gl.ONE)},over=()=>{gl.enable(gl.BLEND);gl.blendFunc(gl.ONE,gl.ONE_MINUS_SRC_ALPHA)};
const paint=(i,m,al,glow=0,br=1)=>{pPane.use().s('M',m).s('a',tx(panes[i].t,0)).s('al',al).s('glow',glow).s('br',br);quad()};
// ---- the flight
const camAt=t=>{const u=t-T.dive;return[Math.sin(u*.22)*.7,2.55-.4*ss(0,3,u)+3.9*smoother(4.2,9.4,u),-u*.6+10.3*smoother(4.2,10,u)]};
const LI=(PH?[[-.9,-7],[1.0,-8.5],[-1.6,-11],[1.5,-12.5],[0,-14.5],[-2.6,-16.5],[2.4,-18],[-.9,-20.5],[1.2,-23],[-3.4,-24.5],[3.4,-26.5],[.1,-29]]:[[-1.75,-9],[2.0,-9.6],[-3.9,-11.5],[.3,-12.5],[4.3,-13],[-1.9,-15.5],[2.5,-17],[-6,-18.5],[6.4,-19.5],[-3.2,-23],[.6,-24.5],[4.6,-27]]).map(([x,z])=>[x,.95,z]);
// ---- the many: 88 more make a hundred, then thousands, near to far
const MANY=[...Array(3200)].map((_,i)=>{const h=i<88,d=h?9+26*Math.pow(rnd(i,20),.8):9+60*Math.pow(rnd(i,21),.8),x=(rnd(i,22)*2-1)*d*A/F*1.12;return{x,y:.85+rnd(i,23)*.5,z:3.5-d,o:h?T.hundred+rnd(i,24)*.75:T.mass-.1+d/69*1.2+rnd(i,25)*.3,l:T.leave-.45+rnd(i,26)*1.1,p:rnd(i,27)*6.3,h,b:h?1.3:.6+.6*rnd(i,28)}});
const LMX=64,LMZ=72,lmap=fbo(1024,1024);
const manyOn=(m,t)=>t<m.o?0:ss(m.o,m.o+.12,t)*(1+1.4*Math.exp(-(t-m.o)*4))*(.85+.15*Math.sin(t*2.1+m.p))*m.b;
// ---- words
const word=(s,x,y,px,a,{f='600',fam=SANS,c='#fff',al='center',sh=.5}={})=>{if(a<=.003)return;X.globalAlpha=a;X.font=`${f} ${px}px ${fam}`;X.textAlign=al;X.textBaseline='middle';X.letterSpacing=fam===SANS?-px*.022+'px':'0px';X.shadowColor=`rgba(10,10,46,${sh})`;X.shadowBlur=px*.45;X.fillStyle=c;X.fillText(s,x,y);X.shadowBlur=0;X.globalAlpha=1};
const cap=(t,s,a,b,y,px,opt={})=>{const o=ss(a,a+(opt.in??.45),t)*(1-ss(b-.35,b,t));if(!o)return;const L=(PH&&opt.p?opt.p:[s]).flat();L.forEach((l,i)=>word(l,W/2,H*y+(i-(L.length-1)/2*(opt.up??1))*px*U*1.12+(1-ss(a,a+.8,t))*16*U,px*U,o,opt))};
const pill=(x,y,w,h,a)=>{X.globalAlpha=a;X.fillStyle='rgba(14,15,46,.92)';X.beginPath();X.roundRect(x-w/2,y-h/2,w,h,h*.36);X.fill();X.strokeStyle='rgba(255,255,255,.2)';X.lineWidth=2*U;X.stroke();X.globalAlpha=1};
const ASK='Find the missing tests. One cloud agent per file.';
function words(t){X.clearRect(0,0,W,H);const big=PH?84:104,low=PH?.80:.865;
 cap(t,'Coding agents run on your laptop.',6,8.95,low,PH?92:96,{p:[['Coding agents run','on your laptop.']]});cap(t,'Every one slows it down.',9,10.95,low,PH?92:96,{in:.12,p:[['Every one','slows it down.']]});
 // memory meter
 const m=(1-ss(12.2,12.6,t))+ss(16.3,16.6,t)*(1-ss(20,20.4,t))+ss(27.5,27.8,t)*(1-ss(29.4,29.7,t));if(m>0){const tt=lag(t);let v=.14;T.pop.slice(1).forEach(p=>v+=.078*ss(p,p+.5,tt));if(t>15)v=mix(1,.14,smoother(16.7,17.9,t));const w=(PH?420:380)*U,x=PH?W/2-w/2:W-w-64*U,y=PH?120*U:62*U,hot=clamp((v-.55)/.4);X.globalAlpha=m*.72;X.fillStyle='#0e0f2e';X.beginPath();X.roundRect(x-26*U,y-32*U,w+52*U,96*U,24*U);X.fill();word('Laptop memory',x,y,30*U,m,{f:'600',al:'left'});X.globalAlpha=m;X.fillStyle='rgba(255,255,255,.2)';X.beginPath();X.roundRect(x,y+28*U,w,16*U,8*U);X.fill();X.fillStyle=`rgb(${mix(141,255,hot)},${mix(255,82,hot)},${mix(208,74,hot)})`;X.beginPath();X.roundRect(x,y+28*U,Math.max(16*U,w*Math.min(1,v)),16*U,8*U);X.fill();X.globalAlpha=1}
 // the spinner, then the line everybody has said
 const sp=ss(10.2,10.3,t)*(1-ss(12.2,12.45,t));if(sp){const r=46*U,x=W/2,y=H*(PH?.38:.36);X.globalAlpha=sp;X.save();X.translate(x,y);X.rotate(t*5.5);const g=X.createConicGradient(0,0,0);['#ff5a52','#ffb340','#ffe45c','#5fd97a','#4aa8ff','#a06bff','#ff5a52'].forEach((c,i)=>g.addColorStop(i/6,c));X.shadowColor='rgba(0,0,0,.6)';X.shadowBlur=30*U;X.fillStyle=g;X.beginPath();X.arc(0,0,r,0,7);X.fill();X.shadowBlur=0;X.fillStyle='rgba(255,255,255,.28)';for(let i=0;i<6;i++){X.rotate(Math.PI/3);X.beginPath();X.moveTo(0,0);X.quadraticCurveTo(r*.55,-r*.1,r,r*.35);X.arc(0,0,r,.34,.7);X.quadraticCurveTo(r*.4,r*.15,0,0);X.fill()}X.restore();X.globalAlpha=1}
 cap(t,'Your laptop is full.',10.98,12.4,.55,PH?104:140,{in:.12,f:'700'});
 const q=ss(12.45,12.75,t)*(1-ss(14.98,15.12,t));if(q){const px=(PH?38:46)*U,cw=px*.6,n=Math.floor(ASK.length*clamp((t-12.8)/1.2)),ty=ASK.slice(0,n),cut=PH?24:0,R=cut?[ty.slice(0,cut),ty.slice(cut)]:[ty],mx=cut?ASK.length-cut:ASK.length,w=(mx+2)*cw+110*U,h=(R.length*1.5+1.5)*px,y=H*.5;const pr=t>T.enter&&t<T.enter+.12?.985:1;pill(W/2,y,w*pr,h*pr,q);const x=W/2-w/2+55*U,ry=i=>y+(i-(R.length-1)/2)*1.5*px;word('›',x,ry(0),px,q,{f:'600',fam:MONO,c:'#87ffff',al:'left'});R.forEach((r,i)=>word(r,x+2*cw,ry(i),px,q,{f:'400',fam:MONO,al:'left'}));const l=cut&&n>cut?1:0;if(t<T.enter&&(t<14||t%.5<.3)){X.globalAlpha=q;X.fillStyle='#87ffff';X.fillRect(x+(2+R[l].length)*cw+3*U,ry(l)-px*.62,cw*.9,px*1.24);X.globalAlpha=1}word('Your coding agent',x,y-h*.5-px*1.05,px*.86,q,{f:'600',al:'left',c:'rgba(255,255,255,.8)'});word('●  Starting cloud agents',x,y+h*.5+px*1.5,px*.92,q*ss(14.42,14.55,t),{f:'400',fam:MONO,c:'#8dffd0',al:'left'})}
 const sy=PH?.17:.2;
 cap(t,'Every agent gets its own computer.',17.3,20.3,sy,big,{p:[['Every agent gets','its own computer.']]});
 cap(t,'Tests and builds run there.',25,27.35,.15,big*.92,{p:[['Tests and builds','run there.']]});
 cap(t,'Your laptop stays free.',27.4,29.55,.15,big*.92,{in:.25,p:[['Your laptop','stays free.']]});
 cap(t,'Start a dozen.',29.55,30.85,.15,big*1.1,{in:.2});cap(t,'Start a hundred.',30.8,32.15,.15,big*1.1,{in:.2});cap(t,'Start thousands.',32.1,35.7,.15,PH?132:190,{in:.2,f:'700'});
 cap(t,'Ask once. They all get to work.',20.6,23.8,sy,big,{p:[['Ask once.','They all get to work.']]});
 const e=ss(36.9,37.3,t)*(1-ss(42.1,42.5,t));if(e){cap(t,'Every agent brings back a branch.',36.7,42.5,.12,big*.88,{p:[['Every agent','brings back a branch.']],up:.6});
  const px=(PH?36:28)*U,cols=PH?2:3,rows=12/cols,cw=px*.6*(PH?23:36),x0=PH?W/2-cw/2-px*6.1:W/2-cw-px*9.9,y0=H*(PH?.245:.215);RUN.forEach((r,i)=>{const a=e*ss(T.home(i)+.95,T.home(i)+1.1,t)*[1,.8,.55,.28,.2,.12][Math.max(0,(i%rows)-(rows-4))],x=x0+(i/rows|0)*cw,y=y0+(i%rows)*px*1.72;word('✓',x,y,px,a,{f:'600',fam:MONO,c:'#8dffd0',al:'left'});word((PH?'':'cloudy-cloud/')+r[1],x+px*1.2,y,px,a,{f:'400',fam:MONO,al:'left'});word(r[0],x+px*(1.2+.6*(PH?9:22)),y,px,a,{f:'400',fam:MONO,c:'rgba(255,255,255,.85)',al:'left'})});
   ['Review them. Merge the ones you want.'].forEach((l,i)=>word(l,W/2,H*(PH?.455:.435)+i*60*U,(PH?46:50)*U,e*ss(38.9,39.3,t),{f:'600'}))}
 const z=t-T.end;if(z>0){const px=PH?90:132,y=PH?.17:.17;['Keep your coding agent.','Give it a cloud fleet.'].forEach((l,i)=>word(l,W/2,H*y+i*px*U*1.12+(1-ss(T.end+.1+i*.7,T.end+1+i*.7,t))*20*U,px*U,ss(T.end+.1+i*.7,T.end+.8+i*.7,t)));
  const c='npx -y cloudycloud setup',a=ss(44,44.5,t),mp=(PH?42:44)*U,w=(c.length+2)*mp*.6+110*U,cy=H*(PH?.315:.447);pill(W/2,cy,w,mp*2.5,a);const x=W/2-w/2+55*U;word('$',x,cy,mp,a,{f:'600',fam:MONO,c:'#9aa4ff',al:'left'});word(c.slice(0,Math.ceil(c.length*clamp((t-44.3)/.9))),x+mp*1.2,cy,mp,a,{f:'400',fam:MONO,al:'left'});
  word('Cloudy Cloud',W/2,H*(PH?.755:.835),(PH?84:80)*U,ss(45.2,45.8,t),{f:'700'});word('cloudycloud.tech',W/2,H*(PH?.80:.902),(PH?50:46)*U,ss(45.4,46,t));word('Works with your own cloud account.',W/2,H*(PH?.832:.95),(PH?36:32)*U,ss(45.4,46,t),{f:'500',c:'rgba(255,255,255,.86)'})}
 const bl=ss(49,49.9,t);if(bl){X.fillStyle=`rgba(5,6,20,${bl})`;X.fillRect(0,0,W,H)}
 up(tText,oc,false,true)}
// ---- one moment
async function render(t){let E={asp:A,fz:0,flat_:0,bloom:.55,vig:.45,white:0,shadeTop:0,shadeBot:0,ca:0,dark:1,wc:[.86,.9,1]};gl.disable(gl.BLEND);
 const flight=t>=T.dive&&t<T.back;
 if(t<T0-.3){const te=lag(t),heat=ss(8,10.6,te)*(1-ss(12.2,12.7,t)),dm=t<T.freeze?1:mix(1,.42,ss(10.92,11.1,t))*(1-ss(12.15,12.6,t));
  to(main);pBack.use().s('heat',heat).s('dim',mix(1,.8,ss(12.2,12.7,t))).s('asp',A).s('t',te);quad();over();SH_=0;
  const push=ss(7,10.9,te)*.35,ord=[...Array(12).keys()].filter(i=>te>=T.pop[i]).sort((a,b)=>HOME[a][2]-HOME[b][2]);
  for(const i of ord){const h=HOME[i],a=te-T.pop[i],p=i?outBack(a/.42):1,k=i?1.5+a*(3.6+i*.25):4+(te-START)*3.3;drawPane(i,'l',i===0&&k<1?Math.floor(k*20)/20:Math.floor(k));
   const j=heat*.012,x=h[0]+(rnd(i,te*60|0)-.5)*j,y=h[1]+(rnd(i,(te*60|0)+9)-.5)*j,r=(rnd(i,3)-.5);paint(i,mat(x*(1-push*.1)*(PH?.7:1),y+(1-p)*-.5,h[2]-(PH?.9:0)+push+(1-p)*1.6,1.6*(PH?.84:1.15),1*(PH?.84:1.15),r*.35*(i?1:0)+(i?0:Math.sin(te*.5)*.05),(rnd(i,4)-.5)*.16*(i?1:0),(rnd(i,5)-.5)*.07*(i?1:0)),clamp(i?a/.12:1)*(1-ss(12.3,12.65,t)),0,dm)}
  E.shadeBot=.78*(1-ss(10.9,11.1,t))+.2;E.ca=heat*.004;E.vig=.55;E.dark=1}
 else if(!flight){ // the desk above the clouds
  let k='day',f=0;if(t<T.dusk[0]){f=(t-T0)*10}else if(t<30){k='dusk';f=clamp((t-T.dusk[0])/(T.dusk[1]-T.dusk[0]))*191.9}else if(t<T.dawn[1]){k='dusk';f=191.9*(1-smoother(T.dawn[0]-.3,T.dawn[1],t))}else f=clamp((t-T.dawn[1])*11,0,119);
  const day0=t<T.dusk[0]?1:0,ff=await foot(k,f),zmax=88,Z=u=>u<30?Math.exp(Math.log(zmax)*(1-smoother(T0-.35,T0+2.6,u)))*(1+.05*(ss(16,18.5,u)-ss(18.5,24,u))):1+.05*ss(37.3,50,u);
  const z=Z(t),dz=clamp((Math.log(Z(t+.01))-Math.log(Z(t-.01)))/.02*-.028,-.4,.4),c0=LAP;
  to(main);pSky.use().s('a',tx(tA,0)).s('b',tx(tB,1)).s('desk',tx(tDesk,2)).s('f',ff).s('z',z).s('blur',Math.abs(dz)).s('c',...c0).s('dr',...(G.desk||[2,2,1,1])).s('deskOn',day0*ss(1.6,3.5,z)*(G.desk?1:0)).s('mH',HM).s('scrOn',day0*ss(2,7,z)).s('scrC',.03,.034,.085);quad();
  const at=(x,y)=>[c0[0]+(x-c0[0])*z,c0[1]+(y-c0[1])*z];SH_=SH;
  if(t<30){ // the windows leave
   const sink=i=>ss(20.6+i*.12,22.5+i*.12,t),ord=[...Array(12).keys()].map(i=>{const h=[HOME[i][0]*.5,HOME[i][1]*.35-.1,-5.6+(HOME[i][2]+3.5)*.6],s=slot(i),d=T0-.3+(11-i)*.075,p=smoother(d,d+3.5,t),g=1-Math.pow(1-clamp((t-d)/3.6),2.4),e=mix(p,g,.45),lift=Math.sin(Math.PI*clamp(e))*(.6+rnd(i,8)*1.7)*(i%3===1?-.25:1);
     const hv=Math.sin(t*1.1+i*1.7)*.012*-s[2]*.35*e;const ez=e*e*.55+e*.45;return{i,e,x:mix(h[0],s[0],Math.pow(ez,.9))+(s[0]<0?-1:1)*(PH?.8:2.1)*Math.sin(Math.PI*Math.min(1,Math.pow(e,.75)))*(1+rnd(i,11)*.6),y:mix(h[1]+SH*h[2]*-0/F,s[1],ez)+lift*Math.sqrt(ez)+hv-sink(i)*1.6,z:mix(h[2]+.35,s[2],ez*ez*.6+ez*.4),s:sink(i),b:outBack((t-d)/.55)}}).filter(o=>o.b>0&&t>T0-.3+(11-o.i)*.075).sort((a,b)=>a.z-b.z);
   add();for(const o of ord){const[sx,sy]=SLOT[o.i],[gx,gy]=at(sx,sy+.055*13/-slot(o.i)[2]*1.2),d=16/-slot(o.i)[2];const lum=o.e*.22+o.s*(1.05);glowOn(gx,gy,d*z,lum*ss(17,19,t),o.s,t,o.i)}
   over();for(const o of ord){drawPane(o.i,'c',t<17.3+o.i*.1?1:2);if(o.s<1)paint(o.i,mat(o.x,o.y,o.z,mix(1.84,2.3,o.e)*o.b,mix(1.15,1.44,o.e)*o.b,mix((rnd(o.i,3)-.5)*.35,(rnd(o.i,3)-.5)*.7,o.e)+Math.sin(o.e*3.14)*(rnd(o.i,6)-.5)*2.2,mix((rnd(o.i,4)-.5)*.16,0,o.e)+Math.sin(o.e*3.14)*-.5,(rnd(o.i,5)-.5)*.07+Math.sin(o.e*3.14)*(rnd(o.i,7)-.5)*.7),(1-ss(.35,.95,o.s)),o.e*.6,1)}
   }
  else{ // the lights come home
   add();const[lx,ly]=at(...LAP);let got=0;for(let i=0;i<12;i++){const[sx,sy]=SLOT[i],d=16/-slot(i)[2],a=T.home(i),b=a+1,[gx,gy]=at(sx,sy+.055*d);const rest=1-ss(a-.1,a+.35,t);glowOn(gx,gy,d*z,rest,rest,t,i);
     for(let q=0;q<46;q++){const u=t-q*.0085;if(u<a||u>b)continue;const p=(u-a)/(b-a),e=p*p*(3-2*p),x=mix(gx,lx,e),y=mix(gy,ly,e)-Math.sin(e*Math.PI)*(.06+rnd(i,9)*.08),s=(1-q/46),rr=(.0085*s+.0015)*mix(1,.6,e)*(PH?1.8:1);dot(x,y,rr,rr/A*(PH?A*A*1:A)*(PH?1/A*A:1),[1,.60,.26],s*s*.42+(q<2?.3:0),1.8)}got+=Math.exp(-Math.max(0,t-b)*4)*(t>b?1:0)}
   for(let i=0;i<1100;i++){const a=37.3+Math.pow(rnd(i,31),.9)*2.8,sx=rnd(i,32),sy=G.hor-.045+.11*Math.pow(rnd(i,33),1.4),r0=(PH?.0021:.0013)*(1+rnd(i,34)*.8);if(t<a){dot(sx,sy,r0,r0,[1,.72,.4],.55*(.8+.2*Math.sin(t*2+i)),1.6);continue}if(t>a+1.12)continue;for(let q=0;q<11;q++){const u=t-q*.011;if(u<a||u>a+1)continue;const p=u-a,e=p*p*(3-2*p),s=1-q/11;dot(mix(sx,lx,e),mix(sy,ly,e)-Math.sin(e*Math.PI)*(.02+rnd(i,35)*.09),r0*1.5*s,r0*1.5*s,[1,.62,.28],s*s*.6,1.7)}}
   dot(lx,ly,.075,.052,[1,.78,.5],Math.min(1.1,got*.22+.42*ss(37.6,38.2,t)*(1-ss(40.4,41.2,t)))+.16*ss(37.8,38.6,t)*(1-ss(41,42.4,t)),2.4);
   }
  E.shadeTop=mix(.34,.42,ss(20,24,t))*ss(16.5,17.5,t)*(t>T.end?1:1);if(t>44)E.shadeBot=.5*ss(44.6,46,t);if(t>36)E.shadeTop=mix(.42,.78,ss(40.2,41.4,t)*(1-ss(42.2,44,t)));E.shadeBot=t>T.end?.35*ss(45,45.8,t):0;E.bloom=mix(.12,.4,t<T.dusk[0]?0:t<26?ss(20.5,23,t):1-ss(40.5,42.6,t));E.vig=.35}
 else{const cam=camAt(t),lv=new Float32Array(48),go=i=>smoother(T.leave-.5+i*.045,T.leave+.95+i*.045,t);LI.forEach((l,i)=>{const o=T.on(i),on=ss(o-.03,o+.16,t),fl=1+1.1*Math.exp(-Math.max(0,t-o)*3.2);lv.set([l[0],l[1]+go(i)*5,l[2],on*fl*(.88+.12*Math.sin(t*2.3+i*2))*(1-go(i)*.4)],i*4)});
  to(lmap);gl.clearColor(0,0,0,1);gl.clear(gl.COLOR_BUFFER_BIT);if(t>T.hundred){add();pDot.use();for(const m of MANY){const a=manyOn(m,t)*(1-ss(m.l,m.l+.7,t));if(a>.01)pDot.s('r',m.x/LMX,-m.z/LMZ*2-1,1.7/LMX,3.4/LMZ).s('col',1,1,1,a*(PH?.17:.55)*(m.h?2.2:1)).s('soft',2.2),quad()}gl.disable(gl.BLEND)}
  to(main);pCloud.use().s('LM',tx(lmap.t,2)).s('N',tx3(N3,3)).s('sky',tx(tSky,1)).s('cam',...cam).s('t',t).s('asp',A).s('F',F).s('sh',SH).s('hor',G.hor).s('sk4',...G.sky).s('L',lv);quad();SH_=SH;
  const pj=(x,y,z)=>{const d=cam[2]-z;return[.5+(x-cam[0])*F/A/d/2,.5-((y-cam[1])*F/d+SH)/2,d]};
  add();LI.forEach((l,i)=>{const on=lv[i*4+3]*(1-ss(36.3,37.1,t));if(!on)return;const[x,y,d]=pj(l[0],lv[i*4+1]+.25,l[2]);if(d<.4)return;const near=ss(.4,2,d);dot(x,y,.8/d,.5/d,[1,.55,.22],on*.17*near,2);dot(x,y,.07/d,.07/d,[1,.82,.55],Math.min(1.3,on)*near,1.8);const g=go(i);if(g>0)for(let q=0;q<40;q++){const u=Math.max(0,l[1]+(lv[i*4+1]-l[1])*(1-q/40)),[a,b]=pj(l[0],u+.25,l[2]);dot(a,b,.07/d*(1-q/50)*(PH?1.5:1),.12/d*(PH?3.4:1),[1,.72,.4],.35*(1-q/40)*g*(1-ss(36.3,37.1,t)),1.7)}});
  if(t>T.hundred){pDot.use();for(const m of MANY){const g=ss(m.l,m.l+1.1,t),a=manyOn(m,t)*(1-g);if(a<.01)continue;const[x,y,d]=pj(m.x,m.y+.2+g*g*6,m.z);if(d<1||x<-.05||x>1.05||y<-.05)continue;const q=Math.max((PH?.0017:.0010),.055/d*(PH?.75:1))*(m.h?1.9:1),f=.45+.55*Math.exp(-d*.03);dot(x,y,q*3.4,q*3.4*(1/A)*A,[1,.55,.22],a*.13*f,2);dot(x,y,q,q*(1+g*5),[1,.82,.55],a*f,1.5)}}
  over();LI.map((l,i)=>({i,l,d:cam[2]-l[2]})).sort((a,b)=>b.d-a.d).forEach(({i,l,d})=>{const o=T.on(i),a=t-o-.12;if(a<0||d<.8)return;const p=outBack(a/.7),g=go(i);drawPane(i,'c',clamp(Math.floor(2+a*1.15),2,4));const w=PH?1.75:1.9;paint(i,mat(l[0]-cam[0],l[1]+.62+.55*p+Math.sin(t*1.3+i)*.03+g*5-cam[1],-d,w*mix(.5,1,p),w*.625*mix(.5,1,p),clamp((l[0]-cam[0])/d*-1.1,-.6,.6),0,0),clamp(a/.25)*ss(.9,2.2,d)*(1-ss(.3,.8,g)),.55)});
  
  const up1=clamp((t-T.dive)/1.5),dn=clamp((T.back-t)/1.5),p=t<30?up1:dn;if(p<1){const ff=await foot('dusk',191.9),x=1-ss(.2,.8,p),sh=p*p*(1.6-.6*p)*.62;SH_=0;over();pHill.use().s('a',tx(tA,0)).s('b',tx(tB,1)).s('f',ff).s('shift',sh).s('cross_',x).s('lap',...LAP,PH?.020:.0105,PH?.0095:.0165).s('hor',G.hor);quad();
   if(x>0){add();for(let i=0;i<12;i++){const[sx,sy]=SLOT[i],d=16/-slot(i)[2];const q=t>30?1-ss(T.home(i)-.1,T.home(i)+.35,t):1;glowOn(sx,sy+sh+.055*(t<30?13/-slot(i)[2]*1.2:d),d,x*q,x*q,t,i)}if(t>30)for(let i=0;i<1100;i++){const r0=(PH?.0021:.0013)*(1+rnd(i,34)*.8);dot(rnd(i,32),G.hor-.045+.11*Math.pow(rnd(i,33),1.4)+sh,r0,r0,[1,.72,.4],x*.55*(.8+.2*Math.sin(t*2+i)),1.6)}}}
  E.shadeTop=.40;E.bloom=.6;E.vig=.42}
 gl.disable(gl.BLEND);let src=main;chain.forEach((c,i)=>{to(c);pDown.use().s('a',tx(src.t,0)).s('px',1/src.w,1/src.h).s('th',i?0:.72);quad();src=c});gl.enable(gl.BLEND);gl.blendFunc(gl.ONE,gl.ONE);for(let i=chain.length-1;i>0;i--){to(chain[i-1]);pUp.use().s('a',tx(chain[i].t,0)).s('px',1/chain[i].w,1/chain[i].h).s('k',.8);quad()}gl.disable(gl.BLEND);
 words(t);to(null);pEnd.use().s('N',tx3(N3,3)).s('a',tx(main.t,0)).s('bl',tx(chain[0].t,1)).s('tx',tx(tText,2)).s('t',t);for(const k in E)Array.isArray(E[k])?pEnd.s(k,...E[k]):pEnd.s(k,E[k]);quad()}
const img=async u=>createImageBitmap(await(await fetch(u)).blob());
window.ready=(async()=>{await Promise.all(['500 40px "Inter Tight"','600 40px "Inter Tight"','700 40px "Inter Tight"','400 40px "JetBrains Mono"','600 40px "JetBrains Mono"'].map(f=>document.fonts.load(f,'✓✔›●a')));if(G.desk)up(tDesk,await img(PH?'cropp.png':'gen/desk.png'));up(tSky,await img(PH?'hero-mobile-night.jpg':'hero-night.jpg'))})();
window.grab=async(t,q=.97)=>{await render(t+START);const b=await new Promise(r=>cv.toBlob(r,'image/jpeg',q));const a=new Uint8Array(await b.arrayBuffer());let s='';for(let i=0;i<a.length;i+=32768)s+=String.fromCharCode(...a.subarray(i,i+32768));return btoa(s)};
