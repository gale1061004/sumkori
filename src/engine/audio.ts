/**
 * Procedural horror audio: a layered generative score (sub drone, dissonant pad,
 * pulse, wind, sparse high clusters through a feedback delay), footsteps,
 * heartbeat, breath, radio static, door creaks, stingers — and formant-filtered
 * vocal bursts for screams, whispers, giggles and the thing behind the door.
 * Everything is synthesized with Web Audio so the game ships no audio files
 * and stays fully offline-capable.
 */
export type Sfx =
  | 'ui' | 'pickup' | 'paper' | 'key' | 'door' | 'locked' | 'power' | 'battery'
  | 'flashlight' | 'stepWalk' | 'stepRun' | 'enemyStep' | 'breathIn' | 'breathOut'
  | 'heartbeat' | 'stinger' | 'scream' | 'whisper' | 'radio' | 'static'
  | 'chaseHit' | 'caught' | 'win' | 'lose' | 'elevator' | 'doorKnob' | 'doorScratch' | 'drip' | 'fluoroBuzz' | 'spark' | 'doorSlam' | 'giggle' | 'voice' | 'shriek'

type VocalOpts = {
  dur: number
  f0: number
  fPeak: number
  f1: number
  vol: number
  delay?: number
  formant: number
  vibratoHz?: number
  vibratoDepth?: number
}

export class Audio {
  readonly ctx: AudioContext
  private master: GainNode
  private music: GainNode
  private sfx: GainNode
  private buffers = new Map<string, AudioBuffer>()
  private silenceUntil = 0
  private silenceGain: GainNode | null = null
  // ── generative score ──
  private scoreGain: GainNode | null = null
  private bodyGain: GainNode | null = null
  private padGain: GainNode | null = null
  private scoreFilter: BiquadFilterNode | null = null
  private delaySend: GainNode | null = null
  private scoreIntensity = 0.3
  private chaseMode = false
  private pulseTimer: ReturnType<typeof setInterval> | null = null
  private nextPulseAt = 0
  private curve: Float32Array<ArrayBuffer> | null = null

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

  // ─── voice synthesis ──────────────────────────────────────────────────────

  private distortionCurve(): Float32Array<ArrayBuffer> {
    if (this.curve) return this.curve
    const n = 256
    const c = new Float32Array(new ArrayBuffer(n * 4), 0, n)
    const k = 55
    for (let i = 0; i < n; i++) {
      const x = (i * 2) / n - 1
      c[i] = ((3 + k) * x * 20 * (Math.PI / 180)) / (Math.PI + k * Math.abs(x))
    }
    this.curve = c
    return c
  }

  /**
   * A voice-like burst: detuned saw pair through waveshaping and a sweeping
   * formant filter, with vibrato — closer to a throat than a sine beep.
   */
  private vocal(o: VocalOpts): void {
    const t = this.ctx.currentTime + (o.delay ?? 0)
    const dur = o.dur
    const out = this.ctx.createGain()
    out.gain.setValueAtTime(0.0001, t)
    out.gain.exponentialRampToValueAtTime(Math.max(o.vol, 0.0002), t + 0.04)
    out.gain.setValueAtTime(Math.max(o.vol, 0.0002), t + dur * 0.45)
    out.gain.exponentialRampToValueAtTime(0.0001, t + dur)
    const shaper = this.ctx.createWaveShaper()
    shaper.curve = this.distortionCurve()
    const formant = this.ctx.createBiquadFilter()
    formant.type = 'bandpass'
    formant.frequency.setValueAtTime(o.formant * 0.8, t)
    formant.frequency.exponentialRampToValueAtTime(o.formant * 1.25, t + dur * 0.4)
    formant.frequency.exponentialRampToValueAtTime(o.formant * 0.7, t + dur)
    formant.Q.value = 3.2
    const body = this.ctx.createBiquadFilter()
    body.type = 'lowpass'
    body.frequency.value = 1600
    shaper.connect(formant).connect(out)
    shaper.connect(body).connect(out)
    out.connect(this.sfx)
    const vibHz = o.vibratoHz ?? 5.5
    const vib = this.ctx.createOscillator()
    vib.frequency.value = vibHz
    const vibGain = this.ctx.createGain()
    vibGain.gain.value = o.vibratoDepth ?? 28
    vib.connect(vibGain)
    for (const det of [0, 7]) {
      const osc = this.ctx.createOscillator()
      osc.type = 'sawtooth'
      osc.detune.value = det
      osc.frequency.setValueAtTime(o.f0, t)
      osc.frequency.exponentialRampToValueAtTime(o.fPeak, t + dur * 0.32)
      osc.frequency.exponentialRampToValueAtTime(Math.max(o.f1, 30), t + dur)
      vibGain.connect(osc.frequency)
      osc.connect(shaper)
      osc.start(t)
      osc.stop(t + dur + 0.05)
    }
    vib.start(t)
    vib.stop(t + dur + 0.05)
  }

  /** Breath-noise syllables shaped like half-spoken words. */
  private syllables(freqs: number[], step: number, vol: number, dur = 0.13, q = 2.6, startDelay = 0): void {
    freqs.forEach((f, i) => {
      this.noise(dur, vol * (0.7 + Math.random() * 0.5), f, startDelay + i * step, 'bandpass', q)
      this.tone(f * 0.32, f * 0.26, dur * 0.9, 'triangle', vol * 0.22, startDelay + i * step)
    })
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
      case 'scream': {
        // Layered formant scream: rising attack, tearing fall, breath and a sub thump.
        this.vocal({ dur: 0.95, f0: 640, fPeak: 1580, f1: 410, vol: 0.42, formant: 1150, vibratoHz: 7, vibratoDepth: 46 })
        this.vocal({ dur: 0.8, f0: 920, fPeak: 1850, f1: 580, vol: 0.26, delay: 0.06, formant: 2600, vibratoHz: 8.5, vibratoDepth: 60 })
        this.vocal({ dur: 0.5, f0: 480, fPeak: 900, f1: 300, vol: 0.2, delay: 0.14, formant: 700, vibratoHz: 6, vibratoDepth: 30 })
        this.noise(0.85, 0.16, 2800, 0.02, 'highpass')
        this.tone(150, 62, 0.55, 'sine', 0.22, 0.04)
        break
      }
      case 'shriek': {
        // Her chase-start cry: short, high, wrong.
        this.vocal({ dur: 0.5, f0: 1080, fPeak: 2150, f1: 880, vol: 0.34, formant: 2400, vibratoHz: 11, vibratoDepth: 90 })
        this.vocal({ dur: 0.42, f0: 860, fPeak: 1600, f1: 700, vol: 0.2, delay: 0.05, formant: 1500, vibratoHz: 9, vibratoDepth: 70 })
        this.noise(0.4, 0.1, 3600, 0, 'highpass')
        break
      }
      case 'whisper': {
        // Syllable-shaped breath: "…숨…소리…들려…" felt more than heard.
        this.syllables([2100, 1450, 2300, 1250, 1800, 1350], 0.19, 0.13, 0.12, 3)
        this.tone(540, 360, 0.9, 'sine', 0.035, 0.1)
        this.noise(1.1, 0.05, 3200, 0.05, 'highpass')
        break
      }
      case 'voice': {
        // Muffled voice through a door: low syllables, almost words.
        this.syllables([820, 640, 760, 540], 0.3, 0.17, 0.2, 1.8)
        this.vocal({ dur: 1.15, f0: 190, fPeak: 240, f1: 150, vol: 0.1, formant: 620, vibratoHz: 4.5, vibratoDepth: 14 })
        break
      }
      case 'radio': this.noise(0.5, 0.16, 2200, 0, 'bandpass', 0.7); this.tone(880, 880, 0.08, 'sine', 0.06, 0.15); this.noise(0.4, 0.12, 2000, 0.3, 'bandpass', 0.7); break
      case 'static': this.noise(0.8, 0.14, 3000, 0, 'highpass'); break
      case 'chaseHit': this.tone(110, 55, 0.3, 'sawtooth', 0.3); this.noise(0.25, 0.25, 800); break
      case 'caught': {
        this.vocal({ dur: 1.25, f0: 720, fPeak: 1700, f1: 180, vol: 0.5, formant: 1200, vibratoHz: 7.5, vibratoDepth: 55 })
        this.vocal({ dur: 1.0, f0: 980, fPeak: 1900, f1: 320, vol: 0.3, delay: 0.08, formant: 2700, vibratoHz: 10, vibratoDepth: 80 })
        this.tone(1400, 200, 1.1, 'sawtooth', 0.2)
        this.noise(1.0, 0.28, 1600, 0.02)
        this.tone(90, 40, 0.9, 'sine', 0.4, 0.05)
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
      case 'giggle': {
        // A child's laugh as pitched bursts — accelerating, then one slow wrong note.
        for (let i = 0; i < 5; i++) {
          const d = i < 4 ? i * 0.15 : 0.78
          this.vocal({ dur: i < 4 ? 0.12 : 0.34, f0: 820 + i * 80, fPeak: 1380 + i * 60, f1: i < 4 ? 1050 : 620, vol: 0.16, delay: d, formant: 1050 + i * 170, vibratoHz: 9, vibratoDepth: 24 })
        }
        this.noise(0.7, 0.05, 3000, 0.1, 'bandpass', 3)
        break
      }
    }
  }

  // ─── generative horror score ──────────────────────────────────────────────

  private buildScore(): void {
    if (this.scoreGain) return
    const ctx = this.ctx
    this.scoreGain = ctx.createGain()
    this.scoreGain.gain.value = 0
    this.scoreGain.connect(this.music)
    // feedback delay for sparse high clusters — the hospital remembering a note
    this.delaySend = ctx.createGain()
    this.delaySend.gain.value = 0.6
    const delay = ctx.createDelay(1)
    delay.delayTime.value = 0.42
    const fb = ctx.createGain()
    fb.gain.value = 0.38
    const fbFilter = ctx.createBiquadFilter()
    fbFilter.type = 'lowpass'
    fbFilter.frequency.value = 1700
    const delayOut = ctx.createGain()
    delayOut.gain.value = 0.5
    this.delaySend.connect(delay)
    delay.connect(fbFilter).connect(fb).connect(delay)
    delay.connect(delayOut).connect(this.scoreGain)
    // body: sub sine + detuned saw fifth through a dark lowpass that opens with threat
    this.bodyGain = ctx.createGain()
    this.bodyGain.gain.value = 0.14
    this.scoreFilter = ctx.createBiquadFilter()
    this.scoreFilter.type = 'lowpass'
    this.scoreFilter.frequency.value = 240
    this.scoreFilter.Q.value = 0.6
    this.bodyGain.connect(this.scoreFilter).connect(this.scoreGain)
    const sub = ctx.createOscillator()
    sub.type = 'sine'
    sub.frequency.value = 41.2
    const subGain = ctx.createGain()
    subGain.gain.value = 0.55
    sub.connect(subGain).connect(this.bodyGain)
    sub.start()
    const fifth = ctx.createOscillator()
    fifth.type = 'sawtooth'
    fifth.frequency.value = 55.3
    const fifthGain = ctx.createGain()
    fifthGain.gain.value = 0.1
    fifth.connect(fifthGain).connect(this.bodyGain)
    fifth.start()
    const root = ctx.createOscillator()
    root.type = 'sine'
    root.frequency.value = 55
    const rootGain = ctx.createGain()
    rootGain.gain.value = 0.3
    root.connect(rootGain).connect(this.bodyGain)
    root.start()
    // pad: a semitone clash (A / A#) plus a cold octave — harmony that never resolves
    this.padGain = ctx.createGain()
    this.padGain.gain.value = 0.03
    const padFilter = ctx.createBiquadFilter()
    padFilter.type = 'lowpass'
    padFilter.frequency.value = 720
    this.padGain.connect(padFilter).connect(this.scoreGain)
    for (const [freq, vol, det] of [[110, 0.3, 0], [116.5, 0.2, 4], [220.8, 0.1, -6], [55.4, 0.22, 0]] as const) {
      const o = ctx.createOscillator()
      o.type = 'triangle'
      o.frequency.value = freq
      o.detune.value = det
      const g = ctx.createGain()
      g.gain.value = vol
      o.connect(g).connect(this.padGain)
      o.start()
    }
    const padLfo = ctx.createOscillator()
    padLfo.frequency.value = 0.06
    const padLfoGain = ctx.createGain()
    padLfoGain.gain.value = 0.012
    padLfo.connect(padLfoGain).connect(this.padGain.gain)
    padLfo.start()
    // wind/air loop: filtered noise breathing very slowly
    const wind = ctx.createBufferSource()
    wind.buffer = this.noiseBuffer(4)
    wind.loop = true
    const windFilter = ctx.createBiquadFilter()
    windFilter.type = 'bandpass'
    windFilter.frequency.value = 380
    windFilter.Q.value = 0.45
    const windGain = ctx.createGain()
    windGain.gain.value = 0.016
    wind.connect(windFilter).connect(windGain).connect(this.scoreGain)
    wind.start()
    const windLfo = ctx.createOscillator()
    windLfo.frequency.value = 0.11
    const windLfoGain = ctx.createGain()
    windLfoGain.gain.value = 0.009
    windLfo.connect(windLfoGain).connect(windGain.gain)
    windLfo.start()
  }

  private pulse(): void {
    if (!this.scoreGain) return
    const t = this.ctx.currentTime
    const o = this.ctx.createOscillator()
    o.type = 'sine'
    o.frequency.setValueAtTime(96, t)
    o.frequency.exponentialRampToValueAtTime(36, t + 0.22)
    const g = this.ctx.createGain()
    const vol = 0.1 + this.scoreIntensity * 0.42 + (this.chaseMode ? 0.16 : 0)
    g.gain.setValueAtTime(0.0001, t)
    g.gain.exponentialRampToValueAtTime(vol, t + 0.018)
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.26)
    o.connect(g).connect(this.scoreGain)
    o.start(t)
    o.stop(t + 0.3)
    // sparse dissonant cluster into the delay — rare when calm, frequent in chase
    if (Math.random() < 0.14 + this.scoreIntensity * 0.3 + (this.chaseMode ? 0.18 : 0)) {
      const base = 1244 + Math.random() * 300
      for (const mult of [1, 1.059, 2.02]) {
        const c = this.ctx.createOscillator()
        c.type = 'triangle'
        c.frequency.value = base * mult * (0.998 + Math.random() * 0.004)
        const cg = this.ctx.createGain()
        const cv = 0.012 + this.scoreIntensity * 0.03
        cg.gain.setValueAtTime(0.0001, t)
        cg.gain.exponentialRampToValueAtTime(cv, t + 0.03)
        cg.gain.exponentialRampToValueAtTime(0.0001, t + 1.7)
        c.connect(cg)
        cg.connect(this.scoreGain)
        if (this.delaySend) cg.connect(this.delaySend)
        c.start(t)
        c.stop(t + 1.8)
      }
    }
  }

  /**
   * Drive the score by threat: 0 = near-silent dread bed, 1 = full chase pulse.
   * Replaces the old single drone — sub body, clashing pad, pulse and wind move together.
   */
  setScore(intensity: number, chase = false): void {
    this.buildScore()
    this.scoreIntensity = Math.max(0, Math.min(1, intensity))
    this.chaseMode = chase
    if (!this.scoreGain || !this.bodyGain || !this.padGain || !this.scoreFilter) return
    const t = this.ctx.currentTime
    const i = this.scoreIntensity
    this.scoreGain.gain.setTargetAtTime(0.55, t, 1.1)
    this.bodyGain.gain.setTargetAtTime(0.09 + i * 0.3 + (chase ? 0.13 : 0), t, 0.8)
    this.padGain.gain.setTargetAtTime(0.014 + i * 0.052, t, 1.0)
    this.scoreFilter.frequency.setTargetAtTime(210 + i * 640 + (chase ? 260 : 0), t, 0.8)
    if (!this.pulseTimer) {
      this.nextPulseAt = t + 0.4
      this.pulseTimer = setInterval(() => {
        if (this.ctx.state !== 'running' || !this.scoreGain) return
        const now = this.ctx.currentTime
        if (now < this.nextPulseAt) return
        this.pulse()
        const base = this.chaseMode ? 0.52 : 1.55 - this.scoreIntensity * 0.75
        this.nextPulseAt = now + Math.max(0.38, base * (0.92 + Math.random() * 0.16))
      }, 110)
    }
  }

  /** Backwards-compatible alias: the old drone call now drives the full score. */
  setDrone(intensity: number): void {
    this.setScore(intensity, this.chaseMode)
  }

  startMusic(): void {
    this.buildScore()
    this.setScore(0.3, false)
  }

  stopMusic(): void {
    if (this.scoreGain) this.scoreGain.gain.setTargetAtTime(0, this.ctx.currentTime, 0.35)
  }
}
