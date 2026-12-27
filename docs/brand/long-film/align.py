import sys,numpy as np
from PIL import Image
from scipy.optimize import minimize
from scipy.ndimage import map_coordinates,gaussian_filter
# find sx,sy,ox,oy so that still(norm) = o + s*video(norm)
a=np.asarray(Image.open(sys.argv[1]).convert('L'),float);b=np.asarray(Image.open(sys.argv[2]).convert('L'),float)
f=lambda x,s:gaussian_filter(x,s)
H,W=b.shape;y,x=np.mgrid[int(H*.42):int(H*.80):3,int(W*.2):int(W*.8):3];p=None;best=None
for sg in (6,2):
    A=f(a,sg*a.shape[1]/W);B=f(b,sg);B=B-f(b,sg*6);A=A-f(a,sg*6*a.shape[1]/W);T=B[y,x]
    def c(v):
        X=(v[0]+v[2]*x/W)*a.shape[1];Y=(v[1]+v[3]*y/H)*a.shape[0];return -np.corrcoef(map_coordinates(A,[Y,X],order=1).ravel(),T.ravel())[0,1]
    if p is None:
        g=[(c([ox,oy,s,s]),ox,oy,s) for s in np.arange(.9,1.061,.02) for ox in np.arange(-.06,.12,.01) for oy in np.arange(-.06,.12,.01)];g=min(g);p=[g[1],g[2],g[3],g[3]]
    r=minimize(c,p,method='Nelder-Mead',options=dict(xatol=1e-5,fatol=1e-6,initial_simplex=np.array([p]+[np.add(p,d) for d in np.eye(4)*.006])));p=r.x
print(sys.argv[2],p.round(5).tolist(),r.fun)
