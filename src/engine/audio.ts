/**
 * Procedural horror audio: footsteps, heartbeat, breath, radio static, door creaks,
 * stingers and a low drone. Everything is synthesized with Web Audio so the game
 * ships no audio files and stays fully offline-capable.
 */
export type Sfx =
  | 'ui' | 'pickup' | 'paper' | 'key' | 'door' | 'locked' | 'power' | 'battery'
  | 'flashlight' | 'stepWalk' | 'stepRun' | 'enemyStep' | 'breathIn' | 'breathOut'
  | 'heartbeat' | 'stinger' | 'scream' | 'whisper' | 'radio' | 'static'
  | 'chaseHit' | 'caught' | 'win' | 'lose' | 'elevator'

export class Audio {
  readonly ctx: AudioContext
  private master: GainNode
  private music: GainNode
  private sfx: GainNode
  private droneNodes: OscillatorNode[] = []
  private droneGain: GainNode | null = null
  private buffers = new Map<string, AudioBuffer>()

  constructor() {
    this.ctx = new AudioContext()
    this.master = this.ctx.createGain()
    this.music = this.ctx.createGain()
    this.sfx = this.ctx.createGain()
    this.music.connect(this.master)
    this.sfx.connect(this.master)
    this.master.connect(this.ctx.destination)
  }

  unlock(): void {
    if (this.ctx.state === 'suspended') void this.ctx.resume()
  }

  /** Volumes in 0..1. */
  setVolumes(music: number, sfx: number, muted = false): void {
    const t = this.ctx.currentTime
    this.music.gain.setTargetAtTime(muted ? 0 : music * 0.55, t, 0.05)
    this.sfx.gain.setTargetAtTime(muted ? 0 : sfx * 0.85, t, 0.05)
  }

  async load(url: string): Promise<AudioBuffer> {
    const cached = this.buffers.get(url)
    if (cached) return cached
    const data = await (await fetch(url)).arrayBuffer()
    const buffer = await this.ctx.decodeAudioData(data)
    this.buffers.set(url, buffer)
    return buffer
  }

  playBuffer(buffer: AudioBuffer, bus: 'music' | 'sfx' = 'sfx', loop = false): AudioBufferSourceNode {
    const src = this.ctx.createBufferSource()
    src.buffer = buffer
    src.loop = loop
    src.connect(bus === 'music' ? this.music : this.sfx)
    src.start()
    return src
  }

  private noiseBuffer(seconds: number): AudioBuffer {
    const len = Math.max(1, Math.floor(this.ctx.sampleRate * seconds))
    const buf = this.ctx.createBuffer(1, len, this.ctx.sampleRate)
    const data = buf.getChannelData(0)
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1
    return buf
  }

  private tone(freq: number, end: number, dur: number, type: OscillatorType, vol: number, delay = 0, bus: GainNode = this.sfx): void {
    const t = this.ctx.currentTime + delay
    const o = this.ctx.createOscillator()
    const g = this.ctx.createGain()
    o.type = type
    o.frequency.setValueAtTime(freq, t)
    o.frequency.exponentialRampToValueAtTime(Math.max(end, 20), t + dur)
    g.gain.setValueAtTime(0.0001, t)
    g.gain.exponentialRampToValueAtTime(vol, t + 0.015)
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur)
    o.connect(g).connect(bus)
    o.start(t)
    o.stop(t + dur + 0.05)
  }

  private noise(dur: number, vol: number, filterFreq: number, delay = 0, type: BiquadFilterType = 'bandpass', q = 1): void {
    const t = this.ctx.currentTime + delay
    const src = this.ctx.createBufferSource()
    src.buffer = this.noiseBuffer(dur)
    const f = this.ctx.createBiquadFilter()
    f.type = type
    f.frequency.value = filterFreq
    f.Q.value = q
    const g = this.ctx.createGain()
    g.gain.setValueAtTime(0.0001, t)
    g.gain.exponentialRampToValueAtTime(vol, t + 0.02)
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur)
    src.connect(f).connect(g).connect(this.sfx)
    src.start(t)
    src.stop(t + dur + 0.05)
  }

  play(name: Sfx): void {
    if (this.ctx.state !== 'running') return
    switch (name) {
      case 'ui': this.tone(660, 640, 0.06, 'triangle', 0.14); break
      case 'pickup': this.tone(520, 780, 0.12, 'triangle', 0.22); this.tone(780, 1040, 0.16, 'sine', 0.16, 0.06); break
      case 'paper': this.noise(0.35, 0.18, 2400, 0, 'highpass'); this.noise(0.2, 0.1, 1800, 0.08, 'highpass'); break
      case 'key': this.tone(1800, 2400, 0.07, 'square', 0.08); this.tone(2200, 1600, 0.09, 'square', 0.08, 0.07); this.noise(0.1, 0.12, 4200); break
      case 'battery': this.tone(340, 520, 0.1, 'triangle', 0.2); this.tone(520, 760, 0.14, 'triangle', 0.18, 0.08); break
      case 'flashlight': this.noise(0.05, 0.2, 3000); this.tone(1200, 900, 0.05, 'square', 0.06, 0.02); break
      case 'door': this.tone(140, 90, 0.5, 'sawtooth', 0.06); this.noise(0.45, 0.1, 700, 0, 'bandpass', 6); this.tone(90, 60, 0.3, 'sine', 0.12, 0.35); break
      case 'locked': this.tone(180, 120, 0.12, 'square', 0.12); this.noise(0.12, 0.14, 900); this.tone(160, 110, 0.12, 'square', 0.1, 0.14); break
      case 'power': this.tone(60, 120, 0.8, 'sawtooth', 0.12); this.tone(440, 880, 0.5, 'triangle', 0.14, 0.4); this.noise(0.6, 0.08, 2000, 0.3, 'highpass'); break
      case 'elevator': this.tone(220, 220, 0.15, 'sine', 0.18); this.tone(220, 220, 0.15, 'sine', 0.18, 0.25); this.noise(1.4, 0.06, 500, 0.4); this.tone(330, 330, 0.4, 'sine', 0.16, 1.6); break
      case 'stepWalk': this.noise(0.09, 0.1, 500 + Math.random() * 200, 0, 'lowpass'); break
      case 'stepRun': this.noise(0.11, 0.2, 700 + Math.random() * 250, 0, 'lowpass'); break
      case 'enemyStep': this.noise(0.16, 0.3, 260, 0, 'lowpass'); this.tone(70, 45, 0.14, 'sine', 0.22); break
      case 'breathIn': this.noise(0.5, 0.1, 900, 0, 'bandpass', 0.8); break
      case 'breathOut': this.noise(0.6, 0.12, 650, 0, 'bandpass', 0.8); break
      case 'heartbeat': this.tone(55, 40, 0.12, 'sine', 0.5); this.tone(50, 38, 0.1, 'sine', 0.35, 0.16); break
      case 'stinger': this.tone(1568, 1500, 0.9, 'sawtooth', 0.16); this.tone(1175, 1100, 0.9, 'sawtooth', 0.14, 0.02); this.tone(1865, 1800, 0.7, 'square', 0.1, 0.04); this.noise(0.7, 0.12, 3500); break
      case 'scream': this.tone(900, 1800, 0.7, 'sawtooth', 0.22); this.tone(1200, 600, 0.8, 'sawtooth', 0.18, 0.1); this.noise(0.8, 0.15, 2500); break
      case 'whisper': this.noise(0.9, 0.12, 1800, 0, 'bandpass', 3); this.noise(0.6, 0.09, 2400, 0.3, 'bandpass', 3); this.tone(700, 500, 0.8, 'sine', 0.03, 0.1); break
      case 'radio': this.noise(0.5, 0.16, 2200, 0, 'bandpass', 0.7); this.tone(880, 880, 0.08, 'sine', 0.06, 0.15); this.noise(0.4, 0.12, 2000, 0.3, 'bandpass', 0.7); break
      case 'static': this.noise(0.8, 0.14, 3000, 0, 'highpass'); break
      case 'chaseHit': this.tone(110, 55, 0.3, 'sawtooth', 0.3); this.noise(0.25, 0.25, 800); break
      case 'caught': this.tone(1400, 200, 1.1, 'sawtooth', 0.3); this.tone(900, 120, 1.1, 'square', 0.22, 0.05); this.noise(1.0, 0.3, 1800); break
      case 'win': [392, 523, 659, 784].forEach((f, i) => this.tone(f, f * 1.01, 0.5, 'triangle', 0.16, i * 0.16)); break
      case 'lose': [330, 262, 196, 147].forEach((f, i) => this.tone(f, f * 0.97, 0.6, 'sine', 0.18, i * 0.2)); break
    }
  }

  /** Low dread drone; intensity 0..1 raises volume and a detuned fifth. */
  setDrone(intensity: number): void {
    if (this.ctx.state !== 'running') return
    if (!this.droneGain) {
      this.droneGain = this.ctx.createGain()
      this.droneGain.gain.value = 0
      this.droneGain.connect(this.music)
      for (const f of [55, 82.4, 110]) {
        const o = this.ctx.createOscillator()
        o.type = 'sine'
        o.frequency.value = f
        o.connect(this.droneGain)
        o.start()
        this.droneNodes.push(o)
      }
      const lfo = this.ctx.createOscillator()
      const lfoGain = this.ctx.createGain()
      lfo.frequency.value = 0.07
      lfoGain.gain.value = 0.012
      lfo.connect(lfoGain).connect(this.droneGain.gain)
      lfo.start()
      this.droneNodes.push(lfo)
    }
    this.droneGain.gain.setTargetAtTime(intensity * 0.16, this.ctx.currentTime, 0.6)
  }

  /** Generative ambient pad kept very quiet — dread, not music. */
  startMusic(): void {
    if (this.droneNodes.length) return
    this.setDrone(0.35)
  }

  stopMusic(): void {
    if (this.droneGain) this.droneGain.gain.setTargetAtTime(0, this.ctx.currentTime, 0.3)
  }
}
