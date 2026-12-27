# The sound, made from nothing but numbers and one piece of music. sound.py music.mp3 out.wav
import sys,subprocess,numpy as np
from scipy.signal import butter,sosfilt,fftconvolve
from scipy.io import wavfile
sr=48000;N=50*sr;t=np.arange(N)/sr;R=np.random.default_rng(7);out=np.zeros((N,2));wet=np.zeros((N,2))
T0=15;START=7;pop=[7,7.3,7.75,8.15,8.5,8.8,9.05,9.3,9.5,9.7,9.9,10.05]
bp=lambda x,a,b,o=2:sosfilt(butter(o,[a,b],'band',fs=sr,output='sos'),x)
lp=lambda x,a,o=2:sosfilt(butter(o,a,'low',fs=sr,output='sos'),x)
env=lambda pts:np.interp(t,[p[0] for p in pts],[p[1] for p in pts])
def put(x,at,g=1,pan=0,w=0):
    i=int(at*sr);x=x[:max(0,N-i)];s=np.stack([x*np.cos((pan+1)*np.pi/4),x*np.sin((pan+1)*np.pi/4)],1)*g*1.41
    out[i:i+len(x)]+=s;wet[i:i+len(x)]+=s*w
def click(at,g=.1,pan=0):
    n=int(.03*sr);x=R.normal(size=n)*np.exp(-np.arange(n)/sr*260);x=bp(x,500+R.random()*500,2400);x+=.5*np.sin(2*np.pi*(150+R.random()*40)*np.arange(n)/sr)*np.exp(-np.arange(n)/sr*170);put(x,at,g*(.8+.4*R.random()),pan+R.random()*.2-.1,.12)
for k in range(49):click(12.8+k*1.2/49+R.random()*.012,.075)
# windows landing
for i,p in enumerate(pop[1:]):
    n=int(.5*sr);u=np.arange(n)/sr;f=60+70*np.exp(-u*22)+i*2;x=np.sin(2*np.pi*np.cumsum(f)/sr)*np.exp(-u*9)+.25*lp(R.normal(size=n),1800)*np.exp(-u*45);put(x,p,.34,(R.random()-.5)*.9,.2)
# errors
at=7.8
while at<10.8:
    n=int(.12*sr);u=np.arange(n)/sr;f=R.choice([466,494,622,659,880]);put(np.sign(np.sin(2*np.pi*f*u))*.2*np.exp(-u*24)+np.sin(2*np.pi*f*1.06*u)*.4*np.exp(-u*24),at,.09+.03*(at-7.8),(R.random()-.5)*1.6,.15);at+=max(.07,.40-(at-7.8)*.13)
# the fan
g=env([(0,.05),(7,.05),(8,.09),(9.5,.20),(10.9,.27),(12.1,.27),(13.2,.05),(14.7,.02),(15,0),(50,0)])
f=env([(0,230),(7,230),(8,320),(10.9,760),(12.1,800),(13.3,120),(50,300)]);ph=2*np.pi*np.cumsum(f)/sr
for c in (0,1):
    n=R.normal(size=N);fan=bp(n,180,1500)*1.1+bp(n,1500,3400)*.30*np.clip((t-7.5)/3.4,0,1);fan+=(np.sin(ph)+.5*np.sin(2*ph+1)+.25*np.sin(3.01*ph))*.07;out[:,c]+=fan*g*.9
# dread, then nothing
u=env([(7,0),(10.85,1),(10.9,0)]);out+=(sum(np.sin(2*np.pi*np.cumsum(np.full(N,a)*(1+.5*np.clip((t-7)/3.9,0,1)**2))/sr) for a in (55,58.3,82.4))*.075*u**1.6)[:,None]
# frozen: everything stops, one low thud
a=int(10.86*sr);L=int(.05*sr);out[a:a+L]*=np.linspace(1,0,L)[:,None]**2;out[a+L:int(12.45*sr)]=0
n=int(1.2*sr);v=np.arange(n)/sr;put(np.sin(2*np.pi*(46*v+1.6*(1-np.exp(-v*18))))*np.minimum(1,v/.006)*np.exp(-v*4.5),10.88,.62,0,.3)
# enter, and the breath before the sky
n=int(.4*sr);v=np.arange(n)/sr;put(np.sin(2*np.pi*(90+60*np.exp(-v*40))*v)*np.exp(-v*12)+.3*bp(R.normal(size=n),700,4000)*np.exp(-v*90),14.35,.4,0,.35)
def whoosh(at,d,g,p0,p1,lo=300,hi=2600,w=.3):
    n=int(d*sr);v=np.linspace(0,1,n);x=R.normal(size=n);x=bp(x,lo,hi)*np.sin(np.pi*v**.7)**2;i=int(at*sr);x=x[:N-i];v=v[:len(x)];p=p0+(p1-p0)*v
    s=np.stack([x*np.cos((p+1)*np.pi/4),x*np.sin((p+1)*np.pi/4)],1)*g;out[i:i+len(x)]+=s;wet[i:i+len(x)]+=s*w
whoosh(14.55,1.3,.55,0,0,120,900)
def tone(f,d,a=.004,dec=2.,parts=((1,1),(2,.35),(3.01,.16),(4.2,.07))):
    v=np.arange(int(d*sr))/sr;return sum(k*np.sin(2*np.pi*f*m*v)*np.exp(-v*dec*m**.6) for m,k in parts)*np.minimum(1,v/a)
m=lambda n:440*2**((n-69)/12)
for n,g1 in ((26,.30),(38,.24),(45,.13),(50,.12),(54,.10),(57,.10),(62,.07)):
    v=np.arange(int(6*sr))/sr;x=sum(np.sin(2*np.pi*m(n)*k*v*(1+d))/k**1.7 for k in (1,2,3,4) for d in (-.0011,.0012))*np.minimum(1,v/.03)*np.exp(-v*.75);put(x,T0,g1*.5,0,.6)
for i in range(12):
    side=-1 if i in(0,2,4,6,8,10) else 1;whoosh(T0-.05+(11-i)*.075,1.5+R.random()*.6,.30,0,side*.95,250+R.random()*300,2200+R.random()*1500,.35)
v=np.arange(int(5*sr))/sr
for k_,n in enumerate((38,50,57,62,66,69,74)):put(sum(np.sin(2*np.pi*m(n)*k*v)/k**1.8 for k in (1,2,3))*np.minimum(1,v/.02)*np.exp(-v*.9),39.72 if k_<4 else 42.6,.10,0,.6)
# air above the clouds
a=np.stack([lp(R.normal(size=N),420,2)-lp(R.normal(size=N),70,1)*.6 for _ in (0,1)],1);out+=a*(env([(15,0),(16.5,.12),(24,.07),(36,.06),(41,.07),(48,.07),(50,0)])*(1+.4*np.sin(t*.9)))[:,None]
# one bell for each agent, then one note for each branch home
for i,n in enumerate([62,66,69,74,71,74,78,81,78,81,86,90]):put(tone(m(n),3.2,dec=1.7),25.39+i*.3333,.21,(-.6 if i%2==0 else .6)*(.4+.6*R.random()),.8)
# a hundred, then thousands
P=[62,66,69,71,74,78,81,83,86,90,93]
for k in range(30):put(tone(m(P[R.integers(3,11)]),1.6,a=.012,dec=3.2),30.72+R.random()*.8,.035,(R.random()-.5)*1.8,.7)
for k in range(260):put(tone(m(P[R.integers(4,11)]),1.3,a=.012,dec=4.),32.06+R.random()**.8*2.0,.024,(R.random()-.5)*1.9,.8)
for n,g1 in ((26,.30),(38,.26),(45,.14),(50,.12),(57,.10),(62,.09),(69,.07)):
    v=np.arange(int(5*sr))/sr;put(sum(np.sin(2*np.pi*m(n)*k*v*(1+d))/k**1.7 for k in (1,2,3,4) for d in (-.0011,.0012))*np.minimum(1,v/.09)*np.exp(-v*.8),32.06,g1*.32,0,.6)
whoosh(31.2,1.6,.35,0,0,140,1600,.4)
for k in range(140):whoosh(36.9+R.random()**.9*3.0,.9,.035,R.random()*1.8-.9,0,1200,5600,.3)
whoosh(35.0,2.2,.45,0,0,160,2200,.5);whoosh(23.9,1.9,.40,0,.2,150,1500,.4)
for i,n in enumerate([62,64,66,69,71,74,76,78,81,83,86,90]):put(tone(m(n),1.6,a=.01,dec=3.4),37.72+i*.16667,.17,(R.random()-.5),.6);whoosh(36.72+i*.16667,1.1,.10,-.8 if i%2==0 else .8,0,900,5200,.3)
# a room as big as the sky
L=int(3.4*sr);ir=np.stack([lp(R.normal(size=L),5200)*np.exp(-np.arange(L)/sr*1.9) for _ in (0,1)],1);ir/=np.sqrt((ir**2).sum(0));rev=np.stack([fftconvolve(wet[:,c],ir[:,c])[:N] for c in (0,1)],1);rev[:int(T0*sr)]*=.35
out+=rev*.75
mu=np.frombuffer(subprocess.run(['ffmpeg','-v','error','-i',sys.argv[1],'-ac','2','-ar',str(sr),'-f','f32le','-'],capture_output=True,check=True).stdout,dtype=np.float32).reshape(-1,2)
i=int(T0*sr);k=min(len(mu),N-i);out[i:i+k]+=mu[:k]*np.interp(np.arange(k)/sr,[0,5,10,30,35],[1.9,1.35,1.0,1.0,1.5])[:,None]
out*=env([(0,0),(7,0),(7.03,1),(48.6,1),(50,0)])[:,None]
out=out[START*sr:];pk=np.abs(out).max();out=np.tanh(out*.45);print('peak',pk,[round(float(20*np.log10(np.sqrt((out[int(s*sr):int((s+2.5)*sr)]**2).mean())+1e-9)),1) for s in np.arange(0,42,2.5)])
wavfile.write(sys.argv[2],sr,(np.clip(out,-1,1)*32000).astype(np.int16))
