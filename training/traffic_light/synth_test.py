# 紅綠燈規則（app/js/traffic-light.js）的離線測試資料產生器。
# 合成：橫式燈頭（紅/黃/綠圓燈、綠色左轉/直行/右轉箭頭）＋旁邊兩位數倒數（七段或點矩陣 LED），
#       隨機粗細、旋轉 ±3°、模糊、JPEG 品質，夜間與白天背景，燈的大小 6–30 像素。
# 用法：python synth_test.py /tmp/tl --seed 2 [--real 記錄區/dataset]
#       node test_rules.mjs /tmp/tl
import json,glob,random,io,sys
from PIL import Image,ImageDraw,ImageFilter
import os, argparse
ap=argparse.ArgumentParser(description='產生紅綠燈規則測試用的裁切畫面（合成＋可選的實拍 dataset/ 資料夾）')
ap.add_argument('out'); ap.add_argument('--seed',type=int,default=1); ap.add_argument('--real',help='App 蒐集的 dataset/ 資料夾（.jpg + .json）')
A=ap.parse_args(); out=os.path.join(A.out,'cases'); os.makedirs(out,exist_ok=True)
cases=[]; K=[1]
def crop_like_app(im,box):
    vw,vh=im.size; bx,by,bw,bh=box[0]*vw,box[1]*vh,box[2]*vw,box[3]*vh
    m=min(bw,bh); sx=max(0,int(bx-m*3)); sy=max(0,int(by-m*2))
    ex=min(vw,int(bx+bw+m*3+0.999)); ey=min(vh,int(by+bh+m*2+0.999))
    sw,sh=ex-sx,ey-sy
    k=min(3,max(1,32/min(bw,bh))); k=min(k,256/max(sw,sh))  # 與 app/js/traffic-light.js 的 analyzeVideo 相同
    dw,dh=max(1,round(sw*k)),max(1,round(sh*k)); K[0]=k
    c=im.crop((sx,sy,ex,ey)).resize((dw,dh),Image.BILINEAR)
    return c,[(bx-sx)*k,(by-sy)*k,bw*k,bh*k]
def save(name,c,lamp,expect):
    open(f'{out}/{name}.rgba','wb').write(c.convert('RGBA').tobytes())
    cases.append(dict(name=name,w=c.width,h=c.height,lamp=lamp,expect=expect,k=K[0]))
# real
for f in (sorted(glob.glob(os.path.join(A.real,'*.json'))) if A.real else []):
    if not os.path.exists(f[:-5]+'.jpg'): continue
    j=json.load(open(f))
    if 'meta' not in j: continue
    im=Image.open(f[:-5]+'.jpg').convert('RGB')
    W0,H0=im.size
    # App 當下的辨識框（meta.dets，0–1）與人工／老師模型標註（boxes，像素）都測
    boxes=[x['box'] for x in j['meta'].get('dets',[]) if x['label']=='traffic light']
    boxes+=[[b['box'][0]/W0,b['box'][1]/H0,b['box'][2]/W0,b['box'][3]/H0] for b in j.get('boxes',[]) if b.get('cls')=='traffic light']
    for i,box in enumerate(boxes):
        c,l=crop_like_app(im,box); save('real_'+os.path.basename(f)[:-5]+f'_{i}',c,l,None)
# synthetic
SEGS={0:'abcdef',1:'bc',2:'abdeg',3:'abcdg',4:'bcfg',5:'acdfg',6:'acdefg',7:'abc',8:'abcdefg',9:'abcdfg'}
def seg_lines(x,y,w,h,segs):
    L={'a':((x,y),(x+w,y)),'b':((x+w,y),(x+w,y+h/2)),'c':((x+w,y+h/2),(x+w,y+h)),'d':((x,y+h),(x+w,y+h)),
       'e':((x,y+h/2),(x,y+h)),'f':((x,y),(x,y+h/2)),'g':((x,y+h/2),(x+w,y+h/2))}
    return [L[s] for s in segs]
COL={'red':(255,40,90),'green':(40,255,200),'yellow':(255,190,30)}
def draw_digit(d,x,y,h,col,dots):
    w=h*random.uniform(0.45,0.6); t=max(1,h*random.uniform(0.1,0.2))
    for (p,q) in seg_lines(x,y,w,h,SEGS[d]):
        if dots:
            n=max(3,int(((q[0]-p[0])**2+(q[1]-p[1])**2)**.5/(t*1.1)))
            for k in range(n+1):
                cx=p[0]+(q[0]-p[0])*k/n; cy=p[1]+(q[1]-p[1])*k/n
                d_.ellipse([cx-t/2,cy-t/2,cx+t/2,cy+t/2],fill=col)
        else: d_.line([p,q],fill=col,width=int(round(t)))
random.seed(A.seed)
for scale in [6,7,8,9,10,12,14,17,20,25,30]:
  for col in ['red','green','yellow']:
    for shape in ['circle','left','straight','right']:
      if col!='green' and shape!='circle': continue
      for night in [True,False]:
        val=random.randint(3,99)
        W,H=1280,720; bg=(8,8,12) if night else (120,140,160)
        im=Image.new('RGB',(W,H),bg); d_=ImageDraw.Draw(im)
        L=scale*1.6 # lamp diameter
        hx,hy=600,300; hw,hh=L*3.6,L*1.3  # horizontal head
        d_.rectangle([hx,hy,hx+hw,hy+hh],fill=(20,20,22))
        idx={'red':0,'yellow':1,'green':2}[col]
        cx=hx+L*0.3+idx*L*1.1+L/2; cy=hy+hh/2
        c=COL[col]
        if shape=='circle': d_.ellipse([cx-L/2,cy-L/2,cx+L/2,cy+L/2],fill=c)
        else:
            s=L/2
            if shape=='left': pts=[(cx-s,cy),(cx-s*0.1,cy-s*0.8),(cx-s*0.1,cy-s*0.3),(cx+s*0.9,cy-s*0.3),(cx+s*0.9,cy+s*0.3),(cx-s*0.1,cy+s*0.3),(cx-s*0.1,cy+s*0.8)]
            elif shape=='right': pts=[(2*cx-x,y) for x,y in [(cx-s,cy),(cx-s*0.1,cy-s*0.8),(cx-s*0.1,cy-s*0.3),(cx+s*0.9,cy-s*0.3),(cx+s*0.9,cy+s*0.3),(cx-s*0.1,cy+s*0.3),(cx-s*0.1,cy+s*0.8)]]
            else: pts=[(cx+(y-cy),cy+(x-cx)) for x,y in [(x,y) for x,y in [(cx-s,cy),(cx-s*0.1,cy-s*0.8),(cx-s*0.1,cy-s*0.3),(cx+s*0.9,cy-s*0.3),(cx+s*0.9,cy+s*0.3),(cx-s*0.1,cy+s*0.3),(cx-s*0.1,cy+s*0.8)]]]
            d_.polygon(pts,fill=c)
        # countdown box right of head
        dcol=COL['green' if col!='red' else 'red']
        dx=hx+hw+L*0.4; dh=L*1.0
        d_.rectangle([dx,hy-dh*0.2,dx+dh*1.9,hy+hh+dh*0.2],fill=(15,15,15))
        dd=[int(ch) for ch in str(val)]
        for k,dg in enumerate(dd): draw_digit(dg,dx+dh*0.15+k*dh*0.85,hy+(hh-dh)/2,dh,dcol,dots=random.random()<0.5)
        im=im.rotate(random.uniform(-3,3),resample=Image.BILINEAR,center=(hx,hy)).filter(ImageFilter.GaussianBlur(random.uniform(0.4,1.2)))
        b=io.BytesIO(); im.save(b,'JPEG',quality=random.choice([60,75,90])); im=Image.open(b).convert('RGB')
        box=[hx/W,hy/H,hw/W,hh/H]
        c2,l=crop_like_app(im,box)
        save(f'syn_s{scale}_{col}_{shape}_{"n" if night else "d"}',c2,l,dict(color=col,shape=shape,value=val))
json.dump(cases,open(os.path.join(A.out,'cases.json'),'w'))
print(len(cases))
