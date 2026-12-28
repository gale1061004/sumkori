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
  /** ── Ending stage: the hospital yard outside the south wall ─────────── */
  /** Where the elevator "arrives": a side yard behind the south wall. */
  readonly yardSpawn = new THREE.Vector3(13, 1.1, 20)
  /** The fence line (z). Crossing it = escape; she cannot follow. */
  readonly fenceZ = 27
  readonly fenceGap = { minX: 10.2, maxX: 15.8 }
  /** Where she stops and melts when the player crosses the fence. */
  readonly meltSpot = new THREE.Vector3(13, 0, 26.1)
  /** Van parked just outside the fence, off to the side of the gap so the
   *  climb landing stays clear — the side-mirror ending. */
  readonly carPos = new THREE.Vector3(17.5, 0, 30)
  readonly mirrorPos = new THREE.Vector3(15.9, 1.5, 31.7)
  /** Black puddle she melts into (grows during the ending). */
  readonly meltPuddle: THREE.Mesh
  /** The old van by the fence (side mirror is part of it). */
  readonly escapeVan = new THREE.Group()
  /** Side-mirror group — its glass is re-aimed at the player during the ending. */
  private mirrorGroupRef: THREE.Group | null = null
  private mirrorCanvas!: HTMLCanvasElement
  private mirrorTex!: THREE.CanvasTexture
  /** Fence collider the player can climb over (removed at the climb). */
  private fenceCollider: ReturnType<Physics['addStaticBox']> | null = null
  /** Yard ground + fence meshes (hidden until the ending). */
  private readonly yardGroup = new THREE.Group()
  private fenceGroup = new THREE.Group()
  /** The nurses' station light: steady and warm at first, so it reads as "safe".
   *  The game lowers safeRoomLevel as diaries are found; at 0 it dies for good. */
  safeRoomLevel = 1
  readonly safeLight = new THREE.PointLight(0xffd9a0, 0.9, 9, 1.5)
  private safeBulb!: THREE.Mesh
  /** A silhouette that only ever stands at the far end of a corridor, then is gone. */
  readonly shadowFigure = new THREE.Group()
  private shadowTimer = 0
  private readonly hideKnobs = new Map<string, THREE.Object3D[]>()
  private dust: THREE.Points
  private time = 0

  constructor(private readonly physics: Physics) {
    this.scene.background = new THREE.Color(0x030304)
    this.scene.fog = new THREE.FogExp2(0x050506, 0.05)
    this.scene.add(new THREE.AmbientLight(0x33404a, 0.38))
    this.scene.add(new THREE.HemisphereLight(0x2a3644, 0x0a0806, 0.35))
    this.build()
    this.buildYard()
    // melt puddle: irregular dark pool that grows as she comes apart
    const puddleTex = canvasTexture((g, w, h) => {
      g.clearRect(0, 0, w, h)
      const cx = w / 2, cy = h / 2
      const grad = g.createRadialGradient(cx, cy, 4, cx, cy, w * 0.46)
      grad.addColorStop(0, 'rgba(8,6,10,0.98)'); grad.addColorStop(0.65, 'rgba(10,8,12,0.9)'); grad.addColorStop(1, 'rgba(12,10,14,0.55)')
      g.fillStyle = grad; g.beginPath(); g.ellipse(cx, cy, w * 0.44, h * 0.36, 0.4, 0, Math.PI * 2); g.fill()
      for (let i = 0; i < 14; i++) {
        const a = Math.random() * Math.PI * 2, r = w * (0.3 + Math.random() * 0.16)
        g.fillStyle = `rgba(8,6,10,${0.4 + Math.random() * 0.4})`
        g.beginPath(); g.ellipse(cx + Math.cos(a) * r, cy + Math.sin(a) * r * 0.8, 6 + Math.random() * 22, 4 + Math.random() * 12, a, 0, Math.PI * 2); g.fill()
      }
    }, 256, 256)
    this.meltPuddle = new THREE.Mesh(
      new THREE.CircleGeometry(1, 28),
      new THREE.MeshStandardMaterial({ map: puddleTex, transparent: true, depthWrite: false, roughness: 0.25, metalness: 0.05, polygonOffset: true, polygonOffsetFactor: -2 }),
    )
    this.meltPuddle.rotation.x = -Math.PI / 2
    this.meltPuddle.position.set(this.meltSpot.x, 0.02, this.meltSpot.z)
    this.meltPuddle.scale.setScalar(0.001)
    this.meltPuddle.visible = false
    this.meltPuddle.renderOrder = 3
    this.scene.add(this.meltPuddle)
    // nurses' station safe light above the reception desk
    this.safeBulb = new THREE.Mesh(new THREE.BoxGeometry(1.1, 0.08, 0.28), new THREE.MeshStandardMaterial({ color: 0xffe2b0, emissive: 0xffc978, emissiveIntensity: 1.6 }))
    this.safeBulb.position.set(-13, 2.95, 10)
    this.safeLight.position.set(-13, 2.6, 10)
    this.scene.add(this.safeBulb, this.safeLight)
    // corridor-end silhouette: a plain black shape, never lit, never close
    const shadowMat = new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.88 })
    const shadowDress = new THREE.Mesh(new THREE.CylinderGeometry(0.2, 0.5, 1.3, 10), shadowMat)
    shadowDress.position.y = 0.75
    const shadowHead = new THREE.Mesh(new THREE.SphereGeometry(0.2, 12, 10), shadowMat)
    shadowHead.position.y = 1.72
    const shadowHair = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.9, 0.07), shadowMat)
    shadowHair.position.set(0, 1.3, 0.16)
    this.shadowFigure.add(shadowDress, shadowHead, shadowHair)
    this.shadowFigure.visible = false
    this.scene.add(this.shadowFigure)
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
    return new THREE.MeshStandardMaterial({ map: tex, bumpMap: tex, bumpScale: 0.6, roughness: 0.95 })
  }
  private floorMat(): THREE.MeshStandardMaterial {
    const tex = canvasTexture((g,w,h)=>{
      g.fillStyle='#3d4140'; g.fillRect(0,0,w,h); const t=32
      for(let y=0;y<h/t;y++)for(let x=0;x<w/t;x++){ g.fillStyle=(x+y)%2?'#454a48':'#383d3c'; g.fillRect(x*t,y*t,t-1,t-1) }
      for(let i=0;i<1200;i++){ g.fillStyle=`rgba(0,0,0,${Math.random()*0.3})`; g.fillRect(Math.random()*w,Math.random()*h,2,2) }
    }); tex.repeat.set(12,10)
    return new THREE.MeshStandardMaterial({ map: tex, bumpMap: tex, bumpScale: 0.35, roughness: 0.78 })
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
    const metal=new THREE.MeshStandardMaterial({color:0x7d857f,roughness:0.35,metalness:0.75})
    const frameMat=new THREE.MeshStandardMaterial({color:0x5f6a64,roughness:0.5,metalness:0.6})
    const frame=new THREE.Mesh(new THREE.BoxGeometry(0.98,0.14,2.12),frameMat); frame.position.y=0.52; g.add(frame)
    // headboard + footboard with vertical bars
    for(const hz of [-1.02,1.02]){ const rail=new THREE.Mesh(new THREE.BoxGeometry(0.98,0.07,0.06),metal); rail.position.set(0,hz<0?1.02:0.82,hz); g.add(rail)
      for(const bx of [-0.42,-0.21,0,0.21,0.42]){ const bar=new THREE.Mesh(new THREE.CylinderGeometry(0.022,0.022,hz<0?0.55:0.35,8),metal); bar.position.set(bx,hz<0?0.78:0.68,hz); g.add(bar) } }
    // domed mattress + blanket lump + puffy pillow
    const mat=new THREE.Mesh(new THREE.SphereGeometry(0.5,20,14),new THREE.MeshStandardMaterial({color:0x8f948a,roughness:1})); mat.scale.set(0.92,0.34,2.0); mat.position.y=0.68; g.add(mat)
    const blanket=new THREE.Mesh(new THREE.SphereGeometry(0.5,18,12),new THREE.MeshStandardMaterial({color:0x6d7a72,roughness:1})); blanket.scale.set(0.88,0.22,1.15); blanket.position.set(0,0.8,0.42); g.add(blanket)
    const pillow=new THREE.Mesh(new THREE.SphereGeometry(0.5,18,12),new THREE.MeshStandardMaterial({color:0xa8ada2,roughness:1})); pillow.scale.set(0.62,0.2,0.42); pillow.position.set(0,0.84,-0.72); pillow.rotation.x=-0.18; g.add(pillow)
    // side rails
    for(const sx of [-0.52,0.52]){ const rail=new THREE.Mesh(new THREE.CylinderGeometry(0.025,0.025,1.1,8),metal); rail.rotation.x=Math.PI/2; rail.position.set(sx,0.92,0.1); g.add(rail)
      for(const rz of [-0.4,0.6]){ const post=new THREE.Mesh(new THREE.CylinderGeometry(0.02,0.02,0.3,8),metal); post.position.set(sx,0.78,rz); g.add(post) } }
    // legs with caster wheels
    for(const [lx,lz] of [[-0.42,-0.95],[0.42,-0.95],[-0.42,0.95],[0.42,0.95]]){ const leg=new THREE.Mesh(new THREE.CylinderGeometry(0.035,0.035,0.45,10),metal); leg.position.set(lx,0.28,lz); g.add(leg)
      const wheel=new THREE.Mesh(new THREE.TorusGeometry(0.07,0.028,8,16),new THREE.MeshStandardMaterial({color:0x2e2e2c,roughness:0.8})); wheel.position.set(lx,0.08,lz); wheel.rotation.y=Math.PI/2; g.add(wheel) }
    g.traverse(o=>{ if(o instanceof THREE.Mesh){o.castShadow=true;o.receiveShadow=true} }); this.scene.add(g)
    this.physics.addStaticBox(new THREE.Vector3(x,0.45,z), new THREE.Vector3(1,0.9,2.1), new THREE.Quaternion().setFromEuler(new THREE.Euler(0,ry,0)))
  }
  private wardrobe(x:number,z:number,ry:number,id:string): void {
    const g=new THREE.Group(); g.position.set(x,0,z); g.rotation.y=ry
    const wood=new THREE.MeshStandardMaterial({color:0x4c3f33,roughness:0.9})
    const woodDark=new THREE.MeshStandardMaterial({color:0x3a2f26,roughness:0.95})
    const body=new THREE.Mesh(new THREE.BoxGeometry(1.2,2.2,0.65),wood); body.position.y=1.1; g.add(body)
    // crown cornice + plinth
    const crown=new THREE.Mesh(new THREE.BoxGeometry(1.32,0.12,0.74),woodDark); crown.position.y=2.24; g.add(crown)
    const plinth=new THREE.Mesh(new THREE.BoxGeometry(1.26,0.14,0.7),woodDark); plinth.position.y=0.1; g.add(plinth)
    // tapered bun feet
    for(const [fx,fz] of [[-0.52,-0.26],[0.52,-0.26],[-0.52,0.26],[0.52,0.26]]){ const foot=new THREE.Mesh(new THREE.CylinderGeometry(0.045,0.07,0.12,10),woodDark); foot.position.set(fx,0.06,fz); g.add(foot) }
    // inset-panel doors with bevelled inner panels
    const mkDoor=(side:number)=>{ const d=new THREE.Group(); d.position.set(side*0.29,0,-0.335)
      const slab=new THREE.Mesh(new THREE.BoxGeometry(0.55,2.02,0.045),new THREE.MeshStandardMaterial({color:0x5d4d3d,roughness:0.85})); slab.position.y=1.12; d.add(slab)
      for(const py of [1.62,0.68]){ const panel=new THREE.Mesh(new THREE.BoxGeometry(0.38,0.78,0.02),new THREE.MeshStandardMaterial({color:0x524335,roughness:0.9})); panel.position.set(0,py,-0.03); d.add(panel)
        const trim=new THREE.Mesh(new THREE.BoxGeometry(0.44,0.84,0.012),woodDark); trim.position.set(0,py,-0.018); d.add(trim) }
      g.add(d); return d }
    const dL=mkDoor(-1), dR=mkDoor(1)
    // dark gap of clothes between the doors
    const gap=new THREE.Mesh(new THREE.BoxGeometry(0.1,1.9,0.02),new THREE.MeshBasicMaterial({color:0x0a0908})); gap.position.set(0,1.12,-0.32); g.add(gap)
    for(let i=0;i<3;i++){ const cloth=new THREE.Mesh(new THREE.BoxGeometry(0.07,1.3,0.015),new THREE.MeshStandardMaterial({color:i%2?0x2c2c30:0x3a3230,roughness:1})); cloth.position.set(-0.03+i*0.03,1.25,-0.325); g.add(cloth) }
    // lever handles she will be seen turning from inside
    const knobMat=new THREE.MeshStandardMaterial({color:0x9a9f98,metalness:0.85,roughness:0.3})
    const mkKnob=(kx:number)=>{ const kg=new THREE.Group(); kg.position.set(kx,1.05,-0.4); const rose=new THREE.Mesh(new THREE.CylinderGeometry(0.045,0.045,0.03,10),knobMat); rose.rotation.x=Math.PI/2; const lever=new THREE.Mesh(new THREE.BoxGeometry(0.17,0.028,0.028),knobMat); lever.position.set(0.07,0,-0.035); kg.add(rose,lever); g.add(kg); return kg }
    const knobL=mkKnob(-0.06), knobR=mkKnob(0.06)
    this.hideKnobs.set(id,[knobL,knobR])
    void dL; void dR
    g.traverse(o=>{ if(o instanceof THREE.Mesh){o.castShadow=true;o.receiveShadow=true} }); this.scene.add(g)
    this.physics.addStaticBox(new THREE.Vector3(x,1.1,z), new THREE.Vector3(1.2,2.2,0.65), new THREE.Quaternion().setFromEuler(new THREE.Euler(0,ry,0)))
    this.hideSpots.push({id,pos:new THREE.Vector3(x,1.0,z),yaw:ry+Math.PI,kind:'wardrobe'})
  }
  private desk(x:number,z:number,ry:number,id:string): void {
    const g=new THREE.Group(); g.position.set(x,0,z); g.rotation.y=ry
    const wood=new THREE.MeshStandardMaterial({color:0x5a4a38,roughness:0.8})
    const woodDark=new THREE.MeshStandardMaterial({color:0x453829,roughness:0.9})
    const top=new THREE.Mesh(new THREE.BoxGeometry(1.5,0.07,0.75),wood); top.position.y=0.78; g.add(top)
    // drawer unit on the right with three drawers + ring handles
    const unit=new THREE.Mesh(new THREE.BoxGeometry(0.45,0.62,0.66),woodDark); unit.position.set(0.48,0.42,0); g.add(unit)
    for(let i=0;i<3;i++){ const dy=0.62-i*0.2; const face=new THREE.Mesh(new THREE.BoxGeometry(0.4,0.16,0.02),wood); face.position.set(0.48,dy,0.34); g.add(face)
      const handle=new THREE.Mesh(new THREE.TorusGeometry(0.035,0.01,8,16),new THREE.MeshStandardMaterial({color:0x8a8f88,metalness:0.8,roughness:0.3})); handle.position.set(0.48,dy,0.37); g.add(handle) }
    for(const [lx,lz] of [[-0.68,-0.3],[-0.68,0.3]]){ const leg=new THREE.Mesh(new THREE.BoxGeometry(0.07,0.75,0.07),woodDark); leg.position.set(lx,0.39,lz); g.add(leg) }
    // scattered papers (slightly rotated thin boxes), a fallen cup, a pen
    for(let i=0;i<4;i++){ const paper=new THREE.Mesh(new THREE.BoxGeometry(0.3,0.008,0.42),new THREE.MeshStandardMaterial({color:i%2?0xb8b4a4:0xa8a294,roughness:1})); paper.position.set(-0.25+i*0.16,0.825+i*0.002,-0.08+i*0.07); paper.rotation.y=0.4+i*0.35; g.add(paper) }
    const cup=new THREE.Mesh(new THREE.CylinderGeometry(0.035,0.028,0.09,12),new THREE.MeshStandardMaterial({color:0x9aa39a,roughness:0.6})); cup.position.set(0.18,0.85,0.18); cup.rotation.z=Math.PI/2; g.add(cup)
    const pen=new THREE.Mesh(new THREE.CylinderGeometry(0.008,0.008,0.14,6),new THREE.MeshStandardMaterial({color:0x30303a,roughness:0.5})); pen.position.set(-0.1,0.83,0.12); pen.rotation.z=Math.PI/2; pen.rotation.y=0.7; g.add(pen)
    // a simple chair tucked under / fallen beside
    const chair=new THREE.Group(); chair.position.set(-0.2,0,0.62); chair.rotation.y=0.3
    const seat=new THREE.Mesh(new THREE.BoxGeometry(0.44,0.04,0.42),wood); seat.position.y=0.46; chair.add(seat)
    const back=new THREE.Mesh(new THREE.BoxGeometry(0.44,0.5,0.04),wood); back.position.set(0,0.78,0.2); back.rotation.x=0.1; chair.add(back)
    for(const [lx,lz] of [[-0.19,-0.18],[0.19,-0.18],[-0.19,0.18],[0.19,0.18]]){ const leg=new THREE.Mesh(new THREE.CylinderGeometry(0.02,0.02,0.46,8),woodDark); leg.position.set(lx,0.23,lz); chair.add(leg) }
    g.add(chair)
    g.traverse(o=>{ if(o instanceof THREE.Mesh){o.castShadow=true;o.receiveShadow=true} }); this.scene.add(g)
    this.physics.addStaticBox(new THREE.Vector3(x,0.4,z), new THREE.Vector3(1.5,0.8,0.75), new THREE.Quaternion().setFromEuler(new THREE.Euler(0,ry,0)))
    this.hideSpots.push({id,pos:new THREE.Vector3(x,0.55,z),yaw:ry,kind:'desk'})
  }
  private blood(x:number,z:number,s:number): void {
    // Dried, old blood soaked into tile: near-black maroon, matte with only a
    // faint damp sheen in the deepest part. Irregular lobed outline, drag
    // smears, tailed splatter and a wandering drip trail. A standard material
    // so the flashlight catches it unevenly instead of flat paint.
    const tex=canvasTexture((g,w,h)=>{
      g.clearRect(0,0,w,h)
      const cx=w/2, cy=h/2
      const N=30, pts:{x:number,y:number}[]=[]
      for(let i=0;i<N;i++){ const a=(i/N)*Math.PI*2; const r=0.22+Math.random()*0.19; pts.push({x:cx+Math.cos(a)*r*w*1.18, y:cy+Math.sin(a)*r*h*0.95}) }
      const blobPath=()=>{ g.beginPath(); for(let i=0;i<N;i++){ const p=pts[i], q=pts[(i+1)%N]; const mx=(p.x+q.x)/2, my=(p.y+q.y)/2; if(i===0) g.moveTo(mx,my); else g.quadraticCurveTo(p.x,p.y,mx,my) } g.closePath() }
      const grad=g.createRadialGradient(cx,cy,w*0.02,cx,cy,w*0.48)
      grad.addColorStop(0,'rgba(52,4,6,0.95)'); grad.addColorStop(0.4,'rgba(38,3,5,0.9)'); grad.addColorStop(0.75,'rgba(28,2,4,0.78)'); grad.addColorStop(1,'rgba(20,1,3,0.5)')
      blobPath(); g.fillStyle=grad; g.fill()
      // satellite lobes bleeding off the main pool
      for(let i=0;i<7;i++){ const a=Math.random()*Math.PI*2, r=w*(0.24+Math.random()*0.12); const lx=cx+Math.cos(a)*r, ly=cy+Math.sin(a)*r*0.78; g.fillStyle=`rgba(34,2,4,${0.55+Math.random()*0.3})`; g.beginPath(); g.ellipse(lx,ly,10+Math.random()*34,7+Math.random()*20,a,0,Math.PI*2); g.fill() }
      // coagulated near-black patches
      for(let i=0;i<12;i++){ const a=Math.random()*Math.PI*2, r=Math.random()*w*0.2; g.fillStyle=`rgba(16,1,2,${0.3+Math.random()*0.35})`; g.beginPath(); g.ellipse(cx+Math.cos(a)*r,cy+Math.sin(a)*r*0.75,6+Math.random()*26,4+Math.random()*13,Math.random()*Math.PI,0,Math.PI*2); g.fill() }
      // dried crust rim + paler stain halo soaked into the tile
      blobPath(); g.strokeStyle='rgba(14,1,2,0.75)'; g.lineWidth=6; g.stroke()
      g.save(); g.translate(cx,cy); g.scale(1.18,1.18); g.translate(-cx,-cy); blobPath(); g.strokeStyle='rgba(46,6,7,0.28)'; g.lineWidth=16; g.stroke(); g.restore()
      // drag smears: tapered streaks bleeding out of the pool
      for(let i=0;i<4;i++){ const a=Math.random()*Math.PI*2; const len=w*(0.32+Math.random()*0.2); for(let k=0;k<9;k++){ const t=k/9; const rr=w*0.15+t*len; const ww=(1-t)*8+1; g.strokeStyle=`rgba(30,2,3,${0.55*(1-t)+0.07})`; g.lineWidth=ww; g.beginPath(); g.moveTo(cx+Math.cos(a)*rr*0.95,cy+Math.sin(a)*rr*0.75); g.lineTo(cx+Math.cos(a)*(rr+len/9),cy+Math.sin(a)*(rr+len/9)*0.75); g.stroke() } }
      // directional splatter with tails
      for(let i=0;i<110;i++){ const a=Math.random()*Math.PI*2; const r=w*0.2+Math.pow(Math.random(),1.6)*w*0.3; const dx=cx+Math.cos(a)*r, dy=cy+Math.sin(a)*r*0.78; const rad=0.7+Math.random()*3.2; g.fillStyle=`rgba(36,2,4,${0.45+Math.random()*0.45})`; g.beginPath(); g.ellipse(dx,dy,rad*(1+Math.random()),rad*0.7,a,0,Math.PI*2); g.fill(); g.strokeStyle=`rgba(36,2,4,${0.2+Math.random()*0.25})`; g.lineWidth=Math.max(0.6,rad*0.5); g.beginPath(); g.moveTo(dx-Math.cos(a)*rad*3,dy-Math.sin(a)*rad*2.2); g.lineTo(dx,dy); g.stroke() }
      // drip trail wandering away
      let tx=cx+(Math.random()-0.5)*w*0.3, ty=cy+h*0.18; const da=Math.random()*Math.PI*2
      for(let i=0;i<10;i++){ tx+=Math.cos(da+(Math.random()-0.5)*0.7)*w*0.055; ty+=Math.sin(da+(Math.random()-0.5)*0.7)*h*0.05; g.fillStyle=`rgba(30,2,3,${0.8-i*0.07})`; g.beginPath(); g.ellipse(tx,ty,2.5+Math.random()*3,1.8+Math.random()*2,Math.random(),0,Math.PI*2); g.fill() }
      // tile grain showing through: speckle the pool so it reads soaked-in, not painted on
      g.globalCompositeOperation='destination-out'
      for(let i=0;i<110;i++){ const a=Math.random()*Math.PI*2, r=Math.random()*w*0.34; g.fillStyle=`rgba(0,0,0,${0.08+Math.random()*0.18})`; g.beginPath(); g.arc(cx+Math.cos(a)*r,cy+Math.sin(a)*r*0.78,0.6+Math.random()*2.2,0,Math.PI*2); g.fill() }
      g.globalCompositeOperation='source-over'
    },512,512)
    const geo=new THREE.PlaneGeometry(s,s,22,22)
    geo.rotateX(-Math.PI/2)
    const pos=geo.attributes.position as THREE.BufferAttribute
    for(let i=0;i<pos.count;i++){ const px=pos.getX(i)/(s/2), pz=pos.getZ(i)/(s/2); const d=Math.hypot(px,pz); const dome=Math.max(0,1-d*d); pos.setY(i, dome*0.008*(0.5+Math.random()*0.6)) }
    geo.computeVertexNormals()
    const mat=new THREE.MeshStandardMaterial({ map:tex, color:0x8a7468, transparent:true, depthWrite:false, roughness:0.62, metalness:0.02, polygonOffset:true, polygonOffsetFactor:-2, polygonOffsetUnits:-2 })
    const m=new THREE.Mesh(geo,mat); m.rotation.y=Math.random()*Math.PI*2; m.position.set(x,0.015,z); m.receiveShadow=true; m.renderOrder=2; this.scene.add(m)
  }
  private corridorLight(x:number,z:number,intensity=0.7): void {
    const bulb=new THREE.Mesh(new THREE.BoxGeometry(1.4,0.08,0.3), new THREE.MeshStandardMaterial({color:0xd8e2d0,emissive:0xb9c9a8,emissiveIntensity:1.4})); bulb.position.set(x,3.05,z); this.scene.add(bulb)
    const l=new THREE.PointLight(0xaebfa0,intensity,9,1.6); l.position.set(x,2.8,z); this.scene.add(l); this.flickerLights.push(l)
  }
  private doorProp(x:number,z:number,ry:number): void {
    const g=new THREE.Group(); g.position.set(x,0,z); g.rotation.y=ry
    const doorMat=new THREE.MeshStandardMaterial({color:0x4e5a55,roughness:0.7,metalness:0.2})
    const frameMat=new THREE.MeshStandardMaterial({color:0x3c4541,roughness:0.8})
    const frame=new THREE.Mesh(new THREE.BoxGeometry(1.16,2.24,0.1),frameMat); frame.position.set(0.5,1.12,-0.02); g.add(frame)
    const door=new THREE.Mesh(new THREE.BoxGeometry(1.02,2.12,0.055),doorMat); door.position.set(0.5,1.06,0.01); g.add(door)
    for(const py of [1.55,0.62]){ const panel=new THREE.Mesh(new THREE.BoxGeometry(0.68,0.72,0.02),new THREE.MeshStandardMaterial({color:0x46524c,roughness:0.75,metalness:0.2})); panel.position.set(0.5,py,0.045); g.add(panel) }
    const kick=new THREE.Mesh(new THREE.BoxGeometry(1.0,0.18,0.015),new THREE.MeshStandardMaterial({color:0x39423e,roughness:0.6,metalness:0.4})); kick.position.set(0.5,0.12,0.045); g.add(kick)
    const knobMat=new THREE.MeshStandardMaterial({color:0x9a9f98,metalness:0.85,roughness:0.3})
    const rose=new THREE.Mesh(new THREE.CylinderGeometry(0.05,0.05,0.03,12),knobMat); rose.rotation.x=Math.PI/2; rose.position.set(0.9,1.05,0.055); g.add(rose)
    const lever=new THREE.Mesh(new THREE.BoxGeometry(0.19,0.03,0.03),knobMat); lever.position.set(0.97,1.05,0.09); g.add(lever)
    const hingeMat=new THREE.MeshStandardMaterial({color:0x6a6f6a,metalness:0.7,roughness:0.4})
    for(const hy of [0.4,1.05,1.7]){ const hinge=new THREE.Mesh(new THREE.BoxGeometry(0.05,0.14,0.03),hingeMat); hinge.position.set(0.02,hy,0.04); g.add(hinge) }
    g.traverse(o=>{ if(o instanceof THREE.Mesh){o.castShadow=true;o.receiveShadow=true} }); this.scene.add(g)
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
    { // operating table: rounded slab, raised head section, pedestal base, stirrups
      const og=new THREE.Group(); og.position.set(0,0,11)
      const steel=new THREE.MeshStandardMaterial({color:0x8a9290,roughness:0.3,metalness:0.8})
      const slab=new THREE.Mesh(new THREE.SphereGeometry(0.5,20,12),steel); slab.scale.set(0.92,0.18,2.2); slab.position.y=0.85; og.add(slab)
      const pad=new THREE.Mesh(new THREE.SphereGeometry(0.5,18,12),new THREE.MeshStandardMaterial({color:0x3e4a4c,roughness:0.9})); pad.scale.set(0.8,0.12,2.0); pad.position.y=0.92; og.add(pad)
      const headSec=new THREE.Mesh(new THREE.SphereGeometry(0.5,16,10),pad.material); headSec.scale.set(0.8,0.12,0.6); headSec.position.set(0,1.0,-0.95); headSec.rotation.x=-0.35; og.add(headSec)
      const column=new THREE.Mesh(new THREE.CylinderGeometry(0.16,0.22,0.7,14),steel); column.position.y=0.42; og.add(column)
      const base=new THREE.Mesh(new THREE.CylinderGeometry(0.42,0.5,0.12,18),steel); base.position.y=0.08; og.add(base)
      for(const sx of [-1,1]){ const stir=new THREE.Mesh(new THREE.TorusGeometry(0.16,0.025,8,18),steel); stir.position.set(sx*0.42,0.95,1.0); stir.rotation.y=Math.PI/2; og.add(stir)
        const arm=new THREE.Mesh(new THREE.CylinderGeometry(0.025,0.025,0.5,8),steel); arm.position.set(sx*0.4,0.78,0.85); arm.rotation.z=sx*0.5; og.add(arm) }
      og.traverse(o=>{ if(o instanceof THREE.Mesh){o.castShadow=true;o.receiveShadow=true} }); this.scene.add(og)
      this.physics.addStaticBox(new THREE.Vector3(0,0.45,11), new THREE.Vector3(0.9,0.9,2.2), new THREE.Quaternion())
    }
    const lampArm=new THREE.Mesh(new THREE.CylinderGeometry(0.04,0.04,1.6), new THREE.MeshStandardMaterial({color:0x666c68,metalness:0.7,roughness:0.3})); lampArm.position.set(0.8,1.8,11); lampArm.rotation.z=0.5
    const lampHead=new THREE.Mesh(new THREE.CylinderGeometry(0.18,0.42,0.28), new THREE.MeshStandardMaterial({color:0x8a8f8a,metalness:0.6,roughness:0.35})); lampHead.position.set(0.25,2.45,11)
    const lampBulb=new THREE.Mesh(new THREE.SphereGeometry(0.09,12,10),new THREE.MeshStandardMaterial({color:0xd8d8c8,emissive:0x555540,emissiveIntensity:0.6})); lampBulb.position.set(0.25,2.33,11)
    this.scene.add(lampArm,lampHead,lampBulb)
    this.box(-3,1.4,13.4,2.2,1.4,0.25,'#2c3436',0,0.3); this.wardrobe(-7.2,9,Math.PI,'or-wardrobe'); this.desk(6.8,9.2,-Math.PI/2,'or-desk')
    { // elevator: brushed-steel doors with centre seam, frame, call button
      const eg=new THREE.Group(); eg.position.set(13,0,13.45)
      const steel=new THREE.MeshStandardMaterial({color:0x707a7c,roughness:0.35,metalness:0.85})
      const dark=new THREE.MeshStandardMaterial({color:0x3a4042,roughness:0.6,metalness:0.5})
      const frame=new THREE.Mesh(new THREE.BoxGeometry(2.9,2.5,0.22),dark); frame.position.y=1.25; eg.add(frame)
      for(const sx of [-0.65,0.65]){ const leaf=new THREE.Mesh(new THREE.BoxGeometry(1.24,2.3,0.06),steel); leaf.position.set(sx,1.18,0.14); eg.add(leaf)
        const stripe=new THREE.Mesh(new THREE.BoxGeometry(1.24,0.1,0.015),dark); stripe.position.set(sx,0.25,0.175); eg.add(stripe) }
      const seam=new THREE.Mesh(new THREE.BoxGeometry(0.03,2.3,0.02),new THREE.MeshBasicMaterial({color:0x050505})); seam.position.set(0,1.18,0.18); eg.add(seam)
      const lintel=new THREE.Mesh(new THREE.BoxGeometry(2.9,0.28,0.24),dark); lintel.position.y=2.5; eg.add(lintel)
      const lamp=new THREE.Mesh(new THREE.BoxGeometry(0.5,0.1,0.05),new THREE.MeshStandardMaterial({color:0xd8c890,emissive:0x665522,emissiveIntensity:0.8})); lamp.position.set(0,2.5,0.18); eg.add(lamp)
      const plate=new THREE.Mesh(new THREE.BoxGeometry(0.18,0.34,0.04),steel); plate.position.set(1.75,1.25,0.1); eg.add(plate)
      const btn=new THREE.Mesh(new THREE.CylinderGeometry(0.035,0.035,0.03,12),new THREE.MeshStandardMaterial({color:0xb03030,emissive:0x550000,emissiveIntensity:0.7,roughness:0.4})); btn.rotation.x=Math.PI/2; btn.position.set(1.75,1.3,0.14); eg.add(btn)
      eg.traverse(o=>{ if(o instanceof THREE.Mesh){o.castShadow=true;o.receiveShadow=true} }); this.scene.add(eg)
      this.physics.addStaticBox(new THREE.Vector3(13,1.25,13.45), new THREE.Vector3(2.9,2.5,0.3), new THREE.Quaternion())
    }
    this.desk(15,8,Math.PI,'elevator-desk'); this.wardrobe(17.2,5,-Math.PI/2,'elevator-wardrobe')
    this.box(-8,0.3,0.8,0.5,0.6,0.5,'#4c4438',0.7); this.box(7,0.25,-0.9,0.5,0.5,0.5,'#544a3e',-0.4); this.box(12,0.3,0.7,0.5,0.6,0.5,'#4c4438',1.9)
    const iv=(x:number,z:number)=>{ const chrome=new THREE.MeshStandardMaterial({color:0x9aa09c,metalness:0.85,roughness:0.25})
      const pole=new THREE.Mesh(new THREE.CylinderGeometry(0.022,0.022,1.9,10),chrome); pole.position.set(x,0.95,z); this.scene.add(pole)
      const hook=new THREE.Mesh(new THREE.TorusGeometry(0.09,0.012,6,14,Math.PI),chrome); hook.position.set(x+0.12,1.88,z); hook.rotation.z=Math.PI; this.scene.add(hook)
      const bag=new THREE.Mesh(new THREE.SphereGeometry(0.5,16,12),new THREE.MeshStandardMaterial({color:0xaeb8ae,transparent:true,opacity:0.65,roughness:0.25})); bag.scale.set(0.17,0.3,0.07); bag.position.set(x+0.15,1.62,z); this.scene.add(bag)
      const fluid=new THREE.Mesh(new THREE.SphereGeometry(0.5,14,10),new THREE.MeshStandardMaterial({color:0x8a9a8c,transparent:true,opacity:0.8})); fluid.scale.set(0.15,0.2,0.06); fluid.position.set(x+0.15,1.56,z); this.scene.add(fluid)
      const tube=new THREE.Mesh(new THREE.CylinderGeometry(0.006,0.006,0.85,6),new THREE.MeshStandardMaterial({color:0xb8c0b8,transparent:true,opacity:0.6})); tube.position.set(x+0.15,1.02,z); tube.rotation.z=0.06; this.scene.add(tube)
      for(let i=0;i<4;i++){ const a=i*Math.PI/2; const leg=new THREE.Mesh(new THREE.CylinderGeometry(0.012,0.012,0.3,6),chrome); leg.position.set(x+Math.cos(a)*0.14,0.05,z+Math.sin(a)*0.14); leg.rotation.z=Math.cos(a)*1.2; leg.rotation.x=-Math.sin(a)*1.2; this.scene.add(leg) } }
    iv(-4,-1); iv(9,1); iv(-15,3); iv(4,10.2)
    const wheel=(x:number,z:number,ry:number)=>{ const g=new THREE.Group(); g.position.set(x,0,z); g.rotation.y=ry
      const vinyl=new THREE.MeshStandardMaterial({color:0x2e2c28,roughness:0.85}); const chrome=new THREE.MeshStandardMaterial({color:0x9aa09c,metalness:0.85,roughness:0.25})
      const seat=new THREE.Mesh(new THREE.SphereGeometry(0.5,16,10),vinyl); seat.scale.set(0.55,0.09,0.5); seat.position.y=0.52; g.add(seat)
      const back=new THREE.Mesh(new THREE.SphereGeometry(0.5,16,10),vinyl); back.scale.set(0.55,0.5,0.09); back.position.set(0,0.85,0.26); back.rotation.x=0.12; g.add(back)
      for(const s of [-1,1]){ const w=new THREE.Mesh(new THREE.TorusGeometry(0.3,0.022,8,24),chrome); w.position.set(s*0.33,0.32,0.02); w.rotation.y=Math.PI/2; g.add(w)
        for(let i=0;i<6;i++){ const spoke=new THREE.Mesh(new THREE.CylinderGeometry(0.006,0.006,0.58,5),chrome); spoke.position.set(s*0.33,0.32,0.02); spoke.rotation.x=i*Math.PI/6; spoke.rotation.y=Math.PI/2; g.add(spoke) }
        const hub=new THREE.Mesh(new THREE.CylinderGeometry(0.035,0.035,0.05,10),chrome); hub.rotation.z=Math.PI/2; hub.position.set(s*0.33,0.32,0.02); g.add(hub)
        const small=new THREE.Mesh(new THREE.TorusGeometry(0.09,0.02,8,16),new THREE.MeshStandardMaterial({color:0x242422,roughness:0.8})); small.position.set(s*0.26,0.09,-0.32); small.rotation.y=Math.PI/2; g.add(small)
        const handle=new THREE.Mesh(new THREE.CylinderGeometry(0.018,0.018,0.34,8),chrome); handle.position.set(s*0.28,1.08,0.3); handle.rotation.x=0.5; g.add(handle)
        const armrest=new THREE.Mesh(new THREE.BoxGeometry(0.05,0.03,0.34),vinyl); armrest.position.set(s*0.3,0.72,0.02); g.add(armrest)
        const foot=new THREE.Mesh(new THREE.BoxGeometry(0.14,0.02,0.18),chrome); foot.position.set(s*0.18,0.12,-0.42); g.add(foot) }
      g.traverse(o=>{ if(o instanceof THREE.Mesh){o.castShadow=true;o.receiveShadow=true} }); this.scene.add(g) }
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
    // safe light: steady while trusted, stuttering as the story advances, dead at the end
    const lvl=THREE.MathUtils.clamp(this.safeRoomLevel,0,1)
    const stutter=lvl>0.25&&lvl<0.9 ? (Math.random()<0.08?0.1:1) : 1
    const deadFlicker=lvl<=0.25 ? (Math.random()<0.03?0.5:0) : 1
    this.safeLight.intensity=0.95*lvl*stutter*deadFlicker
    const bulbMat=this.safeBulb.material as THREE.MeshStandardMaterial
    bulbMat.emissiveIntensity=1.6*lvl*stutter*deadFlicker
    this.dust.rotation.y+=frameSeconds*0.004; this.dust.position.y=Math.sin(this.time*0.1)*0.05
  }
  /** Stand the silhouette far down a corridor for a few seconds. */
  showShadow(x:number,z:number,yaw:number,seconds=3.2): void {
    this.shadowFigure.position.set(x,0,z); this.shadowFigure.rotation.y=yaw
    this.shadowFigure.visible=true; this.shadowTimer=seconds
  }
  hideShadowNow(): void { this.shadowFigure.visible=false; this.shadowTimer=0 }
  /** Advance the silhouette's own lifetime (called from update via game render). */
  tickShadow(frameSeconds:number): void {
    if(!this.shadowFigure.visible) return
    this.shadowTimer-=frameSeconds
    if(this.shadowTimer<=0) this.shadowFigure.visible=false
  }
  /** Slowly turn a wardrobe's lever handles. t in 0..1. */
  turnKnob(id:string,t:number): void {
    const knobs=this.hideKnobs.get(id); if(!knobs) return
    for(const k of knobs) k.rotation.z=-THREE.MathUtils.clamp(t,0,1)*0.95
  }
  resetKnobs(): void { for(const knobs of this.hideKnobs.values()) for(const k of knobs) k.rotation.z=0 }
  get shadowMapSize(): number { return 1024 }

  // ─── ending stage: yard, fence, van, mirror ─────────────────────────────

  /** Build the outside yard (hidden until the elevator ending begins). */
  private buildYard(): void {
    // cracked asphalt yard ground south of the hospital (z 14.2 .. 34)
    const groundTex = canvasTexture((g, w, h) => {
      g.fillStyle = '#2c2e2c'; g.fillRect(0, 0, w, h)
      for (let i = 0; i < 2600; i++) { g.fillStyle = `rgba(${10 + Math.random() * 30},${12 + Math.random() * 30},${10 + Math.random() * 26},${0.25 + Math.random() * 0.4})`; g.fillRect(Math.random() * w, Math.random() * h, 2 + Math.random() * 5, 1 + Math.random() * 3) }
      g.strokeStyle = 'rgba(12,12,12,0.7)'; g.lineWidth = 1.4
      for (let i = 0; i < 16; i++) { g.beginPath(); let x = Math.random() * w, y = Math.random() * h; g.moveTo(x, y); for (let k = 0; k < 6; k++) { x += (Math.random() - 0.5) * 70; y += (Math.random() - 0.5) * 70; g.lineTo(x, y) } g.stroke() }
      for (let i = 0; i < 40; i++) { g.fillStyle = `rgba(52,60,44,${0.3 + Math.random() * 0.4})`; g.beginPath(); g.ellipse(Math.random() * w, Math.random() * h, 8 + Math.random() * 22, 4 + Math.random() * 8, Math.random() * 3, 0, Math.PI * 2); g.fill() }
    })
    groundTex.repeat.set(4, 3)
    const ground = new THREE.Mesh(new THREE.BoxGeometry(38, 0.2, 20), new THREE.MeshStandardMaterial({ map: groundTex, bumpMap: groundTex, bumpScale: 0.4, roughness: 0.96 }))
    ground.position.set(2, -0.11, 24)
    ground.receiveShadow = true
    this.yardGroup.add(ground)
    this.physics.addStaticBox(new THREE.Vector3(2, -0.11, 24), new THREE.Vector3(38, 0.2, 20))
    // dead dawn light over the yard (directional, cold blue-grey)
    const dawn = new THREE.DirectionalLight(0x8fa3b8, 0.55)
    dawn.position.set(-20, 30, 40)
    this.yardGroup.add(dawn)
    // south hospital wall face with the elevator annex the player "exits" from
    const wallMat = new THREE.MeshStandardMaterial({ color: 0x4c554e, roughness: 0.95 })
    const annex = new THREE.Mesh(new THREE.BoxGeometry(7, 3.4, 2.2), wallMat)
    annex.position.set(13, 1.7, 15.2); annex.castShadow = true; annex.receiveShadow = true
    this.yardGroup.add(annex)
    this.physics.addStaticBox(new THREE.Vector3(13, 1.7, 15.2), new THREE.Vector3(7, 3.4, 2.2))
    const annexDoor = new THREE.Mesh(new THREE.BoxGeometry(1.4, 2.3, 0.1), new THREE.MeshStandardMaterial({ color: 0x39423e, roughness: 0.6, metalness: 0.4 }))
    annexDoor.position.set(13, 1.15, 16.35)
    this.yardGroup.add(annexDoor)
    // chain-link fence along z = fenceZ with a climbable gap (x 10.2..15.8)
    const linkTex = canvasTexture((g, w, h) => {
      g.clearRect(0, 0, w, h)
      g.strokeStyle = 'rgba(150,158,152,0.9)'; g.lineWidth = 1.6
      const s = 16
      for (let x = -s; x < w + s; x += s) { g.beginPath(); g.moveTo(x, 0); g.lineTo(x + h, h); g.stroke(); g.beginPath(); g.moveTo(x + h, 0); g.lineTo(x, h); g.stroke() }
    }, 256, 256)
    linkTex.repeat.set(14, 2)
    const linkMatFor = (len: number) => {
      const t = linkTex.clone()
      t.repeat.set(Math.max(1, len / 0.9), 2.4)
      t.anisotropy = 8
      t.needsUpdate = true
      return new THREE.MeshStandardMaterial({ map: t, color: 0x8f9791, transparent: true, alphaTest: 0.15, side: THREE.DoubleSide, roughness: 0.75, metalness: 0.25 })
    }
    const steel = new THREE.MeshStandardMaterial({ color: 0x6a716c, roughness: 0.45, metalness: 0.8 })
    const mkRun = (x0: number, x1: number) => {
      const len = x1 - x0, mid = (x0 + x1) / 2
      const mesh = new THREE.Mesh(new THREE.PlaneGeometry(len, 2.2), linkMatFor(len))
      mesh.position.set(mid, 1.35, this.fenceZ)
      this.fenceGroup.add(mesh)
      for (let x = x0; x <= x1 + 0.01; x += 2.4) {
        const post = new THREE.Mesh(new THREE.CylinderGeometry(0.045, 0.045, 2.5, 10), steel)
        post.position.set(Math.min(x, x1), 1.25, this.fenceZ); post.castShadow = true
        this.fenceGroup.add(post)
      }
      const rail = new THREE.Mesh(new THREE.CylinderGeometry(0.03, 0.03, len, 8), steel)
      rail.rotation.z = Math.PI / 2; rail.position.set(mid, 2.42, this.fenceZ)
      this.fenceGroup.add(rail)
    }
    mkRun(-12, this.fenceGap.minX)
    mkRun(this.fenceGap.maxX, 18)
    // solid colliders for the two fence runs (only the gap section can be climbed)
    const sideRun = (x0: number, x1: number) => {
      const len = x1 - x0, mid = (x0 + x1) / 2
      this.physics.addStaticBox(new THREE.Vector3(mid, 1.1, this.fenceZ), new THREE.Vector3(len, 2.2, 0.15))
    }
    sideRun(-12, this.fenceGap.minX)
    sideRun(this.fenceGap.maxX, 18)
    // the climbable section itself (drops away when climbed)
    const gapMesh = new THREE.Mesh(new THREE.PlaneGeometry(this.fenceGap.maxX - this.fenceGap.minX, 2.2), linkMatFor(this.fenceGap.maxX - this.fenceGap.minX))
    gapMesh.position.set((this.fenceGap.minX + this.fenceGap.maxX) / 2, 1.35, this.fenceZ)
    gapMesh.name = 'fenceGapMesh'
    this.fenceGroup.add(gapMesh)
    this.yardGroup.add(this.fenceGroup)
    // invisible collider across the gap — removed the moment she starts melting
    this.fenceCollider = this.physics.addStaticBox(
      new THREE.Vector3((this.fenceGap.minX + this.fenceGap.maxX) / 2, 1.1, this.fenceZ),
      new THREE.Vector3(this.fenceGap.maxX - this.fenceGap.minX, 2.2, 0.15),
    )
    // the old van parked outside the fence
    this.buildVan()
    this.yardGroup.add(this.escapeVan)
    this.physics.addStaticBox(new THREE.Vector3(this.carPos.x, 0.9, this.carPos.z), new THREE.Vector3(2.1, 1.8, 4.6))
    this.yardGroup.visible = false
    this.scene.add(this.yardGroup)
  }

  private buildVan(): void {
    const g = this.escapeVan
    g.position.copy(this.carPos)
    const paint = new THREE.MeshStandardMaterial({ color: 0x3d4a4c, roughness: 0.42, metalness: 0.55 })
    const dark = new THREE.MeshStandardMaterial({ color: 0x1c1f20, roughness: 0.8 })
    const glass = new THREE.MeshStandardMaterial({ color: 0x11181c, roughness: 0.12, metalness: 0.4 })
    const body = new THREE.Mesh(new THREE.BoxGeometry(2.05, 1.55, 4.6), paint)
    body.position.y = 1.05; body.castShadow = true; body.receiveShadow = true
    g.add(body)
    const cab = new THREE.Mesh(new THREE.BoxGeometry(1.95, 0.75, 1.15), paint)
    cab.position.set(0, 1.78, 1.45); cab.castShadow = true
    g.add(cab)
    const shield = new THREE.Mesh(new THREE.BoxGeometry(1.8, 0.62, 0.06), glass)
    shield.position.set(0, 1.86, 2.04); shield.rotation.x = -0.18
    g.add(shield)
    for (const sx of [-1, 1]) {
      const win = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.55, 1.5), glass)
      win.position.set(sx * 1.04, 1.62, 0.9)
      g.add(win)
      const wheelM = new THREE.Mesh(new THREE.CylinderGeometry(0.36, 0.36, 0.24, 18), dark)
      wheelM.rotation.z = Math.PI / 2
      wheelM.position.set(sx * 0.98, 0.36, 1.5)
      g.add(wheelM)
      const wheelR = wheelM.clone(); wheelR.position.z = -1.5
      g.add(wheelR)
      const hub = new THREE.Mesh(new THREE.CylinderGeometry(0.15, 0.15, 0.26, 12), new THREE.MeshStandardMaterial({ color: 0x8a8f8a, metalness: 0.8, roughness: 0.35 }))
      hub.rotation.z = Math.PI / 2; hub.position.set(sx * 0.98, 0.36, 1.5)
      g.add(hub)
    }
    const bumper = new THREE.Mesh(new THREE.BoxGeometry(2.1, 0.22, 0.18), dark)
    bumper.position.set(0, 0.55, 2.38)
    g.add(bumper)
    // ── side mirror (driver side, facing the fence/yard) ──
    const mirrorGroup = new THREE.Group()
    mirrorGroup.position.set(-1.28, 1.5, 1.95)
    this.mirrorGroupRef = mirrorGroup
    const arm = new THREE.Mesh(new THREE.CylinderGeometry(0.02, 0.02, 0.34, 8), dark)
    arm.rotation.z = Math.PI / 2; arm.position.x = 0.12
    mirrorGroup.add(arm)
    // housing lies in the glass plane (thin along local z, wide along x)
    const housing = new THREE.Mesh(new THREE.BoxGeometry(0.92, 0.64, 0.09), paint)
    housing.position.set(0.3, 0, 0); housing.castShadow = true
    mirrorGroup.add(housing)
    // the living mirror: a canvas texture we repaint every frame of the ending
    this.mirrorCanvas = document.createElement('canvas')
    this.mirrorCanvas.width = 256; this.mirrorCanvas.height = 192
    this.mirrorTex = new THREE.CanvasTexture(this.mirrorCanvas)
    this.mirrorTex.colorSpace = THREE.SRGBColorSpace
    const mirrorFace = new THREE.Mesh(
      new THREE.PlaneGeometry(0.8, 0.54),
      new THREE.MeshBasicMaterial({ map: this.mirrorTex }),
    )
    mirrorFace.position.set(0.3, 0, 0.465)
    mirrorGroup.add(mirrorFace)
    g.add(mirrorGroup)
    g.traverse(o => { if (o instanceof THREE.Mesh) o.receiveShadow = true })
  }

  /** Show/hide the yard and reset the fence climb. */
  setYardVisible(visible: boolean): void {
    this.yardGroup.visible = visible
    const gapMesh = this.fenceGroup.getObjectByName('fenceGapMesh')
    if (gapMesh) gapMesh.visible = true
    // restore the climbable gap collider if a previous run opened it
    if (visible && !this.fenceCollider) {
      this.fenceCollider = this.physics.addStaticBox(
        new THREE.Vector3((this.fenceGap.minX + this.fenceGap.maxX) / 2, 1.1, this.fenceZ),
        new THREE.Vector3(this.fenceGap.maxX - this.fenceGap.minX, 2.2, 0.15),
      )
    }
    this.meltPuddle.visible = false
    this.meltPuddle.scale.setScalar(0.001)
  }

  /** Remove the gap collider + mesh so the player can climb through. */
  openFenceGap(): void {
    if (this.fenceCollider) {
      try { this.physics.world.removeCollider(this.fenceCollider, true) } catch { /* already gone */ }
      this.fenceCollider = null
    }
    const gapMesh = this.fenceGroup.getObjectByName('fenceGapMesh')
    if (gapMesh) gapMesh.visible = false
  }

  /** 0..1 melt progress: she slumps, and the black puddle spreads. */
  setMeltProgress(t: number): void {
    const p = THREE.MathUtils.clamp(t, 0, 1)
    this.meltPuddle.visible = p > 0.01
    this.meltPuddle.scale.setScalar(0.2 + p * 3.4)
  }

  /**
   * Aim the living mirror glass at the player so the final beat is actually
   * readable from wherever they crossed the fence. Called every frame of the
   * mirror ending.
   */
  aimMirrorAt(playerPos: THREE.Vector3): void {
    const grp = this.mirrorGroupRef
    if (!grp) return
    const wp = new THREE.Vector3()
    grp.getWorldPosition(wp)
    const dx = playerPos.x - wp.x, dz = playerPos.z - wp.z
    // the glass plane faces +z locally; rotate so that normal points at the player
    grp.rotation.y = Math.atan2(dx, dz)
  }

  /**
   * Paint the side-mirror view: the hospital behind you, ALIVE.
   * Windows light up and die one by one, the silhouette breathes/sways,
   * and at the end a pale face fills the glass. Called every frame of the ending.
   */
  paintMirror(now: number, alive: number): void {
    const c = this.mirrorCanvas
    if (!c) return
    const g = c.getContext('2d')!
    const w = c.width, h = c.height
    // dusk sky + yard
    const sky = g.createLinearGradient(0, 0, 0, h)
    sky.addColorStop(0, '#3a4656'); sky.addColorStop(0.55, '#2c333c'); sky.addColorStop(1, '#1c1f22')
    g.fillStyle = sky; g.fillRect(0, 0, w, h)
    g.fillStyle = '#23282c'; g.fillRect(0, h * 0.78, w, h * 0.22)
    // the hospital block, breathing (scale pulse) and swaying slightly
    const breathe = 1 + Math.sin(now * 0.9) * 0.012 * (0.3 + alive)
    const sway = Math.sin(now * 0.55) * 3 * alive
    const bw = w * 0.62 * breathe, bh = h * 0.52 * breathe
    const bx = w * 0.19 + sway, by = h * 0.3 - (bh - h * 0.52) * 0.5
    g.fillStyle = '#14171a'
    g.fillRect(bx, by, bw, bh)
    g.fillStyle = '#0e1113'
    g.fillRect(bx - 6, by - 8, bw * 0.4, 10)
    // windows: wake in sequence as `alive` grows, some die again
    const cols = 6, rows = 4
    for (let r = 0; r < rows; r++) {
      for (let col = 0; col < cols; col++) {
        const wx = bx + 10 + col * ((bw - 20) / cols)
        const wy = by + 12 + r * ((bh - 24) / rows)
        const seed = Math.sin(r * 37.7 + col * 91.3) * 43758.5
        const rnd = seed - Math.floor(seed)
        const on = alive > rnd * 0.85 && Math.sin(now * (1.1 + rnd) + r * 3 + col) > -0.55
        g.fillStyle = on ? (rnd > 0.7 ? '#c81e2e' : '#d8c890') : '#22262a'
        g.fillRect(wx, wy, (bw - 20) / cols - 6, (bh - 24) / rows - 6)
      }
    }
    // fence silhouettes in front of the hospital
    g.strokeStyle = 'rgba(10,10,10,0.85)'; g.lineWidth = 2
    for (let x = 6; x < w; x += 14) { g.beginPath(); g.moveTo(x, h * 0.62); g.lineTo(x, h * 0.86); g.stroke() }
    g.beginPath(); g.moveTo(0, h * 0.66); g.lineTo(w, h * 0.66); g.stroke()
    // at full alive: her face presses into the glass from inside the mirror
    if (alive > 0.72) {
      const t = Math.min(1, (alive - 0.72) / 0.28)
      const fr = (w * 0.16 + t * w * 0.1)
      const fx = w * 0.5 + Math.sin(now * 0.7) * 4, fy = h * 0.5 + Math.sin(now * 1.3) * 3
      g.save()
      g.globalAlpha = t * 0.92
      // hair first, so the veil pours over the face edges
      g.fillStyle = '#0a0909'
      g.beginPath(); g.ellipse(fx, fy - fr * 0.12, fr * 0.86, fr * 1.06, 0, 0, Math.PI * 2); g.fill()
      // sickly pale skin, narrow and elongated — not a round cartoon face
      g.fillStyle = '#b5ad9c'
      g.beginPath(); g.ellipse(fx, fy + fr * 0.06, fr * 0.56, fr * 0.92, 0, 0, Math.PI * 2); g.fill()
      // hollow black eyes, stretched vertically
      g.fillStyle = '#0a0a0a'
      g.beginPath(); g.ellipse(fx - fr * 0.24, fy - fr * 0.14, fr * 0.11, fr * 0.24, 0, 0, Math.PI * 2); g.fill()
      g.beginPath(); g.ellipse(fx + fr * 0.24, fy - fr * 0.14, fr * 0.11, fr * 0.24, 0, 0, Math.PI * 2); g.fill()
      // tiny pinprick highlights — she is looking back
      g.fillStyle = 'rgba(220,225,220,0.75)'
      g.beginPath(); g.arc(fx - fr * 0.24, fy - fr * 0.2, fr * 0.028, 0, Math.PI * 2); g.fill()
      g.beginPath(); g.arc(fx + fr * 0.24, fy - fr * 0.2, fr * 0.028, 0, Math.PI * 2); g.fill()
      // long screaming mouth, drooping open
      g.fillStyle = 'rgba(20,16,16,0.9)'
      g.beginPath(); g.ellipse(fx, fy + fr * 0.44, fr * 0.15, fr * 0.34, 0, 0, Math.PI * 2); g.fill()
      // hair strands pouring down over the cheeks
      g.strokeStyle = '#060606'; g.lineWidth = fr * 0.14; g.lineCap = 'round'
      for (const s of [-1, 1]) {
        g.beginPath()
        g.moveTo(fx + s * fr * 0.48, fy - fr * 0.5)
        g.quadraticCurveTo(fx + s * fr * 0.72, fy + fr * 0.1, fx + s * fr * 0.5, fy + fr * 0.62)
        g.stroke()
        g.beginPath()
        g.moveTo(fx + s * fr * 0.3, fy - fr * 0.62)
        g.quadraticCurveTo(fx + s * fr * 0.4, fy - fr * 0.1, fx + s * fr * 0.34, fy + fr * 0.3)
        g.stroke()
      }
      g.restore()
    }
    // glass grime + vignette so it reads as a dirty mirror, not a screen
    g.fillStyle = 'rgba(180,190,200,0.05)'
    for (let i = 0; i < 26; i++) {
      const sx = (Math.sin(i * 127.1) * 43758.5 % 1 + 1) % 1 * w
      const sy = (Math.sin(i * 311.7) * 12543.2 % 1 + 1) % 1 * h
      g.fillRect(sx, sy, 2, 2)
    }
    const vg = g.createRadialGradient(w / 2, h / 2, h * 0.3, w / 2, h / 2, h * 0.75)
    vg.addColorStop(0, 'rgba(0,0,0,0)'); vg.addColorStop(1, 'rgba(0,0,0,0.55)')
    g.fillStyle = vg; g.fillRect(0, 0, w, h)
    this.mirrorTex.needsUpdate = true
  }
}
