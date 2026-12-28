import * as THREE from 'three'
import type { Physics } from '../engine/physics'

export type WallBox = { minX: number; maxX: number; minZ: number; maxZ: number }
export type HideSpot = { id: string; pos: THREE.Vector3; yaw: number; kind: 'wardrobe' | 'desk' | 'bed' }
export type Interactable = { id: string; pos: THREE.Vector3; radius: number; labelKey: string; kind: string }

function canvasTexture(draw: (g: CanvasRenderingContext2D, w: number, h: number) => void, w = 256, h = 256): THREE.CanvasTexture {
  const c = document.createElement('canvas'); c.width = w; c.height = h
  const g = c.getContext('2d')!; draw(g, w, h)
  const t = new THREE.CanvasTexture(c); t.wrapS = t.wrapT = THREE.RepeatWrapping; t.colorSpace = THREE.SRGBColorSpace
  return t
}

export class World {
  readonly scene = new THREE.Scene()
  readonly spawn = new THREE.Vector3(-13, 1.1, 11)
  readonly walls: WallBox[] = []
  readonly hideSpots: HideSpot[] = []
  readonly interactables: Interactable[] = []
  readonly flickerLights: THREE.PointLight[] = []
  sun = new THREE.DirectionalLight(0x223344, 0.2)
  private dust: THREE.Points
  private time = 0

  constructor(private readonly physics: Physics) {
    this.scene.background = new THREE.Color(0x030304)
    this.scene.fog = new THREE.FogExp2(0x050506, 0.05)
    this.scene.add(new THREE.AmbientLight(0x33404a, 0.38))
    this.scene.add(new THREE.HemisphereLight(0x2a3644, 0x0a0806, 0.35))
    this.build()
    const n = 800; const pos = new Float32Array(n * 3)
    for (let i = 0; i < n; i++) { pos[i*3] = -18 + Math.random()*36; pos[i*3+1] = Math.random()*3; pos[i*3+2] = -14 + Math.random()*28 }
    const geo = new THREE.BufferGeometry(); geo.setAttribute('position', new THREE.BufferAttribute(pos, 3))
    this.dust = new THREE.Points(geo, new THREE.PointsMaterial({ color: 0x9aa5a0, size: 0.02, transparent: true, opacity: 0.5, depthWrite: false }))
    this.scene.add(this.dust)
  }

  private wallMat(): THREE.MeshStandardMaterial {
    const tex = canvasTexture((g,w,h)=>{
      g.fillStyle='#5a6258'; g.fillRect(0,0,w,h)
      g.fillStyle='#4a524c'; g.fillRect(0,h*0.55,w,h*0.45)
      for(let i=0;i<900;i++){ g.fillStyle=`rgba(${20+Math.random()*40},${25+Math.random()*35},${20+Math.random()*30},${Math.random()*0.25})`; g.fillRect(Math.random()*w,Math.random()*h,2+Math.random()*8,1+Math.random()*5) }
      for(let i=0;i<24;i++){ g.strokeStyle=`rgba(30,32,28,${0.15+Math.random()*0.3})`; g.lineWidth=1+Math.random()*3; g.beginPath(); const x=Math.random()*w; g.moveTo(x,Math.random()*h*0.4); g.lineTo(x+(Math.random()-0.5)*8,h*(0.5+Math.random()*0.5)); g.stroke() }
    }); tex.repeat.set(2,1)
    return new THREE.MeshStandardMaterial({ map: tex, roughness: 0.95 })
  }
  private floorMat(): THREE.MeshStandardMaterial {
    const tex = canvasTexture((g,w,h)=>{
      g.fillStyle='#3d4140'; g.fillRect(0,0,w,h); const t=32
      for(let y=0;y<h/t;y++)for(let x=0;x<w/t;x++){ g.fillStyle=(x+y)%2?'#454a48':'#383d3c'; g.fillRect(x*t,y*t,t-1,t-1) }
      for(let i=0;i<1200;i++){ g.fillStyle=`rgba(0,0,0,${Math.random()*0.3})`; g.fillRect(Math.random()*w,Math.random()*h,2,2) }
    }); tex.repeat.set(12,10)
    return new THREE.MeshStandardMaterial({ map: tex, roughness: 0.85 })
  }
  private wall(x:number,z:number,w:number,d:number,h=3.2): THREE.Mesh {
    const m=new THREE.Mesh(new THREE.BoxGeometry(w,h,d), this.wallMat()); m.position.set(x,h/2,z); m.castShadow=true; m.receiveShadow=true; this.scene.add(m)
    this.physics.addStaticBox(new THREE.Vector3(x,h/2,z), new THREE.Vector3(w,h,d))
    this.walls.push({minX:x-w/2,maxX:x+w/2,minZ:z-d/2,maxZ:z+d/2}); return m
  }
  private segments(at:number, axis:'x'|'z', spans:[number,number][]): void {
    const T=0.35
    for(const [a,b] of spans){ const len=b-a; if(len<=0.05)continue; const mid=(a+b)/2; if(axis==='z') this.wall(mid,at,len,T); else this.wall(at,mid,T,len) }
  }
  private box(x:number,y:number,z:number,w:number,h:number,d:number,color:string,ry=0,rough=0.9): THREE.Mesh {
    const m=new THREE.Mesh(new THREE.BoxGeometry(w,h,d), new THREE.MeshStandardMaterial({color,roughness:rough})); m.position.set(x,y,z); m.rotation.y=ry; m.castShadow=true; m.receiveShadow=true; this.scene.add(m); return m
  }
  private bed(x:number,z:number,ry:number): void {
    const g=new THREE.Group(); g.position.set(x,0,z); g.rotation.y=ry
    const frame=new THREE.Mesh(new THREE.BoxGeometry(0.95,0.25,2.1), new THREE.MeshStandardMaterial({color:0x6a716c,roughness:0.6,metalness:0.4})); frame.position.y=0.55
    const mat=new THREE.Mesh(new THREE.BoxGeometry(0.9,0.16,2.0), new THREE.MeshStandardMaterial({color:0x8a8d84,roughness:1})); mat.position.y=0.72
    const pillow=new THREE.Mesh(new THREE.BoxGeometry(0.6,0.12,0.4), new THREE.MeshStandardMaterial({color:0x9a9d94,roughness:1})); pillow.position.set(0,0.85,-0.7)
    g.add(frame,mat,pillow)
    for(const [lx,lz] of [[-0.4,-0.9],[0.4,-0.9],[-0.4,0.9],[0.4,0.9]]){ const leg=new THREE.Mesh(new THREE.CylinderGeometry(0.03,0.03,0.55), new THREE.MeshStandardMaterial({color:0x555a56,metalness:0.6,roughness:0.4})); leg.position.set(lx,0.27,lz); g.add(leg) }
    g.traverse(o=>{ if(o instanceof THREE.Mesh){o.castShadow=true;o.receiveShadow=true} }); this.scene.add(g)
    this.physics.addStaticBox(new THREE.Vector3(x,0.45,z), new THREE.Vector3(1,0.9,2.1), new THREE.Quaternion().setFromEuler(new THREE.Euler(0,ry,0)))
  }
  private wardrobe(x:number,z:number,ry:number,id:string): void {
    const g=new THREE.Group(); g.position.set(x,0,z); g.rotation.y=ry
    const body=new THREE.Mesh(new THREE.BoxGeometry(1.2,2.2,0.65), new THREE.MeshStandardMaterial({color:0x4c3f33,roughness:0.9})); body.position.y=1.1
    const dL=new THREE.Mesh(new THREE.BoxGeometry(0.55,2.0,0.04), new THREE.MeshStandardMaterial({color:0x5d4d3d,roughness:0.85})); dL.position.set(-0.28,1.1,-0.35)
    const dR=dL.clone(); dR.position.x=0.28
    g.add(body,dL,dR); g.traverse(o=>{ if(o instanceof THREE.Mesh){o.castShadow=true;o.receiveShadow=true} }); this.scene.add(g)
    this.physics.addStaticBox(new THREE.Vector3(x,1.1,z), new THREE.Vector3(1.2,2.2,0.65), new THREE.Quaternion().setFromEuler(new THREE.Euler(0,ry,0)))
    this.hideSpots.push({id,pos:new THREE.Vector3(x,1.0,z),yaw:ry+Math.PI,kind:'wardrobe'})
  }
  private desk(x:number,z:number,ry:number,id:string): void {
    const g=new THREE.Group(); g.position.set(x,0,z); g.rotation.y=ry
    const top=new THREE.Mesh(new THREE.BoxGeometry(1.5,0.07,0.75), new THREE.MeshStandardMaterial({color:0x5a4a38,roughness:0.8})); top.position.y=0.78; g.add(top)
    for(const [lx,lz] of [[-0.65,-0.3],[0.65,-0.3],[-0.65,0.3],[0.65,0.3]]){ const leg=new THREE.Mesh(new THREE.BoxGeometry(0.07,0.78,0.07), new THREE.MeshStandardMaterial({color:0x453829,roughness:0.9})); leg.position.set(lx,0.39,lz); g.add(leg) }
    const papers=new THREE.Mesh(new THREE.BoxGeometry(0.5,0.02,0.35), new THREE.MeshStandardMaterial({color:0xb8b4a4,roughness:1})); papers.position.set(0.2,0.83,0); papers.rotation.y=0.4; g.add(papers)
    g.traverse(o=>{ if(o instanceof THREE.Mesh){o.castShadow=true;o.receiveShadow=true} }); this.scene.add(g)
    this.physics.addStaticBox(new THREE.Vector3(x,0.4,z), new THREE.Vector3(1.5,0.8,0.75), new THREE.Quaternion().setFromEuler(new THREE.Euler(0,ry,0)))
    this.hideSpots.push({id,pos:new THREE.Vector3(x,0.55,z),yaw:ry,kind:'desk'})
  }
  private blood(x:number,z:number,s:number): void {
    const tex=canvasTexture((g,w,h)=>{ g.clearRect(0,0,w,h); g.fillStyle='rgba(90,8,8,0.85)'; g.beginPath(); g.ellipse(w/2,h/2,w*0.32,h*0.22,0.4,0,Math.PI*2); g.fill(); for(let i=0;i<26;i++){ const a=Math.random()*Math.PI*2,r=Math.random()*w*0.42; g.beginPath(); g.arc(w/2+Math.cos(a)*r,h/2+Math.sin(a)*r*0.7,2+Math.random()*9,0,Math.PI*2); g.fill() } })
    const m=new THREE.Mesh(new THREE.PlaneGeometry(s,s), new THREE.MeshBasicMaterial({map:tex,transparent:true,depthWrite:false,opacity:0.9})); m.rotation.x=-Math.PI/2; m.rotation.z=Math.random()*Math.PI; m.position.set(x,0.02,z); m.renderOrder=2; this.scene.add(m)
  }
  private corridorLight(x:number,z:number,intensity=0.7): void {
    const bulb=new THREE.Mesh(new THREE.BoxGeometry(1.4,0.08,0.3), new THREE.MeshStandardMaterial({color:0xd8e2d0,emissive:0xb9c9a8,emissiveIntensity:1.4})); bulb.position.set(x,3.05,z); this.scene.add(bulb)
    const l=new THREE.PointLight(0xaebfa0,intensity,9,1.6); l.position.set(x,2.8,z); this.scene.add(l); this.flickerLights.push(l)
  }
  private doorProp(x:number,z:number,ry:number): void {
    const g=new THREE.Group(); g.position.set(x,0,z); g.rotation.y=ry
    const door=new THREE.Mesh(new THREE.BoxGeometry(1.05,2.15,0.06), new THREE.MeshStandardMaterial({color:0x4e5a55,roughness:0.7,metalness:0.2})); door.position.set(0.5,1.07,0)
    const knob=new THREE.Mesh(new THREE.SphereGeometry(0.045,10,8), new THREE.MeshStandardMaterial({color:0x8a8f88,metalness:0.8,roughness:0.3})); knob.position.set(0.92,1.05,0.06)
    g.add(door,knob); door.castShadow=true; this.scene.add(g)
  }
  private build(): void {
    const floor=new THREE.Mesh(new THREE.BoxGeometry(36.4,0.2,28.4), this.floorMat()); floor.position.y=-0.1; floor.receiveShadow=true; this.scene.add(floor)
    this.physics.addStaticBox(new THREE.Vector3(0,-0.1,0), new THREE.Vector3(36.4,0.2,28.4))
    const ceil=new THREE.Mesh(new THREE.BoxGeometry(36.4,0.2,28.4), new THREE.MeshStandardMaterial({color:0x3a3f3c,roughness:1})); ceil.position.y=3.3; this.scene.add(ceil)
    const T=0.35
    this.wall(0,-14,36,T); this.wall(0,14,36,T); this.wall(-18,0,T,28); this.wall(18,0,T,28)
    this.segments(-1.6,'z',[[-18,-13.7],[-12.3,-5.7],[-4.3,-0.9],[0.9,4.3],[5.7,13.3],[14.7,18]])
    this.segments(1.6,'z',[[-18,-13.7],[-12.3,-0.9],[0.9,12.3],[13.7,18]])
    this.segments(-1.6,'x',[[-14,-10.7],[-9.3,-1.6]])
    this.segments(1.6,'x',[[-14,-10.7],[-9.3,-1.6]])
    this.segments(-6,'z',[[-18,-14.7],[-13.3,-5.7],[-4.3,4.3],[5.7,13.3],[14.7,18]])
    this.wall(-10,-10,T,8); this.wall(10,-10,T,8)
    this.segments(6,'z',[[-18,-13.7],[-12.3,12.3],[13.7,18]])
    this.wall(-8,4.8,T,6.4); this.wall(8,4.8,T,6.4)
    this.segments(8,'z',[[-8,-0.9],[0.9,8]])
    this.segments(-1.6,'x',[[1.6,4.1],[5.5,8]])
    this.segments(1.6,'x',[[1.6,4.1],[5.5,8]])
    this.doorProp(-13.4,-1.6,Math.PI/2); this.doorProp(-5.4,-1.6,Math.PI/3); this.doorProp(5.4,-1.6,-Math.PI/4)
    this.doorProp(-13.4,1.6,Math.PI/5); this.doorProp(0,8,Math.PI/6); this.doorProp(-1.6,4.8,Math.PI/2.4); this.doorProp(1.6,4.8,-Math.PI/2.6)
    this.desk(-13,9,0,'reception-desk'); this.wardrobe(-17,12.5,0,'reception-wardrobe'); this.bed(-10.5,12,Math.PI/2)
    this.bed(-16,-9,0); this.bed(-16,-12.5,0); this.bed(-11.5,-12.5,Math.PI); this.wardrobe(-17.2,-7,Math.PI/2,'ward1-wardrobe'); this.desk(-11,-7.5,Math.PI/2,'ward1-desk')
    this.desk(-6,-12.8,0,'office-desk'); this.desk(-3,-8,Math.PI/2,'office-desk2'); this.wardrobe(-9.2,-13.2,Math.PI,'office-wardrobe')
    this.bed(3,-9,0); this.bed(3,-12.5,0); this.bed(8.5,-12.5,Math.PI); this.wardrobe(9.2,-7,-Math.PI/2,'ward2-wardrobe')
    this.box(12,1,-13.4,4,2,0.6,'#4a4238'); this.box(16,1,-13.4,3,2,0.6,'#423a32'); this.box(17.4,1,-9,0.6,2,4,'#4a4238'); this.wardrobe(11,-7,Math.PI/2,'storage-wardrobe')
    this.bed(-6.5,4,0); this.bed(-6.5,6.8,Math.PI); this.wardrobe(-7.2,2.4,Math.PI,'ward3-wardrobe')
    this.bed(6.5,4,0); this.bed(6.5,6.8,Math.PI); this.wardrobe(7.2,2.4,Math.PI,'ward4-wardrobe'); this.desk(3,7.2,0,'ward4-desk')
    this.box(0,0.55,11,0.9,0.25,2.2,'#7a807c',0,0.4); this.box(0,0.2,11,0.7,0.4,1.6,'#5c625e',0,0.5)
    const lampArm=new THREE.Mesh(new THREE.CylinderGeometry(0.04,0.04,1.6), new THREE.MeshStandardMaterial({color:0x666c68,metalness:0.7,roughness:0.3})); lampArm.position.set(0.8,1.8,11); lampArm.rotation.z=0.5
    const lampHead=new THREE.Mesh(new THREE.CylinderGeometry(0.35,0.45,0.25), new THREE.MeshStandardMaterial({color:0x8a8f8a,metalness:0.6,roughness:0.35})); lampHead.position.set(0.25,2.45,11)
    this.scene.add(lampArm,lampHead)
    this.box(-3,1.4,13.4,2.2,1.4,0.25,'#2c3436',0,0.3); this.wardrobe(-7.2,9,Math.PI,'or-wardrobe'); this.desk(6.8,9.2,-Math.PI/2,'or-desk')
    this.box(13,1.1,13.5,2.6,2.2,0.3,'#5c6668',0,0.4); this.desk(15,8,Math.PI,'elevator-desk'); this.wardrobe(17.2,5,-Math.PI/2,'elevator-wardrobe')
    this.box(-8,0.3,0.8,0.5,0.6,0.5,'#4c4438',0.7); this.box(7,0.25,-0.9,0.5,0.5,0.5,'#544a3e',-0.4); this.box(12,0.3,0.7,0.5,0.6,0.5,'#4c4438',1.9)
    const iv=(x:number,z:number)=>{ const pole=new THREE.Mesh(new THREE.CylinderGeometry(0.025,0.025,1.9), new THREE.MeshStandardMaterial({color:0x777d78,metalness:0.7,roughness:0.3})); pole.position.set(x,0.95,z); const bag=new THREE.Mesh(new THREE.BoxGeometry(0.16,0.28,0.06), new THREE.MeshStandardMaterial({color:0x9aa39a,transparent:true,opacity:0.7})); bag.position.set(x+0.15,1.65,z); this.scene.add(pole,bag) }
    iv(-4,-1); iv(9,1); iv(-15,3); iv(4,10.2)
    const wheel=(x:number,z:number,ry:number)=>{ const g=new THREE.Group(); g.position.set(x,0,z); g.rotation.y=ry; const seat=new THREE.Mesh(new THREE.BoxGeometry(0.55,0.06,0.5), new THREE.MeshStandardMaterial({color:0x3c3a34,roughness:0.9})); seat.position.y=0.5; g.add(seat); for(const s of [-1,1]){ const w=new THREE.Mesh(new THREE.TorusGeometry(0.3,0.025,8,20), new THREE.MeshStandardMaterial({color:0x6a6f6a,metalness:0.6})); w.position.set(s*0.32,0.32,0); w.rotation.y=Math.PI/2; g.add(w) } this.scene.add(g) }
    wheel(-2,0.9,0.8); wheel(15.5,-0.8,-1.2)
    this.blood(-13,8,2.2); this.blood(-9,3,1.6); this.blood(-5,0.5,1.4); this.blood(0,-2,2.6); this.blood(0,6,1.8); this.blood(0.5,10.5,2.4); this.blood(6,-5,1.5); this.blood(13,-9,1.7); this.blood(-16,-10,1.9); this.blood(16.5,0,1.8); this.blood(-6,-11,1.3)
    this.corridorLight(-13,0,0.5); this.corridorLight(-5,0,0.35); this.corridorLight(5,0,0.45); this.corridorLight(13,0,0.3); this.corridorLight(0,-8,0.4); this.corridorLight(0,4.5,0.35); this.corridorLight(-13,10,0.3); this.corridorLight(13,10,0.3)
    this.interactables.push(
      {id:'keycard',pos:new THREE.Vector3(-6,1,-12.8),radius:2.2,labelKey:'interact.keycard',kind:'keycard'},
      {id:'power',pos:new THREE.Vector3(16.8,1.4,-9),radius:2.2,labelKey:'interact.power',kind:'power'},
      {id:'diary1',pos:new THREE.Vector3(-16,1,-9),radius:2.2,labelKey:'interact.diary',kind:'diary1'},
      {id:'diary2',pos:new THREE.Vector3(3,1,-9),radius:2.2,labelKey:'interact.diary',kind:'diary2'},
      {id:'diary3',pos:new THREE.Vector3(0,1,11),radius:2.4,labelKey:'interact.diary',kind:'diary3'},
      {id:'orkey',pos:new THREE.Vector3(6.5,1,4),radius:2.2,labelKey:'interact.key',kind:'orkey'},
      {id:'elevator',pos:new THREE.Vector3(16.9,1.2,0),radius:2.4,labelKey:'interact.elevator',kind:'elevator'},
    )
  }
  isBlocked(x:number,z:number,pad=0.32): boolean {
    for(const w of this.walls){ if(x>w.minX-pad && x<w.maxX+pad && z>w.minZ-pad && z<w.maxZ+pad) return true }
    return false
  }
  hasLineOfSight(a:THREE.Vector3,b:THREE.Vector3): boolean {
    const dx=b.x-a.x,dz=b.z-a.z,dist=Math.hypot(dx,dz),steps=Math.max(1,Math.ceil(dist/0.35))
    for(let i=1;i<steps;i++){ const t=i/steps; if(this.isBlocked(a.x+dx*t,a.z+dz*t,0.12)) return false }
    return true
  }
  update(frameSeconds:number): void {
    this.time+=frameSeconds
    for(let i=0;i<this.flickerLights.length;i++){ const l=this.flickerLights[i]; const n=Math.random(); const base=[0.5,0.35,0.45,0.3,0.4,0.35,0.3,0.3][i%8]; l.intensity=n<0.06?0.02:n<0.12?base*0.3:base*(0.9+Math.random()*0.2) }
    this.dust.rotation.y+=frameSeconds*0.004; this.dust.position.y=Math.sin(this.time*0.1)*0.05
  }
  get shadowMapSize(): number { return 1024 }
}
