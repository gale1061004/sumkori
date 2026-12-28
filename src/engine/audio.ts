/**
 * Horror audio. The music and the voices are real generated recordings
 * (public/audio/*.mp3|wav): a looping ambient score, a chase score, and
 * recorded scream / whisper / giggle / voice clips. Small mechanical sounds
 * (footsteps, keys, doors, sparks) stay procedural Web Audio so they can be
 * triggered instantly and varied — but no oscillator ever pretends to be a
 * voice or an instrument again (that recorder-whistle synth is gone).
 */
export type Sfx =
  | 'ui' | 'pickup' | 'paper' | 'key' | 'door' | 'locked' | 'power' | 'battery'
  | 'flashlight' | 'stepWalk' | 'stepRun' | 'enemyStep' | 'breathIn' | 'breathOut'
  | 'heartbeat' | 'stinger' | 'scream' | 'whisper' | 'radio' | 'static'
  | 'chaseHit' | 'caught' | 'win' | 'lose' | 'elevator' | 'doorKnob' | 'doorScratch' | 'drip' | 'fluoroBuzz' | 'spark' | 'doorSlam' | 'giggle' | 'voice' | 'shriek'
  | 'melt' | 'fenceClimb'

export class Audio {
  readonly ctx: AudioContext
  private master: GainNode
  private music: GainNode
  private sfx: GainNode
  private buffers = new Map<string, AudioBuffer>()
  private silenceUntil = 0
  private silenceGain: GainNode | null = null
  // ── recorded music ──
  private musicBuffers = new Map<string, AudioBuffer>()
  private musicSources = new Map<string, AudioBufferSourceNode>()
  private musicGains = new Map<string, GainNode>()
  private voiceBuffers = new Map<string, AudioBuffer>()
  private musicWanted = false
  private chaseMode = false
  private scoreLevel = 0.3
  /** Final chase: the chase loop runs noticeably faster — panic in the tempo itself. */
  private finalChase = false

  constructor() {
    this.ctx = new AudioContext()
    this.master = this.ctx.createGain()
    this.music = this.ctx.createGain()
    this.sfx = this.ctx.createGain()
    this.music.connect(this.master)
    this.sfx.connect(this.master)
    // A gain stage before destination lets the game cut EVERYTHING to true
    // silence (the dread "everything stops" beat) and fade it back in.
    this.silenceGain = this.ctx.createGain()
    this.silenceGain.gain.value = 1
    this.master.connect(this.silenceGain).connect(this.ctx.destination)
  }

  unlock(): void {
    if (this.ctx.state === 'suspended') void this.ctx.resume()
  }

  /** Cut all sound to near-silence for `seconds`, then fade back. The held breath before she arrives. */
  silence(seconds: number): void {
    if (this.ctx.state !== 'running' || !this.silenceGain) return
    const t = this.ctx.currentTime
    this.silenceUntil = t + seconds
    const g = this.silenceGain.gain
    g.cancelScheduledValues(t)
    g.setTargetAtTime(0.02, t, 0.08)
    g.setTargetAtTime(1, t + seconds, 0.45)
  }

  get silenced(): boolean {
    return this.ctx.currentTime < this.silenceUntil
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
      case 'scream': void this.playClip('/audio/scream.wav', 1.0); break
      case 'shriek': void this.playClip('/audio/shriek.wav', 0.95); break
      case 'whisper': void this.playClip('/audio/whisper.wav', 0.9); break
      case 'voice': void this.playClip('/audio/voice.wav', 0.9); break
      case 'radio': this.noise(0.5, 0.16, 2200, 0, 'bandpass', 0.7); this.tone(880, 880, 0.08, 'sine', 0.06, 0.15); this.noise(0.4, 0.12, 2000, 0.3, 'bandpass', 0.7); break
      case 'static': this.noise(0.8, 0.14, 3000, 0, 'highpass'); break
      case 'chaseHit': this.tone(110, 55, 0.3, 'sawtooth', 0.3); this.noise(0.25, 0.25, 800); break
      case 'caught': {
        // Recorded scream over a low impact — the moment she takes you.
        void this.playClip('/audio/scream.wav', 1.0)
        this.tone(120, 45, 0.9, 'sine', 0.4, 0.02)
        this.noise(0.7, 0.22, 900, 0.02, 'lowpass')
        break
      }
      case 'win': [392, 523, 659, 784].forEach((f, i) => this.tone(f, f * 1.01, 0.5, 'triangle', 0.16, i * 0.16)); break
      case 'lose': [330, 262, 196, 147].forEach((f, i) => this.tone(f, f * 0.97, 0.6, 'sine', 0.18, i * 0.2)); break
      case 'doorKnob':
        // A knob turning very slowly: metallic ticks that creep down in pitch.
        for (let i = 0; i < 5; i++) {
          this.noise(0.06, 0.16 - i * 0.015, 3400 - i * 350, i * 0.42, 'bandpass', 8)
          this.tone(720 - i * 70, 500 - i * 40, 0.09, 'square', 0.05, i * 0.42)
        }
        this.tone(160, 110, 0.35, 'sine', 0.1, 2.1)
        break
      case 'doorScratch':
        this.noise(0.7, 0.13, 900, 0, 'bandpass', 5)
        this.noise(0.5, 0.1, 1300, 0.75, 'bandpass', 5)
        this.tone(240, 180, 0.4, 'sawtooth', 0.05, 0.1)
        break
      case 'drip':
        this.tone(1150, 700, 0.09, 'sine', 0.07)
        this.noise(0.05, 0.05, 2600, 0, 'bandpass', 2)
        break
      case 'fluoroBuzz':
        this.tone(120, 118, 0.5, 'square', 0.035)
        this.noise(0.45, 0.05, 4200, 0, 'highpass')
        break
      case 'spark':
        for (let i = 0; i < 6; i++) {
          this.noise(0.03, 0.22 - i * 0.02, 5200 - i * 400, i * 0.07, 'highpass')
          this.tone(2400 - i * 220, 1800 - i * 180, 0.04, 'square', 0.07, i * 0.07)
        }
        this.tone(90, 55, 0.25, 'sawtooth', 0.18, 0.02)
        break
      case 'doorSlam':
        this.tone(85, 38, 0.5, 'sine', 0.55)
        this.noise(0.35, 0.4, 700, 0, 'lowpass')
        this.noise(0.12, 0.25, 2600, 0.02, 'bandpass', 2)
        this.tone(320, 180, 0.2, 'square', 0.12, 0.03)
        break
      case 'giggle': void this.playClip('/audio/giggle.wav', 0.85); break
      case 'melt':
        // A wet, sinking collapse — noise sliding down in pitch, no tone tricks.
        for (let i = 0; i < 6; i++) this.noise(0.5, 0.16 - i * 0.015, 1600 - i * 220, i * 0.45, 'lowpass')
        this.tone(180, 40, 2.6, 'sine', 0.22, 0.1)
        this.noise(2.2, 0.12, 500, 0.6, 'lowpass')
        break
      case 'fenceClimb':
        // Chain-link rattling under hands and feet.
        for (let i = 0; i < 7; i++) this.noise(0.06, 0.2, 3200 + Math.random() * 1200, i * 0.22, 'bandpass', 4)
        this.tone(90, 60, 0.4, 'sine', 0.25, 1.5)
        break
    }
  }

  // ─── recorded music & voices ────────────────────────────────────────────

  private async clipBuffer(url: string): Promise<AudioBuffer> {
    const hit = this.voiceBuffers.get(url)
    if (hit) return hit
    const buf = await this.load(url)
    this.voiceBuffers.set(url, buf)
    return buf
  }

  /** Play a recorded voice clip once. First play loads it (fast, local files). */
  private async playClip(url: string, vol: number): Promise<void> {
    try {
      const buf = await this.clipBuffer(url)
      if (this.ctx.state !== 'running') return
      const src = this.ctx.createBufferSource()
      src.buffer = buf
      const g = this.ctx.createGain()
      g.gain.value = vol
      src.connect(g).connect(this.sfx)
      src.start()
    } catch { /* clip missing — stay silent rather than squeak */ }
  }

  private async musicBuffer(key: string, url: string): Promise<AudioBuffer> {
    const hit = this.musicBuffers.get(key)
    if (hit) return hit
    const buf = await this.load(url)
    this.musicBuffers.set(key, buf)
    return buf
  }

  private startTrack(key: string, url: string, level: number): void {
    void (async () => {
      try {
        const buf = await this.musicBuffer(key, url)
        if (!this.musicWanted || this.musicSources.has(key)) return
        const src = this.ctx.createBufferSource()
        src.buffer = buf
        src.loop = true
        src.playbackRate.value = key === 'chase' && this.finalChase ? 1.28 : 1
        const g = this.ctx.createGain()
        g.gain.value = 0
        src.connect(g).connect(this.music)
        src.start()
        this.musicSources.set(key, src)
        this.musicGains.set(key, g)
        g.gain.setTargetAtTime(level, this.ctx.currentTime, 0.9)
      } catch { /* music file missing — the game still runs silent */ }
    })()
  }

  private setTrackLevel(key: string, level: number, timeConstant = 0.9): void {
    const g = this.musicGains.get(key)
    if (g) g.gain.setTargetAtTime(level, this.ctx.currentTime, timeConstant)
  }

  /** Ramp the chase loop's tempo up (final chase) or back down (escape). */
  setFinalChase(on: boolean): void {
    this.finalChase = on
    const src = this.musicSources.get('chase')
    if (src) src.playbackRate.setTargetAtTime(on ? 1.28 : 1, this.ctx.currentTime, 0.8)
  }

  /**
   * Drive the recorded score: calm crossfades to the ambient loop, chase
   * crossfades to the chase loop. `intensity` 0..1 scales both (0 = near-silent).
   */
  setScore(intensity: number, chase = false): void {
    this.scoreLevel = Math.max(0, Math.min(1, intensity))
    this.chaseMode = chase
    this.musicWanted = this.scoreLevel > 0.02
    if (this.ctx.state !== 'running') return
    const i = this.scoreLevel
    if (chase) {
      this.startTrack('chase', '/audio/bgm-chase.mp3', 0.5 + i * 0.45)
      this.setTrackLevel('chase', 0.5 + i * 0.45, 0.5)
      this.setTrackLevel('ambient', 0, 0.5)
    } else {
      this.startTrack('ambient', '/audio/bgm-ambient.mp3', 0.22 + i * 0.5)
      this.setTrackLevel('ambient', 0.22 + i * 0.5, 1.1)
      this.setTrackLevel('chase', 0, 0.7)
    }
  }

  /** Backwards-compatible alias used by older call sites. */
  setDrone(intensity: number): void {
    this.setScore(intensity, this.chaseMode)
  }

  startMusic(): void {
    this.setScore(0.3, false)
  }

  stopMusic(): void {
    this.musicWanted = false
    this.setFinalChase(false)
    for (const g of this.musicGains.values()) g.gain.setTargetAtTime(0, this.ctx.currentTime, 0.35)
  }

}
